'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, delegate, done, worker } = require('./helpers');
const waitUntil = async (fn) => { for (let n = 0; n < 100 && !fn(); n++) await new Promise((r) => setTimeout(r, 100)); assert.ok(fn(), 'condition became true'); };
const T = { timeout: 60000 };

test('the real PTY selects Claude trust explicitly, then runs and streams the worker plan', T, async () => {
  const plan = [{ step: '读取代码', status: 'completed' }, { step: '修复功能', status: 'in_progress', estimated_minutes: 80 }, { step: '验收', status: 'pending', estimated_minutes: 3 }];
  const step = delegate('Create ok.txt');
  step.reply = step.reply.replace('"approved":false', '"approved":false,"plan":' + JSON.stringify(plan));
  const h = await setup({ leadEnv: { FAKE_CLAUDE_TRUST: '1' }, script: {
    lead: [step, done()], worker: [worker('done', [{ tool: 'Write', path: 'ok.txt', content: 'x' }], { delay: 1000, plan: [{ step: '修复输入', status: 'in_progress' }, { step: '测试', status: 'pending' }] })],
  } });
  try {
    const s = h.sessions.lead;
    const run = h.conductor.run();
    await waitUntil(() => s.dialog);
    assert.equal(s.dialog.selected, 1, 'No, exit is initially selected');
    await s.answerDialog(2);
    await waitUntil(() => h.of('agent_progress').some((e) => e.plan));
    const snap = h.conductor.snapshot();
    assert.equal(snap.progress.plan[1].step, '修复功能');
    assert.equal(snap.progress.taskPlan[0].step, '修复输入');
    const outcome = await run;
    assert.equal(outcome.status, 'done');
    assert.deepEqual(h.prompts().filter((p) => p.dialogChoice).map((p) => p.dialogChoice), [2]);
    assert.ok(!h.prompts().some((p) => p.typedIntoDialog));
    const saved = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'state.json'), 'utf8'));
    assert.equal(saved.progress.status, 'done');
    assert.ok(saved.progress.plan.every((p) => p.status === 'completed'));
  } finally { h.cleanup(); }
});

test('selecting exit on the real PTY clears the stale dialog and attention', T, async () => {
  const h = await setup({ leadEnv: { FAKE_CLAUDE_TRUST: '1' }, script: { lead: [], worker: [] } });
  try {
    const s = h.sessions.lead;
    await waitUntil(() => s.dialog);
    await s.answerDialog(1);
    await waitUntil(() => s.state === 'exited');
    assert.equal(s.dialog, null);
    assert.equal(s.attention, false);
    assert.equal(h.conductor.snapshot().progress.status, 'idle');
    await assert.rejects(s.answerDialog(2), /终端已经退出/);
  } finally { h.cleanup(); }
});

// 2026-11-06: Claude Code 2.1.318 preselects "No, exit"; an Enter there closed the Lead before it was ready, and the run ended
// "the terminal exited before it was ready". The folder was chosen in the app, so the app answers "yes" itself.
for (const [engine, env, yes] of [['claude', { FAKE_CLAUDE_TRUST: '1' }, 2], ['codex', { FAKE_TRUST_DIALOG: '1' }, 1]]) {
  test(`a terminal opened by the app accepts the ${engine} folder-trust question itself and the run goes on`, T, async () => {
    const h = await setup({ autoTrust: true, lead: { engine }, leadEnv: env, script: {
      lead: [delegate('Create ok.txt'), done()], worker: [worker('done', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])],
    } });
    try {
      const accepted = [];
      h.sessions.lead.on('trust_accepted', (t) => accepted.push(t));
      const outcome = await h.conductor.run();
      assert.equal(outcome.status, 'done', JSON.stringify(h.events.map((e) => e.type)));
      assert.deepEqual(h.prompts().filter((p) => p.dialogChoice).map((p) => p.dialogChoice), [yes], 'only "yes" was chosen, once');
      assert.ok(!h.prompts().some((p) => p.typedIntoDialog), 'no stray keys reached the dialog');
      assert.equal(accepted.length, 1);
    } finally { h.cleanup(); }
  });
}

// 2026-11-16, real Claude Code in the real window: the window resizes the terminal while the trust question shows. The CLI redraws
// it with the cursor back on "No, exit" and the app's picture of the screen follows late. The app (1) pressed Enter a second time
// on the picture of an already answered dialog, (2) pressed Enter while the cursor was really on "No, exit" (the terminal exited
// before it was ready), and (3) used up its three tries inside one resize and left the dialog standing until the run timed out.
test('an answered trust question is not answered a second time while it is still on the screen', T, async () => {
  const h = await setup({ autoTrust: true, leadEnv: { FAKE_CLAUDE_TRUST: '1', FAKE_TRUST_SLOW_CLOSE: '1' }, script: { lead: [], worker: [] } });
  try {
    await h.sessions.lead.waitReady(30000);
    assert.deepEqual(h.prompts().filter((p) => p.dialogChoice).map((p) => p.dialogChoice), [2], '"yes", once');
    assert.ok(!h.prompts().some((p) => p.enterAfterAnswer), 'no second Enter');
  } finally { h.cleanup(); }
});

