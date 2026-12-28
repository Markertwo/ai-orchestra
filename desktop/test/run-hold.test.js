'use strict';
require('../scripts/test-sandbox').root();
// An account out of quota / credits holds the run instead of ending it (run-hold.js): the half-done work is committed as the
// worker's, the run is listed as interrupted with the reason, and it is continued with the same team or with another engine for
// the role that stopped. From the runs of 2026-11-16..22: six of seven ended at a worker quota and lost the turn.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { TerminalManager } = require('../src/terminal-manager');
const { sessionDirForTest } = require('./hook-fixtures');
const { FAKE, CHECK_OK, setup, delegate, done } = require('./helpers');
const { resetAt } = require('../src/quota');

const T = { timeout: 180000 };
const writeOk = { tool: 'Write', path: 'ok.txt', content: 'x' };
const OUT = 'Your workspace is out of credits. Add credits to continue.';

function makeManager(script) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hold-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);
  execFileSync('git', ['init', '-b', 'main'], { cwd: ws, encoding: 'utf8', windowsHide: true });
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
  const state = (id) => JSON.parse(fs.readFileSync(path.join(tmp, 'runs', id, 'state.json'), 'utf8'));
  const cfg = { workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' }, goal: 'Make ok.txt exist.', verify: `python "${CHECK_OK}"` };
  return { tmp, ws, manager, events, cleanup, git, prompts, state, cfg, setScript: (s) => fs.writeFileSync(scriptFile, JSON.stringify(s)) };
}

async function holdAtWorkerQuota(m) {
  const exit = new Promise((r) => m.manager.once('run-exit', r));
  const started = await m.manager.startRun(m.cfg);
  await exit;
  return started.runId;
}

test('quota: the reset time of the Antigravity CLI ("Resets in 4h21m44s") is read, so the run waits for it', () => {
  const now = Date.UTC(2026, 10, 21, 22, 0, 0);
  const agy = 'Antigravity CLI stopped the turn: error (generating and executing: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h21m44s.)';
  assert.equal(resetAt(agy, now), now + (4 * 3600 + 21 * 60 + 44) * 1000);
  assert.equal(resetAt('Rate limited. Try again in 2 hours 5 minutes.', now), now + (2 * 3600 + 5 * 60) * 1000);
  assert.equal(resetAt('resets in 30m', now), now + 30 * 60 * 1000);
  assert.equal(resetAt(OUT, now), null, 'out of credits says no time: the run is held, not waited');
  assert.equal(resetAt('took 5ms', now), null);
});

