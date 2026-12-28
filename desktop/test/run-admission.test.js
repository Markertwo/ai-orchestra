'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { assertOrdinaryWorkspace, admitWorkspace, resourceAdmission, APP_ROOT, MAX_ENTRIES } = require('../src/run-admission');
const { inheritedEnvironment } = require('../src/launch-environment');
const { TerminalManager } = require('../src/terminal-manager');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const roles = { lead: { engine: 'codex', model: 'gpt-6-luna', effort: 'low' }, worker: { engine: 'claude', model: 'claude-haiku-5-5', effort: 'low' } };
test('AT46: ordinary tasks cannot select App source or a parent, including a forged self-development flag', async t => {
  const root = fixture(t), file = path.join(APP_ROOT, 'desktop/src/conductor.js'), before = hash(file);
  for (const ws of [APP_ROOT, path.dirname(APP_ROOT), path.join(APP_ROOT, 'desktop')]) assert.throws(() => assertOrdinaryWorkspace(ws), /正式自开发入口/);
  const manager = new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: path.join(root, 'sessions') });
  const events = []; manager.on('event', e => events.push(e));
  await assert.rejects(manager.startRun({ ...roles, workspace: APP_ROOT, goal: 'change App source', selfDevelopment: true, allowAppSource: true }), e => e.code === 'app_source_protected');
  assert.equal(manager.sessions, null); assert.equal(hash(file), before); assert.equal(events.some(e => e.type === 'run_started'), false);
  assert.ok(manager.report(manager.lastRunId)?.observation);
});
test('AT46: canonical aliases into App source are refused while isolated test workspaces remain usable', t => {
  const root = fixture(t), workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  assert.equal(assertOrdinaryWorkspace(workspace), fs.realpathSync.native(workspace));
  fs.symlinkSync(path.join(APP_ROOT, 'desktop'), path.join(workspace, 'alias'), 'junction');
  assert.throws(() => assertOrdinaryWorkspace(workspace), /symlink\/junction/);
  assert.throws(() => assertOrdinaryWorkspace(path.join(workspace, 'alias')), /正式自开发入口/);
});

// Run 20261028-075054-103000 left ~100000 browser-test files in its project, and "continue" was refused at the old 50000.
test('a project full of test leftovers is listed in the background, and a folder past the limit names its biggest folders', async t => {
  const root = fixture(t), workspace = path.join(root, 'workspace');
  for (const [dir, n] of [['.tmp/profiles', 40], ['src', 5]]) {
    fs.mkdirSync(path.join(workspace, dir), { recursive: true });
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(workspace, dir, `f${i}`), '');
  }
  assert.ok(MAX_ENTRIES >= 500000, 'well above what a project with test runs holds');
  assert.equal(await admitWorkspace(workspace), fs.realpathSync.native(workspace));
  assert.throws(() => assertOrdinaryWorkspace(workspace, APP_ROOT, { maxEntries: 30 }), e => e.code === 'app_source_protected' && /超过 30 个条目/.test(e.message) && /\.tmp（至少 \d+ 项）/.test(e.message));
  fs.symlinkSync(path.join(APP_ROOT, 'desktop'), path.join(workspace, 'src', 'alias'), 'junction');
  await assert.rejects(admitWorkspace(workspace), e => e.code === 'app_source_protected' && /symlink\/junction/.test(e.message), 'the background listing refuses the same alias');
  await assert.rejects(admitWorkspace(path.join(workspace, 'src', 'alias')), /正式自开发入口/);
  fs.unlinkSync(path.join(workspace, 'src', 'alias'));   // only the link, never its target
  // every App root is checked, not only the first
  const other = path.join(root, 'other-app'), inside = path.join(other, 'project'); fs.mkdirSync(inside, { recursive: true });
  assert.equal(await admitWorkspace(inside), fs.realpathSync.native(inside));
  await assert.rejects(admitWorkspace(inside, [APP_ROOT, other]), /正式自开发入口/);
});

test('a subfolder this account cannot list (Codex sandbox pip temp) does not block a run; aliases elsewhere still do', { skip: process.platform !== 'win32' }, t => {
  const root = fixture(t), workspace = path.join(root, 'workspace'), locked = path.join(workspace, '.tmp', 'pip-unpack-x');
  fs.mkdirSync(locked, { recursive: true });
  const { execFileSync } = require('node:child_process'), user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  execFileSync('icacls', [locked, '/deny', `${user}:(RX)`], { stdio: 'ignore' });
  try {
    assert.throws(() => fs.readdirSync(locked), e => e.code === 'EPERM' || e.code === 'EACCES');
    assert.equal(assertOrdinaryWorkspace(workspace), fs.realpathSync.native(workspace));
    fs.symlinkSync(path.join(APP_ROOT, 'desktop'), path.join(workspace, 'alias'), 'junction');
    assert.throws(() => assertOrdinaryWorkspace(workspace), /symlink\/junction/);
  } finally { execFileSync('icacls', [locked, '/remove:d', user], { stdio: 'ignore' }); }
});

