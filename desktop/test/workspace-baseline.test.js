'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), { EventEmitter } = require('node:events');
const { Conductor } = require('../src/conductor'), gitops = require('../src/gitops');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'baseline-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessions = Object.fromEntries(['lead', 'worker'].map(role => [role, Object.assign(new EventEmitter(), { usage: {}, state: 'ready', observed: {}, submits: 0 })]));
  for (const [role, session] of Object.entries(sessions)) {
    session.agentRef = () => ({ engine: role === 'lead' ? 'codex' : 'claude', id: `baseline-${role}` });
  }
  const roles = { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } };
  const c = new Conductor({ workspace, runsDir: path.join(root, 'runs'), sessions, roles, goal: 'one scoped change', autoChecks: false });
  return { c, workspace, sessions, root };
}
test('AT29: original dirty contents are a separate baseline and checkpointing never expands into the parent repository', async t => {
  const f = await fixture(t), parent = path.resolve(__dirname, '../..'), parentHead = (await gitops.snapshot(parent)).head;
  fs.writeFileSync(path.join(f.workspace, 'human.txt'), '原有修改');
  await f.c.prepareNew();
  assert.equal(f.c.st.baseline.head, null); assert.equal(f.c.st.baseline.changed['human.txt'], sha('原有修改'));
  assert.equal(f.c.st.baseline.checkpointHead, f.c.st.baseHead); assert.equal(f.c.st.baseline.kind, 'original_workspace');
  assert.equal(fs.readFileSync(path.join(f.workspace, 'human.txt'), 'utf8'), '原有修改');
  assert.equal((await gitops.snapshot(parent)).head, parentHead); assert.equal((await gitops.uncommitted(f.workspace)).length, 0);
  assert.equal(Object.values(f.c.facts.state.items).filter(e => e.kind === 'diff').length, 0);
  assert.equal(f.c.evidence.readSource(f.c.st.baseline.evidence.sourceId).status, 'ok');
});
test('AT29: external changes pause before dispatch, are archived first, and only an exact trusted choice can keep a separate checkpoint', async t => {
  const f = await fixture(t); await f.c.prepareNew(); const prior = f.c.st.checkpointHead;
  fs.writeFileSync(path.join(f.workspace, 'external.txt'), 'user change');
  f.c.on('event', e => { if (e.type !== 'workspace_change') return;
    assert.equal(f.c.model.state, 'PAUSED'); assert.equal(f.sessions.worker.submits, 0);
    assert.equal(f.c.evidence.readSource(e.evidence.sourceId).status, 'ok');
    assert.equal(f.c.respond(true), false); assert.equal(f.c.answer('keep'), false);
    assert.equal(f.c.resolveWorkspaceChange('stale', 'keep'), false);
    setImmediate(() => assert.equal(f.c.resolveWorkspaceChange(e.change_id, 'keep'), true));
  });
  assert.equal(await f.c.checkWorkspaceStable('before_worker'), true);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'external.txt'), 'utf8'), 'user change');
  assert.notEqual(f.c.st.checkpointHead, prior); assert.equal(f.c.st.externalBaselines[0].producer, 'external_or_unknown');
  assert.equal(f.c.st.externalBaselines[0].decision, 'person_kept'); assert.equal((await gitops.uncommitted(f.workspace)).length, 0);
  assert.equal(Object.values(f.c.facts.state.items).filter(e => e.kind === 'diff').length, 0, 'foreign checkpoint is never a Worker-produced evidence fact');
  assert.equal(await f.c.checkWorkspaceStable('before_worker'), true);
});
test('AT29: a late keep response cannot accept newer unseen bytes; stopping preserves all external work', async t => {
  const f = await fixture(t); await f.c.prepareNew(); const original = f.c.st.checkpointHead;
  fs.writeFileSync(path.join(f.workspace, 'external.txt'), 'first'); let dialogs = 0;
  f.c.on('event', e => { if (e.type !== 'workspace_change') return;
    if (++dialogs === 1) { fs.writeFileSync(path.join(f.workspace, 'external.txt'), 'newer unseen change'); f.c.resolveWorkspaceChange(e.change_id, 'keep'); }
    else f.c.resolveWorkspaceChange(e.change_id, 'stop');
  });
  assert.equal(await f.c.checkWorkspaceStable('before_lead'), false); assert.equal(dialogs, 2);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'external.txt'), 'utf8'), 'newer unseen change');
  assert.equal(f.c.st.checkpointHead, original); assert.equal(f.c.st.externalBaselines, undefined); assert.equal(f.sessions.worker.submits, 0);
});
test('AT29: a recorded deletion and an absent dirty entry are different facts, so restored external files are named', async t => {
  const f = await fixture(t), file = path.join(f.workspace, 'human.txt'); fs.writeFileSync(file, 'preserve me');
  await f.c.prepareNew(); fs.unlinkSync(file); await f.c.rememberWorkspace();
  fs.writeFileSync(file, 'preserve me'); let paths;
  f.c.on('event', e => { if (e.type === 'workspace_change') { paths = e.paths; f.c.resolveWorkspaceChange(e.change_id, 'stop'); } });
  assert.equal(await f.c.checkWorkspaceStable('before_worker'), false);
  assert.deepEqual(paths, ['human.txt']); assert.equal(fs.readFileSync(file, 'utf8'), 'preserve me');
});

