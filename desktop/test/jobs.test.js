'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { JobService } = require('../src/jobs');
const { RunStore, writeRunState } = require('../src/run-store');
const { Conductor } = require('../src/conductor');
const { RuntimeHost } = require('../src/runtime-host');
const { TerminalManager } = require('../src/terminal-manager');
const { Claims } = require('../src/claims');

const workspaceRoot = path.resolve(__dirname, '..', '..');
function fixture() {
  const base = require('../scripts/test-sandbox').root(); fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'jobs-unit-'));
  const runsDir = path.join(root, 'runs'), ws = path.join(root, 'workspace'); fs.mkdirSync(runsDir); fs.mkdirSync(ws);
  return { root, runsDir, ws, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const config = (ws, goal = 'write a note') => ({ workspace: ws, goal, lead: { engine: 'claude' }, worker: { engine: 'codex' }, maxTokensK: 2 });
function finishRun(runsDir, job, runId, status = 'done', outcome = 'accepted', tokens = { lead: 7, worker: 4 }) {
  const runDir = path.join(runsDir, runId); fs.mkdirSync(runDir, { recursive: true });
  const store = new RunStore(runDir), association = { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey };
  store.append({ v: 1, seq: 1, ts: new Date().toISOString(), type: 'run_started', job: association, run_dir: runDir });
  store.append({ v: 1, seq: 2, ts: new Date().toISOString(), type: 'run_finished', status, outcome, tokens, job: association, run_dir: runDir });
  writeRunState(runDir, { v: 2, runId, status: 'finished', outcome: { status, text: outcome }, tokens, config: { workspace: job.config.workspace, job: association } });
  return runDir;
}

test('durable intent deduplicates request ids, reserves a stable launch key and maps a run before dispatch returns', async () => {
  const f = fixture();
  try {
    let calls = 0, received;
    const service = new JobService({ runsDir: f.runsDir, id: (() => { let n = 0; return () => `id${++n}`; })(), dispatch: async (job, mapRun) => {
      calls++; received = job;
      assert.equal(job.status, 'dispatching');
      await mapRun({ runId: 'run-a' });
      return { ok: true, runId: 'run-a' };
    } });
    const saved = service.enqueue(config(f.ws), 'request-1');
    await service.pumping;
    assert.equal(saved.status, 'queued', 'enqueue acknowledges only the persisted queued intent');
    assert.equal(calls, 1);
    assert.equal(service.get(saved.jobId).status, 'running');
    assert.equal(received.runId, null, 'dispatch sees a job copy without a premature Run mapping');
    assert.match(service.get(saved.jobId).launchKey, /^id1-1-id2$/);
    assert.equal(service.enqueue(config(f.ws), 'request-1').jobId, saved.jobId);
    assert.throws(() => service.enqueue(config(f.ws, 'different request'), 'request-1'), /different content/);
    assert.equal(calls, 1);
  } finally { f.remove(); }
});

test('dispatch persistence failure and claim conflict do not invoke the manager or spin the queue', async () => {
  const f = fixture();
  try {
    let calls = 0;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => { calls++; throw Object.assign(new Error('no active manager'), { code: 'NO_MANAGER' }); } });
    const original = service.store.save.bind(service.store);
    service.store.save = (job) => { if (job.status === 'dispatching') throw new Error('injected write failure'); return original(job); };
    const saved = service.enqueue(config(f.ws), 'request-2');
    await service.pumping;
    assert.equal(calls, 0, 'a failed durable dispatch intent never reaches the manager');
    assert.equal(service.store.load(saved.jobId).status, 'queued');
    service.store.save = original;
    const orphanIntent = service.get(saved.jobId); orphanIntent.status = 'dispatching'; orphanIntent.attempt = 1; orphanIntent.launchKey = 'fixed-before-mapping'; service.store.save(orphanIntent);
    let recoveredDispatches = 0;
    const recoveredIntent = new JobService({ runsDir: f.runsDir, dispatch: async () => { recoveredDispatches++; } });
    assert.equal(recoveredIntent.get(saved.jobId).status, 'queued', 'a dispatching intent with no run mapping is provably pre-launch and can return to queue');
    assert.equal(recoveredDispatches, 0, 'reconstruction itself never dispatches without a manager trigger');
    service.pump = () => Promise.resolve();
    const conflict = new JobService({ runsDir: path.join(f.root, 'other-runs'), dispatch: async () => { throw Object.assign(new Error('claimed'), { code: 'elsewhere' }); } });
    conflict.enqueue(config(f.ws), 'request-3'); await conflict.pumping;
    assert.equal(conflict.list()[0].status, 'queued');
    assert.equal(conflict.list()[0].attempt, 0, 'a project claim conflict does not consume an attempt');
    assert.match(conflict.list()[0].waitReason, /占用/);
  } finally { f.remove(); }
});

