'use strict';
require('../scripts/test-sandbox').root();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Claims, folderKey, wsKey } = require('../src/claims');
const { TerminalManager } = require('../src/terminal-manager');
const { buildLaunch } = require('../src/engines');
const { createHookSnapshot, verifyHookSnapshot, FILES: HOOK_FILES } = require('../src/hook-snapshot');
const { Conductor } = require('../src/conductor');
const { decide } = require('../src/hooks/guard');

const TMP = require('../scripts/test-sandbox').fixturePath(`execution-boundaries-${process.pid}`);
function dir(name) { const p = path.join(TMP, name); fs.mkdirSync(p, { recursive: true }); return p; }
function rm() { fs.rmSync(TMP, { recursive: true, force: true }); }
const within = (root, child) => { const rel = path.relative(root, child); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };

test('workspace claims canonicalize real paths, overlap in both directions, and preserve exact thread/run semantics', async () => {
  rm();
  try {
    const root = dir('claims');
    const parent = path.join(root, 'foo'); fs.mkdirSync(parent);
    const child = path.join(parent, 'nested'); fs.mkdirSync(child);
    const prefix = path.join(root, 'foobar'); fs.mkdirSync(prefix);
    const claims = new Claims();
    assert.equal(claims.claim(wsKey(parent), 'owner-a'), null);
    assert.equal(claims.claim(wsKey(child), 'owner-b'), 'owner-a', 'parent blocks a nested claim');
    assert.equal(claims.holder(wsKey(child)), 'owner-a');
    const status = await new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: path.join(root, 'sessions'), claims, owner: 'status-owner' }).workspaceStatus(child);
    assert.equal(status.runningElsewhere, true, 'workspaceStatus uses overlap semantics');
    claims.release(wsKey(parent), 'owner-a');
    assert.equal(claims.claim(wsKey(child), 'owner-b'), null);
    assert.equal(claims.claim(wsKey(parent), 'owner-c'), 'owner-b', 'child blocks a parent claim');
    assert.equal(claims.claim(wsKey(prefix), 'owner-c'), null, 'foo does not prefix-collide with foobar');
    assert.equal(claims.claim('thread:abc', 'owner-a'), null);
    assert.equal(claims.claim('thread:abc-extra', 'owner-b'), null, 'thread claims remain exact');
    assert.equal(claims.claim('run:abc', 'owner-a'), null);
    assert.equal(claims.claim('run:abc-extra', 'owner-b'), null, 'run claims remain exact');
    claims.release(wsKey(child), 'owner-c');
    assert.equal(claims.holder(wsKey(child)), 'owner-b', 'a wrong owner cannot release the claim');
    claims.release(wsKey(child), 'owner-b');
    assert.equal(claims.holder(wsKey(child)), null);
    assert.equal(folderKey(parent + path.sep), folderKey(parent));
    if (process.platform === 'win32') assert.equal(folderKey(parent.toUpperCase()), folderKey(parent), 'Windows workspace keys fold case after realpath');
    assert.equal(folderKey(path.join(root, 'missing')), folderKey(path.resolve(root, 'missing')), 'missing fixture paths retain lexical compatibility');
  } finally { rm(); }
});

test('real directory junction aliases share a claim and redirecting the alias cannot leak the original lock', (t) => {
  rm();
  try {
    const root = dir('junction');
    const first = path.join(root, 'first'); const second = path.join(root, 'second');
    fs.mkdirSync(first); fs.mkdirSync(second);
    const alias = path.join(root, 'alias');
    try { fs.symlinkSync(first, alias, 'junction'); }
    catch (e) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) { t.skip(`junction unavailable: ${e.code}`); return; } throw e; }
    assert.equal(folderKey(alias), folderKey(first));
    const claims = new Claims();
    const manager = new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: path.join(root, 'sessions'), claims, owner: 'A' });
    manager.claimWorkspace(alias);
    manager.claimWorkspace(first);
    assert.equal(claims.holder(wsKey(first)), 'A');
    fs.rmSync(alias);
    fs.symlinkSync(second, alias, 'junction');
    manager.releaseWorkspace();
    assert.equal(claims.holder(wsKey(first)), null, 'release uses the original canonical key');
    assert.equal(claims.holder(wsKey(second)), null, 'redirect target was never claimed');
    manager.claimWorkspace(first);
    manager.claimWorkspace(second);
    assert.equal(claims.holder(wsKey(first)), null, 'switching a manager claim releases the prior workspace');
    assert.equal(claims.holder(wsKey(second)), 'A');
    manager.releaseWorkspace();
  } finally { rm(); }
});

