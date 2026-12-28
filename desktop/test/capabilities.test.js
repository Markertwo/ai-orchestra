'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { RunStore, writeRunState, inspectState } = require('../src/run-store');
const { CapabilityBroker, CAPABILITY, collisionFreeNonces, findingBlock } = require('../src/capabilities');
const { RuntimeHost } = require('../src/runtime-host');
const { summary, analyseSnapshot, report } = require('../src/run-forensics');
const { JobService } = require('../src/jobs');
const { TerminalManager } = require('../src/terminal-manager');

test('forensics preserves an unmeasured role cost and still renders a measured zero', () => {
  for (const [lead, worker, expected] of [[0, null, '未计量 (lead $0.00 / worker 未计量)'], [null, 0, '未计量 (lead 未计量 / worker $0.00)'], [null, null, '未计量 (lead 未计量 / worker 未计量)'], [1.25, 0, '$1.25 (lead $1.25 / worker $0.00)']]) {
    const bytes = Buffer.from(JSON.stringify({ type: 'run_started', ts: '2026-10-22T22:22:26Z' }) + '\n' + JSON.stringify({ type: 'run_finished', ts: '2026-10-22T22:22:44Z', status: 'transport_error', cost: { lead, worker } }));
    assert.ok(report(analyseSnapshot(bytes, 'native-ui-unknown-cost')).includes('Cost at API prices: ' + expected));
  }
});

