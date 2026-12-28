'use strict';
const { inventory } = require('./self-dev-files');
function sourcesRetained(receipt, group) {
  const original = receipt.sourceObservation;
  if (!original || original.fingerprint !== group.fingerprint || !original.sources?.length) return false;
  return original.sources.every(source => group.sources.some(current => current.runId === source.runId &&
    current.manifestHash === source.manifestHash && current.eventHash === source.eventHash));
}
function eligible(receipt, group) {
  if (!receipt || !receipt.sourceChanged || !['checks_passed', 'baseline_verified', 'verified'].includes(receipt.status)) return false;
  if (!sourcesRetained(receipt, group)) return false;
  try { return inventory(receipt.candidate).sha256 === receipt.candidateHash; }
  catch { return false; }
}
function implementationChoices(receipts, group) {
  return [...receipts.values()].filter(receipt => eligible(receipt, group)).slice(-20).map(receipt => ({
    authorizationId: receipt.authorizationId, runId: receipt.runId, candidateCommit: receipt.candidateCommit,
    status: receipt.status, requiresSourceReview: receipt.sourceObservation.basisHash !== group.basisHash,
    inCandidate: true,
  }));
}
function checkedImplementation(receipts, input, group, target) {
  const receipt = input && receipts.get(input.authorizationId);
  if (!eligible(receipt, group)) return null;
  if (receipt.sourceObservation.basisHash !== group.basisHash && input.rebindBasisHash !== group.basisHash) return null;
  if (target === 'verified' && receipt.status !== 'verified') return null;
  if (inventory(receipt.candidate, { dependencies: true }).sha256 !== receipt.candidateFullHash) return null;
  return { authorizationId: receipt.authorizationId, runId: receipt.runId, candidateCommit: receipt.candidateCommit,
    checkReceiptHash: receipt.checkReceiptHash, rollbackReceiptHash: receipt.rollbackReceiptHash };
}
module.exports = { implementationChoices, checkedImplementation, sourcesRetained };

