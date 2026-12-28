'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { beginWorkerTurn, endWorkerTurn, stopWorker, rejectCancelledReply } = require('../src/worker-control');
const { collectWorkerCancellations } = require('../src/worker-cancellation');
const { unresolvedRequiredWorkers } = require('../src/worker-collection');
const { observeStartup, preserveStartupFailure } = require('../src/worker-startup');
const { EvidenceArchive } = require('../src/evidence-archive');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'worker-control-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const events = [];
  const c = { runId: 'run', model: { epoch: 2 }, ac: new AbortController(), st: {}, events,
    evidence: new EvidenceArchive(root), workerRegistry: { enabled: true, retire: async () => true },
    personMessage: () => 'person-stop-1', saveState: () => {}, assertPersistence: () => {},
    emitEvent: (type, data) => events.push({ type, ...data }), recordStorageFailure: error => { throw error; } };
  c.archiveEvidence = (text, meta) => c.evidence.archive(text, meta);
  const sessions = ['worker-1', 'worker-2'].map((workerId, index) => {
    const session = new EventEmitter();
    session.agentRef = () => ({ id: 'native-' + workerId });
    session.pending = { marker: 'marker-' + index };
    const assignment = { workerId, assignmentId: 'assignment-' + index };
    const attempt = { attemptId: 'attempt-' + index, marker: session.pending.marker };
    return { session, assignment, attempt, entry: beginWorkerTurn(c, assignment, attempt, session) };
  });
  const input = index => ({ runId: 'run', epoch: 2, workerId: sessions[index].assignment.workerId,
    assignmentId: sessions[index].assignment.assignmentId, attemptId: sessions[index].attempt.attemptId, requestId: 'request-' + index });
  return { c, sessions, input, root };
}
test('AT41: stop binds one owned attempt and is idempotent; sibling and original W1 identity remain', t => {
  const { c, sessions, input } = fixture(t);
  const original = sessions[0].session.agentRef().id;
  const receipt = stopWorker(c, input(1));
  assert.equal(receipt.preservesRequirements, true);
  assert.equal(receipt.primarySessionRetained, true);
  assert.equal(receipt.targetIsPrimary, false);
  assert.equal(sessions[1].entry.signal.aborted, true);
  assert.equal(sessions[0].entry.signal.aborted, false);
  assert.equal(sessions[0].session.agentRef().id, original);
  assert.equal(stopWorker(c, input(1)), receipt);
  assert.equal(c.events.filter(event => event.type === 'worker_stop_requested').length, 1);
  assert.equal(c.ac.signal.aborted, false);
});
test('AT41: changed Run, epoch, assignment, attempt and native identity cannot interrupt a newer task', t => {
  const { c, sessions, input } = fixture(t);
  for (const changed of [{ runId: 'other' }, { epoch: 1 }, { assignmentId: 'old' }, { attemptId: 'old' }]) {
    assert.throws(() => stopWorker(c, { ...input(1), ...changed }), /变化|当前没有/);
  }
  sessions[1].session.agentRef = () => ({ id: 'changed-native' });
  assert.throws(() => stopWorker(c, input(1)), /原生任务身份/);
  assert.equal(sessions.every(item => !item.entry.signal.aborted), true);
  c.workerRegistry.enabled = false;
  assert.throws(() => stopWorker(c, input(0)), /多 Worker/);
});
test('AT41: late success is archived as unbound; retirement waits for collection and keeps primary', async t => {
  const { c, sessions, input } = fixture(t);
  stopWorker(c, input(1));
  assert.throws(() => rejectCancelledReply(c, sessions[1].entry, { text: 'late untrusted success' }), /不接受为完成/);
  endWorkerTurn(c, sessions[1].entry);
  sessions[1].session.emit('public_event', { kind: 'message', text: 'late public data' });
  const retired = [];
  c.workerRegistry.retire = async workerId => { retired.push(workerId); return true; };
  assert.deepEqual(retired, []);
  await collectWorkerCancellations(c, [sessions[1].assignment]);
  assert.deepEqual(retired, ['worker-2']);
  assert.equal(c.events.find(event => event.type === 'worker_cancel_collected').latePublicEvents, 1);
  assert.equal(c.events.find(event => event.type === 'worker_cancel_collected').primarySessionRetained, true);
  assert.equal(c.events.find(event => event.type === 'worker_cancel_collected').targetIsPrimary, false);
  assert.equal(c.cancelledWorkerTurns.size, 0);
  assert.equal(sessions[0].entry.signal.aborted, false);
});
test('AT25: required failure blocks green; later completed rework resolves it and optional failure does not block', () => {
  const c = { workerRegistry: { enabled: true }, ledger: { required: () => [{ requirementId: 'R-1' }] },
    model: { m: { assignments: [{ assignmentId: 'a1', requirementIds: ['R-1'] },
      { assignmentId: 'optional', requirementIds: ['optional'] }],
    attempts: [{ assignmentId: 'a1', status: 'CANCELLED' }, { assignmentId: 'optional', status: 'FAILED' }] } } };
  assert.equal(unresolvedRequiredWorkers(c).length, 1);
  c.model.m.assignments.push({ assignmentId: 'rework', requirementIds: ['R-1'] });
  c.model.m.attempts.push({ assignmentId: 'rework', status: 'COMPLETED' });
  assert.deepEqual(unresolvedRequiredWorkers(c), []);
});

test('AT41: retirement refusal preserves the collected cancellation and marks reconciliation before reporting', async t => {
  const { c, sessions, input } = fixture(t);
  stopWorker(c, input(1));
  endWorkerTurn(c, sessions[1].entry);
  c.workerRegistry.retire = async () => { throw new Error('owned terminal has not settled'); };
  await collectWorkerCancellations(c, [sessions[1].assignment]);
  assert.equal(c.st.batchNeedsReconciliation, true);
  assert.equal(c.events.find(event => event.type === 'worker_cancel_collected').retired, false);
  assert.equal(c.events.find(event => event.code === 'worker_retirement_failed').workerId, 'worker-2');
});
test('AT25: startup error preserves actual screen, exit and observed fields after the failed session is released', t => {
  const { c, root } = fixture(t);
  const manager = { sessionDir: root, conductor: c };
  const session = new EventEmitter();
  Object.assign(session, { engine: 'claude', buffer: '\u001b[31mactual startup failure\u001b[0m',
    observed: { model: 'observed-model' }, agentRef: () => null });
  const watcher = observeStartup(session);
  session.emit('exit', { exitCode: 17 });
  const error = new Error('terminal exited before ready');
  const result = preserveStartupFailure(manager, 'worker-2', session, error, watcher.observed);
  watcher.close();
  assert.equal(result.exit.exitCode, 17);
  assert.equal(result.observed.model, 'observed-model');
  assert.equal(result.noTaskSubmitted, true);
  const archived = c.evidence.readSource(result.evidence.sourceId);
  assert.match(archived.text, /actual startup failure/);
  assert.equal(archived.text.includes('\\u001b'), false);
  assert.match(manager.workerStartupFailures.get('worker-2').buffer, /actual startup failure/);
});