test('restart marks unreceipted dispatch reconciling; durable run_finished converges idempotently', async () => {
  const f = fixture();
  try {
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => {} });
    const job = service.enqueue(config(f.ws), 'request-4'); await service.pumping;
    const current = service.get(job.jobId); current.status = 'running'; current.runId = 'run-finished'; service.store.save(current);
    finishRun(f.runsDir, current, 'run-finished');
    const save = service.store.save.bind(service.store);
    service.store.save = (record) => { if (record.status === 'succeeded') throw new Error('injected Job receipt write failure'); return save(record); };
    await assert.rejects(() => service.receipt('run-finished', { status: 'failed', outcome: 'forged', tokens: { lead: 999 } }), /receipt write failure/);
    assert.equal(service.store.load(job.jobId).status, 'running', 'failed Job receipt leaves the durable queue projection pending');
    service.store.save = save;
    const recovered = new JobService({ runsDir: f.runsDir, dispatch: async () => { assert.fail('recovery must never dispatch a mapped old Run'); } });
    assert.equal(recovered.get(job.jobId).status, 'succeeded', 'startup reconciles the durable Run finish receipt without redispatch');
    const converged = await recovered.reconcile(job.jobId);
    assert.equal(converged.status, 'succeeded');
    assert.equal(converged.tokensUsed, 11);
    await recovered.receipt('run-finished', { status: 'failed', tokens: { lead: 999, worker: 999 } });
    assert.equal(recovered.get(job.jobId).tokensUsed, 11, 'late duplicate receipts are idempotent by run id');
  } finally { f.remove(); }
});

test('checkpoint without finish stays reconciling and does not redispatch; paused queue survives service shutdown', async () => {
  const f = fixture();
  try {
    let calls = 0;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => { calls++; throw Object.assign(new Error('no active manager'), { code: 'NO_MANAGER' }); } });
    const job = service.enqueue(config(f.ws), 'request-5'); await service.pumping;
    const current = service.get(job.jobId); current.status = 'running'; current.runId = 'run-open'; service.store.save(current);
    const runDir = path.join(f.runsDir, 'run-open'); fs.mkdirSync(runDir);
    writeRunState(runDir, { v: 2, runId: 'run-open', status: 'running', tokens: { lead: 0, worker: 0 }, config: { workspace: f.ws } });
    const recovered = new JobService({ runsDir: f.runsDir, dispatch: async () => { calls++; throw Object.assign(new Error('no active manager'), { code: 'NO_MANAGER' }); } });
    const waiting = await recovered.reconcile(job.jobId);
    assert.equal(waiting.status, 'reconciling');
    assert.match(waiting.waitReason, /不能证明旧 CLI 已退出/);
    const queued = recovered.enqueue(config(f.ws, 'second task'), 'request-6'); await recovered.pumping;
    await recovered.pause(queued.jobId); recovered.close();
    const afterRestart = new JobService({ runsDir: f.runsDir, dispatch: async () => { calls++; } });
    assert.equal(afterRestart.get(queued.jobId).status, 'paused');
    const host = new RuntimeHost(); host.setJobService(afterRestart); await host.shutdown();
    assert.equal(afterRestart.closed, true, 'RuntimeHost closes new queue dispatch while leaving persisted paused work intact');
    assert.equal(afterRestart.get(queued.jobId).status, 'paused');
  } finally { f.remove(); }
});