async function interruptedChoice(t) {
  const f = await fixture(t); await f.c.prepareNew();
  f.c.st.phase = 'worker'; f.c.st.pendingTask = { task: 'Create Worker artifact after approval', title: 'artifact' };
  fs.writeFileSync(path.join(f.workspace, 'external.txt'), 'unconfirmed before crash');
  let saved;
  f.c.on('event', e => { if (e.type === 'workspace_change') {
    saved = JSON.parse(fs.readFileSync(path.join(f.c.runDir, 'state.json'), 'utf8'));
    f.c.resolveWorkspaceChange(e.change_id, 'stop');
  } });
  assert.equal(await f.c.checkWorkspaceStable('before_worker'), false);
  const resumed = new Conductor({ workspace: f.workspace, runsDir: path.join(f.root, 'runs'), sessions: f.sessions, roles: f.c.roles,
    goal: f.c.goal, autoChecks: false, resume: saved });
  return { ...f, saved, resumed };
}

test('AT29: recovery requires a new exact choice before checkpointing unconfirmed external bytes, never a Worker partial commit', async t => {
  const f = await interruptedChoice(t), checkpoint = f.saved.checkpointHead;
  fs.writeFileSync(path.join(f.workspace, 'external.txt'), 'changed again while App was down');
  let dialogs = 0;
  f.resumed.on('event', e => { if (e.type === 'workspace_change') {
    dialogs++; assert.equal(e.at, 'resume_pending_external'); assert.notEqual(e.change_id, f.saved.pendingWorkspaceChange.changeId);
    assert.equal(f.resumed.st.checkpointHead, checkpoint); assert.equal(f.resumed.st.commits.length, 0);
    assert.equal(f.sessions.worker.submits, 0); assert.equal(f.resumed.resolveWorkspaceChange(f.saved.pendingWorkspaceChange.changeId, 'keep'), false);
    assert.equal(f.resumed.evidence.readSource(e.evidence.sourceId).status, 'ok');
    setImmediate(() => f.resumed.resolveWorkspaceChange(e.change_id, 'keep'));
  } });
  await f.resumed.prepareResume();
  assert.equal(dialogs, 1); assert.equal(f.resumed.resumePrepared, true);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'external.txt'), 'utf8'), 'changed again while App was down');
  assert.equal(f.resumed.st.commits.length, 0, 'external checkpoint is not a Worker commit');
  assert.equal(f.resumed.st.externalBaselines.length, 1); assert.equal(f.resumed.st.externalBaselines[0].producer, 'external_or_unknown');
  assert.match(f.resumed.st.prompt, /No action was dispatched from that paused choice/);
  assert.doesNotMatch(f.resumed.st.prompt, /worker was doing this task/);
  assert.equal(Object.values(f.resumed.facts.state.items).some(e => e.kind === 'diff'), false);
  assert.equal((await gitops.uncommitted(f.workspace)).length, 0);
});

test('AT29: stopping a recovered external choice preserves exact bytes and HEAD without model calls or partial commits', async t => {
  const f = await interruptedChoice(t), checkpoint = f.saved.checkpointHead;
  f.resumed.on('event', e => { if (e.type === 'workspace_change') f.resumed.resolveWorkspaceChange(e.change_id, 'stop'); });
  await assert.rejects(f.resumed.prepareResume(), e => e.cancelled === true);
  assert.equal((await gitops.snapshot(f.workspace)).head, checkpoint);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'external.txt'), 'utf8'), 'unconfirmed before crash');
  assert.equal(f.resumed.st.commits.length, 0); assert.equal(f.sessions.worker.submits, 0);
  assert.equal(f.resumed.resumePrepared, false);
});

