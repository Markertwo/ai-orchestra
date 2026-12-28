'use strict';
const protocol = require('./protocol');
const { normalizeSelection } = require('./strategy-proposals');
function selectStrategy(conductor, input) {
  if (conductor.stopRequested || !conductor.strategyResolver) throw new Error('当前没有待选择的组织方案');
  const selection = normalizeSelection(conductor.st.pendingStrategy, input);
  const resolve = conductor.strategyResolver;
  conductor.strategyResolver = null;
  resolve(selection);
  return selection;
}
async function strategyStep(conductor, decision) {
  const st = conductor.st;
  if ((st.strategyRequests || 0) >= 3) return { status: 'failed', text: 'strategy preparation limit reached (3)' };
  st.strategyRequests = (st.strategyRequests || 0) + 1;
  const pending = {
    kind: 'strategy', runId: conductor.runId, strategyId: 'strategy-' + st.strategyRequests,
    sourceDecisionId: decision.decisionId, epoch: conductor.model.epoch,
    version: (st.strategyVersion || 0) + 1, proposals: decision.proposals, recommendedId: decision.recommendedId,
  };
  st.strategyVersion = pending.version;
  st.pendingStrategy = pending;
  conductor.pauseFor('waiting_person');
  const signal = conductor.ac.signal;
  let abort;
  let selection;
  try {
    selection = await new Promise(resolve => {
      abort = () => resolve(null);
      conductor.strategyResolver = resolve;
      signal.addEventListener('abort', abort, { once: true });
      conductor.awaiting = pending;
      conductor.saveState();
      conductor.emitEvent('strategy_proposals', pending);
      if (signal.aborted) abort();
    });
  } finally {
    signal.removeEventListener('abort', abort);
    conductor.strategyResolver = null;
    conductor.awaiting = null;
    st.pendingStrategy = null;
  }
  if (!selection || conductor.stopRequested) return { status: 'stopped', text: 'stopped while choosing a strategy' };
  const choices = pending.proposals.filter(proposal => selection.proposalIds.includes(proposal.id));
  const receipt = { ...selection, proposals: choices, selectedAt: new Date().toISOString() };
  receipt.messageId = conductor.personMessage('strategy_selection', JSON.stringify(receipt));
  receipt.evidence = conductor.archiveEvidence(JSON.stringify(receipt), {
    sourceEvent: 'strategy_selected', role: 'user', kind: 'strategy_selection',
    logicalId: `${conductor.runId}:strategy:${pending.version}`,
  });
  if (!receipt.evidence) conductor.assertPersistence();
  st.strategySelection = receipt;
  (st.strategyHistory ||= []).push({ ...pending, selection: receipt });
  conductor.unpause();
  conductor.emitEvent('strategy_selected', receipt);
  st.prompt = protocol.leadNext({
    marker: '{{MARKER}}', text: 'The person explicitly selected this strategy. Continue within existing permissions.\n' +
      protocol.untrusted('strategy-selection', JSON.stringify(receipt)),
  });
  conductor.saveState();
  return null;
}
module.exports = { strategyStep, selectStrategy };
