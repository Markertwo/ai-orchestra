'use strict';
const LABELS = {
  not_started: '未开始', running: '执行中', submitted: '产物已提交，待核验',
  checked: '检查通过，待 Lead 核验', verified: 'Lead 已核验', incomplete: '未完成',
  conflict_unpublished: '候选 met，集成冲突，未发布',
};
const LIVE = new Set(['PLANNED', 'STARTING', 'DISPATCHED', 'RUNNING', 'WAITING_PERMISSION', 'WAITING_USER']);
function ownFact(fact, assignment, attempts, batch) {
  if (fact.producer !== 'app' || !['diff', 'artifact'].includes(fact.kind) || fact.delivery === false) return false;
  return fact.assignmentId === assignment.assignmentId || attempts.some(a => a.attemptId === fact.attemptId) ||
    (batch?.assignmentIds?.length === 1 && fact.round === batch.roundIndex);
}
function reviewed(data, assignment, attempts, batch) {
  if (data.status !== 'done' || data.gate?.pass !== true || !assignment.requirementIds?.length) return false;
  const plan = data.lanePlans?.[assignment.lane?.planId];
  if (plan && (plan.status !== 'reviewed' || !plan.acceptedAssignmentIds?.includes(assignment.assignmentId))) return false;
  const current = new Set(data.gate.boundEvidenceIds || []);
  const facts = data.evidenceFacts || [];
  return assignment.requirementIds.every(id => {
    const requirement = data.requirements?.items?.find(item => item.requirementId === id);
    const review = data.reviewResults?.[id];
    return requirement?.kind === 'required' && requirement.status === 'active' && review?.status === 'met' &&
      review.evidenceRefs?.some(ref => current.has(ref) && facts.some(fact =>
        fact.id === ref && ownFact(fact, assignment, attempts, batch)));
  });
}
function phaseOf(data, assignment) {
  const attempts = (data.attempts || []).filter(a => a.assignmentId === assignment.assignmentId);
  const latest = attempts.at(-1);
  const conflictPlan = data.lanePlans?.[assignment.lane?.planId];
  if (conflictPlan?.conflict && !conflictPlan.integrationHead) return 'conflict_unpublished';
  if (!latest) return 'not_started';
  if (LIVE.has(latest.status)) return 'running';
  if (latest.status !== 'COMPLETED') return 'incomplete';
  const batch = (data.batches || []).find(b => b.batchId === assignment.batchId);
  if (reviewed(data, assignment, attempts, batch)) return 'verified';
  const plan = data.lanePlans?.[assignment.lane?.planId];
  if (plan && !plan.acceptedAssignmentIds?.includes(assignment.assignmentId)) return 'submitted';
  const checked = (data.verify?.runs || []).some(check => check.round === batch?.roundIndex && check.status === 'pass');
  return checked ? 'checked' : 'submitted';
}
function deliveryProgress(data) {
  return (data.assignments || []).map(assignment => {
    const phase = phaseOf(data, assignment);
    return { assignmentId: assignment.assignmentId, workerId: assignment.workerId, batchId: assignment.batchId,
      title: assignment.title || assignment.objective || '', phase, label: LABELS[phase] };
  });
}
function conflictReviews(data) {
  const results = { ...(data.reviewResults || {}) };
  for (const a of data.assignments || []) {
    const plan = data.lanePlans?.[a.lane?.planId];
    if (!plan?.conflict || plan.integrationHead) continue;
    for (const id of a.requirementIds || []) {
      const r = results[id];
      if (r?.batchId === a.batchId && r.status === 'met') results[id] = { ...r, status: 'not_met', candidateStatus: 'met', integrationStatus: 'conflict_unpublished', basis: LABELS.conflict_unpublished + '。' + (r.basis || '') };
    }
  }
  return results;
}
module.exports = { deliveryProgress, phaseOf, LABELS, conflictReviews };
