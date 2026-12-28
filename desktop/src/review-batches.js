'use strict';
// Required requirements whose judgement predates their current text (the person edited or restored them afterwards).
function staleReviews(conductor) {
  if (!Object.values(conductor.st.reviewResults || {}).some(judged => judged?.requirementRevision !== undefined)) return [];
  return conductor.ledger.active().filter(r => r.kind === 'required').map(r => r.requirementId).filter(id => {
    const judged = conductor.st.reviewResults[id], current = conductor.ledger.get(id);
    return judged?.requirementRevision !== undefined && current && judged.requirementRevision !== current.revision;
  });
}
// A negative or out-of-date judgement remains explicitly revisable; it never becomes met automatically.
// A "met" whose evidence the gate found stale (later changes, real App 2026-10-29) is revisable too: after request_checks there is no
// new batch, and the gate's own advice ("review again citing evidence of the current files") needs a batch to review.
function reviewRevisionBatch(conductor) {
  const batches = conductor.st.model.batches;
  const latest = batches.findLast(batch => batch.status === 'reviewed');
  if (!latest) return null;
  const required = new Set(conductor.ledger.active().filter(r => r.kind === 'required').map(r => r.requirementId));
  const negative = new Set(['not_met', 'blocked']), stale = new Set(staleReviews(conductor)), evidenceStale = new Set(conductor.st.gateRevisable || []);
  const needsRevision = (batch) => batch.assignmentIds.some(id => {
    const assignment = conductor.model.assignment(id);
    return assignment.requirementIds.some(requirementId => required.has(requirementId) &&
      (negative.has(conductor.st.reviewResults[requirementId]?.status) || stale.has(requirementId) || evidenceStale.has(requirementId)));
  });
  if (needsRevision(latest)) return latest;
  // the stale evidence may belong to an earlier batch than the latest one
  return evidenceStale.size ? batches.findLast(batch => batch.status === 'reviewed' && needsRevision(batch)) || null : null;
}

module.exports = { reviewRevisionBatch, staleReviews };
