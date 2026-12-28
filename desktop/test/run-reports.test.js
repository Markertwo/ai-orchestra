'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { writeReport, RUN_OUTCOMES } = require('../src/report');
const { readReport } = require('../src/history');
const { atomicWrite } = require('../src/run-store');
const { TerminalManager } = require('../src/terminal-manager');
const { reportDataFromState } = require('../src/run-reports');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'reports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runsDir = path.join(root, 'runs'), workspace = path.join(root, 'workspace');
  fs.mkdirSync(runsDir); fs.mkdirSync(workspace);
  const config = { goal: '保存实际产物', workspace, lead: { engine: 'codex', model: 'gpt-6-luna', effort: 'low' }, worker: { engine: 'claude', model: 'claude-haiku-5-5', effort: 'low' } };
  return { root, runsDir, workspace, config, state: { v: 3, runId: '20261022-reports', ownerPid: 2147483647, status: 'running', config: { ...config, roles: { lead: config.lead, worker: config.worker } }, model: { state: 'WORKERS_RUNNING', attempts: [{ attemptId: 'att-001', status: 'RUNNING', nativeTurnId: 'native-1' }] }, roundsStarted: 1 } };
}

test('AT11: formal resume passes the saved conversation to terminal reopening so missing native sessions can be disclosed', async t => {
  const f = fixture(t), gitops = require('../src/gitops'); await gitops.ensureRepo(f.workspace);
  const head = (await gitops.snapshot(f.workspace)).head;
  const m = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') });
  let captured;
  m.startTerminals = async cfg => { captured = cfg; throw new Error('probe stops before any native CLI'); };
  for (const threadId of ['saved-native-thread', null]) {
    const id = threadId ? 'resume-linked' : 'resume-legacy', dir = path.join(f.runsDir, id); fs.mkdirSync(dir);
    const state = { ...f.state, runId: id, checkpointHead: head, baseHead: head, config: { ...f.state.config, ...(threadId ? { threadId } : {}) } };
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    await assert.rejects(m.resumeRun(id), /probe stops before any native CLI/);
    assert.equal(captured.threadId, threadId || id, 'native discovery needs the durable conversation, including old standalone runs');
    assert.equal(m.sessions, null); assert.equal(m.running, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).status, 'running');
  }
});
test('AT23/AT24: every known ending writes both reports from facts with zero additional model calls', t => {
  const f = fixture(t);
  for (const status of [...RUN_OUTCOMES, 'interrupted']) {
    const id = 'end-' + status, dir = path.join(f.runsDir, id); fs.mkdirSync(dir);
    const d = reportDataFromState({ ...f.state, runId: id }, { status, recoverySnapshot: false });
    d.leadFinalReview = ['done', 'partial', 'failed'].includes(status);
    d.usage.measured = { lead: false, worker: false };
    const r = writeReport(dir, d), loaded = readReport(f.runsDir, id);
    assert.ok(loaded, status); assert.ok(loaded.observation, status); assert.equal(r.persistError, undefined);
    assert.equal(r.observation.json.extraModelCalls, 0); assert.equal(r.json.degraded, !d.leadFinalReview);
    assert.equal(loaded.json.usage.tokens.lead, null); assert.equal(loaded.json.usage.cost.worker, null);
    if (r.json.degraded) { assert.match(r.markdown, /未经 Lead 最终审核/); assert.match(r.observation.markdown, /未经 Lead 最终审核/); }
    assert.equal(fs.readFileSync(path.join(dir, 'delivery_report.md'), 'utf8'), r.markdown);
  }
});
test('AT23: partial ENOSPC preserves both exportable reports and an incomplete report set is not published', t => {
  const f = fixture(t), dir = path.join(f.runsDir, f.state.runId); fs.mkdirSync(dir);
  let writes = 0;
  const r = writeReport(dir, reportDataFromState(f.state), { persist(file, text) {
    if (++writes === 3) throw Object.assign(new Error('ENOSPC: test disk full'), { code: 'ENOSPC' });
    atomicWrite(file, text);
  } });
  assert.equal(r.json.persistence.saved, false); assert.match(r.persistError, /ENOSPC/);
  assert.match(r.markdown, /报告未完整保存/); assert.match(r.observation.markdown, /报告未完整保存/);
  assert.equal(readReport(f.runsDir, f.state.runId), null);
  const manager = new TerminalManager({ runsDir: path.join(f.root, 'other-runs'), sessionsDir: path.join(f.root, 'sessions') });
  manager.rememberReport(f.state.runId, r);
  const exported = JSON.parse(manager.exportReportFacts(f.state.runId));
  assert.equal(exported.delivery.persistence.saved, false); assert.ok(exported.observation.json); assert.ok(exported.deliveryMarkdown.includes('未经 Lead 最终审核'));
});
test('AT23: startup backfills killed-run facts without changing state, journal, UNKNOWN work or dispatch count', t => {
  const f = fixture(t), dir = path.join(f.runsDir, f.state.runId); fs.mkdirSync(dir);
  const state = JSON.stringify(f.state), journal = JSON.stringify({ v: 1, seq: 1, type: 'executor_started', attempt_id: 'att-001' }) + '\n';
  fs.writeFileSync(path.join(dir, 'state.json'), state); fs.writeFileSync(path.join(dir, 'log.jsonl'), journal);
  const manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') });
  const r = manager.report(f.state.runId); assert.ok(r?.observation); assert.equal(r.json.status, 'interrupted'); assert.equal(r.json.runState, 'UNKNOWN'); assert.equal(r.json.degraded, true);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), state); assert.equal(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8'), journal);
  assert.equal(manager.sessions, null); assert.equal(manager.running, false);
  new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions2') });
  assert.equal(readReport(f.runsDir, f.state.runId).json.generatedAt, r.json.generatedAt, 'idempotent restart');
});
test('AT23: live owners, unknown legacy owners and future state versions are not rewritten by recovery', t => {
  const f = fixture(t);
  for (const [id, state] of [['live', { ...f.state, runId: 'live', ownerPid: process.pid }], ['legacy', { ...f.state, runId: 'legacy', ownerPid: undefined }], ['future', { ...f.state, runId: 'future', v: 999 }]]) {
    fs.mkdirSync(path.join(f.runsDir, id)); fs.writeFileSync(path.join(f.runsDir, id, 'state.json'), JSON.stringify(state));
  }
  const manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') });
  assert.deepEqual(manager.reportRecovery, []);
  for (const id of ['live', 'legacy', 'future']) assert.equal(fs.existsSync(path.join(f.runsDir, id, 'report.md')), false);
});
test('AT23: terminal startup refusal and explicit discard produce degraded dual reports without a false run_started', async t => {
  const f = fixture(t), manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') });
  manager.startTerminals = async () => { throw new Error('CLI startup failed before submission'); };
  const events = []; manager.on('event', e => events.push(e));
  let failed; await assert.rejects(manager.startRun(f.config), e => { failed = e; return /startup failed/.test(e.message); });
  assert.ok(manager.report(failed.runId)?.observation); assert.equal(events.some(e => e.type === 'run_started' || e.type === 'executor_started'), false);
  assert.equal(manager.launching, null); assert.equal(manager.running, false);
  const dir = path.join(f.runsDir, f.state.runId); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(f.state));
  manager.discardRun(f.state.runId);
  assert.equal(manager.report(f.state.runId).json.status, 'stopped'); assert.equal(manager.report(f.state.runId).json.degraded, true);
});
test('AT17/AT23: declared non-code output, its content hash and source are in the report despite empty Git diff', t => {
  const f = fixture(t), dir = path.join(f.runsDir, f.state.runId); fs.mkdirSync(dir);
  const data = reportDataFromState(f.state); data.artifacts = [{ id: 'ev-artifact-1', files: { '.tmp/反例.json': 'a'.repeat(64) }, missing: [], source: { sourceId: 'observed' } }];
  const r = writeReport(dir, data); assert.match(r.markdown, /反例\.json/); assert.match(r.markdown, /ev-artifact-1/);
  assert.doesNotMatch(r.markdown, /这次运行没有改动任何文件/); assert.deepEqual(r.json.artifacts, data.artifacts);
});
test('AT54: empty native transcript stays unmeasured; actual zero and unavailable fields remain distinct', t => {
  const f = fixture(t), file = path.join(f.root, 'transcript.jsonl'); fs.writeFileSync(file, '');
  const { TranscriptStats } = require('../src/watchers'), { reportUsage } = require('../src/report');
  const stats = new TranscriptStats(file); stats.update(); assert.equal(stats.totals().measured, false);
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', message: { id: 'zero', model: 'claude-haiku-5-5', usage: { input_tokens: 0, output_tokens: 0 } } }) + '\n');
  stats.update(); assert.equal(stats.totals().measured, true); assert.equal(stats.totals().fresh, 0);
  const raw = { tokens: { lead: 0, worker: 0 }, cost: { lead: 0, worker: 0 }, detail: { lead: stats.totals().detail }, measured: { lead: true, worker: false }, fields: { lead: stats.totals().availableFields } };
  const p = reportUsage(raw); assert.equal(p.tokens.lead, 0); assert.equal(p.detail.lead.input, 0); assert.equal(p.detail.lead.reasoning, null); assert.equal(p.detail.lead.cacheRead, null);
  assert.equal(p.tokens.worker, null); assert.equal(raw.detail.lead.reasoning, 0, 'projection preserves internal arithmetic');
});
test('AT23/AT43: report ENOSPC after a successful evidence gate ends FAILED with unpersisted degraded reports, never green', async t => {
  const f = fixture(t), { EventEmitter } = require('node:events'), { Conductor } = require('../src/conductor'), { captureTree } = require('../src/delivery-evidence');
  const sessions = Object.fromEntries(['lead', 'worker'].map(role => [role, Object.assign(new EventEmitter(), { usage: { measured: false, fresh: 0 }, observed: {}, state: 'ready' })]));
  const c = new Conductor({ workspace: f.workspace, runsDir: f.runsDir, goal: 'retain collected facts', sessions, roles: { lead: { ...f.config.lead, expect: {} }, worker: { ...f.config.worker, expect: {} } }, autoChecks: false,
    reportWriter: (dir, data) => writeReport(dir, data, { persist() { throw Object.assign(new Error('ENOSPC at report publication'), { code: 'ENOSPC' }); } }) });
  const events = []; c.on('event', e => events.push(e));
  fs.writeFileSync(path.join(f.workspace, 'actual.txt'), 'actual retained bytes');
  await c.prepareNew(); c.st.gate = { pass: true, snapshotFingerprint: (await captureTree(f.workspace)).fingerprint };
  await c.finish({ status: 'done', text: 'evidence gate passed' });
  const fin = events.find(e => e.type === 'run_finished');
  assert.equal(fin.status, 'storage_error'); assert.equal(fin.run_state, 'FAILED'); assert.equal(fin.verdict.code, 'not_done');
  assert.equal(fin.conclusion.tone, 'bad'); assert.equal(fin.report, null);
  assert.equal(c.lastReports.json.persistence.saved, false); assert.equal(c.lastReports.json.degraded, true); assert.equal(c.lastReports.observation.json.extraModelCalls, 0);
  assert.match(c.lastReports.markdown, /未经 Lead 最终审核/); assert.match(c.lastReports.observation.markdown, /未经 Lead 最终审核/);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'actual.txt'), 'utf8'), 'actual retained bytes');
  assert.equal(events.some(e => e.code === 'state_transition_invalid'), false);
});
test('AT54: history and later conversation totals preserve an unmeasured role instead of turning null into zero', t => {
  const f = fixture(t), id = '20261022-193300-000001', dir = path.join(f.runsDir, id); fs.mkdirSync(dir);
  const known = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null, usd: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0 } };
  fs.writeFileSync(path.join(dir, 'log.jsonl'), [
    { type: 'run_started', goal: 'partial native usage', workspace: f.workspace, thread_id: id },
    { type: 'run_finished', status: 'error', cost: { lead: 0.01, worker: null }, usage_measured: { lead: true, worker: false }, usage_detail: { lead: known, worker: null } },
  ].map(JSON.stringify).join('\n') + '\n');
  const h = require('../src/history'), row = h.listRuns(f.runsDir)[0];
  assert.equal(row.cost, null); assert.equal(row.costs.worker, null); assert.equal(row.detail.worker, null);
  assert.deepEqual(h.threadCosts(f.runsDir, id), { lead: 0.01, worker: null });
  assert.equal(h.threadUsage(f.runsDir, id).worker.input, null); assert.equal(h.threadUsage(f.runsDir, id).lead.reasoning, null);
  assert.equal(h.listThreads(f.runsDir)[0].unmeasuredCostRuns, 1);
});
test('AT23: accepted startup settings are durable before CLI entry, so a killed startup can receive UNKNOWN fact reports', async t => {
  const f = fixture(t), manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') });
  let prepared;
  manager.startTerminals = async () => {
    const id = fs.readdirSync(f.runsDir)[0]; prepared = JSON.parse(fs.readFileSync(path.join(f.runsDir, id, 'state.json'), 'utf8'));
    assert.equal(prepared.config.goal, f.config.goal); assert.equal(prepared.phase, 'preflight'); assert.equal(prepared.ownerPid, process.pid);
    throw Object.assign(new Error('startup cancelled'), { cancelled: true });
  };
  await assert.rejects(manager.startRun(f.config), e => e.cancelled === true);
  const recoveredRoot = path.join(f.root, 'recovered'), dir = path.join(recoveredRoot, prepared.runId); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...prepared, ownerPid: 2147483647 }));
  const reopened = new TerminalManager({ runsDir: recoveredRoot, sessionsDir: path.join(f.root, 'recovery-sessions') });
  const r = reopened.report(prepared.runId); assert.ok(r?.observation); assert.equal(r.json.status, 'interrupted'); assert.equal(r.json.runState, 'UNKNOWN');
  assert.equal(r.json.launcherSnapshot.noTaskSubmittedAtSnapshot, true, 'historical snapshot statement is not a negative delivery receipt');
  assert.equal(reopened.sessions, null); assert.equal(fs.existsSync(path.join(dir, 'log.jsonl')), false, 'report recovery does not invent journal events');
});
test('AT23/AT43: recovery uses the authoritative final receipt instead of a preliminary report left by ENOSPC', t => {
  const f = fixture(t), id = '20261022-201300-000001', dir = path.join(f.runsDir, id); fs.mkdirSync(dir);
  const saved = { ...f.state, runId: id, status: 'finished', outcome: { status: 'storage_error', text: 'report publication failed' } };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(saved));
  fs.writeFileSync(path.join(dir, 'log.jsonl'), [{ seq: 1, type: 'run_started', goal: f.config.goal, workspace: f.workspace }, { seq: 2, type: 'run_finished', status: 'storage_error', outcome: 'report publication failed', verdict: { code: 'not_done' } }].map(JSON.stringify).join('\n') + '\n');
  writeReport(dir, { ...reportDataFromState(saved, { status: 'done', recoverySnapshot: false }), gate: { pass: true }, leadFinalReview: true }, { persist(file, body) { if (path.basename(file) === 'delivery_report.json') throw new Error('ENOSPC fixture'); atomicWrite(file, body); } });
  const m = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') }), r = m.report(id);
  assert.equal(r.json.status, 'storage_error'); assert.equal(r.json.verdict.code, 'not_done'); assert.equal(r.json.degraded, true);
  assert.equal(r.json.conclusion.tone, 'bad'); assert.equal(require('../src/history').listRuns(f.runsDir)[0].status, r.json.status);
});
test('AT23/AT43: a complete preliminary report without final receipt remains UNKNOWN after a killed startup', t => {
  const f = fixture(t);
  for (const [n, status] of ['running', 'finished'].entries()) {
    const id = `20261022-201300-00000${n + 2}`, dir = path.join(f.runsDir, id); fs.mkdirSync(dir);
    const saved = { ...f.state, runId: id, status, ...(status === 'finished' ? { outcome: { status: 'done', text: 'saved before final journal receipt' } } : {}) };
    const stateBytes = JSON.stringify(saved), journal = JSON.stringify({ seq: 1, type: 'run_started', goal: f.config.goal, workspace: f.workspace }) + '\n';
    fs.writeFileSync(path.join(dir, 'state.json'), stateBytes); fs.writeFileSync(path.join(dir, 'log.jsonl'), journal);
    writeReport(dir, { ...reportDataFromState(saved, { status: 'done', recoverySnapshot: false }), gate: { pass: true }, leadFinalReview: true });
    const m = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, `sessions-${n}`) }), r = m.report(id);
    assert.equal(r.json.status, 'interrupted'); assert.equal(r.json.runState, 'UNKNOWN'); assert.equal(r.json.degraded, true);
    assert.equal(r.json.conclusion.tone, 'warn'); assert.equal(require('../src/history').listRuns(f.runsDir).find(row => row.id === id).status, 'interrupted');
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), stateBytes); assert.equal(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8'), journal);
    const stamp = r.json.generatedAt; new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, `again-${n}`) }); assert.equal(m.report(id).json.generatedAt, stamp);
  }
});
