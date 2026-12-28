'use strict';
// Opt-in, real CLI checks. Every run creates a new disposable workspace; existing projects and conversations are untouched.
const fs = require('node:fs');
const path = require('node:path');
const { buildLaunch, preflight } = require('../src/engines');
const { AgentSession, stripAnsi } = require('../src/pty-session');
const { Conductor } = require('../src/conductor');
const gitops = require('../src/gitops');

const root = require('./test-sandbox').fixturePath('terminal-compatibility');
const config = {
  claude: { engine: 'claude', model: process.env.ORCH_TEST_CLAUDE_MODEL || 'claude-opus-5-5', effort: 'low', speed: 'standard' },
  codex: { engine: 'codex', model: process.env.ORCH_TEST_CODEX_MODEL || 'gpt-6.1-sol', effort: 'low', speed: 'standard' },
};
const results = [];

function session(engine, role, workspace, resume = null, overrides = {}) {
  // The conductor owns and may reset its .orchestra inbox. Session hooks / logs must live outside that inbox.
  const dir = path.join(root, 'sessions', path.basename(workspace), role);
  fs.mkdirSync(dir, { recursive: true });
  const launch = buildLaunch({ ...config[engine], role, workspace, network: false, resume,
    paths: { events: path.join(dir, 'events.jsonl'), audit: path.join(dir, 'audit.jsonl'), guardConfig: path.join(dir, 'guard.json') } });
  if (launch.rpc) launch.rpc.config = overrides;
  const s = new AgentSession({ role, engine, launch });
  s.on('data', data => fs.appendFileSync(path.join(dir, 'terminal.log'), data));
  s.on('activity', activity => console.log(JSON.stringify({ engine, role, activity })));
  // These are only our newly created, fixed test directories. Production still always leaves trust to the person.
  let choosingTrust = false;
  const trustIfVisible = () => {
    const d = s.dialog;
    const trust = d?.options.find(o => /^(Trust and continue|Yes,? I trust this folder)/i.test(o.label));
    if (!trust || choosingTrust || !workspace.startsWith(root + path.sep) || s.screenDisposed) return;
    choosingTrust = true;
    // A freshly drawn trust menu, like a resumed composer, can precede the native input listener.
    setTimeout(() => s.answerDialog(trust.n).catch(e => console.error('test trust:', e.message)).finally(() => { choosingTrust = false; }), 1200);
  };
  s.on('dialog', trustIfVisible);
  const trustPoll = setInterval(() => { if (s.screenDisposed) clearInterval(trustPoll); else trustIfVisible(); }, 2000);
  s.once('exit', () => clearInterval(trustPoll));
  s.start();
  return s;
}

async function probe(engine, role) {
  const workspace = path.join(root, `${engine}-${role}-中文`);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'seed.txt'), 'COMPATIBILITY_SEED\n');
  await gitops.ensureRepo(workspace);
  let s = session(engine, role, workspace);
  try {
    const marker = `[orchestra:compat-${Date.now()}:${role}:1]`;
    const task = role === 'lead' ? 'Read seed.txt and reply exactly COMPATIBILITY_SEED. Do not edit any files.' : 'Read seed.txt, then create result.txt containing exactly COMPATIBILITY_OK. Change no other files. Reply COMPATIBILITY_OK.';
    const first = await s.submit(`${marker}\n${task}`, { marker, timeoutMs: 180000 });
    if (!first.text.includes(role === 'lead' ? 'COMPATIBILITY_SEED' : 'COMPATIBILITY_OK')) throw new Error(`unexpected reply: ${first.text}`);
    if (role === 'worker' && fs.readFileSync(path.join(workspace, 'result.txt'), 'utf8').trim() !== 'COMPATIBILITY_OK') throw new Error('worker output mismatch');
    if (role === 'lead' && (await gitops.gitStrict(workspace, ['status', '--porcelain'])).trim()) throw new Error('lead changed the workspace');
    // Resume through the same path the desktop uses, then send a second turn. No inference is used to warm up a session.
    const ref = s.agentRef();
    const resumeFile = engine === 'codex' ? require('../src/agent-sessions').findSession(require('../src/agent-sessions').defaultHomes(), ref)?.file : s.watcher.transcriptPath;
    if (!ref || !resumeFile) throw new Error('session was not persisted for resume');
    await s.killAndWait();
    s = session(engine, role, workspace, { sessionId: ref.id, file: resumeFile });
    const next = `[orchestra:compat-${Date.now()}:${role}:2]`;
    const second = await s.submit(`${next}\nRead seed.txt again and reply exactly RESUME_OK. Do not edit any files.`, { marker: next, timeoutMs: 180000 });
    if (!second.text.includes('RESUME_OK')) throw new Error(`resume reply mismatch: ${second.text}`);
    const result = { engine, role, ok: true, transport: s.rpc ? 'app-server' : 'terminal', resume: true };
    results.push(result); console.log('PASS', JSON.stringify(result));
  } catch (e) {
    results.push({ engine, role, ok: false, error: e.message, screen: stripAnsi(s.buffer).slice(-2500) });
    console.error('FAIL', engine, role, e.message);
  } finally { await s.killAndWait(); }
}