test('Conductor accepts the queue run identity and writes its job association into state config', () => {
  const f = fixture();
  try {
    const c = new Conductor({ runsDir: f.runsDir, workspace: f.ws, goal: 'test', runId: 'reserved-run', jobContext: { jobId: 'job-a', requestId: 'req-a', attempt: 2, launchKey: 'launch-a' }, sessions: { lead: {}, worker: {} }, roles: { lead: {}, worker: {} } });
    assert.equal(c.runId, 'reserved-run');
    assert.deepEqual(c.st.config.job, { jobId: 'job-a', requestId: 'req-a', attempt: 2, launchKey: 'launch-a' });
    let started;
    c.on('event', (event) => { if (event.type === 'run_started') started = event; });
    c.emitEvent('run_started', { workspace: f.ws });
    assert.deepEqual(started.job, c.st.config.job, 'the durable Run journal carries the same association');
  } finally { f.remove(); }
});

test('JobService connects to the real TerminalManager.startRun mapping boundary before its launch hook', async () => {
  const f = fixture();
  try {
    let service, launched = 0;
    const manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions'), claims: new Claims(), owner: 'job-manager' });
    manager.launch = async (_cfg, options) => {
      launched++;
      const saved = service.get(options.jobContext.jobId);
      assert.equal(saved.runId, options.runId, 'the Job→Run mapping is durable before TerminalManager reaches launch');
      assert.equal(saved.status, 'dispatching');
      manager.launching = null; manager.releaseWorkspace();
      return { ok: true, runId: options.runId };
    };
    service = new JobService({ runsDir: f.runsDir, dispatch: (job, beforeRunMapping) => manager.startRun(job.config, { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey, beforeRunMapping }) });
    const job = service.enqueue(config(f.ws), 'request-terminal-manager'); await service.pumping;
    assert.equal(launched, 1);
    assert.equal(service.get(job.jobId).status, 'running');
  } finally { f.remove(); }
});

test('failed durable Run mapping releases the Claim and prevents TerminalManager launch', async () => {
  const f = fixture();
  try {
    const claims = new Claims(); let launched = 0, service;
    const manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions'), claims, owner: 'mapping-failure' });
    manager.launch = async () => { launched++; return { ok: true }; };
    service = new JobService({ runsDir: f.runsDir, dispatch: (job, beforeRunMapping) => manager.startRun(job.config, { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey, beforeRunMapping }) });
    const save = service.store.save.bind(service.store);
    service.store.save = (record) => { if (record.runId) throw new Error('injected mapping persistence failure'); return save(record); };
    const job = service.enqueue(config(f.ws), 'request-map-fail'); await service.pumping;
    assert.equal(launched, 0, 'no terminal launch follows a failed Job→Run mapping write');
    assert.equal(manager.wsHeld, null, 'the workspace claim is released');
    assert.equal(manager.launching, null);
    assert.equal(service.store.load(job.jobId).runId, null, 'no phantom durable mapping is left behind');
  } finally { f.remove(); }
});

test('future-version and tampered job records fail closed instead of being dispatched', async () => {
  const f = fixture();
  try {
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => assert.fail('invalid records must not dispatch') });
    const job = service.enqueue(config(f.ws), 'request-7'); await service.pumping;
    const file = service.store.file(job.jobId);
    const altered = JSON.parse(fs.readFileSync(file, 'utf8')); altered.config.goal = 'tampered'; fs.writeFileSync(file, JSON.stringify(altered));
    assert.throws(() => service.get(job.jobId), /integrity/);
    fs.writeFileSync(file, JSON.stringify({ v: 99, format: 'orchestra-job-v1', jobId: job.jobId, status: 'queued' }));
    assert.throws(() => service.get(job.jobId), /version|invalid/i);
    fs.writeFileSync(file, '{broken');
    assert.throws(() => service.get(job.jobId), /JSON|position|property/i);
  } finally { f.remove(); }
});

