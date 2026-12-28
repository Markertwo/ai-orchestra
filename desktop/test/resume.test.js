'use strict';
require('../scripts/test-sandbox').root();
// Delivery evidence and resuming: the checklist a "done" must carry, the delivery report, the state a run keeps on disk, and
// continuing a run that was interrupted (the app closed or crashed) in new terminals.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { TerminalManager } = require('../src/terminal-manager');
const { sessionDirForTest } = require('./hook-fixtures');
const { listRuns } = require('../src/history');
const { FAKE, CHECK_OK, setup, delegate, done, worker } = require('./helpers');

const T = { timeout: 120000 };
const writeOk = { tool: 'Write', path: 'ok.txt', content: 'x' };

// ---- "done" needs evidence -----------------------------------------------------------------------
test('AT19: "done" without a checklist is sent back once; saying it again is not evidence: the run ends unverified, never green', T, async () => {
  const h = await setup({ script: { lead: [delegate('Create ok.txt.'), done({ checklist: null }), done({ checklist: null })], worker: [worker('ok', [writeOk])] } });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'unverified');
    assert.equal(h.of('notice').filter((n) => n.code === 'done_no_checklist').length, 1, 'asked once');
    assert.match(h.prompts().filter((p) => p.role === 'lead' && p.prompt).at(-1).prompt, /without the `checklist`/);
    const fin = h.of('run_finished')[0];
    assert.equal(fin.run_state, 'UNVERIFIED');
    assert.equal(fin.verdict.code, 'not_done');
    const md = fs.readFileSync(path.join(h.conductor.runDir, 'report.md'), 'utf8');
    assert.match(md, /app 无法核验/);
  } finally { h.cleanup(); }
});

test('"done" whose own checklist has an unmet item is not accepted', T, async () => {
  const unmet = [{ item: 'ok.txt exists', met: true, evidence: 'ls' }, { item: 'README updated', met: false, evidence: '' }];
  const h = await setup({ script: { lead: [delegate('Create ok.txt.'), done({ checklist: unmet }), done()], worker: [worker('ok', [writeOk])] } });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    assert.equal(h.of('notice').filter((n) => n.code === 'done_unmet').length, 1);
    assert.match(h.prompts().filter((p) => p.role === 'lead' && p.prompt).at(-1).prompt, /- README updated/);
    assert.equal(h.of('leader_decision').length, 3);
  } finally { h.cleanup(); }
});

test('the delivery report: verdict, checklist, changed files, commits, verify attachments, boundary', T, async () => {
  const h = await setup({ script: { lead: [delegate('Create ok.txt.', { title: 'Add flag' }), done()], worker: [worker('ok', [writeOk])] } });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    const dir = h.conductor.runDir;
    const rep = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
    assert.equal(rep.verdict.code, 'accepted');
    assert.deepEqual(rep.changes.files.map((f) => f.path), ['ok.txt']);
    assert.match(rep.changes.commits[0].subject, /round 1: Add flag/);
    assert.equal(rep.checklist[0].met, true);
    const attachments = rep.verify.runs.map((r) => r.attachment);
    assert.deepEqual(rep.verify.runs.map((r) => r.phase), ['initial', 'after_executor', 'on_done']);
    for (const a of attachments) assert.ok(fs.existsSync(path.join(dir, a)), `${a} is kept`);
    assert.ok(rep.boundary.checks.lead && rep.boundary.checks.worker);
    const md = fs.readFileSync(path.join(dir, 'report.md'), 'utf8');
    assert.match(md, /验收通过，领导审查批准/);
    assert.match(md, /\| ok\.txt \| 1 \|/);
    const fin = h.of('run_finished')[0];
    assert.equal(fin.verdict.code, 'accepted');
    assert.equal(h.of('delivery_report').length, 1);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(st.status, 'finished');
  } finally { h.cleanup(); }
});

test('without a verify command, "done" is only "reviewed", never "accepted"', T, async () => {
  const h = await setup({ verify: '', script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('ok', [writeOk])] } });
  try {
    assert.equal((await h.conductor.run()).status, 'done');
    assert.equal(h.of('run_finished')[0].verdict.code, 'reviewed');
  } finally { h.cleanup(); }
});

