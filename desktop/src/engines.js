'use strict';
// Turns "engine + role + choices" into a real command line, and says what boundary that role is supposed to have.
// Either engine can be either role. Roles:
//   lead   - reads, plans, reviews. Must not change the workspace.
//   worker - changes the workspace, only inside it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFile } = require('node:child_process');
const { workspaceTmpEnv } = require('./gitops');
const { CLAUDE_EFFORTS } = require('./catalog');
const { verifyHookSnapshot } = require('./hook-snapshot');
const { inheritedEnvironment } = require('./launch-environment');
const { DELEGATION_TOOLS, UNSAFE_MCP, installedSkillFiles } = require('./hooks/guard');

const ENGINES = {
  claude: { label: 'Claude Code', efforts: CLAUDE_EFFORTS, speeds: ['standard', 'fast'] },
  codex: { label: 'Codex CLI', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], speeds: ['standard', 'fast'] },
  // agy has no priority tier; its model ids carry the effort (gemini-3.8-flash-high) and --effort sets it as well
  agy: { label: 'Antigravity CLI', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], speeds: ['standard'] },
};
// The engines whose boundary is a hook script the app copies per session (see hook-snapshot.js).
const HOOKED_ENGINES = new Set(['claude', 'agy']);
const needsHookSnapshot = (engine) => HOOKED_ENGINES.has(engine);
const PATH_ENV = { claude: 'ORCH_CLAUDE_PATH', codex: 'ORCH_CODEX_PATH', agy: 'ORCH_AGY_PATH' };
// Reasoning tiers that hand the task to the model's own sub-agents. Neither role may delegate (PRD §10.5), so they are refused
// with this reason instead of being dropped silently. Codex lists ultra as "Maximum reasoning with automatic task delegation".
const DELEGATING_EFFORTS = { ultra: 'it delegates the task to the model\'s own sub-agents ("automatic task delegation"), which neither role may do' };
// CLI versions the app was tested with in real round trips (execution ledger). Others still run, with a warning in the
// environment check; a version without what the app needs to control it is refused before a terminal opens (probe()).
const TESTED_VERSIONS = { claude: ['2.1.308', '2.1.309'], codex: ['0.163.0', '0.164.0'], agy: ['1.5.2'] };
// Claude Code's tools that start another model (the sub-agent tool; Task is its older name). Refused for both roles.
const SUB_AGENT_TOOLS = DELEGATION_TOOLS;
const ROLES = ['lead', 'worker'];
// How the Claude worker handles commands outside its allow-list. Only changes who answers a prompt; the guard hook, the
// deny list and guard hook apply in every mode. value = the --permission-mode Claude is started with (and should report).
const PERMISSIONS = {
  auto: { mode: 'auto', label: '自动' },                       // Claude's classifier answers routine prompts, risky ones still ask
  acceptEdits: { mode: 'acceptEdits', label: '自动接受编辑' },   // file edits pass; other commands outside the allow-list ask you
  manual: { mode: 'default', label: '每次询问' },               // everything outside the allow-list asks you
};
const DEFAULT_PERMISSION = 'auto';
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;

// What the Claude worker may run without asking you. Anything else shows a normal permission prompt in its terminal.
const CLAUDE_WORKER_ALLOW = [
  'Bash(python:*)', 'Bash(python3:*)', 'Bash(py:*)', 'Bash(pytest:*)', 'Bash(node:*)', 'Bash(npm test:*)', 'Bash(npm run:*)',
  'Bash(npx:*)', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(ls:*)', 'Bash(dir:*)',
  'Bash(cat:*)', 'Bash(type:*)', 'Bash(echo:*)', 'Bash(mkdir:*)', 'Bash(pwd:*)', 'Bash(find:*)', 'Bash(grep:*)',
];
const CLAUDE_LEAD_ALLOW = ['Read', 'Grep', 'Glob', 'Skill', 'Bash'];

// ---- finding the programs ----------------------------------------------------------------------
const WHICH = process.platform === 'win32' ? 'where' : 'which';
const parseWhich = (r) => (r.status === 0 ? String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : []);
function which(name) {
  return cached(`which:${name}`, 60000, () => parseWhich(spawnSync(WHICH, [name], { encoding: 'utf8', windowsHide: true })));
}

// spawnSync without blocking: the window stays responsive while the programs are asked what they can do.
function runAsync(file, args, { timeout = 30000, env, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout, windowsHide: true, env, cwd, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ status: err ? (typeof err.code === 'number' ? err.code : null) : 0, stdout: stdout || '', stderr: stderr || '', error: err && typeof err.code !== 'number' ? err : null });
    });
  });
}

// Where the native Codex program lives inside its npm package, per CPU architecture.
const CODEX_TARGETS = { x64: ['codex-win32-x64', 'x86_64-pc-windows-msvc'], arm64: ['codex-win32-arm64', 'aarch64-pc-windows-msvc'] };

// The npm shims (claude.cmd / codex.cmd) just start a native exe; start that exe directly so the PTY runs the real thing.
// ORCH_CLAUDE_PATH / ORCH_CODEX_PATH point at a program in an unusual place (a different package manager, a custom build).
function resolveProgram(engine) {
  const forced = process.env[PATH_ENV[engine]];
  if (forced) return fs.existsSync(forced) ? { file: forced, prefix: [] } : null;
  if (engine === 'agy') {
    // the installer puts a native agy.exe on PATH (%LOCALAPPDATA%\agy\bin); nothing to unwrap
    for (const hit of which('agy')) if (/\.exe$/i.test(hit) || process.platform !== 'win32') return { file: hit, prefix: [] };
    const local = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    return local && fs.existsSync(local) ? { file: local, prefix: [] } : null;
  }
  if (engine === 'claude') {
    for (const hit of which('claude')) {
      const exe = path.join(path.dirname(hit), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      if (fs.existsSync(exe)) return { file: exe, prefix: [] };
      if (/\.exe$/i.test(hit)) return { file: hit, prefix: [] };
    }
  } else if (engine === 'codex') {
    const target = CODEX_TARGETS[process.arch] || CODEX_TARGETS.x64;
    for (const hit of which('codex')) {
      const dir = path.dirname(hit);
      const exe = path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', target[0], 'vendor', target[1], 'bin', 'codex.exe');
      if (fs.existsSync(exe)) return { file: exe, prefix: [] };
      if (/\.exe$/i.test(hit)) return { file: hit, prefix: [] };
    }
  }
  return null;
}

let nodeCache;
// Hooks are plain node scripts. Claude runs them through a shell, so they need a real `node`. null = not found.
function nodeBinary() {
  if (nodeCache !== undefined) return nodeCache;
  const isElectron = Boolean(process.versions.electron);
  nodeCache = !isElectron ? process.execPath : (which('node')[0] || null);
  return nodeCache;
}

// ---- what the installed programs can do ----------------------------------------------------------
// Filled ahead of time, without blocking, by preflight(); the synchronous probes below only run when it was not.
// A probe that FAILED is kept too (as its error): asking again synchronously would block the main process for up to the probe's
// timeout, and the answer would almost certainly be the same failure.
const probeCache = new Map();
function cached(key, ttlMs, make) {
  const hit = probeCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) {
    if (hit.error) throw hit.error;
    return hit.value;
  }
  let value;
  try { value = make(); } catch (e) { probeCache.set(key, { at: Date.now(), error: e }); throw e; }
  probeCache.set(key, { at: Date.now(), value });
  return value;
}
const store = (key, value) => { probeCache.set(key, { at: Date.now(), value }); return value; };
const storeError = (key, error) => { probeCache.set(key, { at: Date.now(), error }); };