test('quota and authentication failures persist as waits without model polling; cumulative budget blocks unsafe retry', async () => {
  const f = fixture();
  try {
    let dispatches = 0;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => { dispatches++; throw Object.assign(new Error('no manager'), { code: 'NO_MANAGER' }); } });
    const job = service.enqueue(config(f.ws, 'quota test'), 'request-8'); await service.pumping;
    const current = service.get(job.jobId); current.status = 'running'; current.runId = 'quota-run'; current.attempt = 1; current.launchKey = 'quota-key'; service.store.save(current);
    finishRun(f.runsDir, current, 'quota-run', 'quota', 'usage_limit_exceeded', { lead: 2500, worker: 0 });
    const quota = await service.receipt('quota-run', { status: 'done', outcome: 'forged', tokens: { lead: 999999, worker: 999999 } });
    assert.equal(quota.status, 'waiting_quota');
    assert.equal(quota.tokensUsed, 2500);
    assert.match(quota.waitReason, /额度/);
    await assert.rejects(async () => service.retry(job.jobId), (error) => error.code === 'JOB_BUDGET_EXHAUSTED');
    assert.equal(dispatches, 1, 'there is no automatic retry loop');
    const auth = service.enqueue(config(f.ws, 'auth test'), 'request-9'); await service.pumping;
    const second = service.get(auth.jobId); second.status = 'running'; second.runId = 'auth-run'; second.attempt = 1; second.launchKey = 'auth-key'; service.store.save(second);
    finishRun(f.runsDir, second, 'auth-run', 'account_error', 'authentication expired', { lead: 0, worker: 0 });
    assert.equal((await service.receipt('auth-run', { status: 'done' })).status, 'waiting_auth');
  } finally { f.remove(); }
});

test('real Conductor run outcomes settle only through their durable RunStore receipt', async () => {
  const f = fixture();
  try {
    let index = 0, service;
    const outcomes = [
      ['quota', 'waiting_quota', Object.assign(new Error('provider quota'), { quota: true })],
      ['account_error', 'waiting_auth', Object.assign(new Error('provider login'), { account: true })],
      ['storage_error', 'failed', Object.assign(new Error('disk write'), { storage: true })],
      ['budget', 'failed', Object.assign(new Error('token cap'), { budget: true })],
      ['transport_error', 'failed', Object.assign(new Error('quota in diagnostic prose'), { infrastructure: true })],
      ['boundary_violation', 'failed', Object.assign(new Error('write escaped'), { boundary: true })],
      ['sandbox_error', 'failed', Object.assign(new Error('sandbox unavailable'), { sandbox: true })],
      ['error', 'failed', new Error('ordinary run error')],
      ['blocked', 'failed', null],
      ['stopped', 'failed', null],
      ['max_rounds', 'failed', null],
      ['stagnation', 'failed', null],
      ['executor_failures', 'failed', null],
      ['done', 'succeeded', null],
      ['future_status', 'reconciling', null],
    ];
    service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => {
      const runId = `actual-run-${++index}`;
      await mapRun({ runId });
      const sessions = Object.fromEntries(['lead', 'worker'].map((role) => [role, Object.assign(new EventEmitter(), { usage: {}, observed: {}, state: 'ready' })]));
      const conductor = new Conductor({ workspace: f.ws, runsDir: f.runsDir, goal: job.config.goal, sessions,
        roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } }, runId,
        jobContext: { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey } });
      conductor.prepareNew = async () => { conductor.emitEvent('run_started', { workspace: f.ws }); conductor.saveState(); };
      const [status, , error] = outcomes[index - 1];
      conductor.loop = async () => { if (error) throw error; return { status, text: status === 'transport_error' ? 'quota words are not a classification' : status }; };
      await conductor.run();
      return { ok: true, runId };
    } });

    for (const [expectedStatus, jobStatus] of outcomes) {
      const requestId = `actual-terminal-${index + 1}`;
      const job = service.enqueue(config(f.ws, `actual ${requestId}`), requestId);
      await service.pumping;
      const runId = service.get(job.jobId).runId;
      assert.ok(runId, 'Job is durably mapped to the Conductor Run');
      const settled = await service.receipt(runId, { status: 'forged' });
      assert.equal(settled.status, jobStatus, `${expectedStatus} maps from the actual run_finished event`);
      const checked = require('../src/run-store').inspectState(path.join(f.runsDir, runId), { tail: true });
      const finish = checked.tail.findLast((event) => event.type === 'run_finished');
      assert.equal(finish.status, expectedStatus, 'test exercises the actual Conductor final event');
      assert.equal(finish.job.launchKey, service.get(job.jobId).launchKey, 'complete launch association survives Conductor.finish');
      if (!['succeeded', 'failed', 'cancelled', 'reconciling'].includes(settled.status)) assert.equal(settled.result.status, expectedStatus);
      service.pump(); await service.pumping;
    }
  } finally { f.remove(); }
});

