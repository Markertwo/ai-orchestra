'use strict';

// Durable queue decisions. RunStore remains the source of truth for run execution;
// this directory only stores queue intent and its projection of that execution.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite, inspectState } = require('./run-store');
const { folderKey } = require('./claims');
const { RUN_OUTCOMES } = require('./report');
const { readLaunchReceipt } = require('./launch-receipt');

const STATUSES = new Set(['queued', 'dispatching', 'running', 'paused', 'waiting_quota', 'waiting_auth', 'reconciling', 'succeeded', 'failed', 'cancelled']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const KNOWN_RUN_OUTCOMES = new Set(RUN_OUTCOMES);
const HASH = (x) => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const ID = /^[A-Za-z0-9_-]{1,100}$/;
function integrityHash(record) { const copy = { ...record }; delete copy.recordHash; return HASH(copy); }
function findRunStart(dir) {
  let pending = '', fd;
  try {
    fd = fs.openSync(path.join(dir, 'log.jsonl'), 'r');
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      pending += buffer.toString('utf8', 0, count);
      if (pending.length > 64 * 1024 * 1024 && !pending.includes('\n')) return null;
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        try { const e = JSON.parse(line); if (e && ['run_started', 'run_resumed'].includes(e.type)) return e; } catch { return null; }
      }
    }
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}

