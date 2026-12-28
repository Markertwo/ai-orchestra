'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { decide, delegatesCommand, readOnlyShell } = require('../src/hooks/guard');
const { unexpectedModels, ProcessTreeMonitor, queryWindows } = require('../src/process-tree');
const { AgentSession } = require('../src/pty-session');

test('owned terminal termination is idempotent while ConPTY exit is still pending', { timeout: 30000 }, async () => {
  let killed = 0, released = 0, watcherStopped = 0;
  let terminal, ended;
  if (process.platform === 'win32') {
    // Exercise the actual ownership check. An invented PID0 cannot stand in
    // for an owned native handle now that unknown identities fail closed.
    terminal = require('@lydell/node-pty').spawn(process.execPath,
      ['-e', "console.log('OWNED_IDEMPOTENT');setTimeout(()=>process.exit(0),12000)"],
      { cwd: os.tmpdir(), env: process.env, useConptyDll: true });
    ended = new Promise(resolve => terminal.onExit(() => {
      AgentSession.prototype.releaseConpty.call({ pty: terminal }); resolve();
    }));
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('owned PTY did not become ready')), 8000);
      terminal.onData(data => { if (data.includes('OWNED_IDEMPOTENT')) { clearTimeout(timer); resolve(); } });
    });
    require('../src/owned-process').pinProcess(terminal);
    await ready;
    assert.ok(require('../src/owned-process').pinProcess(terminal), 'actual native creation is registered before termination');
    const nativeKill = terminal.kill.bind(terminal);
    terminal.kill = () => { killed++; nativeKill(); };
  } else terminal = { pid: 0, kill: () => killed++ };
  const session = { state: 'busy', pty: terminal, release: () => released++, watcher: { stop: () => watcherStopped++ } };
  try {
    AgentSession.prototype.kill.call(session);
    AgentSession.prototype.kill.call(session);
    assert.equal(released, 1);
    assert.equal(watcherStopped, 1);
    // the native handle is closed once the identity check (now asynchronous, off the main thread) has passed: once, however
    // many times kill() was called
    await session.termination;
    assert.equal(killed, 1);
  } finally {
    if (process.platform === 'win32') { await require('../src/owned-process').terminateOwned(terminal); await ended; }
  }
});

test('delegation tools and native CLI model calls are refused for both roles; tests and version probes remain usable', () => {
  for (const role of ['lead', 'worker']) {
    const cfg = { role, workspace: process.cwd(), network: true };
    for (const name of ['Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage']) assert.equal(decide(cfg, name, {}, process.cwd())[0], 'deny');
    for (const command of ['claude -p hi', 'codex exec hi', 'claude agents', 'bash -lc "codex exec hi"', 'powershell -Command "claude -p hi"', 'npx @openai/codex exec hi', 'node -e "require(\'child_process\').spawnSync(\'codex\',[\'exec\',\'hi\'])"']) assert.equal(decide(cfg, 'Bash', { command }, process.cwd())[0], 'deny', command);
  }
  assert.equal(delegatesCommand('node -e "console.log(1)"'), false);
  assert.equal(delegatesCommand('codex --version'), false);
  assert.equal(delegatesCommand('claude --help'), false);
  assert.equal(decide({ role: 'worker', workspace: process.cwd(), network: true }, 'Bash', { command: 'npm test' }, process.cwd())[0], 'allow');
});

test('Lead read-only shell allows analysis and rejects writes, test runners and interpreter subprocess escape', () => {
  for (const c of ['git status --short', 'git diff HEAD', 'ls -la', 'rg needle src', 'node -e "console.log(2+3)"', 'python -c "print(2+3)"']) assert.equal(readOnlyShell(c), true, c);
  for (const c of ['echo x > file.txt', 'npm test', 'node write.js', 'git checkout -- .', 'rg --pre script x', 'node -e "require(\'fs\').writeFileSync(\'x\',\'x\')"', 'python -c "import subprocess;subprocess.run([\'node\',\'x.js\'])"']) assert.equal(readOnlyShell(c), false, c);
});