test('a durable cancellation remains cancelled for a provider quota or stopped Run receipt', async () => {
  const f = fixture();
  try {
    let service, runId, runStatus;
    service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => {
      runStatus = job.config.goal.includes('stopped') ? 'stopped' : 'quota';
      runId = `cancelled-${runStatus}-run`; await mapRun({ runId });
      const latest = service.get(job.jobId); latest.cancelRequested = true; service.save(latest);
      const sessions = Object.fromEntries(['lead', 'worker'].map((role) => [role, Object.assign(new EventEmitter(), { usage: {}, observed: {}, state: 'ready' })]));
      const conductor = new Conductor({ workspace: f.ws, runsDir: f.runsDir, goal: job.config.goal, sessions, roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } }, runId,
        jobContext: { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey } });
      conductor.prepareNew = async () => { conductor.emitEvent('run_started', { workspace: f.ws }); conductor.saveState(); };
      conductor.loop = async () => { if (runStatus === 'quota') throw Object.assign(new Error('quota'), { quota: true }); return { status: 'stopped', text: 'stopped by user' }; };
      await conductor.run(); return { ok: true, runId };
    } });
    const job = service.enqueue(config(f.ws), 'cancel-preserves-provider-result'); await service.pumping;
    const settled = await service.receipt(runId, { status: 'done', outcome: 'forged' });
    assert.equal(settled.status, 'cancelled');
    assert.equal(settled.result.status, 'quota', 'the original provider result remains visible');
    assert.equal(settled.cancelRequested, true);
    assert.throws(() => service.retry(job.jobId), /not in a retryable|cannot be retried/);
    const stopped = service.enqueue(config(f.ws, 'cancel then stopped'), 'cancel-preserves-stopped-result'); await service.pumping;
    const stoppedReceipt = await service.receipt(runId, {});
    assert.equal(stoppedReceipt.status, 'cancelled');
    assert.equal(stoppedReceipt.result.status, 'stopped');
  } finally { f.remove(); }
});

test('a failed Job receipt write is reconciled from the real Conductor Run without redispatch', async () => {
  const f = fixture();
  try {
    let service, dispatches = 0;
    service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => {
      dispatches++;
      const runId = 'finish-before-receipt-write'; await mapRun({ runId });
      const sessions = Object.fromEntries(['lead', 'worker'].map((role) => [role, Object.assign(new EventEmitter(), { usage: {}, observed: {}, state: 'ready' })]));
      const conductor = new Conductor({ workspace: f.ws, runsDir: f.runsDir, goal: job.config.goal, sessions, roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } }, runId,
        jobContext: { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey } });
      conductor.prepareNew = async () => { conductor.emitEvent('run_started', { workspace: f.ws }); conductor.saveState(); };
      conductor.loop = async () => ({ status: 'done', text: 'finished' });
      await conductor.run(); return { ok: true, runId };
    } });
    const job = service.enqueue(config(f.ws), 'receipt-write-failure'); await service.pumping;
    const runId = service.get(job.jobId).runId;
    const originalSave = service.store.save.bind(service.store);
    service.store.save = (record) => { if (record.billedRunIds.includes(runId)) throw new Error('injected receipt disk failure'); return originalSave(record); };
    await assert.rejects(service.receipt(runId, {}), /receipt disk failure/);
    assert.equal(service.get(job.jobId).status, 'running', 'failed persistence leaves the prior durable attempt mapping intact');
    service.store.save = originalSave;
    const recovered = new JobService({ runsDir: f.runsDir, dispatch: async () => { dispatches++; assert.fail('durable finished Run must not be replayed'); } });
    assert.equal(recovered.get(job.jobId).status, 'succeeded', 'restart reads and settles the original RunStore receipt');
    assert.equal(recovered.get(job.jobId).runId, runId);
    assert.equal(dispatches, 1, 'receipt recovery does not create a second external Run');
  } finally { f.remove(); }
});

