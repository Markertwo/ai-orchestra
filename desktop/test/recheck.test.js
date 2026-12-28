'use strict';
require('../scripts/test-sandbox').root();
// Adjacent failure paths found while rechecking the outside-review fixes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { AgentSession } = require('../src/pty-session');
const { TerminalManager } = require('../src/terminal-manager');
const { Conductor } = require('../src/conductor');
const { sessionDirForTest } = require('./hook-fixtures');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orch-recheck-'));
function session() {
  const s = new AgentSession({ role: 'lead', engine: 'codex', launch: { cwd: tmp(), sideChannel: { kind: 'codex' } }, settleMs: 0, acceptMs: 5000, clearLooks: 1 });
  s.state = 'idle';
  s.readyAt = Date.now() - 1000;
  const writes = [];
  s.pty = { write: (text) => writes.push(text) };
  s.typedOnScreen = () => true;                  // a real program shows what was typed in its input box
  s.watcher = new EventEmitter();
  s.watcher.expect = () => {};
  s.deliver = (_text, marker) => marker;
  return { s, writes };
}

test('a message-delivery failure releases the pending turn, so the same terminal can be used again', async () => {
  const { s } = session();
  const delivery = s.deliver;
  try {
    s.deliver = () => { throw new Error('disk full'); };
    await assert.rejects(s.submit('first', { marker: 'first' }), /disk full/);
    assert.equal(s.pending, null);
    assert.equal(s.state, 'idle');
    s.deliver = delivery;
    const next = s.submit('second', { marker: 'second' });
    await wait(0);
    s.finish(null, 'done', { text: 'ok' });
    assert.equal((await next).text, 'ok');
  } finally { s.finish(null, 'done', { text: 'test cleanup' }); s.release(); }
});

test('the delayed Enter of a finished turn cannot submit the next turn early', async () => {
  const { s, writes } = session();
  try {
    const first = s.submit('first', { marker: 'first' });
    const rejected = assert.rejects(first, /cancelled/);
    await wait(100);
    s.finish(new Error('cancelled'), 'aborted');
    await rejected;
    const second = s.submit('second', { marker: 'second' });
    await wait(325); // first Enter would be due, second Enter is not due yet
    assert.equal(writes.filter((text) => text === '\r').length, 0, 'the first turn must not send Enter for the second');
    s.finish(null, 'done', { text: 'ok' });
    await second;
    await wait(120);
    assert.equal(writes.filter((text) => text === '\r').length, 0, 'a completed second turn has no pending Enter either');
  } finally { s.finish(null, 'done', { text: 'test cleanup' }); s.release(); }
});

test('a terminal write failure releases the turn and all its timers', async () => {
  const { s } = session();
  try {
    s.pty.write = () => { throw new Error('terminal pipe closed'); };
    await assert.rejects(s.submit('first', { marker: 'first' }), /terminal pipe closed/);
    assert.equal(s.pending, null);
    assert.equal(s.state, 'idle');
    s.pty.write = () => {};
    const next = s.submit('second', { marker: 'second' });
    await wait(0);
    s.finish(null, 'done', { text: 'ok' });
    await next;
  } finally { s.finish(null, 'done', { text: 'test cleanup' }); s.release(); }
});

test('aborting a typed message before its delayed Enter never submits it afterwards', async () => {
  const { s, writes } = session();
  try {
    const sent = s.submit('first', { marker: 'first' });
    const rejected = assert.rejects(sent, /aborted/);
    await wait(0);
    s.abortTurn(30);
    await rejected;
    await wait(450);
    assert.ok(writes.includes('\x1b'));
    assert.equal(writes.filter((text) => text === '\r').length, 0);
  } finally { s.finish(null, 'done', { text: 'test cleanup' }); s.release(); }
});

for (const ending of ['timeout', 'abort']) {
  test(`${ending} still releases a turn when writing Esc to the closing terminal fails`, async () => {
    const { s } = session();
    try {
      const sent = s.submit('first', { marker: 'first' });
      const rejected = assert.rejects(sent, /no reply|aborted/);
      await wait(0);
      s.pty.write = () => { throw new Error('terminal pipe closed before its exit event'); };
      assert.doesNotThrow(() => {
        if (ending === 'timeout') s.finish(new Error('no reply'), 'timeout');
        else s.abortTurn(10);
      });
      await rejected;
      assert.equal(s.pending, null);
    } finally { s.finish(null, 'done', { text: 'test cleanup' }); s.release(); }
  });
}

test('a dialog appearing between typing and Enter is never answered by the app', async () => {
  const { s, writes } = session();
  let dialog = false;
  s.dialogShowing = () => dialog;
  try {
    const sent = s.submit('first', { marker: 'first' });
    await wait(0);
    dialog = true;
    await wait(450);
    assert.equal(writes.filter((text) => text === '\r').length, 0);
    dialog = false;
    await wait(150);
    assert.equal(writes.filter((text) => text === '\r').length, 1, 'only after the person dismissed the dialog');
    s.finish(null, 'done', { text: 'ok' });
    await sent;
  } finally { s.finish(null, 'done', { text: 'test cleanup' }); s.release(); }
});

