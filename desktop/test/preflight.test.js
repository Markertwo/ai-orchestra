'use strict';
require('../scripts/test-sandbox').root();
// F8 of the third review: a probe that failed while the terminals were being prepared (asynchronously) must not be asked again
// synchronously when the command line is built: that would block the whole main process (every window) for up to 30 seconds.
// The programs are simulated in memory: nothing is started. (Its own file: it replaces child_process functions for the process.)
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const path = require('node:path');

test('F8: a failed asynchronous probe is kept as a failure; building the launch reports it without a synchronous retry', async () => {
  let asyncCalls = 0;
  let syncRetries = 0;
  const realExecFile = cp.execFile;
  const realSpawnSync = cp.spawnSync;
  cp.execFile = (file, args, options, callback) => {
    if (args[0] === 'mcp' || args[0] === 'features') { asyncCalls++; callback(Object.assign(new Error('simulated failure'), { code: 1 }), '', 'simulated failure'); }
    else callback(null, process.execPath + '\n', '');
  };
  cp.spawnSync = (file, args) => {
    if (args[0] === 'mcp' || args[0] === 'features') { syncRetries++; return { status: 1, stderr: 'simulated failure' }; }
    return { status: 0, stdout: process.execPath + '\n' };
  };
  const saved = process.env.ORCH_CODEX_PATH;
  process.env.ORCH_CODEX_PATH = __filename;
  try {
    delete require.cache[require.resolve('../src/engines')];
    const engines = require('../src/engines');
    await engines.preflight(['codex'], { workspace: __dirname });
    assert.equal(asyncCalls, 2, 'both probes were asked (asynchronously)');
    assert.throws(() => engines.buildLaunch({ engine: 'codex', role: 'worker', workspace: __dirname, paths: {}, network: false }), /MCP server list|feature list/);
    assert.throws(() => engines.buildLaunch({ engine: 'codex', role: 'lead', workspace: __dirname, paths: {} }), /MCP server list|feature list/, 'and again, from the cache');
    assert.equal(syncRetries, 0, 'never asked again synchronously');
  } finally {
    cp.execFile = realExecFile;
    cp.spawnSync = realSpawnSync;
    if (saved === undefined) delete process.env.ORCH_CODEX_PATH; else process.env.ORCH_CODEX_PATH = saved;
    delete require.cache[require.resolve('../src/engines')];
  }
});

for (const supported of [true, false]) test(`Codex daemon isolation is discovered asynchronously (supported=${supported}), without a main-process help probe`, async () => {
  const realExecFile = cp.execFile, realSpawnSync = cp.spawnSync;
  const saved = process.env.ORCH_CODEX_PATH;
  let helpCalls = 0;
  cp.execFile = (file, args, options, callback) => {
    if (args[0] === '--help') { helpCalls++; callback(null, supported ? '--no-daemon' : '--model --sandbox', ''); }
    else if (args[0] === 'mcp') callback(null, '[]', '');
    else if (args[0] === 'features') callback(null, '', '');
    else callback(null, process.execPath + '\n', '');
  };
  cp.spawnSync = () => { throw new Error('a cached launch must not run a synchronous probe'); };
  process.env.ORCH_CODEX_PATH = __filename;
  try {
    delete require.cache[require.resolve('../src/engines')];
    const engines = require('../src/engines');
    await engines.preflight(['codex'], { workspace: __dirname });
    for (const role of ['lead', 'worker']) {
      const l = engines.buildLaunch({ engine: 'codex', role, workspace: __dirname, paths: {} });
      assert.equal(l.args.includes('--no-daemon'), supported);
    }
    assert.equal(helpCalls, 1, 'the two terminals share the capability result, not a daemon');
  } finally {
    cp.execFile = realExecFile; cp.spawnSync = realSpawnSync;
    if (saved === undefined) delete process.env.ORCH_CODEX_PATH; else process.env.ORCH_CODEX_PATH = saved;
    delete require.cache[require.resolve('../src/engines')];
  }
});

