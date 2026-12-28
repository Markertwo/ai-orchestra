'use strict';
function observationAction(store, input) {
  if (!input || typeof input !== 'object') throw new Error('缺少观察操作');
  const { action, fingerprint, basisHash, revision, runId, manifestHash, target } = input;
  if (action === 'revoke') return store.revokeRun(runId, manifestHash);
  if (action === 'draft') return store.draft(fingerprint, basisHash, revision);
  if (action === 'source') return store.source(fingerprint, basisHash, revision, runId);
  if (action === 'transition') return store.transition(fingerprint, target, basisHash, revision, input.proof);
  throw new Error('未知观察操作');
}
module.exports = { observationAction };