for (const action of ['kill', 'closeTerminals', 'shutdown']) {
  test(`${action} cancels terminal starts that are queued behind another start`, async () => {
    const root = tmp();
    const m = new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: sessionDirForTest(root), overrides: {} });
    let release;
    let starts = 0;
    m.openTerminals = async (_cfg, _signature, signal) => {
      starts++;
      if (starts === 1) await new Promise((resolve) => { release = resolve; });
      if (signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
      return { open: true };
    };
    const cfg = { workspace: root, lead: { engine: 'claude' }, worker: { engine: 'codex' } };
    const first = m.startTerminals(cfg);
    const second = m.startTerminals(cfg);
    const settled = Promise.allSettled([first, second]);
    const closing = m[action]();
    release();
    await closing;
    const results = await settled;
    assert.equal(starts, 1, 'the queued start must never create a new pair of terminals');
    assert.ok(results.every((r) => r.status === 'rejected' && r.reason.cancelled));
  });
}

function repo() {
  const root = tmp();
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  const git = (...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'recheck'], ['user.email', 'recheck@localhost'], ['commit.gpgsign', 'false']]) git('config', key, value);
  fs.writeFileSync(path.join(ws, '.gitignore'), '/shape/ignored.txt\n');
  fs.writeFileSync(path.join(ws, 'shape'), 'original file');
  git('add', '-A'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('rm', '-q', 'shape');
  fs.mkdirSync(path.join(ws, 'shape'));
  fs.writeFileSync(path.join(ws, 'shape', 'child.txt'), 'the run replaced a file with a directory');
  git('add', '-A'); git('commit', '-qm', 'round 1: replace file with directory');
  const final = git('rev-parse', 'HEAD');
  const runsDir = path.join(root, 'runs');
  fs.mkdirSync(path.join(runsDir, 'r1'), { recursive: true });
  fs.writeFileSync(path.join(runsDir, 'r1', 'log.jsonl'), [
    { type: 'run_started', workspace: ws, base_head: base }, { type: 'run_finished', final_head: final },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  return { ws, base, final, git, m: new TerminalManager({ runsDir, sessionsDir: sessionDirForTest(root), overrides: {} }) };
}

test('undo allows a file-to-directory change when every file to be removed belongs to the run', async () => {
  const h = repo();
  assert.equal((await h.m.undoRun('r1')).resetTo, h.base);
  assert.equal(fs.readFileSync(path.join(h.ws, 'shape'), 'utf8'), 'original file');
});

test('undo still protects an ignored user file inside a directory that must become a file again', async () => {
  const h = repo();
  fs.writeFileSync(path.join(h.ws, 'shape', 'ignored.txt'), 'user data after the run');
  await assert.rejects(h.m.undoRun('r1'), /不受 git 跟踪的文件/);
  assert.equal(fs.readFileSync(path.join(h.ws, 'shape', 'ignored.txt'), 'utf8'), 'user data after the run');
  assert.equal(h.git('rev-parse', 'HEAD'), h.final);
});

test('an actively running task cannot be discarded as if it were an interrupted task', () => {
  const root = tmp();
  const runsDir = path.join(root, 'runs');
  const dir = path.join(runsDir, 'active');
  fs.mkdirSync(dir, { recursive: true });
  const state = { status: 'running', config: { workspace: root }, baseHead: 'base', checkpointHead: 'base' };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(dir, 'log.jsonl'), '');
  const m = new TerminalManager({ runsDir, sessionsDir: sessionDirForTest(root), overrides: {} });
  m.running = true;
  m.conductor = { runId: 'active' };
  assert.throws(() => m.discardRun('active'), /正在|in progress/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), state);
  assert.equal(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8'), '');
});

function confirmingConductor() {
  const root = tmp();
  new (require('../src/folder-history').FolderHistory)(root).ensure();
  const c = new Conductor({ workspace: root, goal: 'test', runsDir: path.join(root, '.tmp', 'runs'), confirm: true, sessions: {}, roles: {} });
  c.st.phase = 'worker';
  c.st.pendingTask = { task: 'do the work', title: 'test' };
  c.workerStep = async () => ({ status: 'dispatched' });
  return c;
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve({ status: 'hung' }), 300); })]);
  } finally { clearTimeout(timer); }
}

test('confirmation is ready to receive an answer as soon as its event is published', async () => {
  const c = confirmingConductor();
  let received;
  c.on('event', (e) => { if (e.type === 'awaiting_confirmation') received = c.respond(true); });
  try {
    assert.equal((await bounded(c.loop())).status, 'dispatched');
    assert.equal(received, true);
    assert.equal(c.confirmResolver, null);
  } finally { c.respond(false); }
});

test('stop as the confirmation is shown releases the wait immediately', async () => {
  const c = confirmingConductor();
  c.on('event', (e) => { if (e.type === 'awaiting_confirmation') c.stopGraceful(); });
  try {
    assert.equal((await bounded(c.loop())).status, 'stopped');
    assert.equal(c.confirmResolver, null);
  } finally { c.respond(false); }
});

test('a stop while the lead finishes does not enter a new confirmation wait', async () => {
  const c = confirmingConductor();
  c.st.phase = 'lead';
  c.saveState = () => {};
  c.leadStep = async () => {
    c.stopGraceful();
    return { decision: 'delegate', summary: 'ready', task: 'do the work', title: 'test', approved: false };
  };
  const confirmations = [];
  c.on('event', (e) => { if (e.type === 'awaiting_confirmation') confirmations.push(e); });
  try {
    assert.equal((await bounded(c.loop())).status, 'stopped');
    assert.equal(confirmations.length, 0);
    assert.equal(c.confirmResolver, null);
  } finally { c.respond(false); }
});
