'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pty = require('@lydell/node-pty');
const { AgentSession } = require('../src/pty-session');

// 2026-11-06 (run 20261106-194732-396000): the Lead "exited before it was ready" with exit code -1, an empty screen and no process.
// node-pty had failed its ConPTY connection: its 5 s connect timer runs on the main thread, which was busy with folder snapshots,
// so the CLI was never started. Such a connection is opened again; a terminal whose CLI really ran and ended is not.
function fakeTerm({ fail, output = '' }) {
  const ev = new EventEmitter();
  const term = {
    pid: fail ? 0 : 4242,
    onData: (cb) => ev.on('data', cb), onExit: (cb) => ev.on('exit', cb),
    write() {}, resize() {}, kill() { setImmediate(() => ev.emit('exit', { exitCode: 1 })); },
  };
  setTimeout(() => {
    if (output) ev.emit('data', output);
    if (fail || output) ev.emit('exit', { exitCode: fail ? -1 : 1 });
  }, 20);
  return term;
}

function session(plan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-reconnect-'));
  const launch = { file: 'claude', args: [], cwd: dir, env: {}, testOverride: true,
    sideChannel: { kind: 'claude', events: path.join(dir, 'events.jsonl'), audit: path.join(dir, 'audit.jsonl'), sessionId: 's1' } };
  const spawned = [];
  const real = pty.spawn;
  pty.spawn = () => { const t = fakeTerm(plan[spawned.length] || {}); spawned.push(t); return t; };
  const s = new AgentSession({ role: 'lead', engine: 'claude', launch });
  const restore = () => { pty.spawn = real; try { s.kill(); } catch { /* gone */ } fs.rmSync(dir, { recursive: true, force: true }); };
  return { s, spawned, restore };
}
const until = async (fn) => { for (let n = 0; n < 100 && !fn(); n++) await new Promise((r) => setTimeout(r, 20)); assert.ok(fn(), 'condition became true'); };

test('a ConPTY connection that failed before the CLI started is opened again and the terminal keeps starting', async () => {
  const { s, spawned, restore } = session([{ fail: true }, {}]);
  try {
    const reconnects = [];
    s.on('pty_reconnect', (x) => reconnects.push(x));
    s.start();
    await until(() => spawned.length === 2);
    assert.equal(s.state, 'starting');
    assert.equal(s.unexpectedExit, undefined);
    assert.equal(reconnects.length, 1);
    assert.equal(reconnects[0].exitCode, -1);
    assert.equal(s.pty, spawned[1]);
  } finally { restore(); }
});

test('repeated connection failures stop after the retries and are reported as an exit before ready', async () => {
  const { s, spawned, restore } = session([{ fail: true }, { fail: true }, { fail: true }, {}]);
  try {
    s.start();
    const wait = s.waitReady(5000);
    await assert.rejects(wait, /exited before it was ready/);
    assert.equal(spawned.length, 3);
    assert.equal(s.state, 'exited');
    assert.equal(s.exitBeforeReady.exitCode, -1);
  } finally { restore(); }
});

test('a CLI that started and printed something before ending is not started again', async () => {
  const { s, spawned, restore } = session([{ output: 'Error: bad flag\r\n' }, {}]);
  try {
    s.start();
    await until(() => s.state === 'exited');
    assert.equal(spawned.length, 1);
    assert.equal(s.unexpectedExit.exitCode, 1);
  } finally { restore(); }
});
