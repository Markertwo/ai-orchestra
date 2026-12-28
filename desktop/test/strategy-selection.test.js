'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, v2, v2delegate, v2finish, worker, REQ1 } = require('./helpers');
const { normalizeProposals } = require('../src/strategy-proposals');
const { selectStrategy } = require('../src/strategy-step');
const { ControlGateway, validateLeadTurn } = require('../src/control-gateway');
const T = { timeout: 120000 };
const proposal = id => ({
  id, organization: '顺序实现 ' + id, steps: ['读取实际文件', '实现并核验'], workers: 1,
  value: '独立检查主要边界', costRisk: '增加一次人工选择', verification: 'App 执行检查，Lead 阅读产物',
});
const action = () => ({ kind: 'strategy_proposals', proposals: ['a', 'b'].map(proposal), recommendedId: 'a' });
const offer = (first = true) => v2(action(), first ? { requirements: REQ1 } : {});
const payload = pending => ({
  runId: pending.runId, strategyId: pending.strategyId, version: pending.version,
  proposalIds: ['a', 'b'], adjustment: '合并两个方案，保留核验步骤',
});
test('AT34: explicit opt-in blocks direct dispatch and success, including legacy, until a versioned choice exists', () => {
  const context = { runId: 'probe', epoch: 1, round: 1, checkIds: [], requirementIds: [], messageIds: ['m-001'],
    waiverMessageIds: [], firstTurn: true, workerIds: ['worker-1'], availableWorkerIds: ['worker-1'],
    strategyEnabled: true, strategyRequired: true };
  const decision = { protocolVersion: 2, type: 'lead_turn', decisionId: 'direct', runId: 'probe', runEpoch: 1,
    roundIndex: 1, requirements: REQ1, action: { kind: 'delegate_batch', assignments: [{
      worker: { kind: 'existing', workerId: 'worker-1' }, objective: 'one small file', requirementIds: ['r1'],
    }] } };
  assert.equal(validateLeadTurn(decision, context).error.code, 'E_STRATEGY_REQUIRED');
  assert.equal(validateLeadTurn(decision, { ...context, strategyRequired: false }).ok, true);
  const finish = { ...decision, action: { kind: 'finish', conclusion: 'succeeded' } };
  assert.equal(validateLeadTurn(finish, context).error.code, 'E_STRATEGY_REQUIRED');
  assert.equal(validateLeadTurn({ ...finish, action: { kind: 'finish', conclusion: 'partial' } }, context).ok, true);
  const gateway = new ControlGateway({ runId: 'probe' });
  assert.equal(gateway.read(JSON.stringify({ decision: 'delegate', task: 'small', title: 'small' }), context).error.code,
    'E_STRATEGY_REQUIRED');
});

test('AT34: reject duplicate, incomplete and model-changing proposals before presenting a choice', () => {
  for (const change of [
    a => { a.proposals[1].id = 'a'; },
    a => { a.proposals[0].verification = ''; },
    a => { a.recommendedId = 'missing'; },
    a => { a.proposals[0].model = 'unapproved-model'; },
  ]) {
    const value = action();
    change(value);
    assert.throws(() => normalizeProposals(value));
  }
});

test('AT34: recommendation never dispatches; a versioned user merge resumes one ordinary batch', T, async () => {
  const h = await setup({
    conductor: { strategyEnabled: true },
    script: {
      lead: [offer(), v2delegate('Create ok.txt containing x.', { first: false }), v2finish()],
      worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])],
    },
  });
  try {
    h.conductor.on('event', event => {
      if (event.type !== 'strategy_proposals') return;
      assert.equal(h.of('executor_started').length, 0);
      assert.equal(h.conductor.model.m.batches.length, 0);
      assert.throws(() => selectStrategy(h.conductor, { ...payload(event), version: event.version - 1 }));
      assert.equal(h.of('executor_started').length, 0);
      selectStrategy(h.conductor, payload(event));
      assert.throws(() => selectStrategy(h.conductor, payload(event)));
    });
    assert.equal((await h.conductor.run()).status, 'done');
    assert.equal(h.of('executor_started').length, 1);
    assert.equal(h.conductor.model.m.batches.length, 1);
    assert.deepEqual(h.conductor.st.strategySelection.proposalIds, ['a', 'b']);
    assert.equal(h.conductor.st.strategySelection.version, 1);
    assert.ok(h.conductor.st.strategySelection.messageId);
    assert.ok(h.conductor.st.strategySelection.evidence);
    const prompts = h.prompts().filter(p => p.role === 'lead' && p.prompt);
    assert.match(prompts[1].prompt, /合并两个方案，保留核验步骤/);
    const report = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'report.json'), 'utf8'));
    assert.equal(report.strategySelection.version, 1);
  } finally { h.cleanup(); }
});

test('AT34: repeated proposal preparation is bounded and a previous version cannot choose a new offer', T, async () => {
  const h = await setup({
    conductor: { strategyEnabled: true }, script: { lead: [offer(), offer(false), offer(false), offer(false)], worker: [] },
  });
  let previous;
  try {
    h.conductor.on('event', event => {
      if (event.type !== 'strategy_proposals') return;
      if (previous) assert.throws(() => selectStrategy(h.conductor, previous));
      previous = payload(event);
      selectStrategy(h.conductor, previous);
    });
    assert.equal((await h.conductor.run()).status, 'failed');
    assert.equal(h.of('strategy_proposals').length, 3);
    assert.equal(h.of('executor_started').length, 0);
  } finally { h.cleanup(); }
});

test('AT34: stopping while a choice waits saves reports and never dispatches a Worker', T, async () => {
  const h = await setup({ conductor: { strategyEnabled: true }, script: { lead: [offer()], worker: [] } });
  try {
    h.conductor.on('event', event => {
      if (event.type === 'strategy_proposals') h.conductor.stopGraceful();
    });
    assert.equal((await h.conductor.run()).status, 'stopped');
    assert.equal(h.of('executor_started').length, 0);
    assert.equal(h.conductor.st.pendingStrategy, null);
    assert.ok(fs.existsSync(path.join(h.conductor.runDir, 'report.json')));
    assert.ok(fs.existsSync(path.join(h.conductor.runDir, 'app_observation_report.json')));
  } finally { h.cleanup(); }
});