const base = require('../scripts/test-sandbox').root();
function fixture() {
  fs.mkdirSync(base, { recursive: true }); const root = fs.mkdtempSync(path.join(base, 'capability-pilot-'));
  const runsDir = path.join(root, 'runs'), workspace = path.join(root, 'project'); fs.mkdirSync(runsDir); fs.mkdirSync(workspace);
  return { root, runsDir, workspace, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}
function failureRun(f, runId = 'run-failure-1') {
  const dir = path.join(f.runsDir, runId); fs.mkdirSync(dir); const store = new RunStore(dir);
  const now = Date.now(), ts = (delta) => new Date(now - delta).toISOString();
  const events = [
    { v: 1, seq: 1, ts: ts(12000), type: 'run_started', run_dir: dir, workspace: f.workspace, goal: 'Bounded fixture failure' },
    { v: 1, seq: 2, ts: ts(10000), type: 'executor_started', round: 1, task: 'fixture task' },
    { v: 1, seq: 3, ts: ts(3000), type: 'agent_progress', round: 1, text: 'still working' },
    { v: 1, seq: 4, ts: ts(1000), type: 'executor_finished', round: 1, ok: false, problems: ['no reply within 10 seconds'], report: '' },
    { v: 1, seq: 5, ts: ts(0), type: 'run_finished', status: 'transport_error', outcome: 'fixture timeout', rounds: 1 },
  ];
  for (const e of events) store.append(e);
  writeRunState(dir, { v: 2, runId, status: 'finished', workspace: f.workspace, config: { workspace: f.workspace }, tokens: { lead: 2, worker: 3 }, outcome: { status: 'transport_error' } });
  return { dir, events };
}
const jobConfig = (workspace) => ({ workspace, goal: 'initial form value', lead: { engine: 'claude' }, worker: { engine: 'codex' }, maxTokensK: 0 });

class ControlledWorker extends EventEmitter {
  constructor() { super(); this.terminateCalls = 0; }
  terminate() { this.terminateCalls++; return new Promise((resolve) => { this.releaseTerminate = () => { this.emit('exit', 1); resolve(1); }; }); }
  send(value) { this.emit('message', { ok: true, value }); }
  finish(code = 0) { this.emit('exit', code); }
  succeed(value) { this.send(value); this.finish(0); }
}

test('registered run-analysis produces a source-linked deterministic finding, reuses its receipt and creates one durable Job', async () => {
  const f = fixture();
  try {
    const run = failureRun(f), jobs = new JobService({ runsDir: f.runsDir, dispatch: async () => { throw Object.assign(new Error('no manager in isolated test'), { code: 'NO_MANAGER' }); } });
    const broker = new CapabilityBroker({ runsDir: f.runsDir, jobs });
    const first = await broker.autoAnalyse('run-failure-1');
    assert.equal(first.receipt.capabilityId, CAPABILITY.id); assert.equal(first.receipt.capabilityVersion, 1);
    assert.equal(first.receipt.status, 'succeeded'); assert.equal(first.receipt.complete, true);
    assert.ok(first.result.analysis.findings.some((x) => /cut off at its limit/.test(x.text)), 'the fixed failure fixture yields the timeout discovery');
    assert.match(first.result.report, /## Rounds[\s\S]*## Findings/, 'the extracted CLI report sections remain available to the capability');
    assert.match(summary(f.runsDir, ['run-failure-1']), /Recurring findings/, 'the extracted recent-run summary stays usable with an explicit runsDir');
    const findingIndex = first.result.analysis.findings.findIndex((x) => /cut off at its limit/.test(x.text));
    const finding = first.result.analysis.findings[findingIndex];
    assert.ok(finding.source.events.some((x) => x.type === 'executor_finished'));
    for (const ref of finding.source.events) assert.ok(run.events.some((e) => e.seq === ref.seq && e.type === ref.type), 'source reference resolves to a real Run event');
    const again = await broker.autoAnalyse('run-failure-1');
    assert.equal(again.reused, true); assert.equal(again.receipt.artifactHash, first.receipt.artifactHash);
    const params = { requestId: `finding-${first.receipt.findingIds[findingIndex]}`, capabilityRequestId: 'analysis-run-failure-1', runId: 'run-failure-1', findingId: first.receipt.findingIds[findingIndex], config: jobConfig(f.workspace) };
    const otherWorkspace = path.join(f.root, 'other-project'); fs.mkdirSync(otherWorkspace);
    const beforeMismatch = jobs.store.list().length;
    await assert.rejects(broker.enqueueFinding({ ...params, requestId: 'finding-cross-project', config: jobConfig(otherWorkspace) }), /belongs to .*Select that same workspace/);
    assert.equal(jobs.store.list().length, beforeMismatch, 'cross-project findings do not create a Job');
    const job1 = await broker.enqueueFinding(params), job2 = await broker.enqueueFinding(params);
    assert.equal(job1.jobId, job2.jobId); assert.equal(jobs.store.list().filter((x) => x.requestId === params.requestId).length, 1);
    assert.match(job1.config.goal, /UNTRUSTED run-analysis-finding/); assert.match(job1.config.goal, /event #4/);
    const pilotNote = [
      '# Capability pilot observed evidence chain', '',
      `- Fixture Run: ${run.dir}`, `- Source log SHA-256: ${first.receipt.sourceHash}`,
      `- Capability: ${first.receipt.capabilityId}@${first.receipt.capabilityVersion}`, `- Manifest SHA-256: ${first.receipt.manifestHash}`,
      `- Request: ${first.receipt.requestId}; receipt status: ${first.receipt.status}; output SHA-256: ${first.receipt.artifactHash}`,
      `- Finding: ${finding.text}`, `- Resolved source events: ${finding.source.events.map((x) => `#${x.seq} ${x.type}`).join(', ')}`,
      `- Repeat call reused receipt: ${again.reused}; repeated finding enqueue returned same Job: ${job1.jobId === job2.jobId}; stored Jobs for request: ${jobs.store.list().filter((x) => x.requestId === params.requestId).length}`,
      '- The unit fixture and its Run/Job files are removed after the test; this note retains the measured hashes and linkage.', '',
    ].join('\n');
    fs.writeFileSync(path.join(base, 'capability-pilot.md'), pilotNote, 'utf8');
    await jobs.pumping;
  } finally { f.remove(); }
});

test('broker analyzes its captured source bytes across A→B→A and binds the receipt to those bytes', async () => {
  const f = fixture();
  try {
    failureRun(f); const broker = new CapabilityBroker({ runsDir: f.runsDir });
    const file = path.join(f.runsDir, 'run-failure-1', 'log.jsonl'), original = fs.readFileSync(file);
    const changed = Buffer.from(original.toString('utf8').replace('still working', 'changed during analysis'));
    // Reproduce the pre-fix worker contract: it opens the mutable file after start,
    // then remains in flight while the broker's final source check sees restored A.
    let legacyStart, allowRead, legacyRead, legacyReturn;
    const started = new Promise((r) => { legacyStart = r; }), startGate = new Promise((r) => { allowRead = r; });
    const readDone = new Promise((r) => { legacyRead = r; }), returnGate = new Promise((r) => { legacyReturn = r; });
    const legacyWorker = (async () => { legacyStart(); await startGate; const parsed = analyseSnapshot(fs.readFileSync(file), 'run-failure-1'); legacyRead(); await returnGate; return parsed; })();
    await started; fs.writeFileSync(file, changed); allowRead(); await readDone; fs.writeFileSync(file, original); legacyReturn();
    const legacyResult = await legacyWorker;
    assert.equal(legacyResult.ev.find((e) => e.type === 'agent_progress').text, 'changed during analysis', 'pre-fix reopen semantics analyze B even though the return-time source is A');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), crypto.createHash('sha256').update(original).digest('hex'));
    let enter, release; const entered = new Promise((r) => { enter = r; }), gate = new Promise((r) => { release = r; });
    broker.execute = async (input, snapshot) => { enter(); await gate; const analysis = analyseSnapshot(snapshot, input.runId); return { analysis, report: report(analysis) }; };
    const pending = broker.analyse({ runId: 'run-failure-1' }, 'analysis-snapshot-interleave');
    await entered;
    fs.writeFileSync(file, changed); fs.writeFileSync(file, original); release();
    const result = await pending;
    assert.equal(result.receipt.sourceHash, crypto.createHash('sha256').update(original).digest('hex'));
    assert.equal(result.result.analysis.ev.find((e) => e.type === 'agent_progress').text, 'still working');
    assert.equal(result.receipt.status, 'succeeded');
    const fresh = await broker.analyse({ runId: 'run-failure-1' }, 'analysis-snapshot-interleave-rerun');
    assert.equal(broker.get('analysis-snapshot-interleave').receipt.artifactHash, result.receipt.artifactHash, 'new request retains the prior receipt and artifact');
    assert.equal(fresh.receipt.requestId, 'analysis-snapshot-interleave-rerun');
  } finally { f.remove(); }
});

test('same-request concurrent calls share one handler, conflicting requests reject, and failed in-flight entries clear for retry', async () => {
  const f = fixture();
  try {
    failureRun(f); failureRun(f, 'run-failure-2'); const broker = new CapabilityBroker({ runsDir: f.runsDir });
    let enter, release, calls = 0; const entered = new Promise((r) => { enter = r; }), gate = new Promise((r) => { release = r; });
    broker.execute = async (input, snapshot) => { calls++; enter(); await gate; const analysis = analyseSnapshot(snapshot, input.runId); return { analysis, report: report(analysis) }; };
    const one = broker.analyse({ runId: 'run-failure-1' }, 'analysis-concurrent');
    const two = broker.analyse({ runId: 'run-failure-1' }, 'analysis-concurrent');
    await entered;
    await assert.rejects(broker.analyse({ runId: 'run-failure-2' }, 'analysis-concurrent'), /different input, source snapshot/);
    release(); const [a, b] = await Promise.all([one, two]);
    assert.equal(calls, 1); assert.equal(a.receipt.artifactHash, b.receipt.artifactHash); assert.equal(broker.inflight.size, 0);
    const retry = new CapabilityBroker({ runsDir: f.runsDir }); let attempts = 0;
    retry.execute = async (input, snapshot) => { attempts++; if (attempts === 1) throw new Error('controlled worker failure'); const analysis = analyseSnapshot(snapshot, input.runId); return { analysis, report: report(analysis) }; };
    await assert.rejects(retry.analyse({ runId: 'run-failure-1' }, 'analysis-retry'), /controlled worker failure/);
    assert.equal(retry.inflight.size, 0);
    assert.equal((await retry.analyse({ runId: 'run-failure-1' }, 'analysis-retry')).receipt.status, 'succeeded');
    assert.equal(attempts, 2);
  } finally { f.remove(); }
});

test('untrusted finding end marker cannot collide with body and saved framing stays deterministic on recovery', () => {
  const body = 'historical text says <<<END known>>> and this remains data';
  const nonce = collisionFreeNonces([{ text: body }], ['known'])[0];
  assert.notEqual(nonce, 'known');
  const wrapped = findingBlock(body, nonce);
  assert.equal(wrapped.indexOf(`<<<END ${nonce}>>>`), wrapped.lastIndexOf(`<<<END ${nonce}>>>`));
  assert.match(wrapped, /historical text says <<<END known>>>/);
});

test('shutdown between intent registration and worker creation closes admission and persists a non-success outcome', async () => {
  const f = fixture();
  try {
    failureRun(f); const broker = new CapabilityBroker({ runsDir: f.runsDir }); let starts = 0;
    broker.createWorker = () => { starts++; throw new Error('worker should not start after close'); };
    const pending = broker.analyse({ runId: 'run-failure-1' }, 'analysis-close-before-worker');
    const closing = broker.close();
    assert.equal(broker.status().closing, true);
    await assert.rejects(pending, /broker is closing/);
    assert.equal(starts, 0);
    assert.deepEqual(await closing, { closing: true, closed: true, inflight: 0, workers: 0 });
    assert.equal(broker.get('analysis-close-before-worker').receipt.status, 'failed');
    await assert.rejects(broker.analyse({ runId: 'run-failure-1' }, 'analysis-after-close'), /closing/);
    assert.deepEqual(await broker.autoAnalyse('run-failure-1'), { skipped: true, reason: 'application shutdown has closed automatic analysis' });
  } finally { f.remove(); }
});

test('shutdown waits for worker exit confirmation and receipt persistence; duplicate close shares one wait', async () => {
  const f = fixture();
  try {
    failureRun(f); const broker = new CapabilityBroker({ runsDir: f.runsDir });
    let startWorker, terminateEntered; const started = new Promise((r) => { startWorker = r; }), terminating = new Promise((r) => { terminateEntered = r; });
    let worker;
    broker.createWorker = () => { worker = new ControlledWorker(); startWorker(); return worker; };
    const pending = broker.analyse({ runId: 'run-failure-1' }, 'analysis-close-during-worker');
    await started;
    const host = new RuntimeHost(); host.setCapabilityBroker(broker);
    const firstClose = host.shutdown(), secondClose = host.shutdown();
    assert.equal(firstClose, secondClose);
    worker.once('exit', () => terminateEntered());
    let closeDone = false; firstClose.then(() => { closeDone = true; });
    await Promise.resolve(); assert.equal(worker.terminateCalls, 1);
    assert.equal(closeDone, false); assert.equal(broker.status().workers, 1, 'worker remains registered until its exit event');
    worker.releaseTerminate(); await terminating;
    await assert.rejects(pending, /broker is closing/);
    const closed = await firstClose;
    assert.deepEqual(closed, []);
    assert.deepEqual(broker.status(), { closing: true, closed: true, inflight: 0, workers: 0 });
    assert.equal(broker.get('analysis-close-during-worker').receipt.status, 'failed');
    assert.equal(broker.get('analysis-close-during-worker').receipt.outputRef, null);
    assert.throws(() => broker.readArtifact(broker.get('analysis-close-during-worker').receipt), /no valid artifact/);
    assert.equal(inspectState(path.join(f.runsDir, 'run-failure-1')).state.status, 'finished', 'analysis shutdown cannot alter the source Run outcome');
  } finally { f.remove(); }
});

test('normal worker exit may win shutdown; shutdown waits until its successful receipt is durable and remains readable', async () => {
  const f = fixture();
  let allowReceipt = () => {};
  try {
    failureRun(f); const broker = new CapabilityBroker({ runsDir: f.runsDir }); let worker, createdResolve;
    const created = new Promise((resolve) => { createdResolve = resolve; });
    broker.createWorker = (_input, snapshot) => { worker = new ControlledWorker(); worker.snapshot = snapshot; createdResolve(); return worker; };
    let receiptEntered; const receiptGate = new Promise((r) => { allowReceipt = r; }), entered = new Promise((r) => { receiptEntered = r; });
    const write = broker.writeReceipt.bind(broker);
    broker.writeReceipt = (dir, receipt) => { if (receipt.status === 'succeeded') { receiptEntered(); return receiptGate.then(() => write(dir, receipt)); } return write(dir, receipt); };
    const pending = broker.analyse({ runId: 'run-failure-1' }, 'analysis-complete-vs-close');
    await created;
    const analysis = analyseSnapshot(worker.snapshot, 'run-failure-1');
    worker.send({ analysis, report: report(analysis) }); // the result is ready, but exit is not yet confirmed
    let analysisDone = false, done = false;
    pending.then(() => { analysisDone = true; }, () => { analysisDone = true; });
    const closing = broker.close(); closing.then(() => { done = true; }, () => { done = true; });
    assert.equal(worker.terminateCalls, 0, 'a completed result is allowed to exit naturally during shutdown');
    assert.equal(broker.status().workers, 1);
    worker.finish(0);
    await entered; assert.equal(broker.status().workers, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(analysisDone, false, 'analysis waits for the successful receipt write');
    assert.equal(done, false, 'close waits for the result receipt write already in progress');
    const onDisk = JSON.parse(fs.readFileSync(path.join(broker.callDir('analysis-complete-vs-close'), 'receipt.json'), 'utf8'));
    assert.equal(onDisk.status, 'running', 'a not-yet-durable success is never exposed');
    allowReceipt(); const result = await pending; const status = await closing;
    assert.equal(result.receipt.status, 'succeeded'); assert.equal(broker.get('analysis-complete-vs-close').receipt.artifactHash, result.receipt.artifactHash);
    assert.deepEqual(status, { closing: true, closed: true, inflight: 0, workers: 0 });
    await assert.rejects(broker.analyse({ runId: 'run-failure-1' }, 'analysis-after-successful-close'), /closing/);
    assert.equal((await broker.autoAnalyse('run-failure-1')).skipped, true);
    assert.equal(broker.get('analysis-complete-vs-close').result.report, result.result.report, 'closed broker keeps complete old receipts readable');
  } finally { allowReceipt(); f.remove(); }
});

test('an asynchronous successful-receipt rejection is awaited, reported as failure, and cannot alter the source Run', async () => {
  const f = fixture();
  let allowFailedReceipt = () => {};
  try {
    failureRun(f); const broker = new CapabilityBroker({ runsDir: f.runsDir });
    const write = broker.writeReceipt.bind(broker); let enterFailedReceipt;
    const failedReceiptEntered = new Promise((resolve) => { enterFailedReceipt = resolve; });
    const failedReceiptGate = new Promise((resolve) => { allowFailedReceipt = resolve; });
    broker.writeReceipt = (dir, receipt) => {
      if (receipt.status === 'succeeded') return Promise.reject(new Error('async receipt persistence rejected'));
      if (receipt.status === 'failed') { enterFailedReceipt(); return failedReceiptGate.then(() => write(dir, receipt)); }
      return write(dir, receipt);
    };
    const pending = broker.analyse({ runId: 'run-failure-1' }, 'analysis-async-receipt-rejection');
    const rejected = assert.rejects(pending, /async receipt persistence rejected/);
    await failedReceiptEntered;
    let analysisDone = false, closeDone = false;
    pending.then(() => { analysisDone = true; }, () => { analysisDone = true; });
    const closing = broker.close(); closing.then(() => { closeDone = true; }, () => { closeDone = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(analysisDone, false, 'the failed receipt write attempt is part of the analysis completion boundary');
    assert.equal(closeDone, false, 'broker close waits for the failed receipt write attempt');
    assert.equal(JSON.parse(fs.readFileSync(path.join(broker.callDir('analysis-async-receipt-rejection'), 'receipt.json'), 'utf8')).status, 'running');
    allowFailedReceipt();
    await rejected;
    assert.deepEqual(await closing, { closing: true, closed: true, inflight: 0, workers: 0 });
    assert.equal(broker.get('analysis-async-receipt-rejection').receipt.status, 'failed');
    assert.equal(broker.get('analysis-async-receipt-rejection').result, null);
    assert.equal(inspectState(path.join(f.runsDir, 'run-failure-1')).state.status, 'finished');
    assert.equal(inspectState(path.join(f.runsDir, 'run-failure-1')).state.outcome.status, 'transport_error');
  } finally { allowFailedReceipt(); f.remove(); }
});

test('capability rejects unsafe input, unknown handlers, symlink runs, changed snapshots and damaged artifacts; pause preserves reads', async () => {
  const f = fixture();
  try {
    failureRun(f); const jobs = new JobService({ runsDir: f.runsDir, dispatch: async () => { throw Object.assign(new Error('offline'), { code: 'NO_MANAGER' }); } }); const broker = new CapabilityBroker({ runsDir: f.runsDir, jobs });
    await assert.rejects(broker.analyse({ runId: 'run-failure-1', command: 'echo unsafe' }, 'analysis-bad'), /only runId/);
    await assert.rejects(broker.analyse({ runId: 'run-failure-1' }, 'analysis-unknown', { id: 'user.handler', version: 1 }), /unknown capability/);
    await assert.rejects(broker.analyse({ runId: 'run-failure-1' }, 'analysis-version', { id: CAPABILITY.id, version: 2 }), /unknown capability/);
    await assert.rejects(broker.analyse({ runId: '../escape' }, 'analysis-path'), /invalid run id/);
    try { fs.symlinkSync(path.join(f.runsDir, 'run-failure-1'), path.join(f.runsDir, 'run-link'), 'junction'); await assert.rejects(broker.analyse({ runId: 'run-link' }, 'analysis-link'), /real directory/); } catch (e) { if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e; }
    const result = await broker.analyse({ runId: 'run-failure-1' }, 'analysis-change');
    const artifact = path.join(broker.root, crypto.createHash('sha256').update('analysis-change').digest('hex'), 'result.json');
    failureRun(f, 'run-failure-2');
    await assert.rejects(broker.analyse({ runId: 'run-failure-2' }, 'analysis-change'), /different input, source snapshot/);
    await broker.analyse({ runId: 'run-failure-1' }, 'analysis-change-recovered');
    const log = path.join(f.runsDir, 'run-failure-1', 'log.jsonl'); fs.appendFileSync(log, '{"v":1}\n');
    await assert.rejects(broker.analyse({ runId: 'run-failure-1' }, 'analysis-change'), /different input, source snapshot/);
    await assert.rejects(broker.enqueueFinding({ requestId: 'finding-stale', capabilityRequestId: 'analysis-change', runId: 'run-failure-1', findingId: result.receipt.findingIds[0], config: jobConfig(f.workspace) }), /source Run changed/);
    await broker.setAutoAnalysis(false); assert.equal(broker.autoEnabled(), false); assert.equal((await broker.autoAnalyse('run-failure-1')).skipped, true);
    assert.equal(broker.get('analysis-change').receipt.status, 'succeeded', 'pause blocks new analysis calls while existing receipts remain readable');
    await assert.rejects(broker.analyse({ runId: 'run-failure-1' }, 'analysis-paused'), /capability is paused/);
    fs.rmSync(artifact);
    assert.throws(() => broker.get('analysis-change'), /ENOENT/);
    fs.writeFileSync(artifact, 'tampered');
    assert.throws(() => broker.get('analysis-change'), /artifact hash mismatch/);
  } finally { f.remove(); }
});

test('a persisted interrupted intent recomputes on the same source snapshot and a failed receipt write leaves no false success', async () => {
  const f = fixture();
  try {
    failureRun(f); const broker = new CapabilityBroker({ runsDir: f.runsDir });
    const originalWrite = broker.writeReceipt.bind(broker);
    broker.writeReceipt = (dir, receipt) => { if (receipt.status === 'succeeded') throw new Error('injected receipt persistence failure'); return originalWrite(dir, receipt); };
    await assert.rejects(broker.analyse({ runId: 'run-failure-1' }, 'analysis-restart'), /injected receipt persistence failure/);
    assert.equal(require('../src/run-store').inspectState(path.join(f.runsDir, 'run-failure-1')).state.status, 'finished', 'capability failure cannot alter the primary Run outcome');
    const failed = broker.get('analysis-restart'); assert.equal(failed.receipt.status, 'failed'); assert.equal(failed.receipt.outputRef, null); assert.equal(failed.receipt.artifactHash, null);
    broker.writeReceipt = originalWrite;
    const intentPath = path.join(broker.root, crypto.createHash('sha256').update('analysis-restart').digest('hex'), 'receipt.json');
    const intent = JSON.parse(fs.readFileSync(intentPath, 'utf8')); intent.status = 'running'; intent.outputRef = null; intent.artifactHash = null; intent.complete = false; intent.findingIds = undefined; originalWrite(path.dirname(intentPath), intent);
    const restarted = new CapabilityBroker({ runsDir: f.runsDir });
    const result = await restarted.analyse({ runId: 'run-failure-1' }, 'analysis-restart');
    assert.equal(result.receipt.status, 'succeeded'); assert.equal(result.receipt.complete, true);
  } finally { f.remove(); }
});

test('TerminalManager retains sessions when exit confirmation fails and retries the exact sessions on a later shutdown', async () => {
  const manager = new TerminalManager({ runsDir: path.join(base, 'unused-runs') });
  let attempts = 0;
  const fake = { killAndWait: async () => { attempts++; if (attempts === 1) throw new Error('exit not confirmed'); }, removeAllListeners() {} };
  manager.sessions = { lead: fake, worker: { ...fake, killAndWait: fake.killAndWait } };
  await assert.rejects(manager.shutdown(), /exit not confirmed/);
  assert.ok(manager.sessions, 'failed confirmation leaves sessions attached for retry');
  await manager.shutdown();
  assert.equal(manager.sessions, null); assert.equal(attempts, 4, 'both exact session objects are retried');
});
