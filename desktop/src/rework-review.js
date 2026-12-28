'use strict';
// An unpublished lane candidate cannot settle a later delivery review. Compute
// actual eligible facts before the gateway applies or closes that review batch.
const { bound } = require('./evidence-gate');
const { contentHash } = require('./delivery-evidence');
function reworkReviewContext(c, batchId) {
  if (!batchId) return null;
  const model = c.st.model || {}, assignments = model.assignments || [], plans = c.st.lanePlans || {};
  if (assignments.some(a => a.batchId === batchId && a.workspaceMode !== 'read_only' && plans[a.lane?.planId]?.status === 'ready')) return null;
  const order = new Map((model.batches || []).map((b, i) => [b.batchId, i])), current = order.get(batchId);
  const earlier = Object.values(plans).flatMap(plan => {
    if (!['conflict','rejected'].includes(plan.status) && !(plan.status === 'reviewed' && plan.rejectedAssignmentIds?.length)) return [];
    const original = assignments.filter(a => a.lane?.planId === plan.id && a.workspaceMode !== 'read_only');
    if (!original.length || !original.every(a => order.has(a.batchId) && order.get(a.batchId) < current)) return [];
    return [{ plan, original, after: Math.max(...original.map(a => order.get(a.batchId))) }];
  });
  if (!earlier.length) return null;
  const attempts = new Map((model.attempts || []).map(a => [a.attemptId, a])), hashes = new Map();
  const tree = { blob(name) { if (!hashes.has(name)) hashes.set(name, contentHash(c.workspace,name)); return hashes.get(name); } };
  const facts = Object.values(c.facts.state.items), delivery = facts.flatMap(fact => {
    const attempt = attempts.get(fact.attemptId), assignment = attempt && assignments.find(a => a.assignmentId === attempt.assignmentId);
    if (!['diff','artifact'].includes(fact.kind) || fact.delivery === false || attempt?.status !== 'COMPLETED' || !assignment || !bound(fact,tree)) return [];
    return [{ fact, assignment, order: order.get(assignment.batchId) }];
  });
  const originalIds = new Set(earlier.flatMap(x => x.original.map(a => a.assignmentId)));
  return {
    requirements: earlier.flatMap(({plan,original,after}) => [...new Set(original.flatMap(a=>a.requirementIds || []))].map(requirementId => ({
      planId: plan.id, requirementId,
      evidenceRefs: delivery.filter(x => x.order > after && x.order <= current && x.assignment.requirementIds?.includes(requirementId)).map(x=>x.fact.id),
    }))),
    unpublishedEvidenceRefs: facts.filter(f => f.delivery === false && originalIds.has(f.assignmentId || attempts.get(f.attemptId)?.assignmentId)).map(f=>f.id),
    deliveryEvidenceRefs: delivery.map(x=>x.fact.id),
  };
}
module.exports = { reworkReviewContext };
