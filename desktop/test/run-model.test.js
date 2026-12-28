'use strict';
require('../scripts/test-sandbox').root();
// The run's identities and state machines (run-model.js, PRD §7): AT14 (late callbacks and epochs) and AT51 (old state read in).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RunModel, createModel, migrateModel, stateForOutcome, RUN_NEXT, TERMINAL } = require('../src/run-model');
const { readRunState, writeRunState, inspectState } = require('../src/run-store');

function oneRound() {
  const model = new RunModel(createModel());
  model.start();
  model.ensure('LEAD_DECIDING');
  const batch = model.sealBatch({ roundIndex: 1, baseSnapshot: 'abc', assignments: [{ workerId: 'worker-1', objective: 'make ok.txt', requirementIds: ['R-001'] }] });
  model.ensure('DISPATCHING');
  const attempt = model.planAttempt(batch.assignmentIds[0]);
  const ref = { runId: 'r1', expectedRunId: 'r1', attemptId: attempt.attemptId, epoch: model.epoch };
  return { model, batch, attempt, ref };
}

test('the app names everything: b-/a-/att-/d- ids count up and are never reused', () => {
  const { model, batch, attempt } = oneRound();
  assert.equal(batch.batchId, 'b-001');
  assert.equal(batch.assignmentIds[0], 'a-001');
  assert.equal(attempt.attemptId, 'att-001');
  assert.equal(attempt.workerId, 'worker-1');
  assert.deepEqual([model.nextDecisionId(), model.nextDecisionId()], ['d-001', 'd-002']);
  model.finish({ runId: 'r1', expectedRunId: 'r1', attemptId: 'att-001', epoch: 1 }, 'FAILED', 'no report');
  const retry = model.planAttempt('a-001');
  assert.equal(retry.attemptId, 'att-002');
  assert.equal(retry.parentAttemptId, 'att-001', 'a retry is a new attempt that points at the one before');
});

test('one batch at a time, sealed when made; one assignment per worker; one live attempt per assignment', () => {
  const { model, batch } = oneRound();
  assert.throws(() => model.sealBatch({ roundIndex: 2, assignments: [{ objective: 'x' }] }), (e) => e.code === 'E_ACTIVE_BATCH');
  assert.throws(() => model.planAttempt(batch.assignmentIds[0]), (e) => e.code === 'E_ACTIVE_ATTEMPT');
  model.settleBatch(batch.batchId, 'collected');
  assert.throws(() => model.settleBatch(batch.batchId, 'collected'), (e) => e.code === 'E_STALE_BATCH');
  assert.throws(() => model.sealBatch({ roundIndex: 2, assignments: [{ objective: 'x' }, { objective: 'y' }] }), (e) => e.code === 'E_DUP_WORKER');
  assert.throws(() => model.sealBatch({ roundIndex: 2, assignments: [] }), (e) => e.code === 'E_SCHEMA');
});

test('AT14: a late callback (older epoch, settled attempt, stale revision, other run) never moves the state back', () => {
  const { model, attempt, ref } = oneRound();
  model.setAttempt(attempt, 'STARTING');
  assert.equal(model.finish(ref, 'FAILED', 'confirmed failure').accepted, true);
  // the start acknowledgement arrives after the failure was confirmed: refused, kept as evidence
  const late = model.receipt(ref, { sent: true, detail: 'late ack' });
  assert.deepEqual([late.accepted, late.code], [false, 'E_SETTLED']);
  assert.equal(model.attempt(attempt.attemptId).status, 'FAILED');
  assert.equal(model.attempt(attempt.attemptId).lateResults.length, 1);
  // a new attempt in a new epoch; the old epoch's result cannot end it
  const next = model.planAttempt(attempt.assignmentId);
  model.resume();
  const fresh = model.planAttempt(attempt.assignmentId);
  assert.equal(model.attempt(next.attemptId).status, 'UNKNOWN', 'in flight at the resume: UNKNOWN, not "failed, retry"');
  const old = model.finish({ ...ref, attemptId: fresh.attemptId, epoch: 1 }, 'COMPLETED');
  assert.deepEqual([old.accepted, old.code], [false, 'E_EPOCH']);
  assert.equal(model.attempt(fresh.attemptId).status, 'PLANNED');
  const stale = model.checkCallback({ ...ref, attemptId: fresh.attemptId, epoch: 2, expectedStateRevision: model.m.stateRevision - 1 });
  assert.equal(stale.code, 'E_REVISION');
  assert.equal(model.checkCallback({ ...ref, runId: 'other', attemptId: fresh.attemptId, epoch: 2 }).code, 'E_RUN');
  assert.equal(model.finish({ ...ref, attemptId: fresh.attemptId, epoch: 2 }, 'COMPLETED').accepted, true);
});

