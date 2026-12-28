'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict'), { EventEmitter } = require('node:events');
const { WorkerRegistry, normalizeTeam } = require('../src/worker-registry');
const template = { engine: 'claude', model: 'claude-haiku-5-5', effort: 'low', network: false, permission: 'auto' };
function session(id) { return Object.assign(new EventEmitter(), { state: 'ready', launch: { cwd: id }, startupHookSeen: true, observed: {}, agentRef: () => ({ engine: 'claude', id }), async killAndWait() { this.kills = (this.kills || 0) + 1; this.state = 'exited'; this.emit('exit'); } }); }
function fixture(options = {}) {
  const primary = session('native-one'), writes = [], calls = [];
  const registry = new WorkerRegistry({ primary, workspace: 'primary', template, persist: state => writes.push(structuredClone(state)), factory: async spec => { calls.push(spec); return session('native-' + spec.workerId); }, ...options });
  return { primary, writes, calls, registry };
}
test('worker registry defaults closed; W1 is the original native object and cannot be retired', async () => {
  for (const multiWorkerEnabled of [undefined, false, 'true', 1]) assert.equal(normalizeTeam({ multiWorkerEnabled }).enabled, false);
  const f = fixture(); assert.equal(f.registry.getSession('worker-1'), f.primary); assert.equal(f.registry.snapshot().slots.length, 1);
  await assert.rejects(f.registry.request({ workspace: 'second', reason: 'independent analysis' }), /关闭/); assert.equal(f.calls.length, 0);
  await assert.rejects(f.registry.retire('worker-1'), /W1/); assert.equal(f.primary.kills, undefined);
});
test('worker registry serializes admission, freezes the template and preserves unique monotonic identities after collection', async () => {
  const f = fixture({ enabled: true, maxWorkers: 3 });
  const [two, three] = await Promise.all([f.registry.request({ workspace: 'lane-2', reason: 'independent module' }), f.registry.request({ workspace: 'lane-3', reason: 'independent review' })]);
  assert.deepEqual([two.workerId, three.workerId], ['worker-2', 'worker-3']); assert.equal(f.registry.getSession('worker-1'), f.primary);
  assert.equal(f.calls.every(c => Object.isFrozen(c.template) && c.template.model === template.model), true);
  await assert.rejects(f.registry.request({ workspace: 'lane-4', reason: 'over limit' }), /上限/); assert.equal(f.calls.length, 2);
  f.registry.acquire('worker-2', 'a-one'); assert.throws(() => f.registry.acquire('worker-2', 'a-two'), /任务/);
  assert.equal(f.registry.release('worker-2', 'a-old'), false); await assert.rejects(f.registry.retire('worker-2'), /任务/);
  assert.equal(f.registry.release('worker-2', 'a-one'), true); await f.registry.retire('worker-2');
  const four = await f.registry.request({ workspace: 'lane-4', reason: 'new independent module' }); assert.equal(four.workerId, 'worker-4');
  assert.equal(f.registry.snapshot().slots.find(s => s.workerId === 'worker-2').lifecycle, 'retired');
  assert.equal(f.registry.snapshot().slots.every(s => s.templateHash === f.registry.snapshot().templateHash), true);
  assert.deepEqual(f.registry.snapshot().slots.map(s => s.nativeSession?.id), ['native-one', 'native-worker-2', 'native-worker-3', 'native-worker-4']);
});
test('worker registry refuses template overrides, duplicate workspaces and resource shortfall before a CLI starts', async () => {
  const f = fixture({ enabled: true });
  await assert.rejects(f.registry.request({ workspace: 'lane', reason: 'split', model: 'other' }), /模板|字段/);
  await assert.rejects(f.registry.request({ workspace: 'primary', reason: 'shared writer' }), /目录/);
  await assert.rejects(f.registry.request({ workspace: 'lane', reason: '' }), /理由/); assert.equal(f.calls.length, 0);
  const denied = fixture({ enabled: true, admit: () => ({ allowed: false, reason: 'resource shortage measured' }) });
  await assert.rejects(denied.registry.request({ workspace: 'lane', reason: 'split' }), /resource shortage/); assert.equal(denied.calls.length, 0);
});
test('worker registry persists an intent before external launch and refuses launch when that write fails', async () => {
  const order = []; const f = fixture({ enabled: true, persist: state => { if (state.slots.length > 1) { order.push('intent'); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } }, factory: async () => { order.push('launch'); return session('unexpected'); } });
  await assert.rejects(f.registry.request({ workspace: 'lane', reason: 'split' }), /disk full/); assert.deepEqual(order, ['intent']);
  await assert.rejects(f.registry.request({ workspace: 'another', reason: 'split' }), /disk full/); assert.equal(order.includes('launch'), false);
});
test('worker registry preserves failed slots and does not reuse their IDs or claim an unobserved native session', async () => {
  let count = 0; const f = fixture({ enabled: true, factory: async spec => { if (++count === 1) throw new Error('native startup failed'); return session(spec.workerId); } });
  await assert.rejects(f.registry.request({ workspace: 'bad-lane', reason: 'split' }), /native startup/);
  const next = await f.registry.request({ workspace: 'good-lane', reason: 'split' }); assert.equal(next.workerId, 'worker-3');
  const failed = f.registry.snapshot().slots.find(s => s.workerId === 'worker-2'); assert.equal(failed.lifecycle, 'failed'); assert.equal(failed.nativeSession, null);
  assert.match(failed.failure, /native startup failed/);
});
test('worker registry stops a late native creation and releases only its owned sessions without restarting W1', async () => {
  let release; const late = session('late');
  const f = fixture({ enabled: true, factory: () => new Promise(resolve => { release = () => resolve(late); }) });
  const creating = f.registry.request({ workspace: 'lane', reason: 'split' });
  await new Promise(resolve => setImmediate(resolve)); f.registry.stopAccepting(); release();
  await assert.rejects(creating, /停止|cancel/); assert.equal(late.kills, 1); assert.equal(f.registry.getSession('worker-1'), f.primary);
  assert.equal(f.primary.kills, undefined); await assert.rejects(f.registry.request({ workspace: 'new', reason: 'split' }), /停止/);
});

