'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, path, T, ok, types, writeOk, simple, askReply, setup, delegate, done, worker, fence, Conductor } = require('./conductor-test-helpers');

ok('an unusable lead answer is re-asked, then the run goes on', {
  script: {
    lead: [{ reply: 'I think we should maybe create the file.' }, { reply: '```orchestra\n{not json}\n```' }, delegate('Create ok.txt.'), done()],
    worker: [worker('Created ok.txt.', [writeOk])],
  },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
  const invalid = h.of('notice').filter((n) => n.code === 'invalid_decision');
  assert.equal(invalid.length, 2);
  assert.match(invalid[0].message, /no decision block/);
  assert.match(invalid[1].message, /not valid JSON/);
  assert.match(h.prompts().filter((p) => p.role === 'lead' && p.prompt)[1].prompt, /could not be used: no decision block found/);
});


ok('three unusable answers in a row -> the run ends with an error, nothing is dispatched', {
  script: { lead: [{ reply: 'a' }, { reply: 'b' }, { reply: 'c' }], worker: [] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'error');
  assert.match(outcome.text, /did not produce a usable decision/);
  assert.equal(h.of('executor_started').length, 0);
});


ok('"done" while verification fails is sent back to the lead', {
  script: { lead: [done(), delegate('Create ok.txt.'), done()], worker: [worker('Created ok.txt.', [writeOk])] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
  assert.ok(h.of('notice').some((n) => n.code === 'done_verify_failed'));
  assert.match(h.prompts().filter((p) => p.role === 'lead' && p.prompt)[1].prompt, /declared done, but the verify command fails/);
});


ok('"done" without approving the diff is sent back to the lead', {
  script: { lead: [delegate('Create ok.txt.'), done({ approved: false }), done()], worker: [worker('Created ok.txt.', [writeOk])] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
  assert.ok(h.of('notice').some((n) => n.code === 'done_unapproved'));
});


ok('an empty task is refused and re-asked', {
  script: { lead: [delegate('   '), delegate('Create ok.txt.'), done()], worker: [worker('Created ok.txt.', [writeOk])] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.ok(h.of('notice').some((n) => n.code === 'empty_task'));
});

// The lead's question: the first one goes back to it (most are choices it can make itself); one that reaches the person PAUSES the
// run, and their answer goes to the lead in the same run (same terminals, the cost goes on adding up), not as a new run.

test('a question is sent back once, then waits for the person; the answer continues the SAME run, outside the round limit', T, async () => {
  const h = await setup({
    script: { lead: [askReply('Install requests?'), askReply('Which API key should I use?', ['The test key', 'Stop']), delegate('Create ok.txt.'), done()], worker: [worker('Created ok.txt.', [writeOk])] },
    conductor: { maxRounds: 2 },
  });
  try {
    let seen = null;
    h.conductor.on('event', (ev) => {
      if (ev.type !== 'awaiting_answer') return;
      seen = h.conductor.snapshot().awaiting;
      setTimeout(() => h.conductor.answer('The test key, it is in .env'), 50);
    });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
    assert.deepEqual(seen, { kind: 'question', round: 2, question: 'Which API key should I use?', options: ['The test key', 'Stop'] });
    assert.equal(h.of('run_started').length, 1, 'one run from the question to the end');
    const pushed = h.of('notice').filter((n) => n.code === 'ask_pushed_back');
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].question, 'Install requests?');
    assert.equal(h.of('awaiting_answer').length, 1, 'only the second question reached the person');
    assert.equal(h.of('person_answered')[0].answer, 'The test key, it is in .env');
    const toLead = h.of('message_sent').filter((m) => m.role === 'lead').map((m) => m.text);
    assert.match(toLead[1], /was NOT passed on/);
    assert.match(toLead[2], /Your question: Which API key should I use\?[\s\S]*The test key, it is in \.env/);
    assert.equal(h.conductor.snapshot().awaiting, null);
  } finally { h.cleanup(); }
});


test('with autonomy off the first question reaches the person; stopping instead of answering ends the run as stopped', T, async () => {
  const h = await setup({ script: { lead: [askReply('Need the database password')], worker: [] }, conductor: { autonomy: false } });
  try {
    h.conductor.on('event', (ev) => { if (ev.type === 'awaiting_answer') setTimeout(() => h.conductor.stopGraceful(), 50); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'stopped');
    assert.ok(!h.of('notice').some((n) => n.code === 'ask_pushed_back'));
    assert.equal(h.of('awaiting_answer')[0].question, 'Need the database password');
  } finally { h.cleanup(); }
});


test('a note written while the lead waits for an answer IS the answer', T, async () => {
  const h = await setup({ script: { lead: [askReply('Need the key'), delegate('Create ok.txt.'), done()], worker: [worker('Created ok.txt.', [writeOk])] }, conductor: { autonomy: false } });
  try {
    let answered = null;
    h.conductor.on('event', (ev) => { if (ev.type === 'awaiting_answer') setTimeout(() => { answered = h.conductor.addNote('KEY=abc').answered; }, 50); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done', outcome.text);
    assert.equal(answered, true);
    assert.equal(h.of('person_answered')[0].answer, 'KEY=abc');
  } finally { h.cleanup(); }
});

// A real run: Codex ended every turn at once with "out of credits"; the app called it "no report" and kept trying.

ok('the worker\'s account out of credits ends the run at once and says so; nothing is retried', {
  script: { lead: [delegate('a'), delegate('b')], worker: [{ error: 'Your workspace is out of credits. Add credits to continue.' }, worker('never reached')] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'quota');
  assert.match(outcome.text, /^worker: .*out of credits/);
  assert.equal(h.prompts().filter((p) => p.role === 'worker' && p.line).length, 1, 'the worker was asked once');
  assert.equal(h.prompts().filter((p) => p.role === 'lead' && p.line).length, 1, 'the lead was not asked again');
});

// Cost brief 2026-10-29 §5.6: a usage limit that lifts within hours no longer throws away the run.
test('a usage limit that resets soon is waited out and the same task is sent again; one that resets in days still ends the run', { timeout: 120000 }, async () => {
  const soon = await setup({ script: { lead: [delegate('a'), done()], worker: [{ error: "You've hit your usage limit. Try again at Jan 1st, 2026 1:00 AM." }, worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] } });
  try {
    soon.conductor.quotaGraceMs = 10;
    const outcome = await soon.conductor.run();
    assert.equal(outcome.status, 'done', outcome.text);
    assert.equal(soon.of('notice').filter((e) => e.code === 'quota_wait').length, 1);
    assert.equal(soon.of('notice').filter((e) => e.code === 'quota_resumed').length, 1);
    assert.equal(soon.prompts().filter((p) => p.role === 'worker' && p.line).length, 2, 'the same task, sent again');
  } finally { soon.cleanup(); }
  const later = await setup({ script: { lead: [delegate('a'), delegate('b')], worker: [{ error: "You've hit your usage limit. Try again at Dec 31st, 2099 1:00 AM." }, worker('never reached')] } });
  try {
    const outcome = await later.conductor.run();
    assert.equal(outcome.status, 'quota');
    assert.equal(later.of('notice').filter((e) => e.code === 'quota_wait').length, 0);
  } finally { later.cleanup(); }
});

// ---- limits and controls -----------------------------------------------------------------------