test('waiting hours for a usage limit is the person\'s call: "do not wait" holds the run with the reset time', T, async () => {
  const at = new Date(Date.now() + 2 * 3600 * 1000);
  const month = at.toLocaleString('en-US', { month: 'short' });
  const clock = at.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  const h = await setup({ script: { lead: [delegate('a')], worker: [{ error: `You've hit your usage limit. Try again at ${month} ${at.getDate()}th, ${at.getFullYear()} ${clock}.` }] } });
  try {
    assert.equal(h.conductor.holdQuotaWait(), false, 'nothing to stop before a wait');
    h.conductor.on('event', (e) => { if (e.type === 'notice' && e.code === 'quota_wait') setTimeout(() => assert.equal(h.conductor.holdQuotaWait(), true), 200); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'quota');
    assert.equal(h.of('notice').filter((e) => e.code === 'quota_wait_held').length, 1);
    const held = h.of('run_held')[0];
    assert.ok(held, 'held, not ended');
    assert.equal(held.role, 'worker');
    assert.ok(Math.abs(Date.parse(held.resets_at) - at.getTime()) < 120000, 'the reset time the provider said is kept');
    assert.equal(h.of('run_finished').length, 0);
  } finally { h.cleanup(); }
});

test('a worker out of credits holds the run: its half-done work is committed as its own, the run is listed with the reason and continues with the same team', T, async () => {
  // the terminals of the held run stay open and carry on (each agent reads its script once): the lead's second step is the resume
  const m = makeManager({ lead: [delegate('Create ok.txt containing x.', { title: 'Add flag' }), done()], worker: [{ error: OUT, actions: [writeOk] }] });
  try {
    const id = await holdAtWorkerQuota(m);
    const held = m.events.find((e) => e.type === 'run_held');
    assert.ok(held, 'run_held was emitted');
    assert.equal(m.events.filter((e) => e.type === 'run_finished').length, 0, 'the run did not end');
    assert.equal(held.kind, 'quota');
    assert.equal(held.role, 'worker');
    assert.equal(held.engine, 'codex');
    assert.match(held.message, /out of credits/);
    assert.equal(held.resets_at, null);
    assert.ok(held.partial_commit, 'the half-done work was committed');
    assert.equal(m.git('status', '--porcelain').trim(), '', 'nothing is left for the next run to mistake for outside changes');
    assert.match(m.git('log', '--format=%s%n%b'), /round 1: quota: partial work[\s\S]*Orchestra-Run/);
    const st = m.state(id);
    assert.equal(st.status, 'running', 'still resumable');
    assert.equal(st.hold.role, 'worker');
    assert.equal(st.model.attempts[0].status, 'FAILED', 'the provider refused the attempt: not UNKNOWN');
    const list = m.manager.interruptedRuns();
    assert.deepEqual(list.map((r) => r.id), [id]);
    assert.equal(list[0].hold.kind, 'quota');
    assert.equal(list[0].hold.engine, 'codex');
    assert.deepEqual(await m.manager.resumeCheck(id), { ok: true, reason: '' });

    m.events.length = 0;
    const exit = new Promise((r) => m.manager.once('run-exit', r));
    assert.equal((await m.manager.resumeRun(id)).runId, id);
    await exit;
    const resumed = m.events.find((e) => e.type === 'run_resumed');
    assert.deepEqual(resumed.held, { kind: 'quota', role: 'worker', engine: 'codex', partial_commit: held.partial_commit });
    assert.equal(resumed.role_changes, undefined);
    assert.deepEqual(resumed.unknown_attempts, [], 'no attempt is UNKNOWN after a hold');
    assert.equal(m.events.filter((e) => e.code === 'invalid_decision').length, 0);
    const leadPrompt = m.prompts().filter((p) => p.role === 'lead' && p.prompt).at(-1).prompt;
    assert.match(leadPrompt, /The run was held because the worker's codex stopped/);
    assert.match(leadPrompt, /Create ok\.txt containing x\./);
    assert.ok(leadPrompt.includes(held.partial_commit), 'the lead is told which commit holds the partial work');
    assert.equal(m.events.find((e) => e.type === 'run_finished').status, 'done');
    assert.equal(m.state(id).hold, undefined, 'the hold is cleared once continued');
    assert.deepEqual(m.manager.interruptedRuns(), []);
  } finally { m.cleanup(); }
});

test('a held run continues with another engine for the role that stopped; the change is recorded and the lead is told', T, async () => {
  const m = makeManager({ lead: [delegate('Create ok.txt containing x.')], worker: [{ error: OUT, actions: [writeOk] }] });
  try {
    const id = await holdAtWorkerQuota(m);
    assert.ok(m.events.find((e) => e.type === 'run_held'));
    await assert.rejects(m.manager.resumeRun(id, { roles: { lead: { engine: 'codex' } } }), /只能给暂停的角色换引擎/, 'only the role that stopped may be switched');
    await assert.rejects(m.manager.resumeRun(id, { roles: { worker: { engine: 'nope' } } }), /engine/);
    m.setScript({ lead: [done()], worker: [] });
    m.events.length = 0;
    const exit = new Promise((r) => m.manager.once('run-exit', r));
    assert.equal((await m.manager.resumeRun(id, { roles: { worker: { engine: 'claude', model: 'sonnet' } } })).runId, id);
    await exit;
    const resumed = m.events.find((e) => e.type === 'run_resumed');
    assert.equal(resumed.role_changes.worker.engine, 'claude');
    assert.equal(resumed.role_changes.worker.from.engine, 'codex');
    const st = m.state(id);
    assert.equal(st.config.roles.worker.engine, 'claude', 'the run continues with the new worker');
    assert.equal(st.roleChanges.length, 1);
    assert.equal(st.roleChanges[0].to.engine, 'claude');
    assert.equal(m.manager.roles.worker.engine, 'claude', 'the worker terminal is the new engine');
    const leadPrompt = m.prompts().filter((p) => p.role === 'lead' && p.prompt).at(-1).prompt;
    assert.match(leadPrompt, /continued the run with another worker: claude \(sonnet\) instead of codex/);
    assert.equal(m.events.find((e) => e.type === 'run_finished').status, 'done');
  } finally { m.cleanup(); }
});
