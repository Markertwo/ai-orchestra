'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SelfDevelopmentService } = require('../src/self-dev-service');
const { inventory, verifyInventory, git } = require('../src/self-dev-files');
const { issueSelfDevelopment, consumeSelfDevelopment } = require('../src/self-dev-authorization');
const { migrateProfile, restoreState } = require('../src/self-dev-migration');
const { TerminalManager } = require('../src/terminal-manager');
const { APP_ROOT } = require('../src/run-admission');
const managerSource = [
  "const {EventEmitter}=require('node:events');",
  "const {consumeSelfDevelopment}=require('./self-dev-authorization');",
  'class Manager extends EventEmitter {',
  'async startRun(config, internal) {',
  'this.lastConfig=config;',
  "this.metadata=consumeSelfDevelopment(internal.selfDevelopment,this,'20261023-100000-test',config.workspace);",
  "this.emit('event',{type:'run_started',run_dir:'runs/20261023-100000-test'});",
  "return {runId:'20261023-100000-test'}; }",
  "report(){return {json:{status:'done',gate:{pass:true},verify:{last:{status:'pass'}}}};}",
  '}',
  'module.exports={TerminalManager:Manager};',
].join('\n');
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'self-dev-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'app');
  const runsDir = path.join(root, 'runs');
  const storeRoot = path.join(root, 'candidates');
  for (const folder of ['src', 'scripts', 'test', 'node_modules']) fs.mkdirSync(path.join(source, 'desktop', folder), { recursive: true });
  fs.mkdirSync(runsDir);
  fs.writeFileSync(path.join(source, 'desktop/src/terminal-manager.js'), managerSource);
  for (const name of ['self-dev-authorization.js', 'self-dev-files.js']) {
    fs.copyFileSync(path.join(__dirname, '../src', name), path.join(source, 'desktop/src', name));
  }
  fs.copyFileSync(path.join(__dirname, '../scripts/self-dev-check.js'), path.join(source, 'desktop/scripts/self-dev-check.js'));
  fs.writeFileSync(path.join(source, 'desktop/src/self-dev-verification.js'),
    'module.exports.runUI=async()=>({hash:"mock-controller-ui"});');
  const manifest = { name: 'self-dev-fixture', version: '1.0.0', dependencies: {} };
  fs.writeFileSync(path.join(source, 'desktop/package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(source, 'desktop/package-lock.json'), JSON.stringify({ packages: { '': manifest } }));
  fs.writeFileSync(path.join(source, '.gitignore'), 'node_modules/\n');
  fs.mkdirSync(path.join(source, 'skills/orchestra-iterate'), { recursive: true });
  fs.writeFileSync(path.join(source, 'skills/orchestra-iterate/SKILL.md'), 'AUTHORITATIVE-SKILL-COPY');
  await git(source, ['init', '-b', 'main']);
  await git(source, ['add', '--all']);
  await git(source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Fixture baseline']);
  const service = new SelfDevelopmentService({ appRoot: source, runsDir, root: storeRoot });
  const input = { goal: 'Add one visible feature', plan: 'Independent controller and rollback checks',
    configuration: { v: 1, mode: 'quick', unknownPreserved: 42 } };
  return { root, source, runsDir, service, input };
}
test('AT48: grants bind manager, candidate and Run; forged and reused grants cannot authorize source edits', () => {
  const manager = {};
  const grant = issueSelfDevelopment(manager, { authorizationId: 'trusted', candidate: 'candidate', controllerHash: 'hash' });
  assert.throws(() => consumeSelfDevelopment({}, manager, 'run', 'candidate'), /授权/);
  assert.throws(() => consumeSelfDevelopment(grant, {}, 'run', 'candidate'), /管理器/);
  assert.throws(() => consumeSelfDevelopment(grant, manager, 'run', 'other'), /候选/);
  const result = consumeSelfDevelopment(grant, manager, 'run', 'candidate');
  assert.equal(result.kind, 'app_self_development');
  assert.equal(result.runId, 'run');
  assert.throws(() => consumeSelfDevelopment(grant, manager, 'run', 'candidate'), /授权/);
});
test('AT45/AT48: unvalidated observation metadata cannot mint an authorization or trigger snapshot writes', async t => {
  const f = await fixture(t);
  await assert.rejects(f.service.prepare({ ...f.input,
    sourceObservation: { fingerprint: 'forged', basisHash: 'forged', revision: 0 } }, 'window-1'), /索引核对/);
  assert.equal(f.service.preparing, false);
  assert.equal(fs.existsSync(f.service.root), false);
  assert.equal(f.service.receipts.size, 0);
});
test('AT48/AT51: isolated copies have independent Git and dependencies; explicit approval starts the frozen manager', async t => {
  const f = await fixture(t);
  const prepared = await f.service.prepare(f.input, 'window-1');
  assert.equal(f.service.live.size, 0);
  assert.equal(fs.lstatSync(path.join(prepared.candidate, '.git')).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(prepared.candidate, 'skills/orchestra-iterate/SKILL.md'), 'utf8'),
    'AUTHORITATIVE-SKILL-COPY');
  let manager;
  const start = await f.service.approve(prepared.authorizationId, 'window-1', prepared.manifestHash,
    FrozenManager => (manager = new FrozenManager()), { scope: ['unrelated-project-folder'] });
  assert.equal(start.runId, '20261023-100000-test');
  assert.equal(manager.metadata.authorizationId, prepared.authorizationId);
  assert.equal(manager.metadata.controllerHash, prepared.controllerHash);
  assert.equal(manager.metadata.candidate, prepared.candidate);
  assert.equal(manager.metadata.kind, 'app_self_development');
  assert.deepEqual(manager.lastConfig.scope, []);
  assert.equal(f.service.owned(prepared.authorizationId, 'window-1').controllerPreflightHash, 'mock-controller-ui');
  await assert.rejects(f.service.approve(prepared.authorizationId, 'window-1', prepared.manifestHash, () => {}, {}), /过期/);
});
test('AT51: changed authorization, wrong owner and tampered stable checker are rejected before starting a model', async t => {
  const f = await fixture(t);
  const prepared = await f.service.prepare(f.input, 'window-1');
  let starts = 0;
  const factory = () => { starts++; };
  await assert.rejects(f.service.approve(prepared.authorizationId, 'other', prepared.manifestHash, factory, {}), /授权/);
  const authorization = path.join(path.dirname(prepared.controller), 'authorization.json');
  const original = fs.readFileSync(authorization, 'utf8');
  fs.writeFileSync(authorization, original.replace('Add one visible feature', 'FORGED GOAL'));
  await assert.rejects(f.service.approve(prepared.authorizationId, 'window-1', prepared.manifestHash, factory, {}), /变化/);
  fs.writeFileSync(authorization, original);
  fs.appendFileSync(path.join(prepared.controller, 'desktop/scripts/self-dev-check.js'), '\n// modified checker');
  await assert.rejects(f.service.approve(prepared.authorizationId, 'window-1', prepared.manifestHash, factory, {}), /检查器/);
  assert.equal(starts, 0);
});
test('AT51: editing the candidate checker cannot weaken the fixed external syntax checker', async t => {
  const f = await fixture(t);
  const prepared = await f.service.prepare(f.input, 'window-1');
  const receipt = f.service.owned(prepared.authorizationId, 'window-1');
  fs.writeFileSync(path.join(prepared.candidate, 'desktop/scripts/self-dev-check.js'), 'process.exit(0);');
  fs.writeFileSync(path.join(prepared.candidate, 'desktop/src/broken.js'), 'function (');
  const frozen = require(path.join(prepared.controller, 'desktop/scripts/self-dev-check.js'));
  const result = frozen.checkCandidate(prepared.candidate);
  assert.ok(result.errors.some(error => error.file.endsWith('broken.js')));
  assert.equal(result.candidateCodeExecutedBySyntaxChecker, false);
  assert.equal(verifyInventory(prepared.controller, receipt.controllerInventory), prepared.controllerHash);
});
test('AT49: optional migration is idempotent, old data restores exactly, and newer current data is preserved', async t => {
  const f = await fixture(t);
  const original = { v: 1, mode: 'quick', unknownPreserved: 42 };
  const migrated = migrateProfile(original);
  assert.deepEqual(migrateProfile(migrated), migrated);
  assert.deepEqual(original, { v: 1, mode: 'quick', unknownPreserved: 42 });
  assert.throws(() => migrateProfile({ v: 9 }), /阻断/);
  assert.throws(() => migrateProfile({ v: 1, selfDevelopment: { v: 9 } }), /阻断/);
  fs.writeFileSync(path.join(f.runsDir, 'old-data.json'), '{"optional":true}');
  const prepared = await f.service.prepare(f.input, 'window-1');
  fs.writeFileSync(path.join(f.runsDir, 'new-data.json'), 'current data must survive');
  const backup = path.join(path.dirname(prepared.controller), 'backup');
  const restored = path.join(f.root, 'restored');
  const result = restoreState(backup, restored);
  assert.equal(result.currentDataPreserved, true);
  assert.equal(fs.readFileSync(path.join(restored, 'runs/old-data.json'), 'utf8'), '{"optional":true}');
  assert.equal(fs.readFileSync(path.join(f.runsDir, 'new-data.json'), 'utf8'), 'current data must survive');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(restored, 'configuration.json'))), original);
  assert.throws(() => restoreState(backup, restored), /空目录/);
});
test('AT51/AT52: shared hardlinks, source aliases and recursive backup destinations cannot bypass isolation', async t => {
  const f = await fixture(t);
  assert.throws(() => new SelfDevelopmentService({ appRoot: f.source, runsDir: f.runsDir,
    root: path.join(f.source, 'candidate') }), /之外/);
  const prepared = await f.service.prepare(f.input, 'window-1');
  fs.linkSync(path.join(f.source, 'desktop/src/terminal-manager.js'), path.join(prepared.candidate, 'shared.js'));
  assert.throws(() => inventory(prepared.candidate), /硬链接/);
  const manager = new TerminalManager({ runsDir: path.join(f.root, 'manager-runs'),
    sessionsDir: path.join(f.root, 'sessions'), protectedAppRoots: [f.source] });
  assert.throws(() => manager.assertWorkspace(f.source), /正式自开发/);
  assert.throws(() => manager.assertWorkspace(APP_ROOT), /正式自开发/);
});
