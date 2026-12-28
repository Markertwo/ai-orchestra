'use strict';
require('../scripts/test-sandbox').root();
// Stepping in while a run goes on (answering a terminal's question from the window, a note for the lead, a task sent back with
// feedback) and what the work costs at API prices (per message, per run, per conversation and project folder).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, fence, delegate, done, worker } = require('./helpers');
// Waits until `cond` holds (or `ms` passes) instead of a fixed sleep: under load a fixed sleep can end before the thing happened.
const until = async (cond, ms = 15000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };
const { priceOf, claudeMessageCost, claudeMessageParts, codexCost, codexCostParts, formatUsd } = require('../src/pricing');
const { parseDialog } = require('../src/pty-session');
const { TranscriptStats } = require('../src/watchers');
const { costSummary, threadCosts, threadUsage } = require('../src/history');
const { emptyUsage, addUsage, subUsage } = require('../src/usage');

const T = { timeout: 120000 };
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);
const writeOk = { tool: 'Write', path: 'ok.txt', content: 'x' };

// ---- prices --------------------------------------------------------------------------------------------
test('pricing: the longest model name wins, dated ids and suffixes still match, unknown models have no price', () => {
  assert.equal(priceOf('claude', 'claude-opus-5-5').in, 4);
  assert.equal(priceOf('claude', 'claude-opus-5').in, 5, '"claude-opus-5" is not priced as Opus 5.5 or the other way round');
  assert.equal(priceOf('claude', 'claude-haiku-4-5-20251001').in, 1);
  assert.equal(priceOf('claude', 'claude-opus-5-5[1m]').in, 4);
  assert.equal(priceOf('codex', 'gpt-6.1-sol').read, 0.1);
  assert.equal(priceOf('codex', 'gpt-6-sol').read, 0.2);
  assert.equal(priceOf('claude', 'fake-model'), null);
  assert.equal(priceOf('codex', ''), null);
});

test('pricing: a Claude message is priced per kind of token (cache reads and 5-minute / 1-hour writes at their own rates)', () => {
  const u = { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 100000, cache_creation_input_tokens: 3000, cache_creation: { ephemeral_1h_input_tokens: 1000 } };
  // Opus 5.5: in 4, out 20, read 0.05x, write 1.25x (5m) / 2x (1h)
  near(claudeMessageCost('claude-opus-5-5', u), (1000 * 4 + 2000 * 20 + 100000 * 0.2 + 2000 * 5 + 1000 * 8) / 1e6, 'opus 5.5');
  near(claudeMessageCost('claude-opus-5-5', { ...u, speed: 'fast' }), 2 * claudeMessageCost('claude-opus-5-5', u), 'fast mode doubles it');
  // Haiku 5.5: a prompt over 100K tokens is priced at the higher card
  near(claudeMessageCost('claude-haiku-5-5', { input_tokens: 150000, output_tokens: 1000 }), (150000 * 0.5 + 1000 * 2.5) / 1e6, 'long haiku prompt');
  assert.equal(claudeMessageCost('unknown-model', u), null);
});

test('pricing: Codex usage, with its cached part, the priority tier and long prompts', () => {
  const step = { input: 10000, cached: 8000, output: 500 };
  near(codexCost('gpt-6.1-sol', step), (2000 * 2 + 8000 * 0.1 + 500 * 10) / 1e6, 'standard');
  near(codexCost('gpt-6.1-sol', step, { fast: true }), 2 * codexCost('gpt-6.1-sol', step), 'fast');
  near(codexCost('gpt-6.1-sol', step, { promptTokens: 300000 }), (2000 * 4 + 8000 * 0.2 + 500 * 15) / 1e6, 'over 272K');
  // GPT-6.1 Terra: in 1, cached 0.05, out 5
  near(codexCost('gpt-6.1-terra', step), (2000 * 1 + 8000 * 0.05 + 500 * 5) / 1e6, 'terra standard');
  near(codexCost('gpt-6.1-terra', step, { fast: true }), 2 * codexCost('gpt-6.1-terra', step), 'terra fast');
  near(codexCost('gpt-6.1-terra', step, { promptTokens: 300000 }), (2000 * 2 + 8000 * 0.1 + 500 * 7.5) / 1e6, 'terra over 272K');
  assert.equal(formatUsd(0), '$0');
  assert.equal(formatUsd(0.004), '<$0.01');
  assert.equal(formatUsd(1.234), '$1.23');
  assert.equal(formatUsd(null), '—');
});

