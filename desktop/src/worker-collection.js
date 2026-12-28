'use strict';
function unresolvedRequiredWorkers(conductor) {
  if (!conductor.workerRegistry?.enabled) return [];
  const assignments = conductor.model.m.assignments;
  const attempts = conductor.model.m.attempts;
  const gaps = [];
  for (const requirement of conductor.ledger.required()) {
    const served = assignments.filter(assignment => assignment.requirementIds?.includes(requirement.requirementId));
    const latest = served.at(-1);
    if (!latest) continue;
    const attempt = attempts.filter(item => item.assignmentId === latest.assignmentId).at(-1);
    if (attempt && ['FAILED', 'CANCELLED', 'UNKNOWN'].includes(attempt.status)) gaps.push({
      requirementId: requirement.requirementId,
      problem: `required Worker assignment ${latest.assignmentId} remains ${attempt.status}; later verified rework is needed`,
    });
  }
  return gaps;
}
module.exports = { unresolvedRequiredWorkers };