test('R1 takeover: input transfers only after the native turn, blocks automatic sends and rejects stale recovery actions', async t => {
  const f = await fixture(t); await f.c.prepareNew();
  const { TerminalManager } = require('../src/terminal-manager');
  const m = Object.create(TerminalManager.prototype); Object.assign(m, { sessions: f.sessions, conductor: f.c, running: true });
  const writes = []; f.sessions.worker.write = text => writes.push(text); f.sessions.worker.pending = { marker: 'native-turn' };
  assert.equal(m.write('worker', 'first input'), false); assert.deepEqual(writes, []);
  const request = f.c.st.manualControl; assert.equal(request.state, 'requested');
  let advanced = false; const blocked = f.c.waitForAutomation().then(() => { advanced = true; });
  await new Promise(r => setImmediate(r)); assert.equal(advanced, false); assert.equal(request.state, 'requested');
  assert.throws(() => m.manualControl('old-run', 'worker', 'release', request.requestId), /过期/);
  f.sessions.worker.pending = null; const ready = f.c.waitForAutomation();
  assert.equal(request.state, 'active'); assert.equal(f.c.model.state, 'PAUSED');
  assert.equal(m.write('lead', 'wrong owner'), false); assert.equal(m.write('worker', 'person input'), true);
  assert.deepEqual(writes, ['person input']); assert.equal(f.sessions.worker.submits, 0);
  await assert.rejects(f.c.releaseManualControl('stale'), /过期/);
  f.sessions.worker.pending = { manual: true }; await assert.rejects(f.c.releaseManualControl(request.requestId), /手工回合/);
  assert.equal(request.state, 'active'); f.sessions.worker.pending = null;
  assert.equal(await f.c.releaseManualControl(request.requestId), true);
  await Promise.all([blocked, ready]); assert.equal(advanced, true); assert.equal(f.c.st.manualControl, null);
  assert.equal(f.c.model.state, 'PREFLIGHT'); assert.match(f.c.st.leadNote, /manually controlled/);
});

test('AT40: input ownership canonicalizes W1 and rejects an unknown or changed native session on release', async t => {
  const f = await fixture(t);
  await f.c.prepareNew();
  const { TerminalManager } = require('../src/terminal-manager');
  const m = Object.assign(Object.create(TerminalManager.prototype), { sessions: f.sessions, conductor: f.c, running: true });
  const writes = [];
  f.sessions.worker.write = text => writes.push(text);
  const request = f.c.requestManualControl('worker-1');
  const wait = f.c.waitForAutomation();
  assert.equal(m.write('worker-1', 'same session'), true);
  f.sessions.worker.agentRef = () => ({ engine: 'claude', id: 'changed-session' });
  assert.equal(m.write('worker-1', 'must not enter new session'), false);
  await assert.rejects(f.c.releaseManualControl(request.requestId), /会话已改变/);
  f.sessions.worker.agentRef = () => null;
  await assert.rejects(f.c.releaseManualControl(request.requestId), /身份未知/);
  assert.deepEqual(writes, ['same session']);
  f.c.stopGraceful();
  await assert.rejects(wait, e => e.cancelled === true);
});

test('R1 takeover: native approval retains its own input owner and stop releases a manual wait', async t => {
  const f = await fixture(t); await f.c.prepareNew();
  const { TerminalManager } = require('../src/terminal-manager');
  const m = Object.create(TerminalManager.prototype); Object.assign(m, { sessions: f.sessions, conductor: f.c, running: true });
  f.sessions.worker.write = () => assert.fail('raw person input cannot answer a native approval');
  f.sessions.worker.dialog = { kind: 'permission' };
  assert.equal(m.write('worker', '1\r'), false); assert.throws(() => f.c.requestManualControl('worker'), /原生审批/);
  assert.equal(f.c.st.manualControl, undefined); f.sessions.worker.dialog = null;
  f.c.requestManualControl('worker'); const blocked = f.c.waitForAutomation();
  f.c.stopGraceful(); await assert.rejects(blocked, e => e.cancelled === true);
  assert.equal(f.c.manualWaiters.size, 0); assert.equal(f.sessions.worker.submits, 0);
});

