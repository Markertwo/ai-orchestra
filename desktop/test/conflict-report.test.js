'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { buildReport } = require('../src/report');
function fixture() {
  return { runId: 'conflict-report', status: 'partial', requirements: { items: [{ requirementId: 'R', kind: 'required', status: 'active', text: 'deliver' }] },
    reviewResults: { R: { status: 'met', batchId: 'b1', evidenceRefs: ['candidate'], basis: 'candidate accepted' } },
    assignments: [{ assignmentId: 'a1', batchId: 'b1', workerId: 'worker-1', requirementIds: ['R'], lane: { planId: 'p1' } }],
    attempts: [{ attemptId: 't1', assignmentId: 'a1', status: 'COMPLETED' }], batches: [{ batchId: 'b1', roundIndex: 1 }], verify: { runs: [{ round: 1, status: 'pass' }] },
    lanePlans: { p1: { id: 'p1', status: 'conflict', conflict: { sources: ['a1'], files: ['file'] }, acceptedAssignmentIds: ['a1'] } } };
}
test('T44 conflict candidate met is unpublished in both reports, without rewriting the Lead judgement', () => {
  const data = fixture(), report = buildReport(data);
  for (const r of [report.json, report.observation.json]) {
    assert.notEqual(r.reviewResults?.R?.status, 'met'); assert.equal(r.reviewResults?.R?.candidateStatus, 'met');
    assert.equal(r.reviewResults?.R?.integrationStatus, 'conflict_unpublished');
    assert.equal(r.deliveryProgress[0].phase, 'conflict_unpublished');
  }
  for (const text of [report.markdown, report.observation.markdown]) assert.match(text, /候选 met，集成冲突，未发布/);
  assert.equal(data.reviewResults.R.status, 'met', 'native Lead history stays immutable');
});
test('T44 later rework facts can satisfy a requirement; original conflict assignments stay unpublished', () => {
  const data = fixture(); data.lanePlans.p1.status = 'resolved_by_rework';
  data.reviewResults.R = { status: 'met', batchId: 'b2', evidenceRefs: ['rework-fact'] };
  const r = buildReport(data); assert.equal(r.json.reviewResults.R.status, 'met'); assert.equal(r.json.deliveryProgress[0].phase, 'conflict_unpublished');
});
