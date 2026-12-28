'use strict';
// Run-local control context and optional multi-Worker instructions, without controller logic.
const protocol = require('./protocol');
const { strategyContext } = require('./strategy-proposals');
const { roundContext } = require('./round-budget');
const fs = require('node:fs'), path = require('node:path');

// The files the App will check the Lead read before it accepts "met" on the Lead's own reading (lead-read-verification.js). Four runs
// (20261108-011029, 20261116-224720, 20261122-043408, 20261122-064312) lost a Lead turn to a read repair because nothing in the review
// message named them: the Lead read the summary and skipped the declared data or script. A candidate lane has its own rule.
function declaredReads(conductor, batchId) {
  if (!batchId) return '';
  const { OVERSIZE_TEXT_BYTES, MIN_EXCERPT_CHARS } = require('./lead-read-verification');
  const files = new Map();
  for (const a of conductor.st.model?.assignments || []) {
    if (a.batchId !== batchId || a.lane || a.workspaceMode === 'isolated_write') continue;
    for (const name of a.expectedArtifacts || []) {
      const row = files.get(name) || { requirements: new Set() };
      for (const id of a.requirementIds || []) row.requirements.add(id);
      files.set(name, row);
    }
  }
  if (!files.size) return '';
  const lines = [...files].map(([name, row]) => {
    let size;
    try { size = fs.statSync(path.resolve(conductor.workspace, name)).size; } catch { size = null; }
    const note = size == null ? 'missing now' : size > OVERSIZE_TEXT_BYTES ? `${Math.ceil(size / 1024)} KB, over ${OVERSIZE_TEXT_BYTES / 1024} KB: a read showing at least ${MIN_EXCERPT_CHARS} consecutive characters of it is enough`
      : `${Math.ceil(size / 1024)} KB: read it whole`;
    return `- ${name} (${note}; ${[...row.requirements].join(', ') || 'no requirement'})`;
  });
  return 'FILES TO READ BEFORE A MET ON YOUR OWN READING: if a result cites "ev-lead-current" for a requirement as met, your tool output in THIS ' +
    'turn must show each of that requirement\'s declared files below (the App compares it with the current bytes; a file left out costs a repair turn ' +
    `and the verdict waits):\n${lines.join('\n')}\n`;
}

function teamExample() {
  const example = {
    kind: 'delegate_batch', reason: 'independent analyses', parallelBenefit: 'cross-check complementary observations',
    integrationPlan: 'collect and review both; W1 writes the final result next',
    assignments: [
      {
        worker: { kind: 'existing', workerId: 'worker-1' }, workspaceMode: 'read_only',
        objective: 'first independent analysis', requirementIds: ['r1'], expectedArtifacts: [],
      },
      {
        worker: { kind: 'new' }, workspaceMode: 'read_only',
        objective: 'second independent analysis', requirementIds: ['r1'], expectedArtifacts: [],
      },
    ],
  };
  return '\nM2 ACTION SHAPE: workspaceMode is an ASSIGNMENT field, never a field inside worker. ' +
    'Put it on EVERY assignment, including W1. Use your actual objectives and current requirement IDs ' +
    '(first proposals may use r1). Example action only:\n' + JSON.stringify(example) + '\n';
}

function teamRules(context) {
  return '\n' + [
    'M2 TEAM CONTEXT:',
    `at most ${context.maxWorkers} assignments per batch, registered idle Workers: ${context.workerIds.join(', ')}.`,
    'Ordinary/simple tasks use existing worker-1 only.',
    'Additional Workers require independent tasks with material benefit explained in action.reason.',
    `Modes allowed in a batch of several assignments (or one to a new Worker): ${context.multiAssignmentWorkspaceModes.join(', ')}.`,
    ...(context.multiAssignmentWorkspaceModes.includes('isolated_write') ? [] : ['(this folder is not a Git repository, so parallel writing is not available).']),
    'A single assignment to worker-1 alone may always use primary_write: writing the project needs no permission from the person.',
    'W1 stays in its original directory/session; use primary_write or read_only for W1.',
    'New Workers use read_only copies or isolated_write Git worktrees allocated by App, never model-supplied cwd.',
    "A met review citing EACH write candidate's own App diff/artifact accepts that candidate for serial integration;",
    'this is not yet a final success claim. App then checks the final integrated primary tree',
    'and requests a fresh review of the SAME batch. Actually read final files before that review.',
    'Conflicts require NEW Worker assignments/batches. Never create model/provider/account fields.',
    'Every sealed batch must be fully collected before a new batch.',
  ].join(' ') + '\n';
}

function controlText(conductor) {
  const context = conductor.gatewayContext();
  context.workerIds = context.availableWorkerIds;
  const team = conductor.gateway.phase === 'M2';
  const prefix = team ? 'M2 MULTI-ASSIGNMENT FIELDS: N>1 requires non-empty action.parallelBenefit and ' +
    'action.integrationPlan, in addition to action.reason; each objective is at most 2000 characters.\n' : '';
  const evidence = Object.values(conductor.facts.state.items).slice(-12).map(item => item.id);
  const body = protocol.decisionContext({
    runId: conductor.runId, epoch: context.epoch, round: context.round, reviewBatchId: context.reviewBatchId,
    reviewRevisionBatchId: context.reviewRevisionBatchId, firstTurn: context.firstTurn,
    requirements: conductor.ledger.text(), checkIds: context.checkIds, messages: conductor.st.messages, evidence,
  });
  const stale = require('./review-batches').staleReviews(conductor);
  const outdated = stale.length ? `JUDGEMENT OUT OF DATE: ${stale.join(', ')} changed after your judgement (the person edited or restored ${stale.length > 1 ? 'them' : 'it'}); the run cannot succeed on the old judgement. ` +
    (context.reviewRevisionBatchId ? `Judge the current text in a review of batch "${context.reviewRevisionBatchId}", or send work for it.\n` : 'Send work for it; its next batch is judged against the current text.\n') : '';
  return prefix + (team ? teamExample() : '') + body + declaredReads(conductor, context.reviewBatchId) + outdated + (team ? teamRules(context) : '') +
    strategyContext(conductor) + roundContext(conductor);
}

module.exports = { controlText };