test('a "not dispatched" receipt settles the attempt at once (the run never waits on it as "to be reconciled")', () => {
  const { model, attempt, ref } = oneRound();
  const r = model.receipt(ref, { sent: false, detail: 'dialog in the way' });
  assert.equal(r.accepted, true);
  assert.equal(model.attempt(attempt.attemptId).status, 'FAILED');
  assert.match(model.attempt(attempt.attemptId).outcome, /not dispatched: dialog in the way/);
});

test('the run state machine refuses illegal steps; terminal states only lead to the report', () => {
  const model = new RunModel(createModel());
  assert.throws(() => model.transition('WORKERS_RUNNING'), (e) => e.code === 'E_STATE');
  model.start();
  model.ensure('LEAD_DECIDING');
  model.pause('waiting_person');
  assert.equal(model.m.pauseReason, 'waiting_person');
  model.unpause();
  assert.equal(model.state, 'LEAD_DECIDING', 'a pause returns to where it was');
  model.transition('SUCCEEDED');
  assert.throws(() => model.transition('LEAD_DECIDING'), (e) => e.code === 'E_STATE');
  assert.throws(() => model.resume(), (e) => e.code === 'E_STATE', 'a finished run is not resumed');
  model.transition('REPORTING'); model.transition('ARCHIVED');
  assert.deepEqual(RUN_NEXT.ARCHIVED, []);
  for (const t of TERMINAL) assert.deepEqual(RUN_NEXT[t], ['REPORTING']);
  assert.deepEqual(['done', 'stopped', 'max_rounds', 'error', 'boundary_violation', 'unverified'].map(stateForOutcome), ['SUCCEEDED', 'CANCELLED', 'STOPPED_LIMIT', 'FAILED', 'FAILED', 'UNVERIFIED']);
});

// A state written before the model existed (v2), as runs of 2026-10-21 left it: one finished round and one interrupted in the worker.
const oldState = (status = 'running') => ({
  v: 2, runId: '20261021-120000-000000', status, phase: 'worker', round: 2, roundsStarted: 2,
  pendingTask: { task: 'second task', title: 'Second' }, checkpointHead: 'abc', baseHead: 'abc',
  history: [
    { round: 1, decision: 'delegate', summary: 's', task: 'first task', title: 'First', approved: false, ok: true, sha: 'f00' },
    { round: 2, decision: 'delegate', summary: 's', task: 'second task', title: 'Second', approved: false },
  ],
  config: { workspace: 'C:\\x', goal: 'g' }, tokens: { lead: 0, worker: 0 },
});

test('AT51: an old state gets its model on reading; the same input always gives the same model; nothing is re-dispatched', () => {
  const a = migrateModel(oldState()), b = migrateModel(oldState());
  assert.deepEqual(a, b, 'deterministic');
  assert.equal(migrateModel({ ...oldState(), model: a }), a, 'a state that has a model keeps it');
  assert.equal(a.migratedFrom, 2);
  assert.deepEqual(a.attempts.map((x) => x.status), ['COMPLETED', 'UNKNOWN'], 'the interrupted round is UNKNOWN: it may have acted');
  assert.deepEqual(a.batches.map((x) => x.status), ['reviewed', 'abandoned']);
  assert.equal(a.batches.filter((x) => x.status === 'sealed').length, 0, 'nothing is left open to be sent again');
  const m = new RunModel(a);
  assert.deepEqual(m.resume(), [], 'nothing in flight to mark');
  assert.equal(m.epoch, 2);
  assert.equal(migrateModel(oldState('finished')).state, 'ARCHIVED');
});

test('AT51: reading an old state.json from disk migrates it, and writing it back is a v4 state; a newer state is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-model-'));
  const runDir = path.join(dir, '20261021-120000-000000');
  try {
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify(oldState()));
    const id = path.basename(runDir);
    const first = readRunState(dir, id);
    assert.equal(first.v, 5);
    assert.equal(first.model.attempts.length, 2);
    writeRunState(runDir, first);
    const again = readRunState(dir, id);
    assert.deepEqual(again.model, first.model, 'idempotent through a write and a read');
    assert.equal(again.history.length, 2, 'the old fields are kept');
    fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify({ ...oldState(), v: 99 }));
    assert.equal(readRunState(dir, id), null, 'an incompatible state is stopped before use');
    assert.equal(inspectState(runDir).code, 'STATE_VERSION_NEWER');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
