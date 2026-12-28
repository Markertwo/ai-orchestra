'use strict';
require('../scripts/test-sandbox').root();
// Opening a conversation again: each terminal comes back with ITS OWN earlier conversation of the agent (claude --resume,
// codex resume), in the real program; nothing is replayed from a recording.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TerminalManager } = require('../src/terminal-manager');
const { threadAgents } = require('../src/history');
const { findSession, codexUsageInFile } = require('../src/agent-sessions');
const { buildLaunch } = require('../src/engines');
const { hookSnapshotFor, sessionDirForTest } = require('./hook-fixtures');
const { FAKE, CHECK_OK, delegate, done, worker } = require('./helpers');

const T = { timeout: 120000 };

function makeManager(scripts) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-reopen-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);
  const scriptFile = path.join(tmp, 'script.json');
  const setScript = (sc) => fs.writeFileSync(scriptFile, JSON.stringify(sc));
  setScript(scripts);
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_SCRIPT: scriptFile, FAKE_LOG: path.join(tmp, 'fake.jsonl'), CODEX_HOME: path.join(tmp, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-home'), FAKE_TRANSCRIPT_DIR: tmp });
  const manager = new TerminalManager({
    runsDir: path.join(tmp, 'runs'), sessionsDir: sessionDirForTest(tmp),
    overrides: Object.fromEntries(['claude', 'codex'].map((e) => [e, { file: process.execPath, prefix: [FAKE, '--fake-engine', e] }])),
  });
  const restore = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  const cleanup = () => { manager.kill(); restore(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* handle still held */ } };
  const cfg = (extra = {}) => ({ workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' }, goal: 'Make ok.txt exist.', verify: `python "${CHECK_OK}"`, ...extra });
  const lines = () => fs.readFileSync(path.join(tmp, 'fake.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const argvs = (role) => lines().filter((l) => l.role === role && l.argv).map((l) => l.argv);
  const prompts = (role) => lines().filter((l) => l.role === role && l.prompt).map((l) => l.prompt);
  // the fake programs write their command line a moment after they start
  const launched = async (role, n) => { for (let i = 0; i < 100 && argvs(role).length < n; i++) await new Promise((r) => setTimeout(r, 100)); return argvs(role); };
  const finished = () => new Promise((r) => manager.once('run-exit', r));
  const runToEnd = async (c) => { const exit = finished(); const r = await manager.startRun(c); await exit; return r.runId; };
  return { manager, ws, tmp, cfg, cleanup, setScript, argvs, launched, prompts, runToEnd, homes: { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME } };
}
const SCRIPT1 = { lead: [delegate('Create ok.txt.'), done()], worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] };
const SCRIPT2 = { lead: [delegate('Create second.txt.'), done()], worker: [worker('Created second.txt.', [{ tool: 'Write', path: 'second.txt', content: 'y' }])] };
const stateOf = (m, id) => JSON.parse(fs.readFileSync(path.join(m.tmp, 'runs', id, 'state.json'), 'utf8'));
const ROLES = { lead: { engine: 'claude' }, worker: { engine: 'codex' } };

test('a run remembers which conversation of each agent it used (Claude: its session id; Codex: the id of its session file)', T, async () => {
  const m = makeManager(SCRIPT1);
  try {
    const id = await m.runToEnd(m.cfg());
    const agents = stateOf(m, id).agents;
    assert.match(agents.lead.id, /^[0-9a-f-]{36}$/);
    assert.equal(agents.lead.engine, 'claude');
    assert.match(agents.worker.id, /^[0-9a-f-]{36}$/);
    assert.equal(agents.worker.engine, 'codex');
    assert.deepEqual(threadAgents(path.join(m.tmp, 'runs'), id, ROLES), agents);
    assert.deepEqual(threadAgents(path.join(m.tmp, 'runs'), id, { lead: { engine: 'codex' }, worker: { engine: 'codex' } }), { lead: null, worker: agents.worker }, 'a conversation of another engine does not fit');
    assert.ok(findSession(m.homes, agents.lead), 'the agent still has it');
    assert.ok(findSession(m.homes, agents.worker), 'the agent still has it');
  } finally { m.cleanup(); }
});

test('opening a conversation again starts each terminal with its own earlier conversation; the lead remembers, so it is told nothing', T, async () => {
  const m = makeManager(SCRIPT1);
  try {
    const id = await m.runToEnd(m.cfg());
    const agents = stateOf(m, id).agents;
    m.manager.closeTerminals();                       // the app was closed, a day later...
    m.setScript(SCRIPT2);
    const info = await m.manager.startTerminals(m.cfg({ threadId: id }));
    assert.deepEqual(info.resumed, { lead: true, worker: true });
    assert.equal(info.thread, id);
    const lead = (await m.launched('lead', 2)).at(-1);
    const work = (await m.launched('worker', 2)).at(-1);
    assert.equal(lead[lead.indexOf('--resume') + 1], agents.lead.id, 'claude is asked to resume its session');
    assert.ok(!lead.includes('--session-id'), 'and not to start a new one');
    assert.equal(work[work.indexOf('resume') + 1], agents.worker.id, 'codex is asked to resume its session');
    assert.ok(work.indexOf('resume') < work.indexOf('-s'), 'the boundary flags come after the subcommand');
    assert.ok(lead.includes('--disallowedTools') && lead.some((a) => a.includes('Write,Edit,NotebookEdit')), 'the same editor/delegation denials as a new terminal');
    assert.ok(!lead.includes('--restricted') && !lead.includes('--strict-mcp-config'), 'native capabilities remain available on resume');
    // the follow-up goes to those very terminals: no new process, no digest
    const pid = m.manager.sessions.lead.pty.pid;
    const id2 = await m.runToEnd(m.cfg({ goal: 'Also second.txt.', threadId: id }));
    assert.equal(m.manager.sessions.lead.pty.pid, pid, 'the terminals opened for the conversation are the ones used');
    assert.doesNotMatch(m.prompts('lead').find((p) => /Also second.txt/.test(p)), /EARLIER IN THIS CONVERSATION/, 'the resumed lead remembers: it is not told again');
    assert.ok(fs.existsSync(path.join(m.ws, 'second.txt')));
    const again = stateOf(m, id2);
    assert.equal(again.config.threadId, id, 'the new run is part of the conversation');
    assert.deepEqual(again.agents, agents, 'the same agent conversations carry on');
  } finally { m.cleanup(); }
});

test('a role whose conversation the agent no longer has opens a new one, and a fresh lead is told what came before', T, async () => {
  const m = makeManager(SCRIPT1);
  try {
    const id = await m.runToEnd(m.cfg());
    const agents = stateOf(m, id).agents;
    fs.rmSync(path.join(m.homes.claude, 'projects', 'fake', `${agents.lead.id}.jsonl`));      // claude cleaned it up
    m.manager.closeTerminals();
    m.setScript(SCRIPT2);
    const info = await m.manager.startTerminals(m.cfg({ threadId: id }));
    assert.deepEqual(info.resumed, { lead: false, worker: true });
    assert.deepEqual(m.manager.sessionResets, ['lead'], 'a lost native session is recorded explicitly for the next Run notice');
    assert.ok((await m.launched('lead', 2)).at(-1).includes('--session-id'), 'a new claude conversation');
    assert.ok((await m.launched('worker', 2)).at(-1).includes('resume'), 'the worker still resumes');
    await m.runToEnd(m.cfg({ goal: 'Also second.txt.', threadId: id }));
    assert.match(m.prompts('lead').find((p) => /Also second.txt/.test(p)), /EARLIER IN THIS CONVERSATION[\s\S]*Make ok\.txt exist/, 'the fresh lead gets the digest');
  } finally { m.cleanup(); }
});

test('terminals that hold another conversation are reopened for the one asked for; a plain request asks for none', T, async () => {
  const m = makeManager(SCRIPT1);
  try {
    const first = await m.runToEnd(m.cfg());
    m.setScript(SCRIPT2);
    const other = await m.runToEnd(m.cfg({ goal: 'A different thing.' }));            // no thread given: a conversation of its own
    assert.notEqual(stateOf(m, other).config.threadId, first);
    const pid = m.manager.sessions.lead.pty.pid;
    await m.manager.startTerminals(m.cfg());                                           // nothing asked for: the open terminals fit
    assert.equal(m.manager.sessions.lead.pty.pid, pid);
    const info = await m.manager.startTerminals(m.cfg({ threadId: first }));          // asked for the first conversation: reopened
    assert.notEqual(m.manager.sessions.lead.pty.pid, pid);
    assert.deepEqual(info.resumed, { lead: true, worker: true });
  } finally { m.cleanup(); }
});

test('launch: resume opens the same session with the same boundary flags; a new terminal does not resume', () => {
  const tmp = require('../scripts/test-sandbox').fixturePath('reopen-launch-build');
  fs.mkdirSync(tmp, { recursive: true });
  const hookSnapshot = hookSnapshotFor('reopen-launch-tests');
  const base = { workspace: tmp, model: '', effort: '', speed: 'standard', network: false, paths: { events: path.join(tmp, 'e.jsonl'), audit: path.join(tmp, 'a.jsonl'), guardConfig: path.join(tmp, 'g.json'), hooks: hookSnapshot.files, hookSnapshot } };
  const id = '01a1485e-b1e3-70b3-83d1-3711b91d6a44';
  const override = (engine) => ({ file: 'x', prefix: ['--fake-engine', engine], restricted: true });
  const c = buildLaunch({ ...base, engine: 'claude', role: 'worker', resume: { sessionId: id, file: 'f' }, override: override('claude') });
  assert.equal(c.args[c.args.indexOf('--resume') + 1], id);
  assert.ok(!c.args.includes('--session-id'));
  assert.equal(c.resumed, true);
  assert.equal(c.sideChannel.sessionId, id);
  const x = buildLaunch({ ...base, engine: 'codex', role: 'lead', resume: { sessionId: id, file: 'rollout-f.jsonl' }, override: override('codex') });
  assert.deepEqual(x.args.slice(2, 4), ['resume', id]);
  assert.equal(x.args[x.args.indexOf('-s') + 1], 'read-only');
  assert.equal(x.sideChannel.file, 'rollout-f.jsonl');
  const n = buildLaunch({ ...base, engine: 'claude', role: 'lead', override: override('claude') });
  assert.ok(n.args.includes('--session-id') && !n.args.includes('--resume'));
  assert.equal(n.resumed, false);
});

test('a conversation opened again does not count what it used before against the new run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-reopen-'));
  const file = path.join(dir, 'rollout-x.jsonl');
  const tc = (input, cached, output) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } }) + '\n';
  fs.writeFileSync(file, tc(1000, 200, 50) + '{"type":"other"}\n' + tc(5000, 3000, 400) + '{"cut');
  assert.equal(codexUsageInFile(file), (5000 - 3000) + 400, 'the last total, cached input not counted');
  assert.equal(codexUsageInFile(path.join(dir, 'missing.jsonl')), 0);
});
