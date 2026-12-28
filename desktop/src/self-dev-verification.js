'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { runChild } = require('../scripts/run-child');
const { verifyInventory, inventory, sha } = require('./self-dev-files');
const { restoreState, migrateProfile } = require('./self-dev-migration');
const { listRuns } = require('./history');
async function runUI(receipt, target, feature, output) {
  fs.mkdirSync(output, { recursive: true });
  const distribution = path.join(receipt.controller, 'desktop/node_modules/electron');
  const executable = path.join(distribution, 'dist', fs.readFileSync(path.join(distribution, 'path.txt'), 'utf8').trim());
  const environment = { ...process.env, DISABLE_AUTOUPDATER: '1' };
  delete environment.ELECTRON_RUN_AS_NODE;
  const result = await runChild(executable, [
    path.join(receipt.controller, 'desktop/scripts/self-dev-ui.cjs'), target, feature, output,
  ], { cwd: output, timeoutMs: 120000,
    env: environment });
  fs.writeFileSync(path.join(output, 'raw.log'), result.stdout + '\n' + result.stderr);
  if (result.code !== 0) throw new Error('稳定 UI 检查器未通过，请查看 ' + path.join(output, 'raw.log'));
  const proof = JSON.parse(fs.readFileSync(path.join(output, 'result.json'), 'utf8'));
  if (proof.status !== 'PASS' || proof.target !== target) throw new Error('候选界面核验回执不匹配');
  return { proof, hash: sha(JSON.stringify(proof)) };
}
async function verifySelfDevelopment(receipt) {
  verifyInventory(receipt.controller, receipt.controllerInventory);
  const directory = path.dirname(receipt.controller);
  const output = path.join(directory, 'verification-' + crypto.randomUUID());
  const candidateHash = inventory(receipt.candidate).sha256;
  const ui = await runUI(receipt, receipt.candidate, receipt.feature || 'baseline', path.join(output, 'candidate'));
  const restored = path.join(output, 'restored');
  const rollback = restoreState(path.join(directory, 'backup'), restored);
  const configuration = JSON.parse(fs.readFileSync(path.join(restored, 'configuration.json'), 'utf8'));
  const migrated = migrateProfile(configuration);
  if (JSON.stringify(migrateProfile(migrated)) !== JSON.stringify(migrated)) throw new Error('配置迁移不是幂等操作');
  const oldRuns = listRuns(path.join(directory, 'backup/runs')).map(run => run.id);
  const restoredRuns = listRuns(path.join(restored, 'runs')).map(run => run.id);
  if (JSON.stringify(oldRuns) !== JSON.stringify(restoredRuns)) throw new Error('旧运行与历史回退读取不一致');
  const prior = await runUI(receipt, receipt.controller, 'baseline', path.join(output, 'previous-program'));
  verifyInventory(receipt.controller, receipt.controllerInventory);
  if (candidateHash !== inventory(receipt.candidate).sha256) throw new Error('核验期间候选已变化');
  const proof = { v: 1, authorizationId: receipt.authorizationId, runId: receipt.runId, candidateHash,
    uiReceiptHash: ui.hash, rollback: { ...rollback, programReceiptHash: prior.hash, priorRunIds: restoredRuns },
    controllerUnchanged: true, noHotReplacement: true, userSwitch: 'PENDING_USER', output };
  fs.writeFileSync(path.join(output, 'proof.json'), JSON.stringify(proof, null, 2));
  return { ...proof, rollbackReceiptHash: sha(JSON.stringify(proof.rollback)) };
}
module.exports = { verifySelfDevelopment, runUI };