// Claude Code's restricted mode (file tools confined to the working directory, no code-running tools unless named, user and
// project settings ignored) only exists in newer versions; an unknown flag would make the program exit at once.
const HELP_TTL = 3600000;
const parseHelp = (r) => (r.status === 0 ? String(r.stdout || '') : '');
function claudeSupports(file, flag) {
  return cached(`claude-help:${file}`, HELP_TTL, () => parseHelp(spawnSync(file, ['--help'], { encoding: 'utf8', timeout: 20000, windowsHide: true }))).includes(flag);
}
function codexSupports(file, flag) {
  return cached(`codex-help:${file}`, HELP_TTL, () => parseHelp(spawnSync(file, ['--help'], { encoding: 'utf8', timeout: 20000, windowsHide: true }))).includes(flag);
}
// agy prints its usage on stderr (exit 0)
const parseAgyHelp = (r) => (r.status === 0 ? `${r.stdout || ''}\n${r.stderr || ''}` : '');
function agySupports(file, flag) {
  return cached(`agy-help:${file}`, HELP_TTL, () => parseAgyHelp(spawnSync(file, ['--help'], { encoding: 'utf8', timeout: 20000, windowsHide: true }))).includes(flag);
}
function codexServerSupports(file, flag) {
  return cached(`codex-server-help:${file}`, HELP_TTL, () => parseHelp(spawnSync(file, ['app-server', '--help'], { encoding: 'utf8', timeout: 20000, windowsHide: true }))).includes(flag);
}

// Inspect the selected workspace's native configuration too. Only host-execution/delegation servers are disabled;
// ordinary configured MCPs remain native. An inline disabled definition also overrides plugin-provided servers.
function codexMcpServers(file, env, cwd = process.cwd()) {
  return cached(`codex-mcp:${file}:${path.resolve(cwd).toLowerCase()}`, 60000, () => parseMcp(spawnSync(file, ['mcp', 'list', '--json'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env, cwd })));
}
function parseMcp(r) {
  if (r.status !== 0) throw new Error(`could not read Codex's MCP server list, so they cannot be switched off: ${String(r.stderr || r.error || '').trim().slice(0, 200)}`);
  const text = String(r.stdout || '');
  let list;
  try { list = JSON.parse(text.slice(text.indexOf('['))); } catch { throw new Error('could not read Codex\'s MCP server list (unexpected output)'); }
  return list.filter((s) => s && s.enabled !== false).map((s) => String(s.name));
}
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;

// Local MCP servers that come with a plugin are not in `codex mcp list`, and switching the `apps` feature off does not stop them.
// One that is handed the Codex CLI starts a model process of its own under the terminal: chatgpt-meetings 0.8.106 declares
// CODEX_CLI_PATH and runs `codex app-server` (measured 2026-11-07, also with features.apps=false). The process monitor rightly
// counts that as a model executor in the owned tree and stops the run; it did so twice, 50-60 min into a worker's session
// (runs 20261103-020201-792000, 20261106-234828-583000). Those servers, and plugin servers of the host-execution family, are
// switched off the same way as configured ones; every other plugin server and plugin Skill stays native.
const MODEL_CLI_ENV = /^(?:CODEX|CLAUDE)_CLI_PATH$/i;
const MODEL_CLI_ARG = /(?:^|[\\/\s"'])(?:codex|claude)(?:\.exe|\.cmd|\.js)?(?=$|[\s"'])/i;
function startsModelCli(spec) {
  const vars = [...(Array.isArray(spec?.env_vars) ? spec.env_vars : []), ...Object.keys(spec?.env && typeof spec.env === 'object' ? spec.env : {})];
  return vars.some((v) => MODEL_CLI_ENV.test(String(v))) || [spec?.command, ...(Array.isArray(spec?.args) ? spec.args : [])].some((a) => MODEL_CLI_ARG.test(String(a ?? '')));
}
// <CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>/.mcp.json, every cached version (switching off a server of a version
// that is not in use changes nothing). Read from disk: no CLI call, no network.
function scanPluginMcp(root) {
  const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name)); } catch { return []; } };
  const names = new Set();
  for (const market of dirs(root)) for (const plugin of dirs(market)) for (const version of dirs(plugin)) {
    let spec;
    try { spec = JSON.parse(fs.readFileSync(path.join(version, '.mcp.json'), 'utf8')); } catch { continue; }
    const servers = spec && typeof spec.mcpServers === 'object' && spec.mcpServers ? spec.mcpServers : {};
    for (const [name, s] of Object.entries(servers)) if (startsModelCli(s) || UNSAFE_MCP.test(name)) names.add(name);
  }
  return [...names].sort();
}
function codexPluginMcpToDisable(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return cached(`codex-plugin-mcp:${path.resolve(home).toLowerCase()}`, 60000, () => scanPluginMcp(path.join(home, 'plugins', 'cache')));
}

// Other ways for Codex to reach outside the sandbox: account connectors ("apps": codex_apps...), browser and computer control.
// Ordinary plugins/Skills are retained. Only switches the installed CLI knows are touched.
const CODEX_OUTSIDE_FEATURES = ['apps', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use'];
function codexFeaturesToDisable(file, env, cwd = process.cwd()) {
  return cached(`codex-features:${file}:${path.resolve(cwd).toLowerCase()}`, 60000, () => parseFeatures(spawnSync(file, ['features', 'list'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env, cwd })));
}
function parseFeatures(r) {
  if (r.status !== 0) throw new Error(`could not read Codex's feature list, so its connectors and browser tools cannot be switched off: ${String(r.stderr || r.error || '').trim().slice(0, 200)}`);
  const table = featureTable(r.stdout);
  return CODEX_OUTSIDE_FEATURES.filter((f) => table[f] === true);
}
// `codex features list`: "name  stage  true|false" per line -> { name: on }
function featureTable(text) {
  const table = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(\S+)\s+.*\s(true|false)\s*$/.exec(line.trim());
    if (m) table[m[1]] = m[2] === 'true';
  }
  return table;
}

