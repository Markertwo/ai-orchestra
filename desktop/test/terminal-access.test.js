'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const { TerminalManager } = require('../src/terminal-manager');
const { terminalSession, terminalRoles, isTerminalReply } = require('../src/terminal-access');
const { queueTerminalOutput } = require('../src/terminal-output');

function managerFixture() {
  const manager = Object.create(TerminalManager.prototype);
  const writes = [];
  const worker = { buffer: 'W2 retained output', write: data => writes.push(data), resize() {}, state: 'ready' };
  manager.sessions = { lead: { state: 'ready' }, worker: { state: 'ready' }, 'worker-2': worker, injected: worker };
  manager.workerRegistry = { has: role => role === 'worker-2' };
  manager.running = false;
  return { manager, worker, writes };
}

test('registered extra terminals accept snapshots and device replies; arbitrary keys are rejected', () => {
  const { manager, worker, writes } = managerFixture();
  assert.equal(terminalSession(manager, 'worker-2'), worker);
  assert.deepEqual(terminalRoles(manager), ['lead', 'worker', 'worker-2']);
  assert.equal(manager.snapshot('worker-2'), 'W2 retained output');
  assert.equal(manager.write('worker-2', '\x1b[1;1R', 'terminal'), true);
  assert.deepEqual(writes, ['\x1b[1;1R']);
  for (const role of ['injected', '__proto__', 'worker-99']) {
    assert.equal(manager.write(role, 'arbitrary'), false);
    assert.equal(manager.snapshot(role), '');
  }
  worker.dialog = { kind: 'approval' };
  assert.equal(manager.write('worker-2', 'yes', 'person'), false);
  assert.equal(manager.write('worker-2', '\x1b[O', 'terminal'), true);
  assert.equal(isTerminalReply('\x1b]52;secret\x07', 'terminal'), false);
  // the Antigravity CLI's start-up queries (DECRQM 2026/2027, kitty keyboard flags) are answered by the window's terminal
  assert.equal(isTerminalReply('\x1b[?2026;2$y\x1b[?2027;0$y\x1b[?0u', 'terminal'), true);
  assert.equal(isTerminalReply('\x1b[?2026;2$y', 'person'), false, 'only the terminal itself answers');
  assert.equal(isTerminalReply('\x1b[?0uyes', 'terminal'), false, 'a reply followed by text is typing');
});

test('new seat output has no undefined prefix; hidden and superseded displays do not receive it', async () => {
  const sent = [];
  const sess = { sid: 's1', pending: {} };
  const ctx = {
    active: 's1', sessions: new Map([['s1', sess]]), hidden: false,
    win: { isDestroyed: () => false, isVisible: () => true }, flushTimer: null,
  };
  const send = (_ctx, _channel, value) => sent.push(value);
  queueTerminalOutput(ctx, sess, 'worker-2', 'first', send);
  queueTerminalOutput(ctx, sess, 'worker-2', ' second', send);
  await Promise.resolve();
  assert.deepEqual(sent, [{ role: 'worker-2', data: 'first second', sid: 's1' }]);
  assert.equal(ctx.flushTimer, null);
  queueTerminalOutput(ctx, sess, 'worker-2', 'hidden', send);
  ctx.hidden = true;
  await Promise.resolve();
  assert.equal(sent.length, 1);
});
