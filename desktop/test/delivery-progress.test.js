'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { deliveryProgress } = require('../src/delivery-progress');
const { conclusionOf } = require('../src/shared/conclusion');
function fixture() {
  return {
    status: 'done', gate: { pass: true, boundEvidenceIds: ['ev-diff-1'] },
    assignments: [{ assignmentId: 'a-1', workerId: 'worker-1', batchId: 'b-1', requirementIds: ['R-001'] }],
    batches: [{ batchId: 'b-1', roundIndex: 1, assignmentIds: ['a-1'] }],
    attempts: [{ assignmentId: 'a-1', attemptId: 'att-1', status: 'COMPLETED' }],
    requirements: { items: [{ requirementId: 'R-001', kind: 'required', status: 'active' }] },
    reviewResults: { 'R-001': { status: 'met', evidenceRefs: ['ev-diff-1'] } },
    evidenceFacts: [{ id: 'ev-diff-1', kind: 'diff', producer: 'app', attemptId: 'att-1', round: 1 }],
    verify: { runs: [{ round: 1, status: 'pass' }] },
  };
}
test('AT43: a stale successful verdict cannot make an unfinished run or explicit failed gate green', () => {
  for (const status of ['running', 'partial', 'failed', 'stopped', 'quota']) {
    for (const code of ['verified', 'accepted']) assert.notEqual(conclusionOf({ status, verdict: { code } }).tone, 'done');
  }
  assert.notEqual(conclusionOf({ status: 'done', verdict: { code: 'verified' }, gate: { pass: false } }).tone, 'done');
  assert.equal(conclusionOf({ status: 'done', verdict: { code: 'verified' }, gate: { pass: true } }).tone, 'done');
});
test('AT43: assignment verification requires its own current measured facts and a successful final gate', () => {
  const data = fixture();
  assert.equal(deliveryProgress(data)[0].phase, 'verified');
  data.gate.boundEvidenceIds = [];
  assert.equal(deliveryProgress(data)[0].phase, 'checked');
  data.gate.boundEvidenceIds = ['ev-diff-1'];
  data.evidenceFacts[0].producer = 'worker';
  assert.equal(deliveryProgress(data)[0].phase, 'checked');
  data.evidenceFacts[0].producer = 'app';
  data.evidenceFacts[0].delivery = false;
  assert.equal(deliveryProgress(data)[0].phase, 'checked');
});
test('AT43: optional, rejected lane and failed attempts stay unverified even when other required work passed', () => {
  const data = fixture();
  data.requirements.items[0].kind = 'optional';
  assert.notEqual(deliveryProgress(data)[0].phase, 'verified');
  data.requirements.items[0].kind = 'required';
  data.assignments[0].lane = { planId: 'lane-1' };
  data.lanePlans = { 'lane-1': { status: 'reviewed', acceptedAssignmentIds: [] } };
  assert.equal(deliveryProgress(data)[0].phase, 'submitted');
  data.attempts.push({ assignmentId: 'a-1', attemptId: 'att-2', status: 'FAILED' });
  assert.equal(deliveryProgress(data)[0].phase, 'incomplete');
});