test('a missing final RunStore event leaves a real Conductor Job reconciling and blocks the next dispatch', async () => {
  const f = fixture();
  try {
    let service, dispatches = 0, runId;
    service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => {
      dispatches++; runId = 'run-finish-event-write-failed'; await mapRun({ runId });
      const sessions = Object.fromEntries(['lead', 'worker'].map((role) => [role, Object.assign(new (require('node:events').EventEmitter)(), { usage: {}, observed: {}, state: 'ready' })]));
      const conductor = new Conductor({ workspace: f.ws, runsDir: f.runsDir, goal: job.config.goal, sessions, roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } }, runId,
        jobContext: { jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey } });
      conductor.prepareNew = async () => { conductor.emitEvent('run_started', { workspace: f.ws }); conductor.saveState(); };
      conductor.loop = async () => ({ status: 'done', text: 'finished' });
      const append = conductor.store.append.bind(conductor.store);
      conductor.store.append = (event) => { if (event.type === 'run_finished') throw new Error('injected final RunStore append failure'); return append(event); };
      await conductor.run(); return { ok: true, runId };
    } });
    const job = service.enqueue(config(f.ws), 'final-event-write-failure'); await service.pumping;
    const next = service.enqueue(config(f.ws, 'must stay queued'), 'blocked-after-final-write-failure'); await service.pumping;
    const receipt = await service.receipt(runId, {});
    assert.equal(receipt.status, 'reconciling');
    assert.ok(receipt.waitReason, 'missing durable final event has an explicit reconciliation reason');
    assert.equal(service.get(next.jobId).status, 'queued');
    assert.equal(dispatches, 1, 'the unknown final result blocks dispatch rather than being replayed');
  } finally { f.remove(); }
});

test('shutdown with no sessions still waits for a finishing Conductor and shares concurrent calls', async () => {
  const f = fixture();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') });
    manager.running = true;
    manager.conductor = { stopGraceful() {} };
    manager.runCompletion = gate;
    const first = manager.shutdown();
    const second = manager.shutdown();
    assert.equal(first, second);
    assert.equal(manager.sessions, null);
    assert.equal(manager.shuttingDown, true);
    let completed = false; first.then(() => { completed = true; });
    await Promise.resolve();
    assert.equal(completed, false, 'the no-session path still awaits the actual finishing Run');
    release(); await first;
    assert.equal(manager.shuttingDown, false);
    assert.equal(manager.runCompletion, null);
  } finally { f.remove(); }
});

test('a new attempt receives only the remaining token budget and keeps cumulative accounting', async () => {
  const f = fixture();
  try {
    let limit = null;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => {
      limit = job.config.maxTokensK; await mapRun({ runId: job.attempt === 1 ? 'attempt-one' : 'attempt-two' }); return { runId: job.attempt === 1 ? 'attempt-one' : 'attempt-two' };
    } });
    const job = service.enqueue({ ...config(f.ws, 'attempt budget'), maxTokensK: 3 }, 'request-budget'); await service.pumping;
    const first = service.get(job.jobId);
    finishRun(f.runsDir, first, 'attempt-one', 'quota', 'rate_limit', { lead: 1000, worker: 0 });
    await service.receipt('attempt-one', { status: 'done', outcome: 'forged', tokens: { lead: 999999, worker: 0 } });
    assert.equal(service.get(job.jobId).tokensUsed, 1000);
    service.retry(job.jobId); await service.pumping;
    assert.equal(service.get(job.jobId).attempt, 2);
    assert.equal(service.get(job.jobId).tokensUsed, 1000);
    assert.equal(limit, 2, 'the second run receives the remaining 2k cap');
    assert.notEqual(service.get(job.jobId).launchKey, first.launchKey, 'each attempt persists a distinct launch key');
  } finally { f.remove(); }
});

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

test('interleaving A: enqueue during a manual owner run dispatches independently and never targets that owner', async () => {
  const f = fixture();
  try {
    let dispatches = 0, stopped = 0;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun, owner) => {
      dispatches++; assert.equal(owner, undefined, 'preferredOwner is not part of queue dispatch');
      await mapRun({ runId: 'queue-owned-run' }); return { runId: 'queue-owned-run' };
    }, cancel: () => { stopped++; return false; } });
    const queued = service.enqueue(config(f.ws), 'interleave-a', 'manual-window.session'); await service.pumping;
    assert.equal(dispatches, 1); assert.equal(stopped, 0); assert.equal(service.get(queued.jobId).runId, 'queue-owned-run');
  } finally { f.remove(); }
});

