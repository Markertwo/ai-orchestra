'use strict';
const ID = /^[A-Za-z0-9._:-]{1,64}$/;
const FIELDS = ['organization', 'value', 'costRisk', 'verification'];
function text(value, field, limit = 1000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
    throw new Error(`${field} must be non-empty text, at most ${limit} characters`);
  }
  return value.trim();
}
function normalizeProposals(action) {
  if (!Array.isArray(action.proposals) || action.proposals.length < 2 || action.proposals.length > 4) {
    throw new Error('strategy_proposals requires 2 to 4 proposals');
  }
  const ids = new Set();
  const proposals = action.proposals.map((proposal, index) => {
    const at = `proposals[${index}]`;
    if (!proposal || typeof proposal !== 'object' || !ID.test(proposal.id || '') || ids.has(proposal.id)) {
      throw new Error(`${at}.id must be a unique short id`);
    }
    if (['model', 'provider', 'account', 'role', 'workerTemplate'].some(key => Object.hasOwn(proposal, key))) {
      throw new Error(`${at} cannot select models, accounts, roles or Worker templates`);
    }
    ids.add(proposal.id);
    const item = { id: proposal.id };
    for (const field of FIELDS) item[field] = text(proposal[field], `${at}.${field}`);
    if (!Array.isArray(proposal.steps) || !proposal.steps.length || proposal.steps.length > 12) {
      throw new Error(`${at}.steps requires 1 to 12 steps`);
    }
    item.steps = proposal.steps.map(step => text(step, `${at}.steps`, 300));
    if (!Number.isInteger(proposal.workers) || proposal.workers < 1 || proposal.workers > 4) {
      throw new Error(`${at}.workers must be an integer from 1 to 4; this is an estimate, not permission to launch`);
    }
    item.workers = proposal.workers;
    return item;
  });
  if (!ids.has(action.recommendedId)) throw new Error('recommendedId must name a proposal');
  return { proposals, recommendedId: action.recommendedId };
}
function normalizeSelection(pending, input) {
  if (!pending || !input || pending.runId !== input.runId || pending.strategyId !== input.strategyId ||
      pending.version !== input.version) throw new Error('方案已更新，请重新查看后选择');
  const ids = input.proposalIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 4 || new Set(ids).size !== ids.length ||
      ids.some(id => !pending.proposals.some(proposal => proposal.id === id))) throw new Error('请选择有效方案');
  const adjustment = input.adjustment ?? '';
  if (typeof adjustment !== 'string' || adjustment.length > 2000 || adjustment.includes('\0')) {
    throw new Error('调整说明最多 2000 字');
  }
  return {
    runId: pending.runId, strategyId: pending.strategyId, version: pending.version,
    proposalIds: [...ids], adjustment: adjustment.trim(),
  };
}
function strategyContext(conductor) {
  if (conductor.st.config.strategyEnabled !== true) return '';
  const selected = conductor.st.strategySelection;
  if (selected) return '\nTHE PERSON SELECTED THIS VERSIONED STRATEGY: ' + JSON.stringify(selected) + '\n';
  return '\nORGANIZATION CHOICE (explicit opt-in by the person): before ANY Worker batch or successful finish, ' +
    'including a simple goal, propose 2-4 materially different approaches using action.kind ' +
    'strategy_proposals, proposals [{id, organization, steps:[text], workers:1..4, value, costRisk, verification}], ' +
    'recommendedId. The person may select, combine and adjust them. Recommendation is not consent. ' +
    'Estimated Workers do not authorize launches; normal worker-template, resource and workspace restrictions still apply.\n';
}
module.exports = { normalizeProposals, normalizeSelection, strategyContext };