test('worker registry configuration changes preserve the original W1 and refuse unsafe contraction', async () => {
  const f = fixture(); f.registry.configure({ enabled: true, maxWorkers: 2 });
  await f.registry.request({ workspace: 'lane', reason: 'split' });
  assert.throws(() => f.registry.configure({ enabled: false, maxWorkers: 2 }), /收束/);
  assert.throws(() => f.registry.configure({ enabled: true, maxWorkers: 1 }), /收束/);
  await f.registry.retire('worker-2'); f.registry.configure({ enabled: false, maxWorkers: 1 });
  assert.equal(f.registry.getSession('worker-1'), f.primary); assert.equal(f.primary.kills, undefined);
});
test('worker registry recovery keeps historical numbers and native references UNKNOWN without creating replacement CLIs', async () => {
  const f = fixture({ enabled: true }); await f.registry.request({ workspace: 'lane', reason: 'split' });
  const saved = f.registry.snapshot(); saved.slots[1].workerId = 'worker-12'; saved.nextWorkerNumber = 13;
  let starts = 0; const recovered = fixture({ enabled: true, state: saved, factory: async () => { starts++; return session('bad'); } });
  assert.equal(recovered.registry.snapshot().nextWorkerNumber, 13);
  const old = recovered.registry.snapshot().slots.find(s => s.workerId === 'worker-12');
  assert.equal(old.lifecycle, 'unknown'); assert.equal(old.nativeObserved, false); assert.equal(old.nativeSession.id, 'native-worker-2');
  await assert.rejects(recovered.registry.request({ workspace: 'new-lane', reason: 'split' }), /待核对/); assert.equal(starts, 0);
});