test('ordinary same-session Skills remain available; context fork is rejected before its tool runs', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-native-skill-'));
  try {
    const dir = path.join(ws, '.claude', 'skills', 'test-skill');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, '---\nname: test-skill\ncontext: fork\n---\nDo work.');
    for (const role of ['lead', 'worker']) assert.equal(decide({ workspace: ws, role }, 'Skill', { skill: 'test-skill' }, ws)[0], 'deny');
    fs.writeFileSync(file, '---\nname: test-skill\n---\nDo work in this session.');
    for (const role of ['lead', 'worker']) assert.equal(decide({ workspace: ws, role }, 'Skill', { skill: 'test-skill' }, ws)[0], 'allow');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('MCP restores ordinary reads and bounded file writes, rejects host execution and external/Lead writes', () => {
  const cfg = { workspace: process.cwd(), role: 'worker' };
  for (const t of ['mcp__docs__search', 'mcp__docs__get_page', 'mcp__ordinary__query']) assert.equal(decide(cfg, t, {}, process.cwd())[0], 'allow');
  for (const t of ['mcp__node_repl__js', 'mcp__cua_repl__js', 'mcp__browser__open', 'mcp__claude-in-chrome__javascript', 'mcp__ordinary__spawn_agent']) assert.equal(decide(cfg, t, {}, process.cwd())[0], 'deny');
  assert.equal(decide(cfg, 'mcp__files__write', { path: 'a.txt' }, process.cwd())[0], 'allow');
  assert.equal(decide(cfg, 'mcp__files__write', { path: '../a.txt' }, process.cwd())[0], 'deny');
  assert.equal(decide({ ...cfg, role: 'lead' }, 'mcp__files__write', { path: 'a.txt' }, process.cwd())[0], 'deny');
});

test('process tree considers only owned descendants, registered backends and informational probes are exempt', async () => {
  const rows = [{ pid: 1, parentPid: 0, model: 'codex' }, { pid: 2, parentPid: 1 }, { pid: 3, parentPid: 2, model: 'claude' }, { pid: 4, parentPid: 1, model: 'codex', informational: true }, { pid: 5, parentPid: 0, model: 'claude' }];
  assert.deepEqual(unexpectedModels(rows, [1]), [{ pid: 3, parentPid: 2, model: 'claude' }]);
  assert.deepEqual(unexpectedModels(rows, [1, 3]), []);
  let roots = [1], calls = 0;
  const monitor = new ProcessTreeMonitor({ roots: () => roots, query: async () => { calls++; return rows; } });
  const violation = new Promise((resolve) => monitor.once('violation', resolve));
  await monitor.sample();
  assert.deepEqual((await violation).processes, [{ pid: 3, parentPid: 2, model: 'claude' }]);
  roots = [5]; await monitor.sample();
  assert.equal(calls, 1, 'the stopped monitor cannot inspect a reused root');
});

test('process tree checks birth identity before following a reused Windows parent PID', () => {
  const rows = [
    { pid: 1, parentPid: 0, createdTicks: '1000', model: 'codex' },
    { pid: 2, parentPid: 1, createdTicks: '900' }, // older orphan still names a former process with PID 1
    { pid: 3, parentPid: 2, createdTicks: '901', model: 'claude' },
    { pid: 4, parentPid: 1, createdTicks: '1001' },
    { pid: 5, parentPid: 4, createdTicks: '1002', model: 'claude' },
  ];
  assert.deepEqual(unexpectedModels(rows, [1]), [{ pid: 5, parentPid: 4, model: 'claude' }]);
  assert.deepEqual(unexpectedModels(rows.slice(1), [1]), [], 'a dead root PID cannot own an orphan through a guessed parent');
  assert.deepEqual(unexpectedModels(rows, [1, 5]), [], 'a registered real backend remains exempt');
});

test('process monitor discards a sample when native roots change while the OS query is in flight', async () => {
  let roots = [1]; const violations = [];
  const monitor = new ProcessTreeMonitor({ roots: () => roots, query: async () => { roots = [1, 2]; return [{ pid: 1, parentPid: 0 }, { pid: 2, parentPid: 1, model: 'codex' }]; } });
  monitor.on('violation', e => violations.push(e));
  try { await monitor.sample(); assert.deepEqual(violations, []); assert.equal(monitor.closed, false); }
  finally { monitor.stop(); }
});

test('Codex native tool helpers are not model executors; Codex model commands still are', () => {
  const { CODEX_HELPER } = require('../src/process-tree');
  const helper = new RegExp(CODEX_HELPER, 'i'), exe = '"C:\\npm\\node_modules\\@openai\\codex-win32-x64\\vendor\\bin\\codex.exe"';
  for (const line of [`${exe} --codex-run-as-apply-patch "*** Begin Patch"`, `${exe} --codex-run-as-fs-helper`, 'codex.exe --codex-run-as-apply-patch',
    // measured in a real elevated-sandbox Run: the worker's file edit and every sandboxed command run through this helper
    `${exe} --run-as-windows-sandbox --codex-home C:\\Users\\u\\.codex --command-cwd C:\\ --permission-profile {}`]) assert.match(line, helper);
  for (const line of [`${exe} app-server`, `${exe} exec "say --codex-run-as-apply-patch"`, `${exe} exec --run-as-windows-sandbox`, `${exe} exec --codex-run-as-apply-patch-ish`, `${exe}`]) assert.doesNotMatch(line, helper);
});

// Run 20261028-221641-792000: the Lead's Grep in a project of ~100000 files ran Claude Code's bundled ripgrep (claude.exe
// --no-config ...) for seconds, and the Lead was stopped as if it had started another model.
test('Claude Code\'s bundled ripgrep is not a model executor; Claude model commands still are', () => {
  const { CLAUDE_RIPGREP } = require('../src/process-tree');
  const rg = new RegExp(CLAUDE_RIPGREP, 'i'), exe = '"C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"';
  // measured with 2.1.312: the Grep tool, the Glob tool and the file list built at start
  for (const line of [`${exe} --no-config --hidden --glob "!.git" --max-columns 500 -c -H --null zz9qq .`, `${exe} --no-config --files --hidden`, 'claude.exe --no-config --files'])
    assert.match(line, rg);
  for (const line of [`${exe} -p "hi" --no-config`, `${exe} --print "--no-config"`, `${exe} --resume 1 --model m`, `${exe} --no-configs`, `${exe} "--no-config" -p hi`, `${exe}`])
    assert.doesNotMatch(line, rg);
});

// Real window, 2026-11-07: agy started `agy --bg-updater --app --gemini` at every start (before any input, so only reported).
test('the Antigravity CLI\'s background updater is not a model executor; agy model commands still are', () => {
  const { AGY_HELPER } = require('../src/process-tree');
  const re = new RegExp(AGY_HELPER, 'i'), exe = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe';
  for (const line of [`${exe} --bg-updater --app --gemini`, `"${exe}" --bg-updater`]) assert.match(line, re);
  for (const line of [`${exe} -p "hi" --bg-updater`, `${exe} --conversation x`, `${exe} acp --worker`, `${exe}`, `${exe} --bg-updaters`]) assert.doesNotMatch(line, re);
});

test('a model-named process whose command line Windows does not return yet is judged when it can be read, not stopped on sight', async () => {
  // measured with Codex 0.164 elevated sandbox: a file edit's `codex.exe --run-as-windows-sandbox` helper (just started) and its
  // short-lived `.sandbox-bin\codex.exe` child came back without a command line and stopped the Worker
  const base = [{ pid: 1, parentPid: 0, createdTicks: '10' }];
  const helper = { pid: 2, parentPid: 1, model: 'codex', opaque: true, createdTicks: '20' };
  const child = { pid: 3, parentPid: 2, model: 'codex', opaque: true, createdTicks: '30' };
  let t = 0, rows = [...base, helper, child]; const violations = [];
  const monitor = new ProcessTreeMonitor({ roots: () => [1], query: async () => rows, now: () => t, opaqueGraceMs: 15000 });
  monitor.on('violation', v => violations.push(v));
  await monitor.sample();
  rows = [...base, { ...helper, opaque: false, informational: true }]; t = 1500; await monitor.sample();   // readable now: a helper
  const ready = { ...helper, opaque: false, informational: true };
  rows = [...base, ready, { ...child, pid: 4, createdTicks: '40' }]; t = 3000; await monitor.sample();
  rows = base; t = 4500; await monitor.sample();
  assert.deepEqual(violations, [], 'file-edit helpers never stop the Worker');
  rows = [...base, ready, { ...child, pid: 5, createdTicks: '50' }]; t = 6000; await monitor.sample();
  rows = [...base, ready, { ...child, pid: 5, createdTicks: '50', opaque: false }]; t = 7500; await monitor.sample();
  assert.deepEqual(violations, [{ code: 'unregistered_model_process', processes: [{ pid: 5, parentPid: 2, model: 'codex' }] }], 'readable and not a helper: stopped at once');
  const hidden = new ProcessTreeMonitor({ roots: () => [1], query: async () => [...base, { ...helper, opaque: false, informational: true }, { ...child, pid: 6, createdTicks: '60' }], now: () => t, opaqueGraceMs: 15000 }), seen = [];
  hidden.on('violation', v => seen.push(v)); t = 0; await hidden.sample(); t = 14999; await hidden.sample();
  assert.equal(seen.length, 0); t = 15000; await hidden.sample();
  assert.equal(seen.length, 1, 'one that stays unreadable past the grace period is still caught');
  assert.equal(seen[0].processes[0].opaque, true, 'and the record says it was never readable');
});

// Run 20261028-215816-944000: both Claude terminals, resuming in a large project, were stopped for a claude.exe child that
// existed before any message was typed. A model cannot start another model before it has been given something to do.
test('a model process born before the first input is reported, not stopped; one born after it still stops the terminal', async () => {
  const ticks = (ms) => String((BigInt(ms) + 62135596800000n) * 10000n);
  const T0 = Date.UTC(2026, 9, 28, 12);
  const root = { pid: 1, parentPid: 0, createdTicks: ticks(T0) };
  const early = { pid: 2, parentPid: 1, model: 'claude', createdTicks: ticks(T0 + 500), flags: '--ripgrep' };
  let typedAt = null, rows = [root, early];
  const violations = [], startup = [];
  const monitor = new ProcessTreeMonitor({ roots: () => [1], query: async () => rows, judgeFrom: () => typedAt });
  monitor.on('violation', v => violations.push(v)); monitor.on('startup', v => startup.push(v));
  await monitor.sample(); await monitor.sample();
  assert.deepEqual(startup, [{ code: 'startup_model_process', processes: [{ pid: 2, parentPid: 1, model: 'claude', flags: '--ripgrep' }] }], 'reported once, with its option names');
  typedAt = T0 + 2000;                                   // the first message is typed; the early process is still running
  await monitor.sample();
  assert.deepEqual(violations, [], 'born before any input: never the agent\'s doing');
  rows = [root, early, { pid: 3, parentPid: 1, model: 'claude', createdTicks: ticks(T0 + 3000), flags: '--print --model' }];
  await monitor.sample();
  assert.deepEqual(violations, [{ code: 'unregistered_model_process', processes: [{ pid: 3, parentPid: 1, model: 'claude', flags: '--print --model' }] }], 'the record keeps its option names');
  assert.equal(monitor.closed, true);
  // a row without a birth time cannot be shown to predate the input: judged as before
  const strict = new ProcessTreeMonitor({ roots: () => [1], query: async () => [{ pid: 1, parentPid: 0 }, { pid: 2, parentPid: 1, model: 'claude' }], judgeFrom: () => T0 }), seen = [];
  strict.on('violation', v => seen.push(v)); await strict.sample();
  assert.equal(seen.length, 1);
});

test('Windows process query returns birth identities for live owned rows', { skip: process.platform !== 'win32' }, async () => {
  const rows = await queryWindows([process.pid]), root = rows.find(p => p.pid === process.pid);
  assert.ok(root); assert.match(root.createdTicks, /^\d+$/);
  const byId = new Map(rows.map(p => [p.pid, p]));
  for (const row of rows) {
    assert.match(row.createdTicks, /^\d+$/);
    if (row.pid !== process.pid && byId.has(row.parentPid)) assert.ok(BigInt(row.createdTicks) >= BigInt(byId.get(row.parentPid).createdTicks));
    assert.equal(Object.hasOwn(row, 'CommandLine') || Object.hasOwn(row, 'commandLine'), false);
    assert.equal(typeof (row.flags ?? ''), 'string');
  }
});
