'use strict';
require('../scripts/test-sandbox').root();
// Fast mode (fast-mode.js): the goal goes to the Worker as written, the App checks it, and the Lead joins only when needed.
// Real PTYs with the fake agents (see helpers.js); the verify command passes iff ok.txt exists.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, worker, v2delegate, v2finish, reviewMet } = require('./helpers');
const { needsPerson } = require('../src/fast-mode');

const T = { timeout: 120000 };
const prompts = (h, role) => h.prompts().filter((p) => p.role === role && p.prompt).map((p) => p.prompt);

test('checks pass and the change is small: done without a single Lead turn, the goal reached the Worker as written', T, async () => {
  const h = await setup({ script: { lead: [], worker: [worker('Created ok.txt.\n\nNEEDS THE PERSON: none', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] }, conductor: { mode: 'fast' } });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    assert.match(outcome.text, /fast mode: the App checks passed, 1 file\(s\) changed, no Lead review/);
    assert.equal(prompts(h, 'lead').length, 0, 'the Lead was never asked');
    assert.match(prompts(h, 'worker')[0], /Make ok\.txt exist\./);
    assert.equal(h.of('fast_accepted').length, 1);
    assert.equal(h.of('commit').filter((c) => c.sha).length, 1, 'the round is committed as in every mode');
    assert.equal(h.of('verify_result').at(-1).status, 'pass');
  } finally { h.cleanup(); }
});

test('checks fail: the Lead takes over with its full rules and reviews the first pass as a batch', T, async () => {
  const h = await setup({
    script: {
      lead: [v2delegate('Create ok.txt containing x.', { first: false, review: reviewMet({ status: 'not_met', evidenceRefs: [], basis: 'the App check failed' }) }), v2finish()],
      worker: [worker('Created okay.txt.', [{ tool: 'Write', path: 'okay.txt', content: 'x' }]), worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])],
    },
    conductor: { mode: 'fast' },
  });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done', outcome.text);
    const escalated = h.of('notice').find((e) => e.code === 'fast_escalated');
    assert.ok(escalated && escalated.reasons.includes('the App checks failed'), JSON.stringify(escalated));
    const first = prompts(h, 'lead')[0];
    assert.match(first, /FAST MODE: the App handed the goal above to the Worker as written/);
    assert.match(first, /GOAL:\s*\nMake ok\.txt exist\./, 'the rules and goal the Lead never saw come first');
    assert.equal((first.match(/\[orchestra:[^\]]+:lead:\d+\]/g) || []).length, 1, 'one marker');
    assert.equal(h.of('fast_accepted').length, 0);
  } finally { h.cleanup(); }
});

test('no check to accept the work by: fast mode is not used, the Lead plans and reviews as usual', T, async () => {
  const h = await setup({
    script: { lead: [v2delegate('Create ok.txt.'), v2finish('succeeded', { review: reviewMet({ evidenceRefs: ['{{lastDiff}}'] }) })], worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
    verify: '', conductor: { mode: 'fast', autoChecks: false },
  });
  try {
    const outcome = await h.conductor.run();
    assert.ok(h.of('notice').some((e) => e.code === 'fast_unavailable'));
    assert.equal(prompts(h, 'lead').length >= 1, true, 'the Lead planned');
    assert.equal(h.of('fast_accepted').length, 0);
    assert.equal(outcome.status, 'done', outcome.text);
  } finally { h.cleanup(); }
});

// Real App 2026-10-29: a note written while the Worker worked was answered "continue" by a Lead that knew nothing of the run, the
// checks passed, and fast mode ended the run without the note's extra request.
test('a note written during the first pass waits for the Lead, and the run cannot end without the Lead seeing it', T, async () => {
  const h = await setup({
    script: {
      lead: [v2finish('succeeded', { review: reviewMet({ evidenceRefs: ['{{lastCheck}}', '{{lastDiff}}'] }) })],
      worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }], { delay: 2500 })],
    },
    conductor: { mode: 'fast' },
  });
  try {
    let noted = false;
    h.conductor.on('event', (e) => { if (e.type === 'executor_started' && !noted) { noted = true; setTimeout(() => h.conductor.addNote('Also add a README line.'), 300); } });
    const outcome = await h.conductor.run();
    const escalated = h.of('notice').find((e) => e.code === 'fast_escalated');
    assert.ok(escalated && escalated.reasons.includes('the person sent a note during the run'), JSON.stringify(escalated));
    assert.equal(h.of('lead_consult').length, 0, 'no consult with a Lead that has not taken over');
    const leadPrompts = prompts(h, 'lead');
    assert.equal(leadPrompts.length, 1);
    assert.match(leadPrompts[0], /Also add a README line\./, 'the note reaches the Lead with the hand-over');
    assert.equal(h.of('fast_accepted').length, 0);
    assert.notEqual(outcome.status, 'error', outcome.text);
  } finally { h.cleanup(); }
});

test('a report that names a step for the person is not accepted alone', () => {
  assert.equal(needsPerson('Done.\n\nNEEDS THE PERSON: run `npm login` once'), true);
  for (const r of ['Done.', 'NEEDS THE PERSON: none', 'NEEDS THE PERSON: 无。', 'NEEDS THE PERSON:', 'NEEDS THE PERSON: Nothing.']) assert.equal(needsPerson(r), false, r);
});