test('interleaving B: cancellation while Run mapping is pending is durable and prevents launch', async () => {
  const f = fixture();
  try {
    const entered = deferred(), release = deferred(); let launches = 0, stopCalls = 0, cancelRequests = 0;
    const service = new JobService({ runsDir: f.runsDir, cancel: (current) => { cancelRequests++; if (current.runId === 'cancel-before-launch') { stopCalls++; return true; } return false; }, dispatch: async (_job, mapRun) => {
      entered.resolve(); await release.promise; await mapRun({ runId: 'cancel-before-launch' }); launches++; return { runId: 'cancel-before-launch' };
    } });
    const job = service.enqueue(config(f.ws), 'interleave-b'); await entered.promise;
    await service.cancel(job.jobId); release.resolve(); await service.pumping;
    assert.equal(launches, 0); assert.equal(cancelRequests, 1); assert.equal(stopCalls, 0, 'no exact Run exists to stop during the mapping window');
    assert.equal(service.get(job.jobId).status, 'cancelled'); assert.equal(service.get(job.jobId).cancelRequested, true);
  } finally { f.remove(); }
});

test('interleaving C: a trusted RunStore receipt arriving before dispatch resolves is not overwritten', async () => {
  const f = fixture();
  try {
    const mapped = deferred(), release = deferred();
    const service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => {
      await mapRun({ runId: 'receipt-early' }); finishRun(f.runsDir, { ...job, runId: 'receipt-early' }, 'receipt-early'); mapped.resolve(); await release.promise; return { runId: 'receipt-early' };
    } });
    const job = service.enqueue(config(f.ws), 'interleave-c'); await mapped.promise;
    await service.receipt('receipt-early', { status: 'failed', tokens: { lead: 100000 } });
    assert.equal(service.get(job.jobId).status, 'succeeded');
    release.resolve(); await service.pumping;
    assert.equal(service.get(job.jobId).status, 'succeeded'); assert.equal(service.get(job.jobId).tokensUsed, 11);
  } finally { f.remove(); }
});

test('interleaving D: a run-exit wake during pump finalization schedules the next queued Job once', async () => {
  const f = fixture();
  try {
    const firstRunning = deferred(), release = deferred(); let calls = 0;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => {
      calls++;
      if (calls === 1) {
        await mapRun({ runId: 'first-exit' }); finishRun(f.runsDir, { ...job, runId: 'first-exit' }, 'first-exit'); firstRunning.resolve();
        await release.promise; return { runId: 'first-exit' };
      }
      await mapRun({ runId: 'second-exit' }); return { runId: 'second-exit' };
    } });
    const first = service.enqueue(config(f.ws, 'first'), 'interleave-d-1'); await firstRunning.promise;
    const second = service.enqueue(config(f.ws, 'second'), 'interleave-d-2');
    await service.receipt('first-exit', { status: 'done' });
    service.pump(); // models a run-exit arriving while the original pump still owns the lock
    release.resolve(); await service.pumping;
    for (let i = 0; i < 20 && calls < 2; i++) await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls, 2); assert.equal(service.get(first.jobId).status, 'succeeded');
    assert.equal(service.get(second.jobId).status, 'running');
  } finally { f.remove(); }
});

test('interleaving E: cancelling a recovered Job without a live mapping never stops an unrelated owner', async () => {
  const f = fixture();
  try {
    let stopped = 0;
    const first = new JobService({ runsDir: f.runsDir, dispatch: async () => {} });
    const job = first.enqueue(config(f.ws), 'interleave-e'); await first.pumping;
    const saved = first.get(job.jobId); saved.status = 'running'; saved.attempt = 1; saved.launchKey = 'old-attempt'; saved.runId = 'old-run'; first.store.save(saved);
    const recovered = new JobService({ runsDir: f.runsDir, dispatch: async () => assert.fail('recovery cannot dispatch'), cancel: (_j) => { stopped++; return false; } });
    const cancelled = await recovered.cancel(job.jobId);
    assert.equal(stopped, 1); assert.equal(cancelled.status, 'reconciling'); assert.equal(cancelled.cancelRequested, true);
    assert.match(cancelled.waitReason, /没有可核对的精确/);
  } finally { f.remove(); }
});