test('resizes while the trust question shows never get "No, exit" answered and never use up the tries', T, async () => {
  const h = await setup({ autoTrust: true, leadEnv: { FAKE_CLAUDE_TRUST: '1', FAKE_TRUST_RESIZE_RESET: '500,900,1300,1700,2100,2500' }, script: { lead: [], worker: [] } });
  try {
    const s = h.sessions.lead, failed = [];
    s.on('trust_failed', (x) => failed.push(x));
    const ready = s.waitReady(40000);
    await waitUntil(() => s.dialog);
    for (let i = 0; i < 6; i++) { s.resize(i % 2 ? 110 : 60, i % 2 ? 32 : 24); await new Promise((r) => setTimeout(r, 400)); }
    await ready;
    assert.ok(h.prompts().some((p) => p.resizeReset), 'the fake CLI did reset its cursor on a resize');
    assert.deepEqual(h.prompts().filter((p) => p.dialogChoice).map((p) => p.dialogChoice), [2], 'only "yes", once');
    assert.deepEqual(failed, [], 'the app did not give up');
  } finally { h.cleanup(); }
});

// 2026-11-16: when the app gave up on the trust question nothing was recorded, and the run ended only "did not become ready".
test('a trust question the app cannot answer is left standing, reported once, and named in the not-ready error', T, async () => {
  const h = await setup({ autoTrust: true, leadEnv: { FAKE_CLAUDE_TRUST: '1', FAKE_TRUST_NO_CURSOR: '1' }, script: { lead: [], worker: [] } });
  try {
    const s = h.sessions.lead, failed = [];
    s.on('trust_failed', (x) => failed.push(x));
    await waitUntil(() => failed.length);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(failed.length, 1, 'reported once');
    assert.equal(s.state, 'starting', 'the dialog stays for the person');
    assert.equal(s.trustGaveUp, true);
    assert.ok(!h.prompts().some((p) => p.dialogChoice), 'nothing was pressed without a visible cursor');
    // (waitReady's clock is paused while a dialog waits for the person; when it runs out it says why)
    assert.match(require('../src/shared/conclusion').explain('lead: the terminal did not become ready: the app could not answer its folder-trust question for you'), /没能替你回答“信任此文件夹”/);
  } finally { h.cleanup(); }
});

test('without autoTrust a trust question is still left to the person', T, async () => {
  const h = await setup({ leadEnv: { FAKE_CLAUDE_TRUST: '1' }, script: { lead: [], worker: [] } });
  try {
    await waitUntil(() => h.sessions.lead.dialog);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(h.sessions.lead.state, 'starting');
    assert.ok(!h.prompts().some((p) => p.dialogChoice), 'nothing was chosen for the person');
  } finally { h.cleanup(); }
});

// 2026-11-06: the six "exited before it was ready" runs left nothing to say why. Now the exit code and the last screen are kept.
test('a terminal that ends on its own keeps its exit code and last screen, and the pre-ready error carries them', T, async () => {
  const h = await setup({ leadEnv: { FAKE_CLAUDE_TRUST: '1' }, script: { lead: [], worker: [] } });
  try {
    const s = h.sessions.lead;
    const seen = [];
    s.on('unexpected_exit', (x) => seen.push(x));
    const ready = s.waitReady(30000).then(() => null, (e) => e);
    await waitUntil(() => s.dialog);
    await s.answerDialog(1);                                   // "No, exit": what one Enter on Claude 2.1.318's trust screen did
    const err = await ready;
    assert.match(err.message, /exited before it was ready/);
    assert.equal(err.exit.exitCode, 0);
    assert.equal(err.exit.wasReady, false);
    assert.equal(err.exit.dialog.kind, 'trust', 'the dialog that was showing is named');
    assert.ok(err.exit.screen.some((l) => /Trust this folder/.test(l)), 'the last screen is kept');
    assert.equal(seen.length, 1);
    const file = require('node:path').join(require('node:path').dirname(s.launch.guardConfig), 'exit.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).exitCode, 0);
  } finally { h.cleanup(); }
});

test('a terminal the App closes itself is not reported as an unexpected exit', T, async () => {
  const h = await setup({ script: { lead: [], worker: [] } });
  try {
    const s = h.sessions.lead;
    const seen = [];
    s.on('unexpected_exit', (x) => seen.push(x));
    await s.waitReady(30000);
    s.kill();
    await waitUntil(() => s.state === 'exited');
    assert.deepEqual(seen, []);
  } finally { h.cleanup(); }
});
