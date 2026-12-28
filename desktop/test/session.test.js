'use strict';
require('../scripts/test-sandbox').root();
// The terminal layer: never type into a dialog, tell the person when one needs them, find out what the screen shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup, delegate, done, worker } = require('./helpers');
const { dialogOnScreen } = require('../src/pty-session');
// Waits until `cond` holds (or `ms` passes) instead of a fixed sleep: under load a fixed sleep can end before the thing happened.
const until = async (cond, ms = 15000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };

const T = { timeout: 90000 };

// Screens captured from the real programs (Codex 0.163 / Claude Code 2.1.301).
const CODEX_TRUST = `  >_ OpenAI Codex (v0.163.0)
› Ask Codex to do anything
  Folder access
  C:\\Users\\Example\\Desktop\\ai-orchestra\\workspaces\\probe
  Note: You're in a subdirectory of a Git project. Trusting will apply to the repository root:
  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.
› 1. Trust and continue
  2. Quit
  enter continue · esc quit`;
const CLAUDE_TRUST = ` Accessing workspace:
 C:\\Users\\Example\\Desktop\\probe
 Quick safety check: Is this a project you created or one you trust? (Like your own code...)
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel`;
const CLAUDE_PERMISSION = ` This command requires approval
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don’t ask again for: pip *
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No
 Esc to cancel · Tab to amend`;
const CODEX_PERMISSION = `  Would you like to run the following command?
  $ git push
› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)
  Press enter to confirm or esc to cancel`;
const CODEX_IDLE = `  >_ OpenAI Codex (v0.163.0)
› Ask Codex to do anything
  GPT-6-Luna low · ~\\Desktop\\ai-orchestra
  ← for agents · ? for shortcuts`;
const CODEX_WORKING = `• Working (3s • esc to interrupt)
› Ask Codex to do anything
  GPT-6-Luna low · ~\\Desktop\\ai-orchestra`;
const CLAUDE_IDLE = `────────────
❯
────────────
  ? for shortcuts`;
const CLAUDE_WORKING = `✻ Pondering… (2s · ↓ 25 tokens · thinking with high effort)
❯
  esc to interrupt`;