test('R1 takeover: returning input reconciles and separately preserves person changes before automation unblocks', async t => {
  const f = await fixture(t); await f.c.prepareNew(); const checkpoint = f.c.st.checkpointHead;
  const request = f.c.requestManualControl('worker'); let advanced = false;
  const wait = f.c.waitForAutomation().then(() => { advanced = true; });
  fs.writeFileSync(path.join(f.workspace, 'person.txt'), 'manual product'); let seen = 0;
  f.c.on('event', e => { if (e.type === 'workspace_change') {
    seen++; assert.equal(advanced, false); assert.equal(f.c.st.manualControl.state, 'reconciling');
    assert.equal(f.c.st.checkpointHead, checkpoint); f.c.resolveWorkspaceChange(e.change_id, 'keep');
  } });
  await f.c.releaseManualControl(request.requestId); await wait;
  assert.equal(seen, 1); assert.equal(advanced, true); assert.equal(f.c.st.externalBaselines.length, 1);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'person.txt'), 'utf8'), 'manual product');
  assert.equal(f.c.st.commits.length, 0); assert.equal(f.sessions.worker.submits, 0);
});

for (const trigger of ['leader_started', 'leader_decision', 'executor_started']) test(`R1 takeover dispatch baseline: ${trigger} preserves person attribution before the actual Worker send`, { timeout: 120000 }, async () => {
  const { setup, v2delegate, v2finish, worker } = require('./helpers');
  const h = await setup({
    worker: { engine: 'codex', existingSession: true },
    script: {
      lead: [v2delegate('Create only ok.txt, preserving every other file.'), v2finish()],
      worker: [worker('Created only ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])],
    },
  });
  let requested = false, manual = null, manualError = null;
  h.conductor.on('event', e => {
    if (e.type === trigger && !requested) { requested = true; h.conductor.requestManualControl(trigger === 'leader_started' ? 'lead' : 'worker'); }
    if (e.type === 'workspace_change') h.conductor.resolveWorkspaceChange(e.change_id, 'keep');
    if (e.type === 'manual_control' && e.state === 'active' && !manual) manual = (async () => {
      assert.equal(h.of('message_sent').filter(x => x.role === 'worker').length, 0);
      fs.writeFileSync(path.join(h.ws, 'person.txt'), 'person-controlled bytes\n');
      await h.conductor.releaseManualControl(e.requestId);
    })().catch(error => { manualError = error; h.conductor.stopGraceful(); });
  });
  try {
    const outcome = await h.conductor.run(); if (manual) await manual; if (manualError) throw manualError;
    assert.equal(outcome.status, 'done'); assert.equal(requested, true);
    const diffs = Object.values(h.conductor.facts.state.items).filter(e => e.kind === 'diff');
    assert.deepEqual(diffs.flatMap(e => Object.keys(e.files)), ['ok.txt'], 'a kept person checkpoint is never part of the Worker diff');
    assert.equal(h.of('notice').some(e => e.code === 'worker_committed'), false, 'App checkpointing is not Worker git activity');
    assert.equal(h.of('executor_started').length, 1); assert.equal(fs.readFileSync(path.join(h.ws, 'person.txt'), 'utf8'), 'person-controlled bytes\n');
    const report = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'report.json'), 'utf8'));
    assert.equal(report.changes.files.find(f => f.path === 'person.txt').source, 'external_baseline');
  } finally { h.cleanup(); }
});

test('R1 takeover: observed xterm focus and device replies do not seize input; mixed text and real keys still require person ownership', async t => {
  const f = await fixture(t); await f.c.prepareNew();
  const { TerminalManager } = require('../src/terminal-manager'), m = Object.create(TerminalManager.prototype);
  Object.assign(m, { sessions: f.sessions, conductor: f.c, running: true });
  const writes = []; f.sessions.lead.write = text => writes.push(text);
  const replies = ['\x1b[?1;2c', '\x1b[O', '\x1b[I', '\x1b[1;1R', '\x1b[?1;1R', '\x1b[0n',
    '\x1b]10;rgb:e6e6/e9e9/eeee\x1b\\', '\x1b]11;rgb:0e0e/1111/1616\x1b\\', '\x1b]12;rgb:f/f/f\x07', '\x1b]10;rgb:E6E6/E9E9/EEEE\x1b\\'];
  for (const data of [...replies, replies.join('')]) assert.equal(m.write('lead', data, 'terminal'), true);
  assert.equal(f.c.st.manualControl, undefined); assert.equal(writes.length, replies.length + 1);
  const before = [...writes];
  for (const data of ['person text', '\x1b[A', '\x1b[C', '\x1b[1;2C', '\x1b[1;1r', '\x1b[1;1Rperson text', '1\r', '\x1b]52;c;Y2xpcGJvYXJk\x07', '\x1b]10;rgb:12345/0/0\x07', replies[6] + 'typed text']) assert.equal(m.write('lead', data, 'terminal'), false);
  assert.equal(m.write('lead', '\x1b[1;2R', 'person'), false, 'a physical Shift+F3 key cannot masquerade as a cursor reply');
  assert.deepEqual(writes, before, 'no person text or approval can pass the terminal protocol whitelist');
  assert.equal(f.c.st.manualControl.state, 'requested'); assert.equal(f.sessions.lead.submits, 0);
});