for (const remote of [false, true]) test(`workspace MCP inventories stay separate; ordinary reads and host denials use the correct native config layer (remote=${remote})`, async () => {
  const realExec = cp.execFile, realSync = cp.spawnSync, saved = process.env.ORCH_CODEX_PATH;
  const a = __dirname, b = path.dirname(__dirname), seen = [];
  cp.execFile = (_file, args, options, callback) => {
    if (args[0] === 'mcp') { seen.push(options.cwd); callback(null, JSON.stringify([{ name: options.cwd === a ? 'ordinary_docs' : 'node_repl', enabled: true }]), ''); }
    else if (args[0] === 'features') callback(null, 'multi_agent stable true\nplugins stable true\n', '');
    else if (args[0] === '--help') callback(null, `--no-daemon ${remote ? '--remote --remote-auth-token-env' : ''}`, '');
    else if (args[0] === 'app-server') callback(null, '--ws-token-sha256', '');
    else callback(null, process.execPath + '\n', '');
  };
  cp.spawnSync = () => { throw new Error('workspace launch must use its own asynchronous cache'); };
  process.env.ORCH_CODEX_PATH = __filename;
  try {
    delete require.cache[require.resolve('../src/engines')];
    const engines = require('../src/engines');
    await engines.preflight(['codex'], { workspace: a });
    await engines.preflight(['codex'], { workspace: b });
    const ordinary = engines.buildLaunch({ engine: 'codex', role: 'lead', workspace: a, paths: {} });
    const host = engines.buildLaunch({ engine: 'codex', role: 'worker', workspace: b, paths: {} });
    assert.deepEqual(seen, [a, b]);
    if (remote) {
      assert.equal(ordinary.rpc.config['mcp_servers.ordinary_docs.default_tools_approval_mode'], 'writes');
      assert.deepEqual(ordinary.rpc.config['mcp_servers.ordinary_docs.tools'], {});
      assert.ok(!ordinary.rpc.args.some((x) => /mcp_servers\.ordinary_docs\./.test(x)), 'partial MCP policies must not break app-server account/read bootstrap');
      assert.ok(!ordinary.args.some((x) => /mcp_servers\.ordinary_docs\./.test(x)));
    } else {
      assert.ok(ordinary.args.includes('mcp_servers.ordinary_docs.default_tools_approval_mode="writes"'));
      assert.ok(ordinary.args.includes('mcp_servers.ordinary_docs.tools={}'));
    }
    assert.ok(!ordinary.args.some((x) => x.includes('ordinary_docs={command')));
    assert.ok(host.args.includes('mcp_servers.node_repl={command="cmd", enabled=false}'));
    assert.ok(!host.args.includes('features.plugins=false'), 'ordinary plugin Skills remain native');
    assert.ok(ordinary.args.includes('approvals_reviewer="user"'), 'approval review does not start a hidden model reviewer');
  } finally {
    cp.execFile = realExec; cp.spawnSync = realSync;
    if (saved === undefined) delete process.env.ORCH_CODEX_PATH; else process.env.ORCH_CODEX_PATH = saved;
    delete require.cache[require.resolve('../src/engines')];
  }
});

// Runs 20261103-020201-792000 and 20261106-234828-583000: the chatgpt-meetings plugin's local MCP (handed CODEX_CLI_PATH) started
// `codex app-server` under the Worker 50-60 min in, and the process monitor stopped the run as a delegation. Plugin MCPs are not
// in `codex mcp list` and `features.apps=false` does not stop them (measured, Codex 0.166), so they are found on disk.
test('plugin MCP servers that start a model CLI, or run host code, are switched off for both roles; ordinary ones stay', async () => {
  const fs = require('node:fs'), os = require('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-codex-home-'));
  const put = (rel, servers) => { const d = path.join(home, 'plugins', 'cache', ...rel.split('/')); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: servers })); };
  put('openai-curated-remote/chatgpt-meetings/0.8.106', { 'chatgpt-meetings': { command: './scripts/launch_meetings_mcp', args: ['./scripts/start.mjs'], env_vars: ['CODEX_HOME', 'CODEX_CLI_PATH'] } });
  put('m/wrapper/1.0', { 'second-opinion': { command: 'C:\\tools\\codex.exe', args: ['mcp-server'] } });
  put('m/browser/2.0', { playwright: { command: 'npx', args: ['@playwright/mcp'] } });
  put('m/docs/1.0', { docs: { command: 'node', args: ['server.js'], env_vars: ['CODEX_HOME', 'DOCS_TOKEN'] } });
  fs.mkdirSync(path.join(home, 'plugins', 'cache', 'm', 'broken', '1.0'), { recursive: true });
  fs.writeFileSync(path.join(home, 'plugins', 'cache', 'm', 'broken', '1.0', '.mcp.json'), '{ not json');
  const realExec = cp.execFile, realSync = cp.spawnSync, saved = process.env.ORCH_CODEX_PATH, savedHome = process.env.CODEX_HOME;
  cp.execFile = (_file, args, _options, callback) => {
    if (args[0] === 'mcp') callback(null, '[]', '');
    else if (args[0] === 'features') callback(null, 'apps stable true\n', '');
    else if (args[0] === '--help') callback(null, '--no-daemon', '');
    else callback(null, process.execPath + '\n', '');
  };
  cp.spawnSync = () => { throw new Error('no synchronous probe'); };
  process.env.ORCH_CODEX_PATH = __filename; process.env.CODEX_HOME = home;
  try {
    delete require.cache[require.resolve('../src/engines')];
    const engines = require('../src/engines');
    assert.deepEqual(engines.scanPluginMcp(path.join(home, 'plugins', 'cache')), ['chatgpt-meetings', 'playwright', 'second-opinion']);
    assert.equal(engines.startsModelCli({ command: 'node', args: ['codex-docs/server.js'] }), false, 'a name merely containing "codex" is not the CLI');
    await engines.preflight(['codex'], { workspace: __dirname });
    for (const role of ['lead', 'worker']) {
      const l = engines.buildLaunch({ engine: 'codex', role, workspace: __dirname, paths: {} });
      for (const name of ['chatgpt-meetings', 'second-opinion', 'playwright']) assert.ok(l.args.includes(`mcp_servers.${name}={command="cmd", enabled=false}`), `${role}: ${name} off`);
      assert.ok(!l.args.some((x) => x.startsWith('mcp_servers.docs=')), `${role}: an ordinary plugin MCP stays native`);
      assert.ok(!l.args.includes('features.plugins=false'), 'plugin Skills stay native');
    }
  } finally {
    cp.execFile = realExec; cp.spawnSync = realSync;
    if (saved === undefined) delete process.env.ORCH_CODEX_PATH; else process.env.ORCH_CODEX_PATH = saved;
    if (savedHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedHome;
    delete require.cache[require.resolve('../src/engines')];
    fs.rmSync(home, { recursive: true, force: true });
  }
});