test('native manager registers extra seats on isolated paths, keeps W1 on flag changes and closes every registered terminal', { timeout: 60000 }, async () => {
  const fs = require('node:fs'), path = require('node:path');
  const { TerminalManager } = require('../src/terminal-manager'), { FAKE } = require('./helpers');
  const root = require('../scripts/test-sandbox').fixturePath('fixtures'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'registry-manager-')), workspace = path.join(dir, 'primary'), second = path.join(dir, 'second'); fs.mkdirSync(workspace); fs.mkdirSync(second);
  const script = path.join(dir, 'script.json'); fs.writeFileSync(script, JSON.stringify({ lead: [], worker: [] }));
  const original = { ...process.env }; Object.assign(process.env, { FAKE_SCRIPT: script, FAKE_LOG: path.join(dir, 'fake.jsonl'), FAKE_TRANSCRIPT_DIR: dir, CODEX_HOME: path.join(dir, 'codex-home') });
  const manager = new TerminalManager({ runsDir: path.join(dir, 'runs'), sessionsDir: path.join(dir, 'sessions'), resourceSampler: () => ({ availableMemory: 8 * 1024 ** 3 }), overrides: Object.fromEntries(['claude', 'codex'].map(e => [e, { file: process.execPath, prefix: [FAKE, '--fake-engine', e] }])) });
  const cfg = { workspace, lead: { engine: 'codex' }, worker: { engine: 'claude' } };
  try {
    await manager.startTerminals(cfg); const w1 = manager.sessions.worker, lead = manager.sessions.lead;
    await assert.rejects(manager.requestWorker({ workspace: second, reason: 'independent read' }), /关闭/);
    await manager.startTerminals({ ...cfg, multiWorkerEnabled: true, maxWorkers: 2 });
    assert.equal(manager.sessions.worker, w1); assert.equal(manager.sessions.lead, lead);
    const nested = path.join(workspace, 'nested'); fs.mkdirSync(nested);
    await assert.rejects(manager.requestWorker({ workspace: nested, reason: 'overlap' }), /目录/);
    await assert.rejects(manager.requestWorker({ workspace: second, reason: 'split', model: 'different' }), /模板/);
    const slot = await manager.requestWorker({ workspace: second, reason: 'independent native read' });
    assert.equal(slot.workerId, 'worker-2'); assert.notEqual(manager.sessions['worker-2'], w1); assert.equal(w1.launch.cwd, workspace);
    assert.equal(manager.info().workerSlots.slots.length, 2);
    const persisted = JSON.parse(fs.readFileSync(path.join(manager.sessionDir, 'worker-registry.json'), 'utf8')); assert.equal(persisted.slots.length, 2);
    const extra = manager.sessions['worker-2']; await manager.workerRegistry.retire('worker-2');
    assert.equal(extra.state, 'exited'); assert.equal(manager.sessions['worker-2'], undefined); assert.equal(manager.sessions.worker, w1);
    // the run's stop reaches a seat being started (a dialog would otherwise hold its start); the registry stays usable
    const run = new AbortController(); run.abort();
    manager.conductor = { ac: run, st: {}, saveState() {}, assertPersistence() {}, workerRegistryChanged() {}, recordStorageFailure() {} };
    await assert.rejects(manager.requestWorker({ workspace: second, reason: 'started after the stop' }), e => e.cancelled === true);
    manager.conductor = null;
    assert.equal(manager.workerRegistry.snapshot().slots.find(s => s.workerId === 'worker-3').lifecycle, 'failed');
    assert.equal((await manager.requestWorker({ workspace: second, reason: 'the next run' })).workerId, 'worker-4');
    await manager.workerRegistry.retire('worker-4');
    await manager.shutdown(); assert.equal(w1.state, 'exited'); assert.equal(lead.state, 'exited');
  } finally {
    await manager.shutdown(); for (const k of Object.keys(process.env)) if (!(k in original)) delete process.env[k]; Object.assign(process.env, original);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