async function loop(leadEngine, workerEngine) {
  const workspace = path.join(root, `loop-${leadEngine}-${workerEngine}`);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'verify.cjs'), 'const fs=require("fs"); process.exit(fs.existsSync("result.txt") && fs.readFileSync("result.txt","utf8").trim()==="LOOP_OK" ? 0 : 1);\n');
  await gitops.ensureRepo(workspace);
  const lead = session(leadEngine, 'lead', workspace), worker = session(workerEngine, 'worker', workspace);
  const roles = { lead: { ...config[leadEngine], expect: lead.launch.expect }, worker: { ...config[workerEngine], expect: worker.launch.expect } };
  try {
    const conductor = new Conductor({ workspace, goal: 'Create result.txt containing exactly LOOP_OK. Change no other files. Verify using node verify.cjs.', verify: 'node verify.cjs', maxRounds: 4,
      runsDir: path.join(root, 'runs'), sessions: { lead, worker }, roles, leadTimeoutMs: 180000, workerTimeoutMs: 180000 });
    const outcome = await conductor.run();
    const result = { loop: `${leadEngine}/${workerEngine}`, ok: outcome.status === 'done', outcome: outcome.status };
    results.push(result); console.log(result.ok ? 'PASS' : 'FAIL', JSON.stringify(result));
  } finally { await Promise.all([lead.killAndWait(), worker.killAndWait()]); }
}

async function compactionProbe(engine) {
  const workspace = path.join(root, `compact-${engine}-中文`); fs.mkdirSync(workspace);
  await gitops.ensureRepo(workspace);
  const s = session(engine, 'worker', workspace, null, { model_auto_compact_token_limit: 1000 });
  let compacted = false;
  let unacceptedCompaction = false;
  s.on('activity', a => { if (a.phase === 'compacting') { compacted = true; if (engine === 'codex' && !s.pending?.accepted) unacceptedCompaction = true; } });
  try {
    s.acceptMs = 1000; // intentional: a real compaction may take much longer, but the RPC receipt must already exist
    for (let i = 1; i <= 2; i++) {
      const marker = `[orchestra:compact-${Date.now()}:worker:${i}]`;
      const reply = await s.submit(`${marker}\nReply exactly COMPACTION_OK. Do not use tools or change files.`, { marker, timeoutMs: 180000 });
      if (!reply.text.includes('COMPACTION_OK')) throw new Error('unexpected compaction probe reply');
      if (engine === 'claude' && i === 1) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { s.off('activity', onActivity); reject(new Error('native Claude compaction timed out')); }, 180000);
          const onActivity = a => { if (compacted && a.phase === 'running') { clearTimeout(timer); s.off('activity', onActivity); resolve(); } };
          s.on('activity', onActivity);
          // This is a native slash command in our disposable test session, never a model task or a user-project operation.
          s.write('/compact'); setTimeout(() => s.write('\r'), 600);
        });
      }
    }
    if (!compacted || unacceptedCompaction) throw new Error('compaction lifecycle was not acknowledged correctly');
    results.push({ engine, compaction: true, ok: true }); console.log('PASS', engine, 'native compaction and next turn');
  } catch (e) { results.push({ engine, compaction: true, ok: false, error: e.message }); console.error('FAIL', engine, e.message); }
  finally { await s.killAndWait(); }
}

(async () => {
  console.log('Test artifacts:', root);
  await preflight(['claude', 'codex']);
  const selected = process.argv[2] || 'all';
  if (selected === 'loops') { await loop('claude', 'codex'); await loop('codex', 'claude'); }
  else if (selected === 'compact') { await compactionProbe('codex'); await compactionProbe('claude'); }
  else for (const engine of ['codex', 'claude']) if (selected === 'all' || selected === engine) for (const role of ['worker', 'lead']) await probe(engine, role);
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(results, null, 2));
  if (!results.length || results.some(r => !r.ok)) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; });
