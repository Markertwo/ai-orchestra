'use strict';
// Explicit projections only: exports never read prompts, transcripts, environment variables or app log contents.
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { listRuns } = require('./history');
const { inspectState, logTail, atomicWrite } = require('./run-store');

const STATUS = new Set(['done', 'stopped', 'transport_error', 'storage_error', 'account_error', 'sandbox_error', 'boundary_violation', 'executor_failures', 'stagnation', 'budget', 'max_rounds', 'quota', 'blocked', 'error', 'interrupted', 'incomplete', 'unverified', 'partial', 'failed', 'model_mismatch']);
const NOTICE_CODES = new Set(['state_save_failed', 'state_save_recovered', 'log_save_failed', 'log_save_recovered', 'state_recovered', 'verify_output_failed', 'invalid_decision', 'no_progress', 'done_verify_failed', 'done_unapproved', 'done_unmet', 'done_no_checklist', 'verify_touched', 'budget_soft', 'budget_hard', 'boundary_degraded', 'same_engine', 'dirty_start', 'worker_committed', 'commit_hooks_skipped', 'report_failed', 'empty_task', 'ask_pushed_back']);
const known = (s, set, fallback = 'other') => set.has(s) ? s : fallback;
const count = (obj, key) => { obj[key] = (obj[key] || 0) + 1; };
const amount = (n) => Number.isFinite(n) && n >= 0 ? n : 0;
const engine = (e) => ['claude', 'codex', 'agy'].includes(e) ? e : 'unknown';
const transport = (t) => ['app-server', 'terminal'].includes(t) ? t : 'unknown';
const roleState = (s = {}) => ({ engine: engine(s.engine), transport: transport(s.transport),
  state: known(s.state, new Set(['starting', 'ready', 'idle', 'busy', 'exited', 'closed'])), phase: known(s.activity?.phase, new Set(['starting', 'running', 'compacting', 'idle'])), attention: Boolean(s.attention) });

function summarizeRuns(runsDir, maxRuns = 100) {
  const runs = listRuns(runsDir, maxRuns);
  const out = { sampled: runs.length, limit: maxRuns, statuses: {}, verified: 0, reviewed: 0,
    storage: { recovered: 0, unreadable: 0, unavailable: 0, futureVersion: 0 }, turns: { lead: { calls: 0, completed: 0, failed: 0, cancelled: 0, durationMs: 0 }, worker: { calls: 0, completed: 0, failed: 0, cancelled: 0, durationMs: 0 } },
    compactions: { lead: 0, worker: 0 }, verification: { checks: 0, failed: 0, timedOut: 0, durationMs: 0 }, notices: {} };
  for (const run of runs) {
    count(out.statuses, known(run.status, STATUS));
    if (run.verdict === 'accepted') out.verified++;
    if (run.verdict === 'reviewed') out.reviewed++;
    const dir = path.join(runsDir, run.id);
    const loaded = inspectState(dir, { tail: true });
    if (loaded.recovered) out.storage.recovered++;
    if (loaded.code === 'STATE_VERSION_NEWER') out.storage.futureVersion++;   // a newer app wrote it: not damage
    else if (!loaded.state) { if (loaded.missing) out.storage.unavailable++; else out.storage.unreadable++; }
    const st = loaded.state;
    for (const role of ['lead', 'worker']) {
      const metric = st?.metrics?.turns?.[role];
      if (metric) for (const key of ['calls', 'completed', 'failed', 'cancelled', 'durationMs']) out.turns[role][key] += amount(metric[key]);
      out.compactions[role] += amount(st?.metrics?.compactions?.[role]);
    }
    for (const v of (st?.verifyRuns || []).filter(v => !v?.reusedFrom)) for (const c of v.checks || []) {
      out.verification.checks++;
      if (c.status === 'fail') out.verification.failed++;
      if (c.timedOut) out.verification.timedOut++;
      out.verification.durationMs += amount(c.durationMs);
    }
    // Codes are from the coordinator's small public set. Never copy arbitrary agent messages or file paths.
    // The tail inspectState already read; runs it did not reach (no state, a newer format) are read here, still once.
    for (const e of loaded.tail || logTail(dir)) if (e.type === 'notice') count(out.notices, known(e.code, NOTICE_CODES));
  }
  for (const r of Object.values(out.turns)) r.averageMs = r.calls ? Math.round(r.durationMs / r.calls) : null;
  return out;
}

function createDiagnostics({ runsDir, managers = () => [], version = 'unknown', versions = process.versions } = {}) {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let windowStart = performance.now();
  const collect = () => {
    // Read the delay before the history scan (its own blocking would inflate it); each refresh reports the interval since the previous one.
    const p95 = Number(delay.percentile(95)) / 1e6;
    const windowSec = Math.round((performance.now() - windowStart) / 100) / 10;
    delay.reset();
    windowStart = performance.now();
    const total = os.totalmem(), free = os.freemem();
    const memory = process.memoryUsage();
    const active = managers().map((m) => {
      const s = m.info();
      return { running: Boolean(s.running), launching: Boolean(s.launching), persistenceError: Boolean(s.run?.saveError),
        terminals: { lead: roleState(s.terminals?.lead), worker: roleState(s.terminals?.worker) } };
    });
    const runtime = { platform: process.platform, arch: process.arch, osRelease: os.release(), logicalCpus: os.availableParallelism?.() || os.cpus().length,
      totalMemoryBytes: total, freeMemoryBytes: free, appRssBytes: memory.rss, appHeapBytes: memory.heapUsed,
      uptimeSec: Math.round(process.uptime()), eventLoopP95Ms: Number.isFinite(p95) ? Math.round(p95 * 10) / 10 : null, eventLoopWindowSec: windowSec };
    const recommendations = [];
    if (free < 1024 ** 3 || free / total < 0.1) recommendations.push({ code: 'memory_pressure', message: '可用内存偏低；关闭闲置终端或增加虚拟机内存，再观察稳定性。' });
    if (p95 > 200) recommendations.push({ code: 'event_loop_delay', message: '应用响应存在明显延迟；结合内存与运行数量检查资源压力。' });
    if (active.some((s) => s.persistenceError)) recommendations.push({ code: 'persistence_error', message: '有运行记录保存失败；先检查磁盘空间、目录权限与文件占用。' });
    const recent = summarizeRuns(runsDir);
    if (recent.storage.recovered || recent.storage.unreadable) recommendations.push({ code: 'state_recovery', message: '近期记录中存在状态备份恢复或无法读取的状态；优先检查存储与异常退出。' });
    return { v: 1, generatedAt: new Date().toISOString(), app: { version, node: versions.node || '', electron: versions.electron || '', chromium: versions.chrome || '' },
      runtime, active, recent, recommendations, privacy: '不包含任务正文、代码、工作目录路径、终端输出、环境变量或认证凭证。历史计数为最近记录的抽样；旧版本可能没有耗时指标。' };
  };
  return { collect, dispose: () => delay.disable() };
}

function exportDiagnostics(file, snapshot) {
  atomicWrite(file, JSON.stringify(snapshot, null, 2));
  return file;
}
module.exports = { createDiagnostics, summarizeRuns, exportDiagnostics };