test('a Claude transcript knows the cost of every message by the model it ran on', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-cost-')), 't.jsonl');
  const line = (id, model, u) => JSON.stringify({ type: 'assistant', message: { id, model, usage: u } });
  fs.writeFileSync(file, [line('a', 'claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 100 }), line('a', 'claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 200 }),
    line('b', 'claude-opus-5-5', { input_tokens: 10, output_tokens: 10 }), line('c', 'mystery', { input_tokens: 5, output_tokens: 5 })].join('\n') + '\n');
  const t = new TranscriptStats(file);
  t.update();
  const tot = t.totals();
  near(tot.cost, (1000 * 2 + 200 * 10) / 1e6 + (10 * 4 + 10 * 20) / 1e6, 'one message counted once, at its last usage');
  assert.equal(tot.unpriced, true, 'a model without a price is reported, not guessed');
});

// ---- a dialog in a terminal, answered from the window -------------------------------------------------
test('a dialog on the screen is read as its question, its choices and the selected one; an agent\'s list is not a dialog', () => {
  const screen = 'OpenAI Codex\n\n  Would you like to run the following command?\n  $ git push\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n  Press enter to confirm or esc to cancel\n';
  const d = parseDialog(screen);
  assert.deepEqual(d.options, [{ n: 1, label: 'Yes, proceed (y)' }, { n: 2, label: 'No, and tell Codex what to do differently (esc)' }]);
  assert.equal(d.selected, 1);
  assert.match(d.question, /Would you like to run the following command\?\n\$ git push/);
  assert.equal(d.canEsc, true);
  assert.equal(parseDialog('Here is my plan:\n1. Yes, do it\n2. No\n\n› Ask Codex to do anything'), null);
});