test('native Claude composer keeps the exact turn marker visible when only its last three narrow lines are rendered', async t => {
  const fs = require('node:fs'), os = require('node:os');
  const { AgentSession } = require('../src/pty-session');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-composer-'));
  const s = new AgentSession({ role: 'worker', engine: 'claude', cols: 44, rows: 10, launch: { cwd, sideChannel: { kind: 'claude' } } });
  t.after(() => { s.screen.dispose(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const marker = '[orchestra:20261022-182225-489000:worker:1]', body = marker + '\nPreserve all existing files.';
  const line = s.deliver(body, marker);
  const paint = text => new Promise(resolve => s.screen.write('\x1b[2J\x1b[H❯ ' + text.slice(-120).match(/.{1,40}/g).join('\r\n  ') + '\r\n────────\r\n? for shortcuts', resolve));
  await paint(line);
  assert.equal(s.typedOnScreen(marker), true, 'the composer may scroll its beginning out of view; the complete current marker must remain visible before Enter');
  assert.equal(fs.readFileSync(s.lastDelivery.file, 'utf8'), body, 'full instructions and original marker remain in the inbox');
  await paint(line.replaceAll(marker, ''));
  assert.equal(s.typedOnScreen(marker), false, 'a filename or a partial marker cannot authorize Enter');
});

test('dialog detector: every real dialog is caught, ordinary screens are not', () => {
  for (const [name, text] of Object.entries({ CODEX_TRUST, CLAUDE_TRUST, CLAUDE_PERMISSION, CODEX_PERMISSION })) assert.equal(dialogOnScreen(text), true, name);
  for (const [name, text] of Object.entries({ CODEX_IDLE, CODEX_WORKING, CLAUDE_IDLE, CLAUDE_WORKING })) assert.equal(dialogOnScreen(text), false, name);
});

test('native MCP approval identity ignores the recorded blinking Calling dot but still rejects different tools or options', async () => {
  const { AgentSession, parseDialog } = require('../src/pty-session');
  // The two snapshots observed during 20261022-194624-307000 differ only in this native activity dot.
  const screen = `Calling orchestra_docs_fixture… (ctrl+o to expand)\nTool use\norchestra_docs_fixture — Read Note Tool: (MCP)\nAbout the orchestra_docs_fixture — Read Note Tool:\nReturn the verification note from this read-only documentation server.\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again for orchestra_docs_fixture\n  3. No\nEsc to cancel · Tab to amend`;
  const blink = '● ' + screen;
  assert.deepEqual(parseDialog(blink), parseDialog(screen), 'activity decoration is not a new approval question');
  const session = Object.create(AgentSession.prototype), keys = [];
  Object.assign(session, { state: 'ready', screenDisposed: false, pty: { write: data => keys.push(data) } });
  let observations = 0; session.screenText = () => ++observations % 2 ? screen : blink;
  await session.answerDialog(1); assert.deepEqual(keys, ['\r'], 'only the explicitly requested one-time choice is pressed');
  for (const changed of [screen.replaceAll('orchestra_docs_fixture', 'orchestra_other'), screen.replace('1. Yes', '1. Yes, always')]) {
    observations = 0; keys.length = 0; session.screenText = () => ++observations === 1 ? screen : changed;
    await assert.rejects(session.answerDialog(1), /对话框已变化/); assert.deepEqual(keys, [], 'changed tool or option must not receive Enter');
  }
});

test('a trust dialog drawn over the prompt box: not ready, nothing typed, the person answers, then it goes on', T, async () => {
  const h = await setup({
    script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
    lead: { engine: 'codex' }, worker: { engine: 'codex' }, leadEnv: { FAKE_TRUST_DIALOG: '1' },
  });
  try {
    const lead = h.sessions.lead;
    const attention = [];
    lead.on('attention', (a) => attention.push(a));
    const running = h.conductor.run();
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(lead.state, 'starting', 'the composer text is on screen, but so is the dialog: not ready');
    assert.equal(lead.dialogShowing(), true);
    assert.equal(h.prompts().filter((p) => p.role === 'lead' && p.line).length, 0, 'nothing was typed or sent while the dialog was open');
    assert.deepEqual(attention, [true], 'the person is told a dialog needs them');
    lead.write('\r');                                  // the person accepts the dialog in the terminal
    const outcome = await running;
    assert.equal(outcome.status, 'done', JSON.stringify(h.events.map((e) => e.type)));
    assert.deepEqual(attention, [true, false]);
    assert.ok(!h.prompts().some((p) => p.typedIntoDialog), 'the dialog never received any of the app\'s text');
  } finally { h.cleanup(); }
});

test('a dialog that appears while the terminal is idle blocks the next message instead of answering it', T, async () => {
  const h = await setup({ script: { lead: [{ reply: 'first' }, { reply: 'second' }], worker: [] }, lead: { engine: 'codex' }, leadEnv: { FAKE_DIALOG_AFTER_TURN: '1' } });
  try {
    const s = h.sessions.lead;
    s.dialogWaitMs = 1200;
    await s.waitReady(10000);
    await s.submit('[orchestra:t:lead:1]\none', { marker: '[orchestra:t:lead:1]', timeoutMs: 10000 });
    await until(() => s.dialogShowing());               // the fake now shows a permission dialog
    await assert.rejects(s.submit('[orchestra:t:lead:2]\ntwo', { marker: '[orchestra:t:lead:2]', timeoutMs: 5000 }), (e) => e.code === 'dialog');
    assert.equal(h.prompts().filter((p) => p.role === 'lead' && p.line).length, 1, 'the second message was never typed');
  } finally { h.cleanup(); }
});

test('AT39: a dialog in front of the next message: the app waits for the person, never answers it, and sends once it is gone', T, async () => {
  const h = await setup({ script: { lead: [{ reply: 'first' }, { reply: 'second' }], worker: [] }, lead: { engine: 'codex' }, leadEnv: { FAKE_DIALOG_AFTER_TURN: '1' } });
  try {
    const s = h.sessions.lead;
    const waits = [];
    s.on('dialog_wait', (w) => waits.push(w.on));
    await s.waitReady(10000);
    await s.submit('[orchestra:t:lead:1]\none', { marker: '[orchestra:t:lead:1]', timeoutMs: 10000 });
    await until(() => s.dialogShowing());               // the fake now shows a permission dialog
    const second = s.submit('[orchestra:t:lead:2]\ntwo', { marker: '[orchestra:t:lead:2]', timeoutMs: 10000 });
    await new Promise((r) => setTimeout(r, 3000));      // longer than any old fixed wait would matter here: still waiting, nothing typed
    assert.deepEqual(waits, [true], 'the run is told the terminal waits for the person');
    assert.equal(h.prompts().filter((p) => p.role === 'lead' && p.line).length, 1, 'the second message was not typed into the dialog');
    s.write('\r');                                      // the person answers it in the terminal
    const res = await second;
    assert.equal(res.text, 'second');
    assert.deepEqual(waits, [true, false]);
    assert.ok(!h.prompts().some((p) => p.typedIntoDialog), 'the dialog never received the app\'s text');
  } finally { h.cleanup(); }
});

// node-pty's bundled ConPTY (used on Windows) left a reader thread and a pipe open after a kill: the process could not exit.
test('a process that opened and killed a terminal exits by itself', T, () => {
  const code = `
    const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
    const { AgentSession } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'pty-session'))});
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-exit-'));
    const s = new AgentSession({ role: 'worker', engine: 'codex', launch: { file: process.execPath, args: ['-e', 'console.log("up"); setInterval(() => {}, 1000)'],
      cwd: tmp, env: process.env, sideChannel: { kind: 'codex', sessionsRoot: tmp } } });
    s.start();
    setTimeout(() => s.killAndWait().then(() => console.log('killed')), 1000);`;
  const r = require('node:child_process').spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.error, undefined, 'the process had to be stopped from outside: ' + (r.error && r.error.message));
  assert.match(r.stdout, /killed/);
  assert.equal(r.status, 0);
});

// In a real run a model-switch menu took the typed keystrokes, and the Enter that followed chose "switch" in it.
test('Enter is pressed only once the typed message is visible in the input box; otherwise the turn fails and nothing is chosen', T, async () => {
  const h = await setup({ script: { lead: [{ reply: 'never' }], worker: [] }, lead: { engine: 'codex' }, leadEnv: { FAKE_NO_ECHO: '1' } });
  try {
    const s = h.sessions.lead;
    s.echoWaitMs = 1500;
    const missing = [];
    s.on('not_typed', (w) => missing.push(w));
    await s.waitReady(10000);
    await assert.rejects(s.submit('[orchestra:t:lead:1]\none', { marker: '[orchestra:t:lead:1]', timeoutMs: 15000 }), (e) => e.code === 'not_typed' && /Ask Codex/.test(e.screen));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(h.prompts().filter((p) => p.role === 'lead' && p.line).length, 0, 'no Enter was pressed, so nothing was submitted');
    assert.deepEqual(missing.map((w) => w.retrying), [true, false], 'typed once more, then given up');
    assert.ok(missing.every((w) => w.marker === '[orchestra:t:lead:1]' && /Ask Codex/.test(w.screen)), 'what the screen showed instead is kept');
  } finally { h.cleanup(); }
});

// Run 20261028-075054-103000 ended on round 11 because one typed line never showed up; nothing had been sent.
test('a line that did not show up is taken back with Backspace and typed once more; the agent gets exactly one clean message', T, async () => {
  const h = await setup({ script: { lead: [{ reply: 'got it' }], worker: [] }, lead: { engine: 'claude' }, leadEnv: { FAKE_SWALLOW_FIRST_LINE: '1' } });
  try {
    const s = h.sessions.lead;
    s.echoWaitMs = 1500;
    const missing = [];
    s.on('not_typed', (w) => missing.push(w));
    await s.waitReady(10000);
    const res = await s.submit('[orchestra:t:lead:1]\none', { marker: '[orchestra:t:lead:1]', timeoutMs: 15000 });
    assert.equal(res.text, 'got it');
    assert.deepEqual(missing.map((w) => w.retrying), [true]);
    const sent = h.prompts().filter((p) => p.role === 'lead' && p.line);
    assert.equal(sent.length, 1);
    assert.match(sent[0].line, /^\[orchestra:t:lead:1\] Your instructions are in .* \[orchestra:t:lead:1\]$/, 'nothing left over from the first typing');
  } finally { h.cleanup(); }
});

test('dialog detector: what an agent merely SAYS is never mistaken for a dialog, and a real dialog under a long conversation still is', () => {
  const chatter = [
    'The plan:', '1. Yes, I will create the file', '2. Then run the tests', 'Do you want to proceed? I think so.', 'Trust this folder? That is up to you.',
    'Press enter to continue is what the old installer said.', 'Would you like to run the suite? Esc to cancel the build is not needed.',
  ];
  const quiet = chatter.concat(Array(30).fill('some normal output line')).concat(['❯ ', '  ? for shortcuts']).join('\n');
  assert.equal(dialogOnScreen(chatter.join('\n') + '\n❯ \n  ? for shortcuts'), false, 'words alone, near the prompt');
  assert.equal(dialogOnScreen(quiet), false);
  // the same chatter far above a real permission dialog at the bottom: still detected
  const real = chatter.concat(Array(30).fill('older output')).concat([' Bash command', '   pip --version', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and don’t ask again for: pip *', '   3. No', ' Esc to cancel · Tab to amend']).join('\n');
  assert.equal(dialogOnScreen(real), true);
  // a numbered menu without its hint line is not enough; a trust question is enough by itself
  assert.equal(dialogOnScreen('Pick one\n❯ 1. Yes\n  2. No'), false);
  assert.equal(dialogOnScreen('Trust this folder? Codex can read, edit, and run files here.'), false, 'the question alone could be an agent talking');
  assert.equal(dialogOnScreen('Trust this folder? Codex can read, edit, and run files here.\n enter continue · esc quit'), true);
  assert.equal(dialogOnScreen('Quick safety check\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel'), true);
});

test('a terminal that exits releases its timers and screen mirror, and a second submit is refused while one is in flight', T, async () => {
  const h = await setup({ script: { lead: [{ reply: 'slow', delay: 1500 }], worker: [] } });
  try {
    const s = h.sessions.lead;
    await s.waitReady(10000);
    const first = s.submit('[orchestra:t:lead:1]\none', { marker: '[orchestra:t:lead:1]', timeoutMs: 10000 });
    await assert.rejects(s.submit('[orchestra:t:lead:2]\ntwo', { marker: '[orchestra:t:lead:2]' }), /already in progress/);
    assert.equal((await first).text, 'slow');
    s.kill();
    await until(() => s.screenDisposed);
    assert.equal(s.screenDisposed, true, 'the screen mirror is released');
    assert.equal(s.screenText(), '', 'and reading it afterwards is harmless');
  } finally { h.cleanup(); }
});

test('each DA1 query is answered once: a late window reply after the session answered is dropped, never typed into the agent', async () => {
  const { AgentSession } = require('../src/pty-session');
  const s = new AgentSession({ role: 'lead', engine: 'codex', launch: { cwd: process.cwd(), sideChannel: { kind: 'codex' } } }), written = [];
  s.pty = { write: d => written.push(d) };
  s.onData('\x1b[c');                                         // the bundled ConPTY asks at startup
  await new Promise(r => setTimeout(r, 400));
  assert.deepEqual(written, ['\x1b[?61;4c'], 'nobody answered within 300 ms: the session answers once');
  s.write('\x1b[?1;2c');                                      // xterm in a slow window answers later
  assert.deepEqual(written, ['\x1b[?61;4c'], 'measured with real Codex 0.164: a second reply shows up as "› [?1;2c" in its input box');
  s.onData('\x1b[c'); s.write('\x1b[?1;2c');                  // a later query still gets the window's answer
  s.write('typed'); s.write('\x1b[?1;2c');
  assert.deepEqual(written, ['\x1b[?61;4c', '\x1b[?1;2c', 'typed']);
  s.onData('\x1b[c'); s.write('\x1b[?1;2c'); await new Promise(r => setTimeout(r, 400));
  assert.deepEqual(written.slice(3), ['\x1b[?1;2c'], 'answered by the window in time: the session stays silent');
  s.screen.dispose();
});