test('independent worktree directories remain parallel even when they share a git common directory', () => {
  rm();
  try {
    const root = dir('worktrees'); const common = path.join(root, 'common.git');
    const one = path.join(root, 'worktree-one'); const two = path.join(root, 'worktree-two');
    fs.mkdirSync(common); fs.mkdirSync(one); fs.mkdirSync(two);
    fs.writeFileSync(path.join(one, '.git'), `gitdir: ${path.join(common, 'worktrees', 'one')}\n`);
    fs.writeFileSync(path.join(two, '.git'), `gitdir: ${path.join(common, 'worktrees', 'two')}\n`);
    const claims = new Claims();
    assert.equal(claims.claim(wsKey(one), 'one'), null);
    assert.equal(claims.claim(wsKey(two), 'two'), null);
  } finally { rm(); }
});

test('TerminalManager releases workspace claims after failed and cancelled launches', async () => {
  rm();
  try {
    const root = dir('launch'); const ws = path.join(root, 'workspace'); fs.mkdirSync(ws);
    const claims = new Claims();
    const manager = new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: path.join(root, 'sessions'), claims, owner: 'launch-owner' });
    const cfg = { workspace: ws, lead: { engine: 'codex' }, worker: { engine: 'codex' }, goal: 'x' };
    manager.startTerminals = async () => { throw new Error('startup failed'); };
    await assert.rejects(manager.startRun(cfg), /startup failed/);
    assert.equal(claims.holder(wsKey(ws)), null, 'startup failure releases the claim');
    let entered;
    const launcherEntered = new Promise(resolve => { entered = resolve; });
    manager.startTerminals = (_cfg, { signal }) => { entered(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { cancelled: true })), { once: true })); };
    const pending = manager.startRun(cfg);
    await launcherEntered;
    manager.stopGraceful();
    await assert.rejects(pending, /cancelled/);
    assert.equal(claims.holder(wsKey(ws)), null, 'launch cancellation releases the claim');
  } finally { rm(); }
});