class JobStore {
  constructor(runsDir) {
    const requestedRoot = path.resolve(runsDir);
    fs.mkdirSync(requestedRoot, { recursive: true });
    const runRoot = fs.realpathSync.native(requestedRoot);
    let parent = runRoot;
    for (const part of ['jobs', 'v1']) {
      parent = path.join(parent, part);
      try { fs.mkdirSync(parent); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const st = fs.lstatSync(parent);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync.native(parent) !== parent) throw new Error('jobs storage path contains a symlink or alias');
    }
    this.runRoot = runRoot; this.root = parent;
  }
  assertRoot() {
    for (const part of ['jobs', 'v1']) {
      const dir = path.join(this.runRoot, ...(['jobs', 'v1'].slice(0, ['jobs', 'v1'].indexOf(part) + 1)));
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync.native(dir) !== dir) throw new Error('jobs storage path changed or contains a symlink');
    }
  }
  file(id) { this.assertRoot(); if (!ID.test(id)) throw new Error('invalid job id'); return path.join(this.root, `${id}.json`); }
  load(id) {
    try {
      const f = this.file(id), st = fs.lstatSync(f);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 2 * 1024 * 1024) throw new Error('invalid job record file');
      const value = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!value || value.v !== 1 || value.format !== 'orchestra-job-v1' || value.jobId !== id || !STATUSES.has(value.status)) throw new Error('unsupported or invalid job record');
      if (typeof value.requestId !== 'string' || !ID.test(value.requestId) || (value.runId !== null && !ID.test(value.runId)) || !Number.isSafeInteger(value.attempt) || value.attempt < 0 || !Array.isArray(value.billedRunIds) || !Number.isFinite(value.tokenBudget) || value.tokenBudget < 0 || !Number.isFinite(value.tokensUsed) || value.tokensUsed < 0 || !value.config || typeof value.config.workspace !== 'string' || typeof value.config.goal !== 'string') throw new Error('invalid job identity or accounting fields');
      if (typeof value.recordHash !== 'string' || value.recordHash !== integrityHash(value) || value.requestHash !== HASH(value.config)) throw new Error('job record integrity check failed');
      return value;
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  save(job) {
    this.assertRoot();
    if (job.v !== 1 || !STATUSES.has(job.status)) throw new Error('invalid job record');
    job.recordHash = integrityHash(job);
    const data = JSON.stringify(job, null, 2);
    if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw new Error('job record is too large');
    const file = this.file(job.jobId);
    try { const st = fs.lstatSync(file); if (st.isSymbolicLink() || !st.isFile()) throw new Error('job record is not a regular file'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    atomicWrite(file, data);
    return job;
  }
  list() {
    this.assertRoot();
    const out = [];
    for (const name of fs.readdirSync(this.root)) if (/^[A-Za-z0-9_-]{1,100}\.json$/.test(name)) out.push(this.load(name.slice(0, -5)));
    return out.filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

function normalizeConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid job configuration');
  const workspace = fs.realpathSync.native(path.resolve(String(input.workspace || '')));
  folderKey(workspace, { allowMissing: false });
  const goal = String(input.goal || '').trim();
  if (!goal || goal.length > 20000 || goal.includes('\0')) throw new Error('job goal is invalid');
  // Persist the form values accepted by the existing run boundary, with canonical workspace.
  const config = { ...input, workspace, goal };
  for (const [key, min, max] of [['maxTokensK', 0, 100000], ['maxRounds', 1, 60], ['maxFailures', 1, 10], ['maxStagnation', 0, 20]]) {
    if (config[key] === undefined) continue;
    const n = Number(config[key]);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`invalid job ${key}`);
    config[key] = n;
  }
  delete config.threadId; // queued jobs are standalone requests, not continuations of an ephemeral conversation.
  return config;
}

class JobService {
  constructor({ runsDir, dispatch, cancel = null, claims = null, maxConcurrent = 1, now = () => new Date().toISOString(), id = () => crypto.randomUUID() } = {}) {
    if (typeof dispatch !== 'function') throw new Error('job dispatch callback is required');
    this.store = null; this.initError = null;
    try { this.store = new JobStore(runsDir); } catch (e) { this.initError = e.message || String(e); }
    this.runsDir = path.resolve(runsDir); this.dispatch = dispatch; this.cancelRun = cancel; this.claims = claims;
    this.maxConcurrent = 1; this.now = now; this.id = id;
    this.closed = Boolean(this.initError); this.pumping = null; this.wakePending = false; this.listeners = new Set();
    if (!this.initError) try { this.recover(); } catch (e) { this.initError = e.message || String(e); this.closed = true; }
  }
  ensureAvailable() { if (this.initError || !this.store) throw new Error(`job queue storage unavailable: ${this.initError || 'not initialized'}`); }
  onChanged(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed() { for (const fn of this.listeners) { try { fn(); } catch { /* observers cannot change persistence */ } } }
  save(job) {
    job.updatedAt = this.now();
    try { this.store.save(job); this.storageError = null; }
    catch (e) { this.storageError = e.message || String(e); throw e; }
    this.changed(); return job;
  }
  recover() {
    for (const job of this.store.list()) {
      if (!['dispatching', 'running'].includes(job.status)) continue;
      if (job.status === 'dispatching' && !job.runId) {
        // The manager contract persists runId before opening terminals or submitting a task.
        // Without that mapping this attempt provably stopped before external dispatch.
        job.status = job.cancelRequested ? 'cancelled' : 'queued';
        if (!job.cancelRequested) { job.attempt = Math.max(0, job.attempt - 1); job.launchKey = null; }
        job.waitReason = job.cancelRequested ? '未派发前已请求取消。' : '恢复了已保存但尚未建立 Run 映射的意图；可安全排队。';
      } else {
        job.status = 'reconciling'; job.waitReason = '应用重启后无法单凭检查点证明旧 CLI 已退出；需要核对原 Run。';
      }
      this.save(job);
      if (job.status === 'reconciling' && job.runId) {
        if (this.settleNotDispatched(job)) continue;
        const checked = inspectState(path.join(this.runsDir, job.runId), { tail: true });
        const finish = checked.state && (checked.tail || []).findLast((e) => e.type === 'run_finished');
        if (finish) this.receipt(job.runId, finish).catch((e) => { this.storageError = e.message || String(e); });
        else if (!checked.state) { job.waitReason = `原 Run 暂无可核对状态：${checked.error || '缺少状态'}`; this.save(job); }
        else { job.waitReason = '原 Run 暂无结束回执；仅有检查点不足以证明旧进程已停止，需要人工核对。'; this.save(job); }
      }
    }
  }
  enqueue(input, requestId) {
    this.ensureAvailable();
    if (this.closed) throw new Error('job service is shutting down');
    if (typeof requestId !== 'string' || !ID.test(requestId)) throw new Error('requestId is required and must be a stable identifier');
    const config = normalizeConfig(input), requestHash = HASH(config);
    const existing = this.store.list().find((j) => j.requestId === requestId);
    if (existing) { if (existing.requestHash !== requestHash) throw Object.assign(new Error('requestId already names different content'), { code: 'REQUEST_CONFLICT' }); return existing; }
    const at = this.now(), jobId = this.id();
    const job = { v: 1, format: 'orchestra-job-v1', jobId, requestId, requestHash, config, project: config.workspace, status: 'queued', attempt: 0,
      runId: null, launchKey: null, tokenBudget: Number(config.maxTokensK || 0) * 1000, tokensUsed: 0, billedRunIds: [], waitReason: '', result: null, createdAt: at, updatedAt: at };
    this.store.save(job); this.changed();
    this.pump();
    return job;
  }
  // (a job taken off the list stays on disk: a repeated request id still finds it)
  list() { this.ensureAvailable(); if (this.storageError) throw new Error(`job queue storage error: ${this.storageError}`); return this.store.list().filter((j) => !j.dismissed); }
  get(id) { this.ensureAvailable(); const j = this.store.load(id); if (!j) throw new Error('job not found'); return j; }
  close() { this.closed = true; }
  pause(id) {
    const j = this.get(id); if (j.status !== 'queued') throw new Error('only a queued job can be paused');
    j.status = 'paused'; j.waitReason = '由用户暂停，尚未派发。'; const saved = this.save(j); this.pump(); return saved;
  }
  // A job that has ended leaves the list above the input when the person takes it off; its record and its Run stay.
  dismiss(id) {
    const j = this.get(id); if (!TERMINAL.has(j.status)) throw new Error('only a finished, failed or cancelled job can be removed from the list');
    if (j.dismissed) return j;
    j.dismissed = true; return this.save(j);
  }
  async cancel(id) {
    const j = this.get(id);
    if (TERMINAL.has(j.status)) return j;
    if (j.status === 'running' || j.status === 'dispatching' || j.status === 'reconciling') {
      j.cancelRequested = true; j.waitReason = '已请求停止；等待原 Run 的实际结束回执。'; this.save(j);
      const stopped = this.cancelRun ? await this.cancelRun(j) : false;
      const latest = this.get(id);
      if (!stopped && !TERMINAL.has(latest.status)) { latest.waitReason = '已保存取消请求；当前进程没有可核对的精确 Job/launchKey/Run 映射，保持待核对。'; this.save(latest); }
      return this.get(id);
    }
    j.status = 'cancelled'; j.waitReason = ''; const saved = this.save(j); this.pump(); return saved;
  }
  async reconcile(id) {
    const j = this.get(id); if (j.status !== 'reconciling' && j.status !== 'running' && j.status !== 'dispatching') return j;
    if (!j.runId) { j.status = 'reconciling'; j.waitReason = '已保存派发意图，但还没有可核对的 Run 映射；不会自动重派。'; return this.save(j); }
    const notDispatched = this.settleNotDispatched(j);
    if (notDispatched) { this.pump(); return notDispatched; }
    const inspected = inspectState(path.join(this.runsDir, j.runId), { tail: true });
    if (!inspected.state) { j.status = 'reconciling'; j.waitReason = `原 Run 状态不可核对：${inspected.error || '缺少状态'}`; return this.save(j); }
    const finish = (inspected.tail || []).findLast((e) => e.type === 'run_finished');
    if (finish) { const result = await this.receipt(j.runId, finish); this.pump(); return result; }
    j.status = 'reconciling'; j.waitReason = '原 Run 仍无结束回执；仅有检查点不能证明旧 CLI 已退出，禁止重派。'; return this.save(j);
  }
  settleNotDispatched(job) {
    if (!job.runId || TERMINAL.has(job.status)) return null;
    const expected = { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey };
    const receipt = readLaunchReceipt(this.runsDir, job.runId, expected);
    if (receipt?.status !== 'not_dispatched') return null;
    // A recorded Run start contradicts non-delivery. Keep it UNKNOWN for manual reconciliation.
    if (findRunStart(path.join(this.runsDir, job.runId))) return null;
    const latest = this.get(job.jobId);
    if (latest.launchKey !== expected.launchKey || latest.runId !== job.runId || TERMINAL.has(latest.status)) return null;
    latest.status = latest.cancelRequested ? 'cancelled' : 'failed';
    latest.waitReason = '启动器确认任务未派发：' + receipt.detail;
    latest.result = { status: 'not_dispatched', outcome: receipt.detail, runId: job.runId, receivedAt: this.now(), producer: 'app' };
    return this.save(latest);
  }
  retry(id) {
    const j = this.get(id);
    if (!['paused', 'waiting_quota', 'waiting_auth'].includes(j.status)) throw new Error('job is not in a retryable waiting state');
    if (j.cancelRequested) throw new Error('a cancelled Job cannot be retried');
    if (j.attempt >= 3) throw Object.assign(new Error('Job attempt limit (3) reached'), { code: 'JOB_ATTEMPTS_EXHAUSTED' });
    if (j.tokenBudget > 0 && j.tokenBudget - j.tokensUsed <= 0) throw Object.assign(new Error('累积 token 预算已耗尽'), { code: 'JOB_BUDGET_EXHAUSTED' });
    j.status = 'queued'; j.waitReason = ''; this.save(j); this.pump(); return j;
  }
  async receipt(runId, _event) {
    const j = this.store.list().find((x) => x.runId === runId);
    if (!j) return null;
    if (j.billedRunIds.includes(runId)) return j;
    const inspected = inspectState(path.join(this.runsDir, runId), { tail: true });
    const state = inspected.state, journal = inspected.tail || [], finish = journal.findLast((e) => e.type === 'run_finished');
    const started = state ? findRunStart(path.join(this.runsDir, runId)) : null;
    const assoc = state && state.config && state.config.job;
    const expected = { jobId: j.jobId, requestId: j.requestId, attempt: j.attempt, launchKey: j.launchKey };
    const matches = (x) => x && Object.keys(expected).every((key) => x[key] === expected[key]);
    if (!state || !finish || !started || state.runId !== runId || !Number.isSafeInteger(expected.attempt) || expected.attempt < 1 || typeof expected.launchKey !== 'string' || !matches(assoc) || !matches(started.job) || !matches(finish.job) || !KNOWN_RUN_OUTCOMES.has(finish.status)) {
      const latest = this.get(j.jobId);
      if (latest.runId !== runId || TERMINAL.has(latest.status)) return latest;
      latest.status = 'reconciling'; latest.waitReason = '原 Run 的终态或 Job 关联缺失/不匹配；保持待核对，不会重派。';
      return this.save(latest);
    }
    const latest = this.get(j.jobId);
    if (latest.runId !== runId || latest.launchKey !== expected.launchKey || latest.attempt !== expected.attempt) return latest;
    const tokens = state.tokens || finish.tokens;
    if (!tokens || !['lead', 'worker'].every((role) => Number.isFinite(tokens[role]) && tokens[role] >= 0)) {
      latest.status = 'reconciling'; latest.waitReason = '原 Run 的 token 账目缺失或无效；保持待核对，不会重派。';
      return this.save(latest);
    }
    latest.tokensUsed += tokens.lead + tokens.worker;
    latest.billedRunIds.push(runId);
    latest.result = { status: finish.status, outcome: String(finish.outcome || ''), runId, receivedAt: this.now(), verdict: finish.verdict || null };
    // Classify only the trusted RunStore status. Outcome prose is display data and can never
    // turn an ordinary error into a quota/auth wait. A cancellation request remains durable
    // even when the provider reports quota/auth instead of `stopped`.
    latest.status = finish.status === 'done' ? 'succeeded' : latest.cancelRequested && ['stopped', 'quota', 'account_error'].includes(finish.status) ? 'cancelled' : finish.status === 'quota' ? 'waiting_quota' : finish.status === 'account_error' ? 'waiting_auth' : 'failed';
    latest.waitReason = latest.status === 'waiting_quota' ? '额度或速率限制，等待用户处理后手动重试。' : latest.status === 'waiting_auth' ? '认证不可用，等待用户重新认证后手动重试。' : '';
    return this.save(latest);
  }
  pump() {
    if (this.closed) return this.pumping;
    if (this.pumping) { this.wakePending = true; return this.pumping; }
    let release;
    this.pumping = new Promise((resolve) => { release = resolve; });
    const run = async () => {
      if (this.closed) return;
      const all = this.store.list();
      if (all.some((x) => ['dispatching', 'running', 'reconciling'].includes(x.status))) return;
      const j = all.find((x) => x.status === 'queued');
      if (!j) return;
      if (this.closed) return;
      if (j.tokenBudget > 0 && j.tokenBudget - j.tokensUsed <= 0) { j.status = 'failed'; j.waitReason = '累计 token 预算已耗尽或不足 1k，未派发。'; this.save(j); return; }
      const priorAttempt = j.attempt;
      j.status = 'dispatching'; j.attempt += 1; j.launchKey = `${j.jobId}-${j.attempt}-${this.id()}`; j.runId = null; j.dispatchStartedAt = this.now(); this.save(j);
      try {
        const dispatchJob = { ...j, config: { ...j.config, ...(j.tokenBudget > 0 ? { maxTokensK: (j.tokenBudget - j.tokensUsed) / 1000 } : {}) } };
        const response = await this.dispatch(dispatchJob, async ({ runId }) => {
          if (typeof runId !== 'string' || !ID.test(runId)) throw new Error('invalid reserved run id');
          let latest = this.get(j.jobId);
          if (this.closed || latest.cancelRequested || latest.launchKey !== j.launchKey || latest.status !== 'dispatching') throw Object.assign(new Error('dispatch cancelled before launch'), { cancelled: true });
          latest.runId = runId; latest.waitReason = ''; latest.mappedAt = this.now(); this.save(latest);
          latest = this.get(j.jobId);
          if (this.closed || latest.cancelRequested || latest.launchKey !== j.launchKey) throw Object.assign(new Error('dispatch cancelled before launch'), { cancelled: true });
        });
        const latest = this.get(j.jobId);
        if (latest.launchKey !== j.launchKey || TERMINAL.has(latest.status) || latest.cancelRequested) return;
        if (latest.runId && response?.runId === latest.runId) { latest.status = 'running'; latest.dispatchedAt = this.now(); this.save(latest); }
        else if (latest.runId) { latest.status = 'reconciling'; latest.waitReason = '派发返回与已保存 Run 映射不一致；等待核对。'; this.save(latest); }
      } catch (error) {
        const latest = this.get(j.jobId);
        if (latest.launchKey !== j.launchKey || TERMINAL.has(latest.status)) return;
        if (error && error.cancelled === true && !latest.runId) { latest.status = 'cancelled'; latest.waitReason = '任务在实际派发前已取消。'; }
        else if (latest.runId) { if (this.settleNotDispatched(latest)) { this.wakePending = true; return; } latest.status = 'reconciling'; latest.waitReason = `派发阶段异常，先核对原 Run：${error.message || error}`; }
        else if (error && ['elsewhere', 'JOB_CLAIMED', 'NO_MANAGER'].includes(error.code)) { latest.status = latest.cancelRequested ? 'cancelled' : 'queued'; latest.attempt = priorAttempt; latest.launchKey = null; latest.waitReason = latest.cancelRequested ? '排队未派发前已请求取消' : error.code === 'NO_MANAGER' ? '等待可用的专用队列会话；意图已保存。' : '项目目录被占用，等待空闲后再尝试。'; }
        else { latest.status = 'failed'; latest.waitReason = `任务未派发：${error.message || error}`; }
        this.save(latest);
      }
    };
    Promise.resolve().then(run).catch((error) => { this.storageError = error.message || String(error); this.changed(); }).finally(() => {
      this.pumping = null;
      const wake = this.wakePending; this.wakePending = false;
      if (wake && !this.closed) queueMicrotask(() => this.pump());
      release();
    });
    return this.pumping;
  }
}

module.exports = { JobStore, JobService, normalizeConfig, STATUSES };
