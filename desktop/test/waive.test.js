'use strict';
require('../scripts/test-sandbox').root();
// A requirement the person no longer wants is "waived" in the lead's done checklist, not met. A real run (scope scenario,
// 2026-10-21) looped to its round limit without it: the person said the README change was not needed, the lead honestly kept it
// unmet, and "done" was refused every time. Only the person's words can drop a requirement. Real PTYs with the fake agents.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, fence, delegate, worker } = require('./helpers');

const T = { timeout: 120000 };
const writeOk = { tool: 'Write', path: 'ok.txt', content: 'ok' };
const ask = { reply: fence({ decision: 'ask', summary: 'unsure', task: '', title: '', approved: false, question: 'Do you still want the README change?', options: ['yes', 'no'] }) };
const doneWaiving = { reply: fence({ decision: 'done', summary: 'ok', task: '', title: '', approved: true, checklist: [
  { item: 'ok.txt exists', met: true, evidence: 'ok.txt' },
  { item: 'README says changed', met: false, waived: true, waiverMessageId: 'm-002', evidence: 'the person: "README 不用改了"' },
] }) };
const prompts = (h) => h.prompts().filter((p) => p.role === 'lead' && p.prompt).map((p) => p.prompt);

test('after the person dropped a requirement, done with it waived is accepted, and the report lists it', T, async () => {
  const h = await setup({
    script: { lead: [delegate('Create ok.txt.'), ask, doneWaiving], worker: [worker('Created ok.txt.', [writeOk])] },
    conductor: { autonomy: false },
  });
  try {
    h.conductor.on('event', (e) => { if (e.type === 'awaiting_answer') setTimeout(() => h.conductor.answer('README 不用改了'), 50); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    assert.deepEqual(h.of('notice').filter((n) => n.code === 'done_waived').map((n) => n.items), [['README says changed']]);
    const report = h.of('delivery_report')[0].report;
    assert.ok(report.open.some((o) => /按你的意思没有做：README says changed/.test(o)), report.open.join('\n'));
    assert.ok(!report.open.some((o) => /核对未通过/.test(o)));
  } finally { h.cleanup(); }
});

test('a requirement waived without a word from the person is sent back; met later, done is accepted', T, async () => {
  const h = await setup({
    script: {
      lead: [delegate('Create ok.txt.'), doneWaiving, { reply: fence({ decision: 'done', summary: 'ok', task: '', title: '', approved: true, checklist: [{ item: 'ok.txt exists', met: true, evidence: 'ok.txt' }] }) }],
      worker: [worker('Created ok.txt.', [writeOk])],
    },
  });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    assert.equal(h.of('notice').filter((n) => n.code === 'done_waived_unheard').length, 1);
    assert.match(prompts(h)[2], /Only the person can drop a requirement, and they have said nothing in this run/);
  } finally { h.cleanup(); }
});

test('AT21: legacy personSpoke with no matching person message never authorizes a waiver', T, async () => {
  const met = { reply: fence({ decision: 'done', approved: true, summary: 'ok', checklist: [{ item: 'ok.txt exists', met: true, evidence: 'ok.txt' }] }) };
  const h = await setup({ script: { lead: [delegate('Create ok.txt.'), doneWaiving, met], worker: [worker('Created ok.txt.', [writeOk])] } });
  try {
    h.conductor.st.personSpoke = 99;
    const result = await h.conductor.run(); assert.equal(result.status, 'done');
    assert.equal(h.of('notice').filter(e => e.code === 'done_waived_unheard').length, 1);
    assert.equal(h.of('notice').filter(e => e.code === 'done_waived').length, 0);
    assert.match(prompts(h)[2], /personSpoke count is not a waiver/);
  } finally { h.cleanup(); }
});