test('answering a dialog from the window moves to the option with the arrows and presses Enter there, nothing else', T, async () => {
  const h = await setup({ script: { lead: [], worker: [] }, lead: { engine: 'codex' }, leadEnv: { FAKE_TRUST_DIALOG: '1' } });
  try {
    const s = h.sessions.lead;
    const seen = [];
    s.on('dialog', (d) => seen.push(d));
    for (let i = 0; i < 60 && !s.dialog; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(s.dialog, 'the dialog was read from the screen');
    assert.deepEqual(s.dialog.options.map((o) => o.label), ['Trust and continue', 'Quit']);
    assert.equal(s.attention, true);
    await s.answerDialog(2);
    await until(() => h.prompts().some((p) => p.dialogChoice) && s.dialog === null);   // (the session reads the screen every 400 ms)
    const log = h.prompts();
    assert.deepEqual(log.filter((p) => p.dialogChoice).map((p) => p.dialogChoice), [2], 'option 2 was chosen');
    assert.ok(!log.some((p) => p.typedIntoDialog), 'no stray keys reached the dialog');
    assert.equal(s.dialog, null, 'the dialog is gone');
    await assert.rejects(s.answerDialog(1), /没有等待回答的对话框/, 'with no dialog on screen nothing is pressed');
  } finally { h.cleanup(); }
});

// ---- the person steps in during a run -------------------------------------------------------------------
// (since the lead reads a note at once while the worker works, it arrives in that consult, not with the round result after it)
test('a note written while the worker works reaches the lead once, at once, and never the worker', T, async () => {
  const h = await setup({
    script: {
      lead: [delegate('Create ok.txt containing "x".'), { reply: fence({ decision: 'continue', summary: 'noted' }) }, done()],
      worker: [worker('Created ok.txt.', [writeOk], { delay: 1500 })],
    },
  });
  try {
    h.conductor.on('event', (e) => { if (e.type === 'executor_started') h.conductor.addNote('KEEP-THE-OLD-API please'); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    const leadPrompts = h.prompts().filter((p) => p.role === 'lead' && p.prompt).map((p) => p.prompt);
    assert.doesNotMatch(leadPrompts[0], /KEEP-THE-OLD-API/);
    assert.match(leadPrompts[1], /MESSAGE FROM THE PERSON[\s\S]*KEEP-THE-OLD-API please[\s\S]*while the worker is busy/);
    assert.doesNotMatch(leadPrompts[2], /KEEP-THE-OLD-API/, 'once: not again with the round result');
    assert.equal(h.of('user_note').length, 1);
    assert.equal(h.of('user_note_delivered').length, 1);
    assert.ok(!h.prompts().some((p) => p.role === 'worker' && /KEEP-THE-OLD-API/.test(p.prompt || '')), 'the worker never sees it');
  } finally { h.cleanup(); }
});

test('a task sent back with feedback goes to the lead, who decides again; the worker does nothing that round', T, async () => {
  const h = await setup({
    script: {
      lead: [delegate('Delete every test.'), delegate('Create ok.txt containing "x".'), done()],
      worker: [worker('Created ok.txt.', [writeOk])],
    },
    conductor: { confirm: true },
  });
  try {
    let asked = 0;
    h.conductor.on('event', (e) => {
      if (e.type !== 'awaiting_confirmation') return;
      asked++;
      setTimeout(() => (asked === 1 ? h.conductor.respond(false, 'KEEP-THE-TESTS, fix the code') : h.conductor.respond(true)), 50);
    });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    assert.equal(h.of('task_rejected').length, 1);
    assert.equal(h.of('executor_started').length, 1, 'only the approved task reached the worker');
    assert.match(h.of('executor_started')[0].task, /ok\.txt/);
    const leadPrompts = h.prompts().filter((p) => p.role === 'lead' && p.prompt).map((p) => p.prompt);
    assert.match(leadPrompts[1], /did NOT approve[\s\S]*KEEP-THE-TESTS, fix the code/);
  } finally { h.cleanup(); }
});

test('not approving without feedback still ends the run', T, async () => {
  const h = await setup({ script: { lead: [delegate('Delete every test.')], worker: [] }, conductor: { confirm: true } });
  try {
    h.conductor.on('event', (e) => { if (e.type === 'awaiting_confirmation') setTimeout(() => h.conductor.respond(false), 50); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'stopped');
  } finally { h.cleanup(); }
});

// ---- what a run costs ------------------------------------------------------------------------------------
test('a run adds up what each role cost at API prices, live and in the end, and the report says it', T, async () => {
  const h = await setup({
    script: {
      lead: [delegate('Create ok.txt containing "x".', { step: { usage: 1000 } }), done({ step: { usage: 2000 } })],
      worker: [worker('Created ok.txt.', [writeOk], { usage: 100000 })],
    },
    lead: { engine: 'claude', model: 'claude-sonnet-5-5' }, worker: { engine: 'codex', model: 'gpt-6-luna' },
  });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    // the fake's Claude messages: input + 5000 cache-read tokens each (Sonnet 5.5: 2 / 0.20 per MTok); Codex: gpt-6-luna input at 0.10
    const lead = (1000 * 2 + 5000 * 0.2) / 1e6 + (2000 * 2 + 5000 * 0.2) / 1e6;
    const work = 100000 * 0.1 / 1e6;
    const fin = h.of('run_finished')[0];
    near(fin.cost.lead, lead, 'lead');
    near(fin.cost.worker, work, 'worker');
    assert.equal(fin.cost_unpriced, false);
    const last = h.of('usage').at(-1);
    near(last.run_cost, lead + work, 'the usage events carry the running total');
    const rep = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'report.json'), 'utf8'));
    near(rep.usage.cost.lead + rep.usage.cost.worker, lead + work, 'report.json');
    assert.match(fs.readFileSync(path.join(h.conductor.runDir, 'report.md'), 'utf8'), /成本（按 API 公开价格折算[^）]*）：\$0\.02（领导 <\$0\.01 \/ 执行者 \$0\.01）/);
    near(h.conductor.snapshot().cost, lead + work, 'a reloaded window gets it from the snapshot');
    // the same split the way it is billed, per role: what the window's cost pop-up shows
    const d = fin.usage_detail;
    assert.deepEqual([d.lead.input, d.lead.cacheRead, d.lead.cacheWrite, d.lead.output], [3000, 10000, 0, 0]);
    near(d.lead.usd.input, 3000 * 2 / 1e6, 'lead input');
    near(d.lead.usd.cacheRead, 10000 * 0.2 / 1e6, 'lead cache hits');
    assert.deepEqual([d.worker.input, d.worker.cacheRead, d.worker.output], [100000, 0, 0]);
    near(d.worker.usd.input, work, 'worker input');
    near(h.of('usage').at(-1).details.worker.usd.input, work, 'the usage events carry it');
    assert.equal(h.conductor.snapshot().details.lead.cacheRead, 10000, 'and the snapshot');
    assert.match(fs.readFileSync(path.join(h.conductor.runDir, 'report.md'), 'utf8'), /领导：输入 3\.0k <\$0\.01 · 缓存命中 10\.0k <\$0\.01（命中率 77%）/);
  } finally { h.cleanup(); }
});

test('the cost split: parts add up to the price, a session share is a difference, Codex counts its thinking', () => {
  const u = { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 100000, cache_creation_input_tokens: 3000, cache_creation: { ephemeral_1h_input_tokens: 1000 } };
  const p = claudeMessageParts('claude-opus-5-5', u);
  near(p.input + p.cacheRead + p.cacheWrite + p.output, claudeMessageCost('claude-opus-5-5', u), 'claude parts');
  near(p.cacheWrite, (2000 * 5 + 1000 * 8) / 1e6, '5-minute and 1-hour writes');
  const step = { input: 10000, cached: 8000, output: 500 };
  const c = codexCostParts('gpt-6.1-sol', step, { fast: true });
  near(c.input + c.cacheRead + c.output, codexCost('gpt-6.1-sol', step, { fast: true }), 'codex parts');
  assert.equal(c.cacheWrite, 0);
  const a = { ...emptyUsage(), input: 10, output: 5, usd: { ...emptyUsage().usd, input: 1 } };
  const b = addUsage(a, a);
  assert.equal(b.input, 20);
  assert.equal(b.usd.input, 2);
  assert.deepEqual(subUsage(a, b), emptyUsage(), 'never negative');
  assert.deepEqual(addUsage(null, { input: '3' }).input, 3, 'odd input is read tolerantly');
});