// ---- resuming an interrupted run ---------------------------------------------------------------
function makeManager(script) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-resume-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);
  execFileSync('git', ['init', '-b', 'main'], { cwd: ws, encoding: 'utf8', windowsHide: true }); // these cases deliberately inspect/reset Git history
  const scriptFile = path.join(tmp, 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_SCRIPT: scriptFile, FAKE_LOG: path.join(tmp, 'fake.jsonl'), CODEX_HOME: path.join(tmp, 'codex-home'), FAKE_TRANSCRIPT_DIR: tmp });
  const manager = new TerminalManager({
    runsDir: path.join(tmp, 'runs'), sessionsDir: sessionDirForTest(tmp),
    overrides: Object.fromEntries(['claude', 'codex'].map((e) => [e, { file: process.execPath, prefix: [FAKE, '--fake-engine', e] }])),
  });
  const events = [];
  manager.on('event', (e) => events.push(e));
  const restore = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  const cleanup = () => { manager.kill(); restore(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* still held */ } };
  const git = (...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8' });
  const prompts = () => fs.readFileSync(path.join(tmp, 'fake.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cfg = { workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' }, goal: 'Make ok.txt exist.', verify: `python "${CHECK_OK}"` };
  return { tmp, ws, manager, events, cleanup, git, prompts, cfg, setScript: (s) => fs.writeFileSync(scriptFile, JSON.stringify(s)) };
}

// Simulates a crash in the middle of the worker's turn: the state and the log are as they were at that moment, the worker's
// half-done change is in the working tree, and nothing after it was written.
async function crashDuringWorker(m) {
  let snap = null;
  m.manager.on('event', (e) => {
    if (e.type !== 'executor_started' || snap) return;
    // Crash only once the moment these tests describe is really on disk: the worker's change is in the tree and the saved
    // state says its attempt is RUNNING. A fixed delay is neither: on a busy machine the worker has not received its task
    // 1.5 s after executor_started, and the tests below then find a clean tree ("nothing to commit") or a STARTING attempt.
    const dir = e.run_dir || path.join(m.tmp, 'runs', m.manager.conductor.runId);
    const crash = () => {
      snap = { dir, state: fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), log: fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') };
      m.manager.kill();
    };
    const acknowledged = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).model.attempts[0].status === 'RUNNING'; } catch { return false; } };
    const deadline = Date.now() + 25000;                     // the scripted worker stays in its turn for 30 s after writing
    const poll = () => ((fs.existsSync(path.join(m.ws, 'ok.txt')) && acknowledged()) || Date.now() > deadline ? crash() : setTimeout(poll, 50));
    setTimeout(poll, 1500);
  });
  const exit = new Promise((r) => m.manager.once('run-exit', r));
  const started = await m.manager.startRun(m.cfg);
  await exit;
  assert.ok(fs.existsSync(path.join(m.ws, 'ok.txt')), 'the half-done change of the worker is in the working tree at the crash');
  const dir = path.join(m.tmp, 'runs', started.runId);
  fs.writeFileSync(path.join(dir, 'state.json'), snap.state);
  fs.writeFileSync(path.join(dir, 'log.jsonl'), snap.log);
  for (const f of ['report.md', 'report.json']) fs.rmSync(path.join(dir, f), { force: true });
  const st = JSON.parse(snap.state);
  m.git('reset', '--mixed', st.checkpointHead);            // the app's round commit never happened
  return { id: started.runId, st };
}

