'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, delegate, done, worker } = require('./helpers');
const { AgentSession } = require('../src/pty-session');

test('dialog selection must remain stable before Enter; a partial redraw cannot approve another option', async () => {
  const screen = (selected) => `Quick safety check\n ${selected === 1 ? '❯' : ' '} No, exit\n ${selected === 2 ? '❯' : ' '} Yes, I trust this folder\n Enter to confirm · Esc to cancel`;
  let selected = 2;
  const writes = [];
  const session = { state: 'ready', screenDisposed: false, settledDialog: AgentSession.prototype.settledDialog, screenText: () => screen(selected), pty: { write: (keys) => {
    writes.push(keys);
    if (keys === '\x1b[B') selected = 2;
    else { assert.equal(keys, '\r'); assert.equal(selected, 2); }
  } } };
  const redraw = setTimeout(() => { selected = 1; }, 50);
  try {
    const result = await AgentSession.prototype.answerDialogChecked.call(session, 2);
    assert.deepEqual(result, { pressed: 2 });
    assert.deepEqual(writes, ['\x1b[B', '\r'], 'the transient selection was not confirmed');
  } finally { clearTimeout(redraw); }
});

test('mid-turn native permission pauses the saved run and resumes the same pending turn', { timeout: 60000 }, async () => {
  const h = await setup({
    script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('created ok.txt', [{ tool: 'Write', path: 'ok.txt', content: 'x' }], { notify: 2200 })] },
    lead: { engine: 'codex' }, worker: { engine: 'claude' },
  });
  try {
    const permission = new Promise((resolve) => h.conductor.on('event', (e) => {
      if (e.type === 'notice' && e.code === 'dialog_waiting' && e.role === 'worker') queueMicrotask(() => resolve(h.sessions.worker.pending));
    }));
    const running = h.conductor.run();
    const originalPending = await permission;
    assert.equal(h.conductor.model.state, 'PAUSED');
    const state = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'state.json'), 'utf8'));
    assert.equal(state.model.state, 'PAUSED');
    assert.equal(state.model.pauseReason, 'waiting_person');
    assert.equal(originalPending.accepted, true);
    const outcome = await running;
    assert.equal(outcome.status, 'done');
    assert.equal(h.of('executor_started').length, 1);
    assert.equal(h.of('executor_finished')[0].ok, true);
    assert.equal(h.prompts().filter((p) => p.role === 'worker' && p.line).length, 1, 'no replacement task was typed');
    const moves = h.conductor.model.m.transitions;
    assert.ok(moves.some((m) => m.from === 'WORKERS_RUNNING' && m.to === 'PAUSED'));
    assert.ok(moves.some((m) => m.from === 'PAUSED' && m.to === 'WORKERS_RUNNING'));
    assert.equal(h.sessions.worker.pending, null);
    // what held the run is recorded: the agent said it waits for someone, the screen, and how long it waited
    const waiting = h.of('notice').find((n) => n.code === 'dialog_waiting');
    assert.equal(waiting.seen_by, 'agent');
    assert.equal(typeof waiting.screen_tail, 'string');
    if (waiting.screen_tail) assert.ok(waiting.evidence && waiting.evidence.ref, 'the whole screen is archived as evidence');
    const cleared = h.of('notice').find((n) => n.code === 'dialog_cleared');
    assert.ok(Number.isFinite(cleared.waited_ms) && cleared.waited_ms > 0);
  } finally { h.cleanup(); }
});

// Run 20261122-043408: the lead's terminal stood 54 minutes on a dialog and the log could not say which. Now the notice carries the
// parsed question and options, the last screen lines and the archived screen; the wait's length comes with dialog_cleared.
test('a dialog in front of the lead\'s next message is recorded with its question, options and screen, and how long it held the run', { timeout: 60000 }, async () => {
  const h = await setup({
    script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('created ok.txt', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
    lead: { engine: 'codex' }, leadEnv: { FAKE_DIALOG_AFTER_TURN: '1' },
  });
  try {
    h.conductor.on('event', (e) => { if (e.type === 'notice' && e.code === 'dialog_waiting') setTimeout(() => h.sessions.lead.write('\r'), 1500); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done', outcome.text);
    const waiting = h.of('notice').find((n) => n.code === 'dialog_waiting');
    assert.ok(waiting, 'the run waited for the person');
    assert.equal(waiting.role, 'lead');
    assert.equal(waiting.seen_by, 'screen');
    assert.ok(waiting.dialog && waiting.dialog.question, 'the question the terminal asked');
    assert.ok(waiting.dialog.options.length >= 2, 'and its options');
    assert.ok(waiting.screen_tail.length > 0);
    assert.ok(fs.existsSync(path.join(h.conductor.runDir, waiting.evidence.ref)), 'the screen is archived');
    const cleared = h.of('notice').find((n) => n.code === 'dialog_cleared');
    assert.ok(cleared.waited_ms >= 1000, `waited ${cleared.waited_ms} ms`);
  } finally { h.cleanup(); }
});

test('run-forensics says how long a terminal waited for a person and what it asked; an old log says it was not recorded', () => {
  const { analyseSnapshot } = require('../src/run-forensics');
  const at = (min) => new Date(Date.UTC(2026, 10, 22, 10, min)).toISOString();
  const log = (events) => Buffer.from(events.map((e, i) => JSON.stringify({ v: 1, seq: i + 1, ...e })).join('\n') + '\n');
  const base = [{ ts: at(0), type: 'run_started', goal: 'g' }];
  const now = analyseSnapshot(log([...base,
    { ts: at(1), type: 'notice', code: 'dialog_waiting', role: 'lead', seen_by: 'screen', dialog: { question: 'Approaching rate limits. Switch to a smaller model?', options: ['Switch', 'Keep current model'] }, screen_tail: '...' },
    { ts: at(55), type: 'notice', code: 'dialog_cleared', role: 'lead', waited_ms: 54 * 60000 }]), 'r1');
  assert.ok(now.findings.some((f) => f.level === 'warn' && /lead's terminal waited 54(\.0)? min for a person: `Approaching rate limits\. Switch to a smaller model\?` \[Switch \| Keep current model\] \(seen by screen\)/.test(f.text)), JSON.stringify(now.findings));
  const old = analyseSnapshot(log([...base,
    { ts: at(1), type: 'notice', code: 'dialog_waiting', role: 'lead' }, { ts: at(56), type: 'notice', code: 'dialog_cleared', role: 'lead' }]), 'r2');
  assert.ok(old.findings.some((f) => /waited 55(\.0)? min for a person: what it showed was not recorded/.test(f.text)), JSON.stringify(old.findings));
  const short = analyseSnapshot(log([...base,
    { ts: at(1), type: 'notice', code: 'dialog_waiting', role: 'worker' }, { ts: at(1), type: 'notice', code: 'dialog_cleared', role: 'worker', waited_ms: 5000 }]), 'r3');
  assert.ok(!short.findings.some((f) => /waited/.test(f.text)), 'a wait under a minute is not a finding');
});