test('R1 takeover: pointer moves and wheel over a Codex terminal (any-event mouse tracking) never seize input; a click is dropped, not typed', async t => {
  const f = await fixture(t); await f.c.prepareNew();
  const { TerminalManager } = require('../src/terminal-manager'), m = Object.create(TerminalManager.prototype);
  Object.assign(m, { sessions: f.sessions, conductor: f.c, running: true });
  const writes = []; f.sessions.worker.write = text => writes.push(text);
  // measured: Codex 0.164 turns on modes 1003 + 1006, so xterm reports every pointer move over its terminal like this
  const passive = ['\x1b[<35;12;7M', '\x1b[<35;13;7M\x1b[<35;14;8M', '\x1b[<64;10;5M', '\x1b[<65;10;5M', '\x1b[<32;10;5M'];
  for (const data of passive) assert.equal(m.write('worker', data, 'terminal'), true);
  assert.deepEqual(writes, passive, 'moves, drags and wheel still reach the agent (it scrolls its own transcript)');
  for (const data of ['\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[<2;3;4M\x1b[<2;3;4m']) assert.equal(m.write('worker', data, 'terminal'), true, 'no "not sent" notice for a click');
  assert.deepEqual(writes, passive, 'a click while the App owns input is dropped: it could pick a choice in the agent');
  assert.equal(f.c.st.manualControl, undefined, 'pointer traffic is not a request to take over');
  assert.equal(m.write('worker', '\x1b[<35;12;7Mtyped', 'terminal'), false, 'text mixed into a report is still typing');
  assert.equal(m.write('worker', '\x1b[<35;12;7M', 'person'), false, 'a real key from the person still asks for control');
});

test('R1 takeover: a click on a Codex transcript scrolled up during a run brings it back to the bottom with the wheel, never a click', async t => {
  const f = await fixture(t); await f.c.prepareNew();
  const { TerminalManager } = require('../src/terminal-manager'), m = Object.create(TerminalManager.prototype);
  Object.assign(m, { sessions: f.sessions, conductor: f.c, running: true });
  const writes = []; f.sessions.worker.write = text => writes.push(text);
  assert.equal(m.write('worker', '\x1b[<0;40;20M', 'terminal'), true);
  assert.deepEqual(writes, [], 'a click on a transcript that was not scrolled is still dropped');
  // the person scrolls up three ticks and down one (Codex then shows "↓ Back to bottom · esc"), then clicks the hint
  for (const data of ['\x1b[<64;30;10M', '\x1b[<64;30;10M\x1b[<64;30;9M', '\x1b[<65;30;9M']) m.write('worker', data, 'terminal');
  writes.length = 0;
  assert.equal(m.write('worker', '\x1b[<0;40;20M', 'terminal'), true);
  assert.equal(m.write('worker', '\x1b[<0;40;20m', 'terminal'), true);
  assert.equal(writes.length, 1, 'one burst for the press, nothing for the release');
  assert.match(writes[0], /^(?:\x1b\[<65;30;9M)+$/, 'only wheel-down reports, where the person scrolled: no click reaches the agent');
  assert.ok(writes[0].length / '\x1b[<65;30;9M'.length >= 2, 'at least the ticks scrolled up');
  assert.equal(f.c.st.manualControl, undefined, 'still not a request to take over');
  writes.length = 0;
  m.write('worker', '\x1b[<0;40;20M', 'terminal');
  assert.deepEqual(writes, [], 'back at the bottom: the next click is dropped again');
});
