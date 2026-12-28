'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./run-store');
const { normalizeRunOptions } = require('./run-config');
const { copyProgram, inventory, verifyInventory, assertIndependentCandidate, git, sha, within, canonicalFuture } =
  require('./self-dev-files');
const { backupState } = require('./self-dev-migration');
const { writeSwitchScripts } = require('./self-dev-switch');
const { checkedImplementation, implementationChoices } = require('./observation-implementation');
class SelfDevelopmentService {
  constructor({ appRoot, runsDir, root, profileDir = '', resolveObservation = null }) {
    this.appRoot = fs.realpathSync.native(appRoot);
    this.runsDir = path.resolve(runsDir);
    this.profileDir = profileDir;
    this.resolveObservation = resolveObservation;
    this.root = canonicalFuture(root);
    const protectedPaths = [this.appRoot, canonicalFuture(runsDir), ...(profileDir ? [canonicalFuture(profileDir)] : [])];
    if (protectedPaths.some(protectedPath =>
      within(protectedPath, this.root) || within(this.root, protectedPath))) {
      throw new Error('自开发快照必须在 App 源码和运行数据之外');
    }
    this.preparing = false;
    this.live = new Map();
    this.receipts = new Map();
  }
  directory(id) {
    if (!/^self-dev-[a-f0-9-]{36}$/.test(id)) throw new Error('无效自开发授权');
    return path.join(this.root, id);
  }
  read(id) {
    return JSON.parse(fs.readFileSync(path.join(this.directory(id), 'authorization.json'), 'utf8'));
  }
  save(receipt) {
    atomicWrite(path.join(this.directory(receipt.authorizationId), 'authorization.json'), JSON.stringify(receipt, null, 2));
  }
  owned(id, owner) {
    const receipt = this.receipts.get(id);
    if (!receipt || receipt.owner !== owner || sha(JSON.stringify(this.read(id))) !== sha(JSON.stringify(receipt))) {
      throw new Error('自开发授权已过期、已变化或不属于当前窗口');
    }
    return receipt;
  }
  view(receipt) {
    const { authorizationId, owner, goal, plan, candidate, controller, baseCommit, status, manifestHash, runId,
      controllerHash, backupHash, createdAt, sourceObservation } = receipt;
    return { authorizationId, owner, goal, plan, candidate, controller, baseCommit, status, manifestHash, runId,
      controllerHash, backupHash, createdAt, sourceObservation, noHotReplacement: true };
  }
  async prepare(input, owner) {
    if (this.preparing) throw new Error('正在准备另一个自开发快照');
    const goal = input?.goal;
    if (typeof goal !== 'string' || !goal.trim() || goal.length > 16000) throw new Error('请填写自开发目标');
    if (typeof input.plan !== 'string' || !input.plan.trim() || input.plan.length > 8000) throw new Error('请填写回归计划');
    if (goal.length + input.plan.length > 19000) throw new Error('目标与回归计划合计最多19000字');
    const sourceObservation = input.sourceObservation ? this.resolveObservation?.(input.sourceObservation) : null;
    if (input.sourceObservation && !sourceObservation?.sources?.length) throw new Error('观察来源尚未通过当前索引核对');
    this.preparing = true;
    const authorizationId = 'self-dev-' + crypto.randomUUID();
    const directory = this.directory(authorizationId);
    try {
      fs.mkdirSync(directory, { recursive: true });
      const controller = path.join(directory, 'controller');
      const candidate = path.join(directory, 'candidate');
      const stable = await copyProgram(this.appRoot, controller);
      const proposed = await copyProgram(this.appRoot, candidate);
      await assertIndependentCandidate(candidate, controller, this.appRoot);
      const backup = await backupState(this.runsDir, path.join(directory, 'backup'), input.configuration);
      const receipt = {
        v: 1, authorizationId, owner, goal, plan: input.plan, candidate, controller,
        baseCommit: await git(this.appRoot, ['rev-parse', 'HEAD']), status: 'prepared', createdAt: new Date().toISOString(),
        controllerInventory: stable.inventory, candidateInventory: proposed.inventory,
        controllerHash: stable.inventory.sha256, backupHash: sha(JSON.stringify(backup)),
        sourceObservation: sourceObservation ? structuredClone(sourceObservation) : null,
        candidateBaseCommit: proposed.commit,
        feature: input.feature === 'run-id-dialog' ? 'run-id-dialog' : 'baseline',
      };
      receipt.manifestHash = sha(JSON.stringify(this.view(receipt)));
      this.save(receipt);
      this.receipts.set(authorizationId, receipt);
      return this.view(receipt);
    } finally { this.preparing = false; }
  }
  async approve(id, owner, manifestHash, managerFactory, config) {
    const receipt = this.owned(id, owner);
    if (receipt.owner !== owner || receipt.status !== 'prepared' || receipt.manifestHash !== manifestHash) {
      throw new Error('自开发授权已过期或不属于当前窗口');
    }
    normalizeRunOptions({ ...config, goal: receipt.goal });
    if (receipt.sourceObservation) this.resolveObservation(receipt.sourceObservation);
    verifyInventory(receipt.controller, receipt.controllerInventory);
    verifyInventory(receipt.candidate, receipt.candidateInventory);
    await assertIndependentCandidate(receipt.candidate, receipt.controller, this.appRoot);
    receipt.status = 'checking_controller';
    this.save(receipt);
    const { runUI } = require(path.join(receipt.controller, 'desktop/src/self-dev-verification'));
    try {
      const output = path.join(path.dirname(receipt.controller), 'controller-preflight-' + crypto.randomUUID());
      receipt.controllerPreflightHash = (await runUI(receipt, receipt.controller, 'baseline', output)).hash;
      verifyInventory(receipt.controller, receipt.controllerInventory);
    } catch (error) {
      receipt.status = 'preflight_failed';
      this.save(receipt);
      throw error;
    }
    const FrozenManager = require(path.join(receipt.controller, 'desktop/src/terminal-manager')).TerminalManager;
    const manager = managerFactory(FrozenManager);
    const { issueSelfDevelopment } = require(path.join(receipt.controller, 'desktop/src/self-dev-authorization'));
    const metadata = { authorizationId: id, candidate: receipt.candidate, controllerHash: receipt.controllerHash,
      backupHash: receipt.backupHash, baseCommit: receipt.baseCommit, sourceObservation: receipt.sourceObservation };
    const grant = issueSelfDevelopment(manager, metadata);
    receipt.status = 'approved';
    receipt.approvedAt = new Date().toISOString();
    this.save(receipt);
    this.live.set(id, manager);
    manager.on('event', event => {
      if (event.type !== 'run_started') return;
      receipt.runId = path.basename(event.run_dir);
      receipt.status = 'running';
      this.save(receipt);
    });
    const checker = path.join(receipt.controller, 'desktop/scripts/self-dev-check.js');
    return manager.startRun({
      ...config, workspace: receipt.candidate, goal: receipt.goal + '\n用户指定回归计划：\n' + receipt.plan,
      scope: [],
      verify: `node "${checker}" "${receipt.candidate}"`, verifyChecks: [],
      multiWorkerEnabled: false, maxWorkers: 1, strategyEnabled: true,
    }, { selfDevelopment: grant });
  }
  async qualify(id, owner) {
    const receipt = this.owned(id, owner);
    const manager = this.live.get(id);
    if (receipt.owner !== owner || !receipt.runId || !manager || manager.running || manager.launching) {
      throw new Error('自开发运行尚未结束或不属于当前窗口');
    }
    const report = manager.report(receipt.runId)?.json;
    if (report?.status !== 'done' || report.gate?.pass !== true) throw new Error('自开发交付或证据门未通过');
    verifyInventory(receipt.controller, receipt.controllerInventory);
    await assertIndependentCandidate(receipt.candidate, receipt.controller, this.appRoot);
    receipt.candidateCommit = await git(receipt.candidate, ['rev-parse', 'HEAD']);
    receipt.sourceChanged = receipt.candidateCommit !== receipt.candidateBaseCommit;
    receipt.candidateHash = inventory(receipt.candidate).sha256;
    receipt.candidateFullHash = inventory(receipt.candidate, { dependencies: true }).sha256;
    receipt.checkReceiptHash = sha(JSON.stringify({ runId: receipt.runId, gate: report.gate, verify: report.verify }));
    receipt.status = 'checks_passed';
    receipt.qualifiedAt = new Date().toISOString();
    this.save(receipt);
    return { ...this.view(receipt), candidateCommit: receipt.candidateCommit, checkReceiptHash: receipt.checkReceiptHash,
      functionalVerification: '按用户回归计划核对；独立功能与回退证据另存', switchStatus: 'PENDING_USER' };
  }
  async verify(id, owner) {
    await this.qualify(id, owner);
    const receipt = this.owned(id, owner);
    const { verifySelfDevelopment } = require(path.join(receipt.controller, 'desktop/src/self-dev-verification'));
    const proof = await verifySelfDevelopment(receipt);
    receipt.verification = proof;
    receipt.rollbackReceiptHash = proof.rollbackReceiptHash;
    receipt.status = receipt.feature === 'run-id-dialog' ? 'verified' : 'baseline_verified';
    if (!receipt.switchScripts) receipt.switchScripts = writeSwitchScripts(receipt, this.profileDir, this.runsDir);
    this.save(receipt);
    return { ...this.view(receipt), proof, functionalVerification: receipt.feature === 'run-id-dialog' ?
      '指定的可见 Run ID 功能经独立 Electron 检查器核验' : '既有界面基线通过；新增功能需按用户计划补充验收',
      switchStatus: 'PENDING_USER', switchScripts: receipt.switchScripts };
  }
  implementationProof(input, group, target) {
    return checkedImplementation(this.receipts, input, group, target);
  }
  implementationCandidates(group) {
    return implementationChoices(this.receipts, group);
  }
}
module.exports = { SelfDevelopmentService };

