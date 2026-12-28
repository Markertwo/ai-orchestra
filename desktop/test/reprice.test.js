'use strict';
require('../scripts/test-sandbox').root();
// A run that used a Codex model before pricing.js knew its price is priced again from the session's rollout once the price exists:
// request by request (long prompts cost more), only when the rollout adds up to the tokens the run recorded.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-reprice-'));
process.env.CODEX_HOME = path.join(home, 'codex');
const { repriceCodexRole } = require('../src/reprice');
const { threadCosts, costSummary, loadRun } = require('../src/history');
const { codexCost } = require('../src/pricing');

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);
const SESSION = '01a17bd6-af5e-7111-bbf0-d662909362cf';
const START = '2026-10-27T05:44:25.000Z';

// totals before the run, then two requests in it: one short, one over 272K prompt tokens
function writeRollout() {
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '10', '27');
  fs.mkdirSync(dir, { recursive: true });
  const tc = (ts, total, last) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } });
  const lines = [
    tc('2026-10-27T05:40:00.000Z', { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 }, { input_tokens: 1000 }),
    tc('2026-10-27T05:50:00.000Z', { input_tokens: 101000, cached_input_tokens: 80000, output_tokens: 600 }, { input_tokens: 100000 }),
    tc('2026-10-27T05:55:00.000Z', { input_tokens: 401000, cached_input_tokens: 360000, output_tokens: 1600 }, { input_tokens: 300000 }),
    tc('2026-10-27T06:30:00.000Z', { input_tokens: 501000, cached_input_tokens: 440000, output_tokens: 2600 }, { input_tokens: 100000 }),
  ];
  fs.writeFileSync(path.join(dir, `rollout-2026-10-27T01-30-34-${SESSION}.jsonl`), lines.join('\n') + '\n');
}
writeRollout();
// what the run recorded for the worker: the two requests after it began (input here excludes the cached part)
const recorded = { input: 400000 - 360000, cacheRead: 360000, output: 1500 };
const expected = codexCost('gpt-6.1-terra', { input: 100000, cached: 80000, output: 500 }, { promptTokens: 100000 })
  + codexCost('gpt-6.1-terra', { input: 300000, cached: 280000, output: 1000 }, { promptTokens: 300000 });
const state = (over = {}) => ({
  config: { roles: { lead: { engine: 'codex', model: 'gpt-6.1-sol', speed: 'standard' }, worker: { engine: 'codex', model: 'gpt-6.1-terra', speed: 'standard' } } },
  agents: { lead: { engine: 'codex', id: '01a17bd6-af5e-72b0-ad1f-039aa3017100' }, worker: { engine: 'codex', id: SESSION } },
  usageUnpriced: { lead: false, worker: true }, usageMeasured: { lead: true, worker: true }, ...over,
});

test('reprice: the run\'s own requests, priced one by one with the long-prompt rate', () => {
  const r = repriceCodexRole({ state: state(), role: 'worker', startedAt: Date.parse(START), recorded });
  assert.ok(r);
  near(r.cost, expected, 'cost');
  assert.ok(r.cost > codexCost('gpt-6.1-terra', { input: 400000, cached: 360000, output: 1500 }), 'the 300K request is billed at the long rate');
});

test('reprice: no guess when the rollout does not add up, the model still has no price, or the role was priced', () => {
  const start = Date.parse(START);
  assert.equal(repriceCodexRole({ state: state(), role: 'worker', startedAt: start, recorded: { ...recorded, output: 1501 } }), null);
  const unknown = state(); unknown.config.roles.worker.model = 'gpt-9-unreleased';
  assert.equal(repriceCodexRole({ state: unknown, role: 'worker', startedAt: start, recorded }), null);
  assert.equal(repriceCodexRole({ state: state({ usageUnpriced: { lead: false, worker: false } }), role: 'worker', startedAt: start, recorded }), null);
  const gone = state(); gone.agents.worker.id = '01a17bd6-af5e-7111-bbf0-000000000000';
  assert.equal(repriceCodexRole({ state: gone, role: 'worker', startedAt: start, recorded }), null);
  // several Worker seats: the recorded total is not W1's session alone (a later run's requests could make it add up by chance)
  const team = state({ workerUsage: { 'worker-1': { tokens: 10, submitted: true }, 'worker-2': { tokens: 5, submitted: true } } });
  assert.equal(repriceCodexRole({ state: team, role: 'worker', startedAt: start, recorded }), null);
  const unused = state({ workerUsage: { 'worker-1': { tokens: 10, submitted: true }, 'worker-2': { tokens: 0, submitted: false } } });
  assert.ok(repriceCodexRole({ state: unused, role: 'worker', startedAt: start, recorded }), 'a seat that never worked does not block it');
});

test('history: an earlier unpriced run no longer makes the conversation "unmeasured", in the totals and in the replay', () => {
  const runs = path.join(home, 'runs');
  const line = (o) => JSON.stringify({ v: 1, ...o }) + '\n';
  const detail = { lead: { input: 10, cacheRead: 0, cacheWrite: null, output: 5, reasoning: 0, usd: { input: 0.1, cacheRead: 0, cacheWrite: null, output: 0.2 } },
    worker: { ...recorded, cacheWrite: null, reasoning: 0, usd: { input: 0, cacheRead: 0, cacheWrite: null, output: 0 } }, partial: false };
  const first = '20261027-014425-150000', second = '20261027-032120-348000';
  fs.mkdirSync(path.join(runs, first), { recursive: true });
  fs.writeFileSync(path.join(runs, first, 'state.json'), JSON.stringify({ v: 1, ...state(), cost: { lead: 0.3, worker: null }, detail }));
  fs.writeFileSync(path.join(runs, first, 'log.jsonl'), line({ type: 'run_started', ts: '2026-10-27T01:44:25.000-04:00', goal: 'build it', thread_id: first, prior_cost: { lead: 0, worker: 0 } })
    + line({ type: 'usage', role: 'worker', run_cost: null, costs: { lead: 0.3, worker: null }, unpriced: true, details: detail })
    + line({ type: 'run_finished', status: 'stopped' }));
  fs.mkdirSync(path.join(runs, second), { recursive: true });
  fs.writeFileSync(path.join(runs, second, 'log.jsonl'), line({ type: 'run_started', ts: '2026-10-27T03:21:20.000-04:00', goal: 'go on', thread_id: first, prior_cost: { lead: 0.3, worker: null } })
    + line({ type: 'run_finished', status: 'done', cost: { lead: 1, worker: 2 }, cost_unpriced: { lead: false, worker: false }, prior_cost: { lead: 0.3, worker: null } }));
  const total = threadCosts(runs, first);
  near(total.lead, 1.3, 'lead'); near(total.worker, 2 + expected, 'worker');
  const listed = costSummary(runs).threads.find((t) => t.id === first);
  near(listed.cost, 3.3 + expected, 'conversation in the settings');
  const replayed = loadRun(runs, second);
  for (const e of replayed.filter((x) => x.prior_cost)) { near(e.prior_cost.lead, 0.3, 'prior lead'); near(e.prior_cost.worker, expected, 'prior worker'); }
  const own = loadRun(runs, first).findLast((e) => e.type === 'usage');
  assert.equal(own.unpriced, false);
  near(own.run_cost, 0.3 + expected, 'the stopped run\'s own total');
});