test('TerminalManager refuses to put hook snapshots under a writable workspace and guard honors protectedPaths', async () => {
  rm();
  try {
    const root = dir('overlap-check'); const ws = path.join(root, 'workspace'); fs.mkdirSync(ws);
    const claims = new Claims();
    const overrides = Object.fromEntries(['claude', 'codex'].map((engine) => [engine, { file: process.execPath, prefix: [] }]));
    const manager = new TerminalManager({ runsDir: path.join(root, 'runs'), sessionsDir: path.join(ws, 'session-data'), claims, owner: 'overlap', overrides });
    await assert.rejects(manager.startRun({ workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' }, goal: 'x' }), /重合/);
    assert.equal(claims.holder(wsKey(ws)), null, 'refused startup releases its workspace claim');
    const protectedFile = path.join(ws, '.protected-hooks', 'guard.js');
    const [decision] = decide({ role: 'worker', workspace: ws, protectedPaths: [path.dirname(protectedFile)] }, 'Write', { file_path: protectedFile }, ws);
    assert.equal(decision, 'deny');
  } finally { rm(); }
});

test('hook snapshots freeze an existing session, refresh for a new session, and launch commands quote snapshot paths', () => {
  rm();
  const base = dir('sessions with spaces');
  const source = dir('mutable hooks');
  try {
    for (const name of Object.keys(HOOK_FILES)) fs.copyFileSync(path.join(__dirname, '..', 'src', 'hooks', name), path.join(source, name));
    const oldSession = path.join(base, 'old session');
    const old = createHookSnapshot(oldSession, { sourceDir: source });
    const workspace = path.join(TMP, 'workspace'); fs.mkdirSync(workspace, { recursive: true });
    const launchFor = (snapshot, label) => buildLaunch({
      engine: 'claude', role: 'worker', workspace, network: false,
      paths: { events: path.join(base, `${label}.jsonl`), audit: path.join(base, `${label}-audit.jsonl`), guardConfig: path.join(base, `${label}-guard.json`), hooks: snapshot.files, hookSnapshot: snapshot },
      override: { file: process.execPath, prefix: [], restricted: true },
    });
    const oldLaunch = launchFor(old, 'old');
    const guardBefore = fs.readFileSync(old.files.guard, 'utf8');
    fs.appendFileSync(path.join(source, 'guard.js'), '\n// changed source for a future session\n');
    const reused = createHookSnapshot(oldSession, { sourceDir: source });
    assert.equal(reused.manifestSha256, old.manifestSha256);
    assert.equal(fs.readFileSync(reused.files.guard, 'utf8'), guardBefore, 'existing session keeps original bytes');
    const fresh = createHookSnapshot(path.join(base, 'new session'), { sourceDir: source });
    assert.notEqual(fresh.hashes['guard.js'].sha256, old.hashes['guard.js'].sha256);
    assert.equal(fresh.hashes['guard.js'].sourceSha256, fresh.hashes['guard.js'].sha256);

    const oldSettings = JSON.parse(oldLaunch.args[oldLaunch.args.indexOf('--settings') + 1]);
    assert.ok(oldSettings.hooks.PreToolUse[0].hooks[0].command.includes(`"${old.files.guard.replaceAll('\\', '/')}"`), 'old launch keeps the original snapshot path');
    const freshLaunch = launchFor(fresh, 'fresh');
    const settings = JSON.parse(freshLaunch.args[freshLaunch.args.indexOf('--settings') + 1]);
    const command = settings.hooks.PreToolUse[0].hooks[0].command;
    assert.ok(command.includes(`"${fresh.files.guard.replaceAll('\\', '/')}"`));
    assert.ok(command.includes('sessions with spaces'), 'path with spaces remains quoted');
    assert.equal(freshLaunch.hookSnapshot.manifestSha256, fresh.manifestSha256);
    assert.equal(JSON.parse(fs.readFileSync(path.join(base, 'fresh-guard.json'), 'utf8')).protectedPaths[0], fresh.directory);
  } finally { rm(); }
});

test('hook snapshot tampering, write failure, and undeclared local dependencies fail closed', () => {
  rm();
  const root = dir('snapshot-failures');
  try {
    const session = path.join(root, 'tamper');
    const snapshot = createHookSnapshot(session);
    fs.appendFileSync(snapshot.files.guard, '\n// tamper\n');
    assert.throws(() => verifyHookSnapshot(session), /hash mismatch/);

    const source = dir('source-write-failure');
    for (const name of Object.keys(HOOK_FILES)) fs.copyFileSync(path.join(__dirname, '..', 'src', 'hooks', name), path.join(source, name));
    const failedSession = path.join(root, 'write-failure'); fs.mkdirSync(failedSession);
    const rename = fs.renameSync;
    try {
      fs.renameSync = (from, to) => String(to).endsWith('manifest.json') ? (() => { throw Object.assign(new Error('injected manifest write failure'), { code: 'EIO' }); })() : rename(from, to);
      assert.throws(() => createHookSnapshot(failedSession, { sourceDir: source }), /manifest write failure/);
    } finally { fs.renameSync = rename; }
    assert.throws(() => createHookSnapshot(failedSession, { sourceDir: source }), /ENOENT|no such file|hook snapshot manifest/);

    fs.appendFileSync(path.join(source, 'guard.js'), "\nrequire('./new-policy');\n");
    assert.throws(() => createHookSnapshot(path.join(root, 'dependency'), { sourceDir: source }), /untracked local dependency/);
  } finally { rm(); }
});

test('audit evidence logical IDs continue after reconstructing a Conductor for the same Run', () => {
  rm();
  try {
    const root = dir('audit-sequence'); const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
    const runsDir = path.join(root, 'runs');
    const sessions = Object.fromEntries(['lead', 'worker'].map((role) => [role, new EventEmitter()]));
    const roles = { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } };
    const first = new Conductor({ workspace, goal: 'x', runsDir, sessions, roles });
    first.attachAudit();
    sessions.worker.emit('audit', { decision: 'deny', role: 'worker', tool: 'Write', detail: 'first' });
    const firstSource = JSON.parse(fs.readFileSync(path.join(first.runDir, 'evidence', 'index.json'), 'utf8')).sources.find((item) => item.sourceEvent === 'guard_blocked');
    first.detachAll();
    const resume = JSON.parse(JSON.stringify(first.st));
    const second = new Conductor({ workspace, goal: 'x', runsDir, sessions, roles, resume });
    second.attachAudit();
    sessions.worker.emit('audit', { decision: 'deny', role: 'worker', tool: 'Write', detail: 'second' });
    const sources = JSON.parse(fs.readFileSync(path.join(second.runDir, 'evidence', 'index.json'), 'utf8')).sources.filter((item) => item.sourceEvent === 'guard_blocked');
    assert.equal(sources.length, 2);
    assert.notEqual(sources[0].sourceId, sources[1].sourceId);
    assert.equal(JSON.parse(second.evidence.readSource(firstSource.sourceId).text).detail, 'first');
    assert.match(second.evidence.readSource(sources[1].sourceId).text, /second/);
    assert.notEqual(firstSource.sourceId, sources[1].sourceId);
    second.detachAll();
  } finally { rm(); }
});