test('receipts cannot be forged from callback payloads; only a matching final RunStore event settles the Job', async () => {
  const f = fixture();
  try {
    const service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => { await mapRun({ runId: 'forged-receipt' }); return { runId: 'forged-receipt' }; } });
    const job = service.enqueue(config(f.ws), 'strict-receipt'); await service.pumping;
    const latest = service.get(job.jobId);
    const result = await service.receipt('forged-receipt', { status: 'done', tokens: { lead: 999 } });
    assert.equal(result.status, 'reconciling'); assert.equal(result.tokensUsed, 0);
    finishRun(f.runsDir, latest, 'forged-receipt', 'failed', 'real failure', { lead: 3, worker: 2 });
    const settled = await service.receipt('forged-receipt', { status: 'done', tokens: { lead: 999 } });
    assert.equal(settled.status, 'failed'); assert.equal(settled.tokensUsed, 5);
  } finally { f.remove(); }
});

test('invalid final token accounting keeps a trusted Run in reconciliation without billing it', async () => {
  const f = fixture();
  try {
    const service = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => { await mapRun({ runId: 'invalid-token-receipt' }); return { runId: 'invalid-token-receipt' }; } });
    const job = service.enqueue(config(f.ws), 'invalid-token-accounting'); await service.pumping;
    const current = service.get(job.jobId);
    finishRun(f.runsDir, current, 'invalid-token-receipt', 'failed', 'real failure', { lead: -1, worker: 2 });
    const settled = await service.receipt('invalid-token-receipt', {});
    assert.equal(settled.status, 'reconciling');
    assert.equal(settled.tokensUsed, 0);
    assert.deepEqual(settled.billedRunIds, []);
    assert.match(settled.waitReason, /token/);
  } finally { f.remove(); }
});

test('queue configuration rejects non-finite, negative, or out-of-range persisted budget fields', () => {
  const f = fixture();
  try {
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => {} });
    assert.throws(() => service.enqueue({ ...config(f.ws), maxTokensK: -1 }, 'bad-budget-1'), /maxTokensK/);
    assert.throws(() => service.enqueue({ ...config(f.ws), maxRounds: Number.NaN }, 'bad-budget-2'), /maxRounds/);
    assert.throws(() => service.enqueue({ ...config(f.ws), maxTokensK: Infinity }, 'bad-budget-3'), /maxTokensK/);
  } finally { f.remove(); }
});

test('attempt cap is finite, but legacy attempt counts stay readable and non-retryable', async () => {
  const f = fixture();
  try {
    let dispatches = 0;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => { dispatches++; throw Object.assign(new Error('no manager'), { code: 'NO_MANAGER' }); } });
    const job = service.enqueue(config(f.ws), 'attempt-cap'); await service.pumping;
    const legacy = service.get(job.jobId); legacy.status = 'waiting_auth'; legacy.attempt = 4; service.store.save(legacy);
    assert.equal(service.get(job.jobId).attempt, 4, 'previously persisted v1 attempt counters remain readable');
    assert.throws(() => service.retry(job.jobId), (e) => e.code === 'JOB_ATTEMPTS_EXHAUSTED');
    assert.equal(dispatches, 1);
  } finally { f.remove(); }
});

test('closing the queue before a scheduled pump prevents any new external dispatch', async () => {
  const f = fixture();
  try {
    let dispatches = 0;
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => { dispatches++; } });
    const job = service.enqueue(config(f.ws), 'closed-before-pump');
    service.close(); await service.pumping;
    assert.equal(dispatches, 0); assert.equal(service.get(job.jobId).status, 'queued');
  } finally { f.remove(); }
});

test('a job that has ended can be taken off the list; one still going cannot, and the record stays for its request id', async () => {
  const f = fixture();
  try {
    const service = new JobService({ runsDir: f.runsDir, dispatch: async () => ({ ok: true, runId: 'run-a' }) });
    const job = service.enqueue(config(f.ws), 'request-dismiss');
    service.pause(job.jobId);
    assert.throws(() => service.dismiss(job.jobId), /only a finished/);
    await service.cancel(job.jobId);
    service.dismiss(job.jobId);
    assert.equal(service.list().some((j) => j.jobId === job.jobId), false);
    assert.equal(service.get(job.jobId).status, 'cancelled');
    assert.equal(service.enqueue(config(f.ws), 'request-dismiss').jobId, job.jobId, 'the same request is still the same job');
  } finally { f.remove(); }
});