test('a conversation adds up the split of its earlier requests; those from before it was recorded are counted as missing', () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-split-'));
  const one = { ...emptyUsage(), input: 100, cacheRead: 900, output: 10, usd: { input: 0.1, cacheRead: 0.01, cacheWrite: 0, output: 0.05 } };
  const run = (id, fin) => {
    fs.mkdirSync(path.join(runs, id));
    const lines = [{ v: 1, type: 'run_started', goal: 'g', workspace: 'C:\\p', thread_id: '20261018-010000-000001' }, { v: 1, type: 'run_finished', status: 'done', outcome: 'done', ...fin }];
    fs.writeFileSync(path.join(runs, id, 'log.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  run('20261018-010000-000001', { cost: { lead: 0.16, worker: 0.16 }, usage_detail: { lead: one, worker: one } });
  run('20261018-020000-000001', { cost: { lead: 0.16, worker: 0 }, usage_detail: { lead: one, worker: emptyUsage() } });
  run('20261018-030000-000001', { cost: { lead: 1, worker: 1 } });                                   // an older version: no split
  run('20261018-040000-000001', { cost: { lead: 1, worker: 1 }, usage_detail: { lead: one, worker: one, partial: true } });   // began before it
  const u = threadUsage(runs, '20261018-010000-000001');
  assert.equal(u.known.lead.input, 200);
  assert.equal(u.known.lead.cacheRead, 1800);
  near(u.known.lead.usd.input, 0.2, 'lead input cost');
  assert.equal(u.known.worker.input, 100);
  assert.equal(u.complete, false); assert.equal(u.lead.input, null); assert.equal(u.worker.input, null);
  assert.equal(u.missing, 2);
  assert.equal(threadUsage(runs, '20261018-010000-000001', '20261018-020000-000001').known.lead.input, 100, 'a resumed run is not counted twice');
});

test('what each project folder and each conversation cost; runs from before the cost was measured are not $0', () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-costsum-'));
  const run = (id, { thread = id, ws, cost }) => {
    fs.mkdirSync(path.join(runs, id));
    const lines = [{ v: 1, type: 'run_started', goal: 'goal ' + id, workspace: ws, thread_id: thread },
      { v: 1, type: 'run_finished', status: 'done', outcome: 'done', ...(cost ? { cost } : {}) }];
    fs.writeFileSync(path.join(runs, id, 'log.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  run('20261018-010000-000001', { ws: 'C:\\p\\alpha', cost: { lead: 1, worker: 0.5 } });
  run('20261018-020000-000001', { thread: '20261018-010000-000001', ws: 'C:\\p\\alpha', cost: { lead: 0.25, worker: 0.25 } });
  run('20261018-030000-000001', { ws: 'C:\\p\\alpha\\', cost: null });
  run('20261018-040000-000001', { ws: 'C:\\p\\beta', cost: { lead: 0.1, worker: 0 } });
  const s = costSummary(runs);
  near(s.total, 2.1, 'total');
  assert.equal(s.unmeasured, 1);
  const alpha = s.folders.find((f) => f.folder === 'alpha');
  near(alpha.cost, 2, 'alpha');
  assert.equal(alpha.threads, 2, 'a trailing separator is the same folder');
  assert.equal(alpha.runs, 3);
  assert.equal(alpha.unmeasured, 1);
  const conv = s.threads.find((t) => t.id === '20261018-010000-000001');
  near(conv.cost, 2, 'the conversation adds up its requests');
  assert.equal(conv.runCount, 2);
  assert.equal(s.threads.find((t) => t.id === '20261018-030000-000001').cost, null, 'unmeasured, not $0');
  assert.equal(s.folders[0].folder, 'alpha', 'the most expensive project first');
  // what a new run in a conversation starts from: the earlier requests' cost per role (an answer or a follow-up never restarts at $0)
  const prior = threadCosts(runs, '20261018-010000-000001');
  near(prior.lead, 1.25, 'lead so far');
  near(prior.worker, 0.75, 'worker so far');
  near(threadCosts(runs, '20261018-010000-000001', '20261018-020000-000001').lead, 1, 'a resumed run is not counted twice');
  assert.deepEqual(threadCosts(runs, '20261018-030000-000001'), { lead: null, worker: null }, 'an old unmeasured request is unknown, not free');
  assert.deepEqual(threadCosts(runs, 'no-earlier-request'), { lead: 0, worker: 0 }, 'no earlier request has a known zero contribution');
});