// ---- versions and the probe ----------------------------------------------------------------------
const parseVersion = (r) => { const m = r.status === 0 ? /(\d+\.\d+\.\d+)/.exec(String(r.stdout || '')) : null; return m ? m[1] : null; };
function programVersion(file) {
  return cached(`version:${file}`, HELP_TTL, () => parseVersion(spawnSync(file, ['--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true })));
}
function codexFeatureTable(file) {
  return cached(`codex-feature-table:${file}`, 60000, () => { const r = spawnSync(file, ['features', 'list'], { encoding: 'utf8', timeout: 30000, windowsHide: true }); return r.status === 0 ? featureTable(r.stdout) : {}; });
}

// What the installed CLI is and what the app can control in it (PRD §10.1): its version against the tested matrix, the switches
// the app relies on, how delegation is held back, and how much of a turn the app can observe. Reads what preflight() gathered.
// orchestrable=false: the app cannot run this version safely at all; warnings: it runs, and the person is told what is weaker.
function probe(engine) {
  const label = ENGINES[engine].label;
  const program = resolveProgram(engine);
  if (!program) return { engine, label, installed: false, version: null, tested: false, orchestrable: false, problems: [`${label} is not installed`], warnings: [], capabilities: {}, delegation: { controls: [], refusedEfforts: [] }, observation: 'none' };
  const version = programVersion(program.file);
  const tested = TESTED_VERSIONS[engine].includes(version);
  const problems = [];
  const warnings = [];
  let capabilities;
  let controls;
  let observation;
  if (engine === 'claude') {
    const has = (flag) => claudeSupports(program.file, flag);
    capabilities = { hooks: has('--settings'), sessionId: has('--session-id'), denyTools: has('--disallowedTools'), restricted: has('--restricted'), effort: has('--effort') };
    if (!capabilities.hooks || !capabilities.sessionId) problems.push('no --settings / --session-id: the app cannot attach its lifecycle hooks to the session');
    if (!capabilities.denyTools) problems.push('no --disallowedTools: the sub-agent tools cannot be refused');
    controls = capabilities.denyTools ? ['拒绝子代理工具 Agent/Task（--disallowedTools）'] : [];
    observation = 'hooks: prompt, stop, failure, compaction, permission prompt, tool use';
  } else if (engine === 'agy') {
    const has = (flag) => agySupports(program.file, flag);
    capabilities = { settings: has('--settings'), addDir: has('--add-dir'), conversation: has('--conversation'), effort: has('--effort') };
    if (!capabilities.settings || !capabilities.addDir) problems.push('no --settings / --add-dir: the app cannot attach its boundary hooks and session-only settings');
    if (!capabilities.conversation) warnings.push('no --conversation: an earlier conversation cannot be opened again');
    // agy runs sub-agents inside its own process: only the hook sees them (measured with agy 1.5.2)
    controls = ['拒绝子代理/工作流/浏览器工具（PreToolUse 护栏）', '观察已登记会话的进程树（已知模型执行者）'];
    observation = 'hooks: session start, model invocation, tool use, stop; transcript: usage and tool steps';
  } else {
    const has = (flag) => codexSupports(program.file, flag);
    let features = {};
    try { features = codexFeatureTable(program.file); } catch { /* unreadable: reported below as missing */ }
    capabilities = { appServer: has('--remote') && has('--remote-auth-token-env') && codexServerSupports(program.file, '--ws-token-sha256'), noDaemon: has('--no-daemon'), multiAgentSwitch: 'multi_agent' in features };
    if (!capabilities.appServer) warnings.push('no app-server remote control: the terminal adapter is used (task state read from the session log, no exact turn receipts)');
    controls = ['关闭会话委派（agents.enabled=false）', ...(capabilities.multiAgentSwitch ? ['关闭多 Agent 功能（features.multi_agent=false）'] : []), '观察已登记会话的进程树（已知模型执行者）'];
    if (!capabilities.multiAgentSwitch) warnings.push('this version has no multi_agent switch: sub-agents are held back by the role instructions only');
    observation = capabilities.appServer ? 'app-server: exact thread and turn ids, receipts, interrupts' : 'terminal: session log';
  }
  if (!version) warnings.push(`the version of ${label} could not be read`);
  else if (!tested) warnings.push(`${label} ${version} is not a tested version (tested: ${TESTED_VERSIONS[engine].join(', ')})`);
  const refusedEfforts = Object.keys(DELEGATING_EFFORTS).map((effort) => ({ effort, reason: DELEGATING_EFFORTS[effort] }));
  return { engine, label, installed: true, file: program.file, version, tested, orchestrable: !problems.length, problems, warnings, capabilities, delegation: { controls: [...controls, ...refusedEfforts.map((r) => `不提供 ${r.effort} 推理档`)], refusedEfforts }, observation };
}
const fwd = (p) => String(p).split(path.sep).join('/');

// Asks the installed programs everything buildLaunch needs, asynchronously, and keeps the answers for it. Called before the
// terminals open, so building their command lines does not block the window. Failures are left for buildLaunch to report.
async function preflight(engines, { workspace = process.cwd() } = {}) {
  await Promise.all(['claude', 'codex', 'agy', 'node'].map(async (name) => store(`which:${name}`, parseWhich(await runAsync(WHICH, [name])))));
  await Promise.all([...new Set(engines)].map(async (engine) => {
    const program = resolveProgram(engine);
    if (!program) return;
    store(`version:${program.file}`, parseVersion(await runAsync(program.file, ['--version'], { timeout: 20000 })));
    if (engine === 'claude') {
      store(`claude-help:${program.file}`, parseHelp(await runAsync(program.file, ['--help'], { timeout: 20000 })));
    } else if (engine === 'agy') {
      store(`agy-help:${program.file}`, parseAgyHelp(await runAsync(program.file, ['--help'], { timeout: 20000 })));
    } else {
      const [mcp, features, help, serverHelp] = await Promise.all([runAsync(program.file, ['mcp', 'list', '--json'], { cwd: workspace }), runAsync(program.file, ['features', 'list'], { cwd: workspace }), runAsync(program.file, ['--help'], { timeout: 20000 }), runAsync(program.file, ['app-server', '--help'], { timeout: 20000 })]);
      store(`codex-help:${program.file}`, parseHelp(help));
      store(`codex-server-help:${program.file}`, parseHelp(serverHelp));
      store(`codex-feature-table:${program.file}`, features.status === 0 ? featureTable(features.stdout) : {});
      // a failure is stored as well: buildLaunch then reports it at once instead of asking again synchronously
      try { store(`codex-mcp:${program.file}:${path.resolve(workspace).toLowerCase()}`, parseMcp(mcp)); } catch (e) { storeError(`codex-mcp:${program.file}:${path.resolve(workspace).toLowerCase()}`, e); }
      try { store(`codex-features:${program.file}:${path.resolve(workspace).toLowerCase()}`, parseFeatures(features)); } catch (e) { storeError(`codex-features:${program.file}:${path.resolve(workspace).toLowerCase()}`, e); }
    }
  }));
}

// What the app finds on this computer, for the environment check in the window: each item { id, label, ok, detail, hint }.
async function selfCheck() {
  await preflight(['claude', 'codex', 'agy']);
  const items = [];
  const version = async (file, args = ['--version']) => {
    const r = await runAsync(file, args, { timeout: 20000 });
    return r.status === 0 ? String(r.stdout || r.stderr).trim().split(/\r?\n/)[0].slice(0, 120) : null;
  };
  for (const engine of ['claude', 'codex', 'agy']) {
    const program = resolveProgram(engine);
    const label = ENGINES[engine].label;
    if (!program) {
      // the third engine is optional: its absence is a note, not a failed check
      items.push({ id: engine, label, ok: engine === 'agy', warn: engine === 'agy', detail: engine === 'agy' ? '没有安装（可选）' : '没有找到', hint: `安装后重启 app；装在特殊位置时设置环境变量 ${PATH_ENV[engine]}` });
      continue;
    }
    const v = await version(program.file);
    items.push({ id: engine, label, ok: Boolean(v), detail: v ? `${v}（${program.file}）` : `无法运行 ${program.file}`, hint: v ? '' : '在终端里运行一次确认它能启动、已经登录' });
    if (v) {
      const p = probe(engine);
      items.push({
        id: `${engine}-matrix`, label: `${label} 版本与编排支持`, ok: p.orchestrable, warn: p.orchestrable && !p.tested,
        detail: !p.orchestrable ? `不能自动编排：${p.problems.join('；')}` : `${p.version || '版本未知'}${p.tested ? '（已测试的版本）' : `（未测试；已测 ${TESTED_VERSIONS[engine].join('、')}）`}；委派限制：${p.delegation.controls.join('、') || '只有角色说明'}`,
        hint: !p.orchestrable ? `升级 ${label} 后重启 app` : p.tested ? '' : '可以使用；出现异常时请换回已测试的版本',
      });
    }
    if (engine === 'claude' && v) {
      const supported = claudeSupports(program.file, '--disallowedTools');
      items.push({ id: 'claude-restricted', label: 'Claude 原生能力与边界', ok: supported, warn: !supported, detail: '保留原生工具、普通 MCP 与 Skills；拒绝 Agent/Team/fork 委派。Lead 只读 shell，Worker 写入由护栏与原生审批约束（无 OS 沙箱）。', hint: supported ? '' : '这个版本缺少必要的工具拒绝能力，不能自动编排' });
    }
    if (engine === 'agy' && v) {
      items.push({ id: 'agy-boundary', label: 'Antigravity 原生能力与边界', ok: true, warn: true, detail: '保留原生文件、搜索与 shell 工具；子代理、工作流、浏览器和未审核的工具由护栏拒绝（agy 的子代理在同一进程里，只能由护栏拦）。Worker 写入由护栏约束（无 OS 沙箱）。', hint: '' });
    }
    if (engine === 'codex' && v) {
      const structured =codexSupports(program.file, '--remote') && codexSupports(program.file, '--remote-auth-token-env') && codexServerSupports(program.file, '--ws-token-sha256');
      items.push({ id: 'codex-transport', label: 'Codex 终端接入', ok: true, warn: !structured, detail: structured ? '支持官方协议回执、压缩状态与定向中断，真实终端连接同一受管会话' : '兼容终端模式（通过原生日志确认任务状态）', hint: structured ? '' : '升级 Codex CLI 可使用更可靠的协议接入' });
      try {
        const servers = [...new Set([...codexMcpServers(program.file, process.env).filter((n) => UNSAFE_MCP.test(n)), ...codexPluginMcpToDisable(process.env)])];
        const features = codexFeaturesToDisable(program.file, process.env);
        items.push({ id: 'codex-outside', label: 'Codex 沙箱外的通道', ok: true, detail: servers.length || features.length ? `会为两个角色关闭：${[...servers.map((s) => `MCP ${s}`), ...features].join('、')}` : '没有需要关闭的 MCP 服务器或连接器' });
      } catch (e) {
        items.push({ id: 'codex-outside', label: 'Codex 沙箱外的通道', ok: false, detail: e.message, hint: '无法确认 MCP 服务器能被关闭时，Codex 终端不会启动' });
      }
    }
  }
  const node = nodeBinary();
  items.push({ id: 'node', label: 'Node.js（Claude 护栏钩子需要）', ok: Boolean(node), detail: node || '没有找到', hint: node ? '' : '安装 Node.js 后重启 app' });
  const gitV = await version('git');
  items.push({ id: 'git', label: 'Git（每轮提交、撤销需要）', ok: Boolean(gitV), detail: gitV || '没有找到', hint: gitV ? '' : '安装 Git for Windows 后重启 app' });
  return { items, ok: items.every((i) => i.ok || i.warn), checkedAt: new Date().toISOString() };
}

// ---- the worker's sandbox: can programs in it use pipes? ----------------------------------------
// PRD §10.3-1. Inside Codex's unelevated Windows sandbox (a restricted token) a program cannot create a named pipe: node, git or
// Playwright started by a tool WITH PIPES fail with "spawn EPERM", while inherit/ignore work. Measured on this machine with
// Codex 0.163 (`codex sandbox -- node probe.js`: pipe EPERM, inherit ok; net.createServer on a pipe: EACCES). The app cannot
// change that token, so it asks before the run, without a model: `codex sandbox` runs one tiny node script in the same
// sandbox. 'eperm' stops the start with the diagnosis; the person may still start knowingly (allowPipeLimit).
// Codex's elevated Windows sandbox (separate sandbox users, set up once with an administrator prompt) has no such limit. Measured
// with Codex 0.164 on this machine: pipes ok, git through pipes ok, writes outside the workspace still EPERM. When its one-time
// setup already exists, the same probe runs in it and the worker is started there (windowsSandbox: 'elevated').
const PIPE_SCRIPT = "const r=require('child_process').spawnSync(process.execPath,['-e','0'],{stdio:'pipe'});console.log(r.error?'ORCH_PIPES_'+r.error.code:'ORCH_PIPES_OK')";
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
// Codex writes this marker after the administrator part of the elevated setup (creating its sandbox users) has succeeded.
const elevatedSetupDone = () => fs.existsSync(path.join(codexHome(), '.sandbox', 'setup_marker.json'));
// The probe runs with the worker's own temp settings: an elevated start grants the sandbox users access to every write root,
// and the system TEMP as a root makes that take ~40 s instead of under a second.
function pipeProbeArgs(node, elevated) {
  return ['sandbox', '-c', 'sandbox_mode="workspace-write"', ...(elevated ? ['-c', 'windows.sandbox="elevated"'] : []),
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '--', node, '-e', PIPE_SCRIPT];
}
async function runPipeProbe(program, node, workspace, elevated, timeout) {
  const r = await runAsync(program.file, pipeProbeArgs(node, elevated), { timeout, cwd: workspace, env: workspaceTmpEnv(workspace, process.env) });
  const m = /ORCH_PIPES_(\w+)/.exec(`${r.stdout}\n${r.stderr}`);
  return !m ? { status: 'unknown', detail: String(r.stderr || r.stdout || (r.error && r.error.message) || '').trim().slice(0, 300) }
    : m[1] === 'OK' ? { status: 'ok', detail: `node started a child with pipes inside the ${elevated ? 'elevated ' : ''}sandbox` }
      : { status: m[1] === 'EPERM' || m[1] === 'EACCES' ? 'eperm' : 'unknown', detail: `a child started with pipes inside the ${elevated ? 'elevated ' : ''}sandbox failed: ${m[1]}` };
}
async function sandboxPipes(workspace) {
  if (process.platform !== 'win32') return { status: 'ok', detail: 'not Windows' };
  const program = resolveProgram('codex');
  const node = nodeBinary();
  if (!program || !node) return { status: 'unknown', detail: !program ? 'Codex not found' : 'node not found' };
  const key = `pipes:${program.file}:${workspace.toLowerCase()}`;
  const hit = probeCache.get(key);
  if (hit && Date.now() - hit.at < 600000) return hit.value;
  const plain = await runPipeProbe(program, node, workspace, false, 30000);
  if (plain.status !== 'eperm') return store(key, plain);
  if (!elevatedSetupDone()) return store(key, { ...plain, elevatedSetup: 'missing' });
  const elevated = await runPipeProbe(program, node, workspace, true, 120000);
  if (elevated.status === 'ok') return store(key, { ...elevated, windowsSandbox: 'elevated' });
  return store(key, { ...plain, elevatedSetup: 'failed', elevatedDetail: elevated.detail });
}
// The person asked for the elevated sandbox: Codex's own setup runs (Windows shows one administrator prompt when its sandbox
// users do not exist yet), then the probe. Nothing is written to the person's Codex configuration; the app passes the choice
// per launch. Up to 5 minutes, so the prompt can be answered.
async function setupElevatedSandbox(workspace) {
  if (process.platform !== 'win32') return { status: 'ok', detail: 'not Windows' };
  const program = resolveProgram('codex');
  const node = nodeBinary();
  if (!program || !node) return { status: 'unknown', detail: !program ? 'Codex not found' : 'node not found' };
  const result = await runPipeProbe(program, node, workspace, true, 300000);
  probeCache.delete(`pipes:${program.file}:${workspace.toLowerCase()}`);
  return result.status === 'ok' ? { ...result, windowsSandbox: 'elevated' } : result;
}

// ---- validation --------------------------------------------------------------------------------
function validateRole(cfg, role) {
  if (!cfg || typeof cfg !== 'object') throw new Error(`${role}: configuration is missing`);
  const engine = ENGINES[cfg.engine];
  if (!engine) throw new Error(`${role}: engine must be one of ${Object.keys(ENGINES).join(', ')}`);
  const model = typeof cfg.model === 'string' ? cfg.model.trim() : '';
  if (model && !MODEL_NAME.test(model)) throw new Error(`${role}: "${model}" is not a valid model name`);
  const effort = cfg.effort || '';
  if (effort && DELEGATING_EFFORTS[effort]) throw new Error(`${role}: effort "${effort}" is not offered: ${DELEGATING_EFFORTS[effort]}`);
  if (effort && !engine.efforts.includes(effort)) throw new Error(`${role}: effort must be one of ${engine.efforts.join(', ')}`);
  const speed = cfg.speed || 'standard';
  if (!engine.speeds.includes(speed)) throw new Error(`${role}: speed must be standard or fast`);
  const permission = cfg.permission || DEFAULT_PERMISSION;
  if (!PERMISSIONS[permission]) throw new Error(`${role}: permission must be one of ${Object.keys(PERMISSIONS).join(', ')}`);
  return { engine: cfg.engine, model, effort, speed, network: Boolean(cfg.network), permission };
}

// Where git really keeps this workspace's data (for a linked worktree or a separate git dir that is not `<workspace>/.git`), so
// the guard can protect it wherever it is. Not a repository yet (the run creates `.git`): nothing extra to name.
function gitDirsOf(workspace) {
  try {
    const r = spawnSync('git', ['rev-parse', '--absolute-git-dir', '--git-common-dir'], { cwd: workspace, encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (r.status !== 0) return [];
    return [...new Set(String(r.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(workspace, p)))];
  } catch { return []; }
}

// ---- Antigravity hooks -------------------------------------------------------------------------
// agy runs a hook with `cmd /c <command>` and passes double quotes on literally (measured, agy 1.5.2: `node "C:\x\h.js"` looked
// for the module `<hooks dir>\"C:\x\h.js"`). A path in a hook command therefore carries no quotes, spaces or cmd specials.
const UNSAFE_HOOK_ARG = /[\s"&|<>^%!()]/;
function shortPath(abs) {
  if (process.platform !== 'win32') return null;
  const r = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${abs}") do @echo %~sI`], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  const out = r.status === 0 ? String(r.stdout || '').trim().split(/\r?\n/).pop() : '';
  return out && fs.existsSync(out) ? out : null;
}
function hookArg(fromDir, target) {
  const abs = path.resolve(target);
  const rel = path.relative(fromDir, abs);
  for (const c of [fwd(abs), path.isAbsolute(rel) ? null : fwd(rel)]) if (c && !UNSAFE_HOOK_ARG.test(c)) return c;
  const short = shortPath(fs.existsSync(abs) ? abs : path.dirname(abs));
  if (short) {
    const c = fwd(fs.existsSync(abs) ? short : path.join(short, path.basename(abs)));
    if (!UNSAFE_HOOK_ARG.test(c)) return c;
  }
  throw new Error(`Antigravity CLI 的护栏钩子不能使用含空格或特殊字符的路径（${abs}）。请把 app 数据目录或工作文件夹放到不含空格的路径下`);
}
const pathKey = (env) => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
// Where the app puts agy's hooks: an app-owned folder INSIDE the workspace's .orchestra folder. agy lists added folders next to the
// workspace, sorted by path (measured), and the model treats the first as its working folder: a folder elsewhere (the run's own
// directory) came first and the model wrote the task's files there. A sub-folder of the workspace always sorts after it.
const agyHooksRoot = (workspace, role) => path.join(workspace, '.orchestra', `agy-${role}`);
// The model id carries the effort tier (gemini-3.8-flash-high); a plain family name gets --effort.
const AGY_MODEL_EFFORT = /-(?:low|medium|high|xhigh|max)$/;

// ---- command lines -----------------------------------------------------------------------------
// `paths` come from the session layer: { dir, events, audit, guardConfig }. `override` replaces the program (tests).
function buildLaunch({ engine, role, workspace, model, effort, speed, network, permission = DEFAULT_PERMISSION, paths, sessionId = crypto.randomUUID(), resume = null, override, windowsSandbox = null }) {
  if (!ROLES.includes(role)) throw new Error(`unknown role ${role}`);
  // Windows resolves paths without regard to case, but Codex compares its projected writable-root sets as path strings.
  // Use the filesystem's actual spelling for cwd, -C and TEMP together; realpathSync without .native keeps input casing.
  if (process.platform === 'win32') workspace = fs.realpathSync.native(workspace);
  const program = override || resolveProgram(engine);
  // (said to the person as it is: the window shows this text when a run cannot start)
  if (!program) throw new Error(`没有找到 ${ENGINES[engine].label}：没有安装，或不在 PATH 里。安装后重启 app；装在特殊位置时，设置环境变量 ${PATH_ENV[engine]} 指向它的程序`);
  const env = { ...inheritedEnvironment({ ...process.env, ...program.env }), TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];   // not "nested" in another session
  env.ORCHESTRA_ROLE = role;
  const args = [...program.prefix];
  // `resume` ({ sessionId, file }) opens that earlier conversation of the agent again, with the same boundaries as a new one
  if (resume) sessionId = resume.sessionId;
  let expect;
  let sideChannel;
  let rpc = null;
  const roleMcpConfig = {};
  let scratch = null;
  if (role === 'lead' && !override && paths?.guardConfig) {
    const scratchNode = nodeBinary();
    if (!scratchNode) throw new Error('Node.js is required for the run-local Lead scratch capability');
    const helper = path.join(path.dirname(paths.guardConfig), 'lead-scratch.cjs');
    fs.copyFileSync(path.join(__dirname, 'lead-scratch.js'), helper);
    scratch = { server: `orchestra_scratch_${sessionId.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`, command: scratchNode, args: [helper, paths.guardConfig], helperSha256: crypto.createHash('sha256').update(fs.readFileSync(helper)).digest('hex') };
    fs.writeFileSync(paths.guardConfig, JSON.stringify({ role, workspace, audit: paths.audit, scratchServer: scratch.server, scratchHelperSha256: scratch.helperSha256 }), 'utf8');
  }

  if (engine === 'claude') {
    if (!paths || !paths.hooks || !paths.hookSnapshot) throw new Error('Claude hook snapshot is required before launch');
    const frozenHooks = verifyHookSnapshot(paths.hookSnapshot.sessionDir);
    if (frozenHooks.manifestSha256 !== paths.hookSnapshot.manifestSha256 || frozenHooks.files.guard !== paths.hooks.guard || frozenHooks.files.event !== paths.hooks.event) throw new Error('Claude hook snapshot changed before launch');
    const nodePath = nodeBinary();
    if (!nodePath) throw new Error('Node.js was not found on PATH. It is needed to run the boundary hook for Claude Code; install Node.js and restart the app');
    const node = fwd(nodePath);
    const hook = (file, ...rest) => ({ type: 'command', command: [`"${node}"`, `"${fwd(file === 'guard.js' ? paths.hooks.guard : paths.hooks.event)}"`, ...rest.map((r) => `"${fwd(r)}"`)].join(' ') });
    const settings = {
      hooks: {
        SessionStart: [{ hooks: [hook('event-hook.js', paths.events)] }],
        UserPromptSubmit: [{ hooks: [hook('event-hook.js', paths.events)] }],
        Stop: [{ hooks: [hook('event-hook.js', paths.events)] }],
        StopFailure: [{ hooks: [hook('event-hook.js', paths.events)] }],      // rate limit, login expired, billing...: no Stop follows
        Notification: [{ hooks: [hook('event-hook.js', paths.events)] }],     // "waiting for you" (permission prompts, questions)
        PostToolUse: [{ hooks: [hook('event-hook.js', paths.events)] }],      // the tool ran, so any prompt before it was answered
        PreCompact: [{ hooks: [hook('event-hook.js', paths.events)] }],
        PostCompact: [{ hooks: [hook('event-hook.js', paths.events)] }],
        SessionEnd: [{ hooks: [hook('event-hook.js', paths.events)] }],
        PreToolUse: [{ matcher: '*', hooks: [hook('guard.js', paths.guardConfig)] }],
      },
    };
    if (speed === 'fast') settings.fastMode = true;
    fs.writeFileSync(paths.guardConfig, JSON.stringify({ role, workspace, audit: paths.audit, network: Boolean(network), gitDirs: gitDirsOf(workspace), protectedPaths: [paths.hookSnapshot.directory, ...(scratch ? [path.dirname(paths.guardConfig)] : [])], skillFiles: override ? {} : cached('claude-installed-skill-paths', 60000, installedSkillFiles), ...(scratch ? { scratchServer: scratch.server, scratchHelperSha256: scratch.helperSha256 } : {}) }), 'utf8');
    args.push(resume ? '--resume' : '--session-id', sessionId, '--settings', JSON.stringify(settings));
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    // Native settings, MCP and ordinary Skills remain available. The guard rejects delegation/host execution,
    // confines writes, and screens the Lead's shell. Unknown wrappers and remote model calls are not fully observable.
    const warnings = ['Delegation controls cover known native tools, CLI launches and owned model processes; unknown wrappers or remote model calls may not be observable.'];
    if (role === 'lead') {
      args.push('--permission-mode', 'default', '--allowedTools', [...CLAUDE_LEAD_ALLOW, ...(scratch ? [`mcp__${scratch.server}__read_note`, `mcp__${scratch.server}__write_note`] : [])].join(','), '--disallowedTools', [...SUB_AGENT_TOOLS, 'Write', 'Edit', 'NotebookEdit'].join(','));
      expect = { permissionMode: 'default', writes: 'none', restricted: false, mcp: 'native-filtered', warnings, enforcement: 'deny delegation and editors + read-only shell guard' };
    } else {
      const deny = [...SUB_AGENT_TOOLS, 'Bash(git commit:*)', 'Bash(git push:*)', 'Bash(git reset:*)', 'Bash(git checkout:*)', 'Bash(git clean:*)'];
      if (!network) deny.push('WebFetch', 'WebSearch');
      const mode = (PERMISSIONS[permission] || PERMISSIONS[DEFAULT_PERMISSION]).mode;
      args.push('--permission-mode', mode, '--allowedTools', CLAUDE_WORKER_ALLOW.join(','), '--disallowedTools', deny.join(','));
      Object.assign(env, workspaceTmpEnv(workspace, env));
      expect = { permissionMode: mode, writes: 'workspace', network: Boolean(network), restricted: false, mcp: 'native-filtered', warnings, enforcement: 'guard hook + native permissions (no OS sandbox)' };
    }
    sideChannel = { kind: 'claude', events: paths.events, audit: paths.audit, sessionId };
    if (scratch) args.push('--mcp-config', JSON.stringify({ mcpServers: { [scratch.server]: { command: scratch.command, args: scratch.args } } }));
  } else if (engine === 'agy') {
    if (!paths || !paths.hooks || !paths.hooks.agy || !paths.hookSnapshot) throw new Error('Antigravity hook snapshot is required before launch');
    if (!override) {
      const frozenHooks = verifyHookSnapshot(paths.hookSnapshot.sessionDir);
      if (frozenHooks.manifestSha256 !== paths.hookSnapshot.manifestSha256 || frozenHooks.files.agy !== paths.hooks.agy) throw new Error('Antigravity hook snapshot changed before launch');
    }
    const nodePath = nodeBinary();
    if (!nodePath) throw new Error('Node.js was not found on PATH. It is needed to run the boundary hook for the Antigravity CLI; install Node.js and restart the app');
    const key = pathKey(env);
    env[key] = `${path.dirname(nodePath)}${path.delimiter}${env[key] || ''}`;   // hooks call plain `node` (no quotes, see hookArg)
    const root = agyHooksRoot(workspace, role);
    const agents = path.join(root, '.agents');
    fs.mkdirSync(agents, { recursive: true });
    const hook = (event) => ({ type: 'command', command: ['node', hookArg(agents, paths.hooks.agy), event, hookArg(agents, paths.guardConfig), hookArg(agents, paths.events)].join(' '), timeout: 30 });
    const hooks = { 'ai-orchestra': {
      SessionStart: [hook('SessionStart')], PreInvocation: [hook('PreInvocation')], PostInvocation: [hook('PostInvocation')], Stop: [hook('Stop')],
      PreToolUse: [{ matcher: '*', hooks: [hook('PreToolUse')] }], PostToolUse: [{ matcher: '*', hooks: [hook('PostToolUse')] }],
    } };
    fs.writeFileSync(path.join(agents, 'hooks.json'), JSON.stringify(hooks, null, 2), 'utf8');
    if (scratch) fs.writeFileSync(path.join(agents, 'mcp_config.json'), JSON.stringify({ mcpServers: { [scratch.server]: { command: scratch.command, args: scratch.args } } }, null, 2), 'utf8');
    // `model`: the hook refuses every tool while agy reports another model than this one (agy-hook.js modelRefusal)
    fs.writeFileSync(paths.guardConfig, JSON.stringify({ role, workspace, audit: paths.audit, network: Boolean(network), model: model || null, gitDirs: gitDirsOf(workspace), protectedPaths: [paths.hookSnapshot.directory, root, ...(scratch ? [path.dirname(paths.guardConfig)] : [])], ...(scratch ? { scratchServer: scratch.server, scratchHelperSha256: scratch.helperSha256 } : {}) }), 'utf8');
    // Session-only settings (`--settings`, never saved): the folder counts as trusted for this terminal only, so no trust question
    // is asked and nothing is written to the person's agy settings (measured: the TUI's own "Yes, I trust" saves the folder).
    // always-proceed runs tools without agy's own prompts; the hook decides the boundary (an `allow` from it does not skip a
    // prompt, measured). The lead's writes are also denied natively.
    const toolPermission = role === 'lead' || permission === 'auto' ? 'always-proceed' : 'request-review';
    const settings = { trustedWorkspaces: [workspace], toolPermission, permissions: { allow: role === 'worker' && permission === 'acceptEdits' ? [`write_file(${fwd(workspace)}/**)`] : [], deny: role === 'lead' ? ['write_file(*)'] : [] } };
    const settingsFile = path.join(path.dirname(paths.guardConfig), `${path.basename(paths.guardConfig, '.json')}-agy-settings.json`);
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf8');
    args.push('--settings', settingsFile, '--add-dir', root);
    if (resume) args.push('--conversation', resume.sessionId);
    if (model) args.push('--model', model);
    if (effort && !AGY_MODEL_EFFORT.test(model || '')) args.push('--effort', effort);
    if (role === 'worker') Object.assign(env, workspaceTmpEnv(workspace, env));
    const warnings = ['Sub-agents of the Antigravity CLI run inside its own process: only the PreToolUse hook can refuse them; unknown wrappers or remote model calls may not be observable.'];
    expect = role === 'lead'
      ? { toolPermission, guardHook: 'active', writes: 'none', restricted: false, mcp: 'native-filtered', warnings, enforcement: 'deny delegation, browser and unreviewed tools + read-only shell guard (hook)' }
      : { toolPermission, guardHook: 'active', writes: 'workspace', network: Boolean(network), restricted: false, mcp: 'native-filtered', warnings, enforcement: 'guard hook + session-only settings (no OS sandbox)' };
    sideChannel = { kind: 'agy', events: paths.events, audit: paths.audit, model: model || null, conversationId: resume ? resume.sessionId : null, ...(resume && resume.file ? { file: resume.file } : {}) };
  } else {
    const sandbox = role === 'lead' ? 'read-only' : 'workspace-write';
    // Each terminal needs its own environment/configuration. A shared daemon may retain another terminal's TEMP or sandbox setup.
    // Probe the installed CLI first: older versions do not understand this flag.
    if (override ? program.noDaemon === true : codexSupports(program.file, '--no-daemon')) args.push('--no-daemon');
    if (resume) args.push('resume', resume.sessionId);
    args.push('-s', sandbox, '-a', 'never', '-C', workspace);
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    args.push('-c', `service_tier=${speed === 'fast' ? 'priority' : 'default'}`);
    // Always said explicitly, both ways: leaving it out when the network is off would keep whatever your own Codex config says
    // (a `network_access = true` there would silently win), and the check after a turn can only report what already happened.
    args.push('-c', `sandbox_workspace_write.network_access=${role === 'worker' && network ? 'true' : 'false'}`);
    if (process.platform === 'win32' && role === 'worker') {
      // TEMP/TMP already live under the workspace. Additional implicit temp roots can form a split write policy that the
      // unelevated Windows token cannot enforce. Exclude them instead of broadening access or disabling the sandbox.
      args.push('-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true');
      // measured before the run (sandboxPipes): only the elevated sandbox lets the worker's programs use pipes
      if (windowsSandbox === 'elevated') args.push('-c', 'windows.sandbox="elevated"');
    }
    // The model is the app's choice: near the usage limit Codex asks "switch to a cheaper model?" in a menu, and an Enter meant
    // for the next message once picked "switch" in a real run (the worker went on with gpt-6-luna). That question is not asked.
    args.push('-c', 'notice.hide_rate_limit_model_nudge=true');
    // Codex opens with an "Update available" menu whose preselected answer runs an installer (0.166 -> 0.167, measured): it held
    // the terminal at start-up, and an Enter there would update the CLI mid-run. The app never asks it; update Codex yourself.
    args.push('-c', 'check_for_update_on_startup=false');
    // Neither role starts sub-agents (PRD §10.5): the multi-agent feature is switched off where this version has the switch.
    if (override ? program.multiAgent === true : 'multi_agent' in codexFeatureTable(program.file)) args.push('-c', 'features.multi_agent=false');
    args.push('-c', 'agents.enabled=false');
    args.push('-c', 'approvals_reviewer="user"');
    // This App-owned run-local capability is required, so the initial native catalog cannot omit it after optional startup grace.
    if (scratch) args.push('-c', `mcp_servers.${scratch.server}={command=${JSON.stringify(scratch.command)},args=${JSON.stringify(scratch.args)},required=true,default_tools_approval_mode="approve"}`);
    if (!override && 'multi_agent_v2' in codexFeatureTable(program.file)) args.push('-c', 'features.multi_agent_v2=false');
    if (role === 'worker') Object.assign(env, workspaceTmpEnv(workspace, env));
    // Host execution (node_repl, browser/computer use) runs outside the sandbox; ordinary MCPs and Skills stay native.
    if (!override) {
      const servers = codexMcpServers(program.file, env, workspace);
      const off = [...new Set([...servers.filter((n) => UNSAFE_MCP.test(n)), ...codexPluginMcpToDisable(env)])];
      for (const name of off) {
        if (!SERVER_NAME.test(name)) throw new Error(`the Codex MCP server "${name}" has a name that cannot be switched off safely; disable it in Codex first`);
        args.push('-c', `mcp_servers.${name}={command="cmd", enabled=false}`);
      }
      if (role === 'lead') for (const name of servers.filter((n) => !UNSAFE_MCP.test(n))) {
        // Native read-only annotations govern ordinary MCP. A tool needing write approval cannot run under never.
        // Clear per-tool approvals so a user-level auto-approve cannot lift this role's read-only rule.
        if (!SERVER_NAME.test(name)) throw new Error(`the Codex MCP server "${name}" cannot receive a safe session-local read-only policy; rename it using letters, numbers, _ or -`);
        const key = name;
        roleMcpConfig[`mcp_servers.${key}.default_tools_approval_mode`] = 'writes';
        roleMcpConfig[`mcp_servers.${key}.tools`] = {};
      }
      for (const feature of codexFeaturesToDisable(program.file, env, workspace)) args.push('-c', `features.${feature}=false`);
    }
    expect = { sandbox, approval: 'never', writes: role === 'lead' ? 'none' : 'workspace', network: role === 'worker' && Boolean(network), mcp: 'native-filtered', warnings: ['Known host-execution MCPs are disabled; unknown wrappers or remote model calls may not be observable.'], enforcement: 'OS sandbox + delegation disabled + host-execution MCPs off' };
    // `fast`: the priority tier, priced at twice the standard rate (see pricing.js)
    sideChannel = { kind: 'codex', sessionsRoot: path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'), fast: speed === 'fast', ...(resume ? { file: resume.file } : {}) };
    // New Codex versions can keep their real TUI while a second authenticated client controls the same thread.
    // Older CLIs keep the terminal adapter, with explicit lifecycle monitoring and conservative failure handling.
    if (!override && codexSupports(program.file, '--remote') && codexSupports(program.file, '--remote-auth-token-env') && codexServerSupports(program.file, '--ws-token-sha256')) {
      const configArgs = [];
      for (let i = 0; i < args.length; i++) if (args[i] === '-c') configArgs.push('-c', args[++i]);
      rpc = {
        args: [...program.prefix, 'app-server', ...configArgs, '-c', `sandbox_mode=${JSON.stringify(sandbox)}`, '-c', 'approval_policy="never"', ...(model ? ['-c', `model=${JSON.stringify(model)}`] : [])],
        model, effort, sandbox,
        config: roleMcpConfig,
        policy: role === 'lead' ? { type: 'readOnly' } : { type: 'workspaceWrite', writableRoots: [workspace], networkAccess: Boolean(network), excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      };
    }
    if (!rpc) for (const [key, value] of Object.entries(roleMcpConfig)) args.push('-c', `${key}=${JSON.stringify(value)}`);
  }
  const hookSnapshot = paths && paths.hookSnapshot ? { format: paths.hookSnapshot.format, manifestSha256: paths.hookSnapshot.manifestSha256, hashes: paths.hookSnapshot.hashes } : null;
  return { file: program.file, args, env, cwd: workspace, expect, sideChannel, sessionId, resumed: Boolean(resume), resumeFile: resume ? resume.file : null, rpc, hookSnapshot, testOverride: Boolean(override), guardConfig: paths?.guardConfig || null, scratch };
}

module.exports = {
  ENGINES, ROLES, PERMISSIONS, DEFAULT_PERMISSION, MODEL_NAME, CLAUDE_WORKER_ALLOW, DELEGATING_EFFORTS, TESTED_VERSIONS, resolveProgram, nodeBinary, claudeSupports,
  needsHookSnapshot, hookArg, agyHooksRoot, agySupports, PATH_ENV, codexMcpServers, codexPluginMcpToDisable, scanPluginMcp, startsModelCli, codexFeaturesToDisable, validateRole, buildLaunch,
  preflight, selfCheck, runAsync, probe, featureTable, parseVersion, sandboxPipes, setupElevatedSandbox, pipeProbeArgs, PIPE_SCRIPT,
};