test('AT46: special directory names cannot hide an App junction from the formal entry', async t => {
  const root = fixture(t), source = path.join(APP_ROOT, 'desktop/src/conductor.js'), before = hash(source);
  for (const [i, name] of ['.orchestra', 'node_modules', '.git'].entries()) {
    const workspace = path.join(root, 'workspace-' + i); fs.mkdirSync(workspace);
    const alias = path.join(workspace, name); fs.symlinkSync(path.join(APP_ROOT, 'desktop/src'), alias, 'junction');
    try {
      const manager = new TerminalManager({ runsDir: path.join(root, 'runs-' + i), sessionsDir: path.join(root, 'sessions-' + i) });
      const events = []; manager.on('event', e => events.push(e));
      let launches = 0; manager.startTerminals = async () => { launches++; throw new Error('must reject before the launcher'); };
      await assert.rejects(manager.startRun({ ...roles, workspace, goal: 'preserve source', selfDevelopment: true, allowAppSource: true }), e => e.code === 'app_source_protected');
      assert.equal(launches, 0); assert.equal(manager.sessions, null);
      assert.equal(events.some(e => ['run_started', 'message_sent', 'executor_started'].includes(e.type)), false);
      assert.equal(events.find(e => e.type === 'run_preflight_failed').noTaskSubmitted, true);
      assert.ok(manager.report(manager.lastRunId).observation.json);
      assert.equal(hash(source), before); await manager.shutdown();
    } finally { fs.unlinkSync(alias); } // Remove only this fixture link before recursive fixture cleanup; never traverse its target.
  }
});
test('AT50-R1: insufficient 1+1 resources return numeric reasons before any native CLI or task is started', async t => {
  const root = fixture(t), workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  const sample = { availableMemory: 512 * 1048576, totalMemory: 16 * 1024 ** 3, cpus: 8 };
  const decision = resourceAdmission(sample); assert.equal(decision.allowed, false); assert.match(decision.reason, /512 MiB.*4096 MiB/);
  const manager = new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: path.join(root, 'sessions'), resourceSampler: () => sample });
  const events = []; manager.on('event', e => events.push(e));
  await assert.rejects(manager.startRun({ ...roles, workspace, goal: 'one small file' }), e => e.code === 'resource_insufficient' && e.admission.newCLIs === 2);
  assert.equal(manager.sessions, null); assert.equal(fs.existsSync(path.join(root, 'sessions')), false); assert.equal(events.some(e => e.type === 'executor_started'), false);
  assert.match(manager.report(manager.lastRunId).json.outcome, /512 MiB.*4096 MiB/);
  assert.equal(resourceAdmission({ availableMemory: 8 * 1024 ** 3 }).allowed, true);
  assert.equal(resourceAdmission(null).allowed, false); assert.equal(resourceAdmission(sample, { workers: 2 }).allowed, false);
});
test('AT16: parent credentials are not inherited; normal CLI paths and certificate settings survive', () => {
  const clean = inheritedEnvironment({ PATH: 'safe-bin', HOME: 'fixture-home', NODE_EXTRA_CA_CERTS: 'public-ca.pem', OPENAI_API_KEY: 'sentinel', CLAUDE_CODE_OAUTH_TOKEN: 'sentinel', AWS_SECRET_ACCESS_KEY: 'sentinel', HTTP_PROXY: 'http://user:sentinel@proxy.test', HTTPS_PROXY: 'http://proxy.test:8080', SSH_AUTH_SOCK: 'socket' });
  assert.deepEqual(clean, { PATH: 'safe-bin', HOME: 'fixture-home', NODE_EXTRA_CA_CERTS: 'public-ca.pem', HTTPS_PROXY: 'http://proxy.test:8080' });
});
test('AT23/AT50: cancellation during baseline capture settles before the launcher, releases claims and reports stopped', async t => {
  const root = fixture(t), workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  const manager = new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: path.join(root, 'sessions') });
  let starts = 0; manager.startTerminals = async () => { starts++; throw new Error('must not enter launcher'); };
  const pending = manager.startRun({ ...roles, workspace, goal: 'cancel before startup' }); manager.stopGraceful();
  await assert.rejects(pending, e => e.cancelled === true && e.message === '启动已取消');
  assert.equal(starts, 0); assert.equal(manager.launching, null); assert.equal(manager.wsHeld, null);
  const report = manager.report(manager.lastRunId); assert.equal(report.json.status, 'stopped'); assert.ok(report.observation.json);
});
