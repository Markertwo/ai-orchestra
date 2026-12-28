'use strict';
const batchMode = conductor => conductor.st.roundAccounting === 'worker_batches';
function chooseAccounting(conductor, decision) {
  if (conductor.st.roundAccounting !== 'pending') return;
  conductor.st.roundAccounting = decision.protocolVersion === 2 ? 'worker_batches' : 'legacy_turns';
}
function publishedIds(conductor) {
  if (!Array.isArray(conductor.st.publishedBatchIds)) {
    conductor.st.publishedBatchIds = conductor.model.m.batches.filter(batch =>
      batch.assignmentIds.some(id => conductor.model.attemptsOf(id).length > 0)).map(batch => batch.batchId);
  }
  return conductor.st.publishedBatchIds;
}
function workerRounds(conductor) { return publishedIds(conductor).length; }
function roundsFromState(state) {
  if (state.roundAccounting !== 'worker_batches') return state.roundsStarted || 0;
  return Array.isArray(state.publishedBatchIds) ? state.publishedBatchIds.length : 0;
}
function reportedRounds(conductor) {
  return batchMode(conductor) ? workerRounds(conductor) : conductor.st.roundsStarted || 0;
}
function limitOutcome() { return { status: 'max_rounds', text: 'max Worker batches reached; no further dispatch permitted' }; }
function leadLimit(conductor) {
  if (!batchMode(conductor)) return conductor.st.round > conductor.roundLimit() ? limitOutcome() : null;
  if (workerRounds(conductor) < conductor.maxRounds) return null;
  conductor.st.closingTurns = (conductor.st.closingTurns || 0) + 1;
  return conductor.st.closingTurns > 8 ? limitOutcome() : null;
}
function dispatchLimit(conductor) {
  return batchMode(conductor) && workerRounds(conductor) >= conductor.maxRounds ? limitOutcome() : null;
}
function publishBatch(conductor) {
  if (!batchMode(conductor)) return;
  const batchId = conductor.st.pendingTask?.batchId;
  if (!batchId) throw new Error('Cannot count a Worker round without a sealed batch');
  const ids = publishedIds(conductor);
  if (ids.includes(batchId)) return;
  if (ids.length >= conductor.maxRounds) throw new Error('Worker batch limit reached');
  ids.push(batchId);
  conductor.saveState();
  conductor.emitEvent('batch_round', {
    batch_id: batchId, worker_round: ids.length, max_rounds: conductor.maxRounds, decision_round: conductor.st.round,
  });
}
function roundContext(conductor) {
  if (!batchMode(conductor)) return '';
  const used = workerRounds(conductor);
  return `\nWORKER BATCH BUDGET: ${used}/${conductor.maxRounds} published. ` +
    'Checks, questions, strategy preparation and final review are not Worker batches. ' +
    'roundIndex remains the decision-context clock; it does not grant another batch. ' +
    (used >= conductor.maxRounds ? 'No more delegation. Complete checks, review and an honest final report. ' : '') +
    'Only the person can explicitly increase this limit using the App; never infer an increase from natural-language output.\n';
}
module.exports = {
  batchMode, chooseAccounting, workerRounds, roundsFromState, reportedRounds, leadLimit, dispatchLimit, publishBatch, roundContext,
};
