'use strict';
function buildReviewChecklist(requirements, reviews) {
  return requirements.filter(requirement => requirement.kind === 'required' || reviews[requirement.requirementId])
    .map(requirement => {
      const review = reviews[requirement.requirementId];
      const item = {
        item: `${requirement.requirementId} ${requirement.text}`,
        met: Boolean(review && review.status === 'met'),
        evidence: review ? `${review.evidenceRefs.join(', ')}${review.basis ? ' — ' + review.basis : ''}` : '',
      };
      if (requirement.status === 'withdrawn') {
        const source = requirement.withdrawnBy;
        const who = source && (source.uiOpId || (source.messageIds || []).join(', ')) || '';
        return { ...item, waived: true, evidence: `withdrawn by the person (${who})` };
      }
      return review?.status === 'waived' ? { ...item, waived: true } : item;
    });
}
module.exports = { buildReviewChecklist };