test('a run interrupted during the worker\'s turn is listed, resumed in new terminals and finished', T, async () => {
  const m = makeManager({ lead: [delegate('Create ok.txt containing x.', { title: 'Add flag' })], worker: [{ reply: 'never finished', actions: [writeOk], delay: 30000 }] });
  m.cfg.verifyChecks = [{ name: 'extra acceptance', command: `"${process.execPath}" -e "process.exit(0)"`, timeoutMs: 17000 }];
  m.cfg.verifyTimeoutSec = 23;
  try {
    const { id, st } = await crashDuringWorker(m);
    assert.equal(st.phase, 'worker');
    // the attempt was written down before the task went out, in epoch 1
    const inFlight = st.model.attempts[0];
    assert.equal(inFlight.status, 'RUNNING', 'native acceptance is now durably acknowledged before the crash');
    assert.equal(inFlight.launchReceipt.sent, true);
    assert.ok(inFlight.marker, 'the receipt is bound to the exact submitted marker');
    assert.equal(inFlight.epoch, 1);
    assert.equal(st.model.batches[0].status, 'sealed');
    assert.match(m.git('status', '--porcelain'), /ok\.txt/, 'the half-done work is in the working tree');
    const list = m.manager.interruptedRuns();
    assert.deepEqual(list.map((r) => r.id), [id]);
    assert.equal(list[0].resumable, true);
    assert.equal(listRuns(path.join(m.tmp, 'runs')).find((r) => r.id === id).status, 'interrupted');
    assert.deepEqual(await m.manager.resumeCheck(id), { ok: true, reason: '' });

    m.setScript({ lead: [done()], worker: [] });
    m.events.length = 0;
    const exit = new Promise((r) => m.manager.once('run-exit', r));
    const r = await m.manager.resumeRun(id);
    assert.equal(r.runId, id, 'the same run continues');
    await exit;
    const types = m.events.map((e) => e.type);
    assert.equal(types[0], 'run_resumed');
    assert.ok(m.events.some(e => e.code === 'native_session_reset'), 'unavailable native session files are disclosed after the durable resume event');
    const resumed = m.events[0];
    assert.ok(resumed.partial_commit, 'the half-done work was committed as such');
    assert.equal(resumed.epoch, 2, 'a resume is a new epoch');
    assert.deepEqual(resumed.unknown_attempts, [inFlight.attemptId], 'the attempt in flight is UNKNOWN, not "not run"');
    const after = JSON.parse(fs.readFileSync(path.join(m.tmp, 'runs', id, 'state.json'), 'utf8')).model;
    assert.equal(after.attempts[0].status, 'UNKNOWN');
    assert.equal(after.batches[0].status, 'interrupted');
    assert.equal(after.state, 'ARCHIVED');
    assert.equal(m.events.filter((e) => e.code === 'state_transition_invalid').length, 0);
    assert.match(m.git('log', '--format=%s'), /round 1: interrupted: partial work/);
    const fin = m.events.find((e) => e.type === 'run_finished');
    assert.equal(fin.status, 'done');
    assert.equal(fin.resumed, 1);
    const verification = m.events.find((e) => e.type === 'verify_result');
    assert.equal(verification.checks.length, 2);
    assert.equal(verification.checks[0].timeoutMs, 23000);
    assert.equal(verification.checks[1].timeoutMs, 17000);
    assert.equal(fin.base_head, st.baseHead, 'the run still starts where it started before the interruption');
    const leadPrompt = m.prompts().filter((p) => p.role === 'lead' && p.prompt).at(-1).prompt;
    assert.match(leadPrompt, /INTERRUPTED/);
    assert.match(leadPrompt, /Create ok\.txt containing x\./, 'the new lead knows what the worker was doing');
    assert.match(leadPrompt, /UNTRUSTED diff/);
    assert.ok(leadPrompt.includes('You are the LEAD'), 'the rules come again');
    assert.deepEqual(m.manager.interruptedRuns(), []);
    const md = fs.readFileSync(path.join(m.tmp, 'runs', id, 'report.md'), 'utf8');
    assert.match(md, /中途恢复过 1 次/);
    // the whole run (from before the interruption to its end) can be looked at and undone as one
    const span = m.manager.runSpan(id);
    assert.equal(span.base, st.baseHead);
  } finally { m.cleanup(); }
});

test('a resume is refused when someone else committed in the workspace since; the run can then be discarded', T, async () => {
  const m = makeManager({ lead: [delegate('Create ok.txt.')], worker: [{ reply: 'never finished', actions: [writeOk], delay: 30000 }] });
  try {
    const { id } = await crashDuringWorker(m);
    m.git('add', '-A');
    m.git('-c', 'user.name=me', '-c', 'user.email=me@x', 'commit', '-m', 'my own work');
    const check = await m.manager.resumeCheck(id);
    assert.equal(check.ok, false);
    assert.match(check.reason, /别人的新提交/);
    await assert.rejects(m.manager.resumeRun(id), /别人的新提交/);
    assert.equal(m.manager.open, false, 'no terminal was opened for it');
    assert.equal(m.manager.interruptedRuns().length, 1, 'still interrupted');
    m.manager.discardRun(id);
    assert.equal(m.manager.interruptedRuns().length, 0);
    assert.equal(listRuns(path.join(m.tmp, 'runs')).find((r) => r.id === id).status, 'stopped');
    assert.throws(() => m.manager.discardRun(id), /已经结束/);
  } finally { m.cleanup(); }
});
