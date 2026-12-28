'use strict';
// App-owned Git lanes. Native sessions keep their cwd; candidate branches are retained on rejection/conflict.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const git = require('./gitops');
const { integrateLanes } = require('./lane-integration');
const tree = require('./tree-worker');
const { contentHash, validArtifactPath } = require('./delivery-evidence');
const { exactArtifactNames } = require('./lane-artifacts');
const { inScope } = require('./scope');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const policy = workspace => ({ temporaryDirectory: path.join(workspace, '.tmp'), artifactDirectory: workspace, testPorts: 'loopback port 0 only; report OS-assigned endpoint', dependencies: 'lane-local only; no shared writable node_modules; no installation unless task explicitly requires it', externalResources: 'worktrees do not isolate databases, ports or user directories; do not alter shared services' });
function save(c) { c.saveState(); c.assertPersistence(); }
function record(c, kind, value) {
  const evidence = c.archiveEvidence(JSON.stringify(value), { role: 'app', sourceEvent: kind, kind, logicalId: `${c.runId}:${kind}:${crypto.randomUUID()}` }); c.assertPersistence();
  c.emitEvent(kind, { ...value, evidence }); return evidence;
}
async function currentBranch(workspace) { const r = await git.git(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD']); return r.code === 0 ? r.out.trim() : null; }
function diffPaths(a, b) { return [...new Set([...Object.keys(a.files), ...Object.keys(b.files)])].filter(name => a.files[name] !== b.files[name]); }
async function tracked(workspace, name) { return (await git.git(workspace, ['ls-files', '--error-unmatch', '--', name])).code === 0; }
async function refreshCanonicalIndex(workspace) {
  // After projecting measured LF/CRLF bytes, Git's cached EOL stat can say modified despite an identical blob.
  // Refresh only tracked paths and prove that no Git tree content was staged by this operation.
  const expected = (await git.gitStrict(workspace, ['rev-parse', 'HEAD^{tree}'])).trim();
  await git.gitStrict(workspace, ['add', '-u', '--', '.']);
  if ((await git.gitStrict(workspace, ['write-tree'])).trim() !== expected) throw new Error('刷新lane索引产生了不同的Git内容，未继续');
  if (!(await git.isClean(workspace))) throw new Error('lane仍有未核对的工作区变化，未继续');
}
function copyMeasured(source, destination, names, expected) {
  for (const name of names) {
    if (!validArtifactPath(name)) throw new Error('不安全的lane产物路径');
    const current = contentHash(source, name); if (current !== (expected[name] ?? null)) throw new Error('lane产物在读取前改变：' + name);
    const target = path.join(destination, name);
    // destination is an App-created worktree or a measured, idle primary. Refuse aliases at every ancestor.
    let at = path.dirname(target), root = path.resolve(destination);
    while (at !== root) { if (fs.existsSync(at) && fs.lstatSync(at).isSymbolicLink()) throw new Error('lane目标路径含链接'); at = path.dirname(at); }
    if (fs.existsSync(target) && !fs.lstatSync(target).isFile()) throw new Error('lane目标不是普通文件');
    // a file that already holds these bytes is left alone: its mtime, the tools watching it and a lock on it are untouched
    if (current !== null && fs.existsSync(target) && contentHash(destination, name) === current) continue;
    if (current === null) { if (fs.existsSync(target)) fs.unlinkSync(target); }
    else {
      const bytes = fs.readFileSync(path.join(source, name)); if (sha(bytes) !== current) throw new Error('复制lane产物时源文件改变');
      fs.mkdirSync(path.dirname(target), { recursive: true }); const temp = target + '.orchestra-' + crypto.randomUUID(); fs.writeFileSync(temp, bytes, { flag: 'wx' }); fs.renameSync(temp, target);
    }
  }
}
async function prepareWriteLanes(c, specs, reason) {
  specs = specs.map(spec => ({ ...spec, expectedArtifacts: exactArtifactNames(spec.expectedArtifacts || []) }));
  if (!git.isRepoDir(c.workspace)) throw Object.assign(new Error('非Git项目保持单写W1；多写隔离需要明确副本/产物方案，未执行git init'), { code: 'E_WORKSPACE_MODE', notSent: true });
  return git.withRepoLock(c.workspace, async () => {
    if (!(await git.isClean(c.workspace))) throw new Error('建立共同基线前工作区不干净，需先核对外来改动');
    const baseHead = (await git.snapshot(c.workspace)).head;
    const baseline = await tree.manifest(c, c.workspace, specs.flatMap(spec => spec.expectedArtifacts || []));
    const originalBranch = await currentBranch(c.workspace);
    const trackedPaths = (await git.gitStrict(c.workspace, ['ls-files', '-z'])).split('\0').filter(Boolean);
    if (trackedPaths.some(name => !validArtifactPath(name) || !Object.hasOwn(baseline.files, name))) throw new Error('多写lane含敏感、链接、子模块或未纳入普通文件清单的路径；请使用较小的独立项目');
    const id = crypto.randomUUID();
    const root = path.join(c.workerLaneRoot, 'b-' + id.slice(0, 8));
    const branchPrefix = 'orchestra/' + c.runId + '/' + id;
    fs.mkdirSync(c.workerLaneRoot, { recursive: true });
    fs.mkdirSync(root);
    const input = path.join(root, 'i');
    await tree.createAnalysisCopy(c, c.workspace, input, baseline);
    const plan = { id, root, baseHead, baseline, input, originalBranch, primaryBranch: originalBranch, status: 'preparing', lanes: [], createdAt: new Date().toISOString() };
    (c.st.lanePlans ||= {})[id] = plan; save(c);
    const prepared = [];
    try {
    for (const spec of specs) {
      let workerId = spec.workerId, workspace, lane;
      if (workerId === 'new') {
        if (!c.createWorker) throw new Error('缺少受信Worker分配器');
        workspace = path.join(root, 'w' + (prepared.length + 1));
        const branch = branchPrefix + '/slot-' + (prepared.length + 1);
        await git.gitStrict(c.workspace, ['worktree', 'add', '-b', branch, workspace, baseHead]);
        await git.excludeAppFolders(workspace); copyMeasured(input, workspace, Object.keys(baseline.files), baseline.files);
        await refreshCanonicalIndex(workspace);
        if (!(await git.isClean(workspace))) throw new Error('建立worktree后实际文件与共同Git基线不符');
        lane = { kind: 'git_worktree', planId: id, workspace, branch, baseHead, baseline, policy: policy(workspace) };
        plan.lanes.push(lane); save(c); // preserve a created worktree even if native startup fails
        const slot = await c.createWorker({ workspace, reason }); workerId = slot.workerId; lane.workerId = workerId;
      } else {
        const slot = c.workerRegistry.snapshot().slots.find(s => s.workerId === workerId);
        if (!slot || slot.lifecycle !== 'idle' || slot.currentAssignment) throw new Error('Worker不可用：' + workerId);
        workspace = slot.workspace;
        if (workerId !== 'worker-1') throw new Error('旧额外lane不会暗中搬迁/覆盖；请收束后申请新席位');
        let branch = originalBranch;
        if (spec.workspaceMode === 'primary_write') { branch = branchPrefix + '/worker-1'; await git.gitStrict(workspace, ['switch', '-c', branch, baseHead]); plan.primaryBranch = branch; }
        lane = { kind: 'primary_lane', planId: id, workspace, workerId, branch, baseHead, baseline, policy: policy(workspace) }; plan.lanes.push(lane);
      }
      if ((await tree.manifest(c, workspace, baseline.declaredArtifacts)).fingerprint !== baseline.fingerprint) throw new Error('lane与共同基线的实际字节不一致，未派发');
      prepared.push({ ...spec, workerId, workspace, lane }); save(c);
    }
    if (new Set(prepared.map(s => s.workerId)).size !== prepared.length) throw new Error('同一Worker不能在批次重复');
    if ((await tree.manifest(c, c.workspace, baseline.declaredArtifacts)).fingerprint !== baseline.fingerprint) throw new Error('准备lane期间原目录变化，未派发');
    } catch (error) { await abandonPlan(c, plan, error); throw error; }
    plan.status = 'ready'; plan.evidence = record(c, 'workspace_lanes_prepared', { planId: id, baseHead, commonDir: git.commonDir(c.workspace), originalBranch, lanes: plan.lanes }); save(c); return prepared;
  });
}
// Nothing was dispatched: W1 goes back to the delivery branch it was on (same commit, so no file changes), seats this plan
// opened are closed, and the created worktrees stay recorded on the plan.
async function abandonPlan(c, plan, error) {
  try {
    if (plan.primaryBranch !== plan.originalBranch && (await git.snapshot(c.workspace)).head === plan.baseHead && await git.isClean(c.workspace)) {
      if (plan.originalBranch) await git.gitStrict(c.workspace, ['switch', plan.originalBranch]);
      else await git.gitStrict(c.workspace, ['switch', '--detach', plan.baseHead]);
      plan.primaryBranch = plan.originalBranch;
    }
  } catch (restore) { plan.restoreFailure = restore.message; }
  for (const lane of plan.lanes) if (lane.workerId && lane.workerId !== 'worker-1') try { await c.workerRegistry.retire(lane.workerId); } catch { /* retried when the run ends */ }
  plan.status = 'abandoned'; plan.failure = error.message; save(c);
}
async function finalizeLane(c, assignment, attempt) {
  const lane = assignment.lane; if (!lane || assignment.workspaceMode === 'read_only') return {};
  if (!lane.baseHead) throw new Error('写lane缺少共同Git基线');
  return git.withRepoLock(assignment.workspace, async () => {
    const workspace = assignment.workspace, before = lane.baseHead, after = (await git.snapshot(workspace)).head;
    if (!(await git.isAncestor(workspace, before, after)) || await currentBranch(workspace) !== lane.branch) throw Object.assign(new Error('Worker改写了lane历史/分支，未接受'), { boundary: true });
    await c.enforceScope(c.st.round, before, { workspace });
    assignment.pendingCommit = { parent: before, kind: 'lane' }; save(c);
    const commit = await git.commitRound(workspace, c.st.round, assignment.title || assignment.objective, before, { runId: c.runId }); assignment.pendingCommit = null;
    const changed = await git.touchedPaths(workspace, before, commit.head);
    if (changed.some(name => !validArtifactPath(name))) throw Object.assign(new Error('lane包含不可公开或越界的变更，未接受'), { boundary: true });
    const final = await tree.manifest(c, workspace, lane.baseline.declaredArtifacts);
    const extra = diffPaths(lane.baseline, final).filter(name => !changed.includes(name));
    const supplementary = [];
    for (const name of extra) if (!(await tracked(workspace, name))) supplementary.push(name);
    const undeclared = supplementary.filter(name => !assignment.expectedArtifacts.includes(name));
    if (undeclared.length) throw Object.assign(new Error('存在未声明且未纳入Git的lane产物：' + undeclared.join(', ')), { boundary: true });
    // a declared file Git ignores is not seen by the scope check of the round (it lists Git's changes): one outside the person's
    // folders is never a candidate, so it is never integrated
    const outside = supplementary.filter(name => !inScope(c.scope, name));
    if (outside.length) throw Object.assign(new Error('lane产物在所选修改范围之外，未接受：' + outside.join(', ')), { boundary: true });
    const patch = await git.diffText(workspace, before, commit.head), patchEvidence = c.archiveEvidence(patch, { role: 'app', sourceEvent: 'lane_diff', kind: 'lane_diff', logicalId: `${c.runId}:${assignment.assignmentId}:${attempt.attemptId}:diff` }); c.assertPersistence();
    const files = Object.fromEntries([...new Set([...changed, ...supplementary])].map(name => [name, contentHash(workspace, name)]));
    const evidenceId = Object.keys(files).length ? c.facts.diff({ round: c.st.round, attemptId: attempt.attemptId, assignmentId: assignment.assignmentId, workerId: assignment.workerId, workspace, delivery: false, hashAlgorithm: 'sha256', baseHead: before, head: commit.head, files, evidence: patchEvidence }) : null;
    const candidateDirectory = path.join(c.st.lanePlans[lane.planId].root, 'candidate-' + attempt.attemptId); await tree.createAnalysisCopy(c, workspace, candidateDirectory, final);
    const value = { laneHead: commit.head, laneFingerprint: final.fingerprint, laneFiles: files, supplementary, diffEvidenceId: evidenceId, patchEvidence, laneBranch: lane.branch, candidateDirectory };
    Object.assign(assignment, value); save(c); record(c, 'lane_candidate', { assignmentId: assignment.assignmentId, attemptId: attempt.attemptId, workerId: assignment.workerId, ...value }); return value;
  });
}
function accepted(c, assignment, review) {
  const result = assignment.result; if (result?.status !== 'COMPLETED' || !assignment.diffEvidenceId) return false;
  return assignment.requirementIds.every(id => review.results.some(r => r.requirementId === id && r.status === 'met' && r.evidenceRefs.some(ref => {
    const fact = c.facts.get(ref); return fact?.attemptId === result.attempt_id && ['diff', 'artifact'].includes(fact.kind) && Object.keys(fact.files || {}).length > 0;
  })));
}
function candidateReviewRequirements(c, batchId) {
  if (!batchId) return [];
  return (c.st.model.assignments || []).filter(a => a.batchId === batchId && a.workspaceMode !== 'read_only' && c.st.lanePlans?.[a.lane?.planId]?.status === 'ready').map(a => ({
    assignmentId: a.assignmentId, requirementIds: a.requirementIds,
    evidenceRefs: a.result?.status === 'COMPLETED' && a.diffEvidenceId ? Object.values(c.facts.state.items).filter(f =>
      f.attemptId === a.result.attempt_id && ['diff','artifact'].includes(f.kind) && Object.keys(f.files || {}).length > 0).map(f => f.id) : [],
  }));
}
async function returnPrimary(c, plan, expected) {
  const head = (await git.snapshot(c.workspace)).head;
  const fingerprint = (await tree.manifest(c, c.workspace, plan.baseline.declaredArtifacts)).fingerprint;
  if (head !== expected.head || fingerprint !== expected.fingerprint || !(await git.isClean(c.workspace))) {
    throw new Error('原目录在合流期间出现外来变更，未覆盖');
  }
  if (plan.primaryBranch !== plan.originalBranch) {
    if (plan.originalBranch && (await git.gitStrict(c.workspace, ['rev-parse', 'refs/heads/' + plan.originalBranch])).trim() !== plan.baseHead) throw new Error('原交付分支已被外来修改，未切换或覆盖');
    if (plan.originalBranch) await git.gitStrict(c.workspace, ['switch', plan.originalBranch]);
    else await git.gitStrict(c.workspace, ['switch', '--detach', plan.baseHead]);
    // Git for Windows may re-checkout CRLF. Restore the measured input bytes, without changing their Git content.
    copyMeasured(plan.input, c.workspace, Object.keys(plan.baseline.files), plan.baseline.files);
    await refreshCanonicalIndex(c.workspace);
  }
  if ((await git.snapshot(c.workspace)).head !== plan.baseHead) throw new Error('原交付分支已移动，未覆盖');
  const w1 = plan.lanes.find(l => l.workerId === 'worker-1'), assignment = w1 && c.st.model.assignments.find(a => a.lane?.planId === plan.id && a.workerId === 'worker-1');
  if (assignment?.supplementary?.length) copyMeasured(plan.input, c.workspace, assignment.supplementary, plan.baseline.files);
}
async function integrate(c, plan, assignments) {
  return integrateLanes(c, plan, assignments, { save, record, copyMeasured, returnPrimary, refreshCanonicalIndex });
}
async function reviewLanes(c, d) {
  if (!d.review) return null;
  const batch = c.st.model.batches.find(b => b.batchId === d.review.batchId), as = batch?.assignmentIds.map(id => c.model.assignment(id)) || [];
  const planId = as.find(a => a.workspaceMode !== 'read_only' && a.lane?.planId)?.lane.planId, plan = c.st.lanePlans?.[planId]; if (!plan) return null;
  if (plan.status === 'awaiting_final_review') {
    const ev = c.facts.get(d.leadEvidence), paths = Object.keys(plan.integratedFiles);
    // Windows tools name a file `src\a.js` (escaped as `src\\a.js` in JSON); the plan names it `src/a.js`
    const seen = step => JSON.stringify(step).replace(/\\\\/g, '/').toLowerCase();
    const read = ev?.steps?.some(step => ['read', 'command'].includes(step.kind) && paths.some(name => seen(step).includes(name.replace(/\\/g, '/').toLowerCase())));
    if (!read) {
      if ((plan.finalReviewRepairs = (plan.finalReviewRepairs || 0) + 1) > 2) return { outcome: { status: 'unverified', text: '最终合流文件没有可观测的Lead实际读取审核' } };
      batch.status = 'collected'; save(c); return { feedback: `Read the actual final delivery files (${paths.join(', ')}) with native tools before reviewing batch ${batch.batchId} again. App integration/check receipts alone do not replace your final file review.` };
    }
    plan.status = 'reviewed'; save(c); return null;
  }
  if (['reviewed', 'conflict', 'rejected'].includes(plan.status)) return null;
  const writes = as.filter(a => a.workspaceMode !== 'read_only'), queue = writes.filter(a => accepted(c, a, d.review));
  plan.rejectedAssignmentIds = writes.filter(a => !queue.includes(a)).map(a => a.assignmentId); save(c);
  if (!queue.length) {
    const expected = {
      head: (await git.snapshot(c.workspace)).head,
      fingerprint: (await tree.manifest(c, c.workspace, plan.baseline.declaredArtifacts)).fingerprint,
    };
    await git.withRepoLock(c.workspace, () => returnPrimary(c, plan, expected)); c.st.checkpointHead = (await git.snapshot(c.workspace)).head; plan.status = 'rejected';
    record(c, 'lane_results_rejected', { planId, assignments: plan.rejectedAssignmentIds, retained: true }); save(c);
    return { feedback: 'No write result was accepted by a met review citing its own App diff/artifact fact. All candidate branches/data are retained. The original delivery baseline is restored without resetting history. Use a NEW batch to rework, or finish partial.' };
  }
  const result = await integrate(c, plan, queue);
  if (result.conflict) return { feedback: `Integration conflict. No result was published to the original delivery branch. Candidate met, integration conflict, unpublished. The next W1 rework executes at ${JSON.stringify(result.conflict.nextWorkerExecution.workspace)} from baseline ${result.conflict.nextWorkerExecution.baseHead}. The retained conflict workspace ${JSON.stringify(result.conflict.workspace)} is a read-only reference; Workers are not dispatched there. Retained conflict details: ${JSON.stringify(result.conflict)}. Read the concrete files/patches; any Worker conflict resolution must be a NEW batch/assignment. Never reset/rebase other branches.` };
  c.moveTo('CHECKING', 'check the actual final integration tree');
  const v = await c.verifyStep('after_integration', c.st.round);
  batch.status = 'collected'; batch.reviewRevision = (batch.reviewRevision || 0) + 1; save(c);
  return { feedback: `App integrated accepted results into the FINAL primary delivery tree. Your proposed next action was deferred because its basis changed. Batch ${batch.batchId} keeps the SAME immutable assignments; review revision ${batch.reviewRevision} requires a new final-tree review, not another Worker round. Read the actual final files ${Object.keys(plan.integratedFiles).join(', ')}. Cite final integration fact ${plan.diffEvidenceId} and final-tree check ${v.evidenceId}: ${v.ok ? 'PASS' : v.ok === false ? 'FAIL' : 'not configured'}. Rejected candidates remain retained: ${plan.rejectedAssignmentIds.join(', ') || 'none'}.\n${v.output}` };
}
function unresolvedLanes(c, tree) {
  const unresolved = [];
  for (const plan of Object.values(c.st.lanePlans || {})) {
    if (['resolved_by_rework', 'abandoned'].includes(plan.status) || (plan.status === 'reviewed' && !plan.rejectedAssignmentIds?.length)) continue;
    const original = c.st.model.assignments.filter(a => a.lane?.planId === plan.id), ids = [...new Set(original.flatMap(a => a.requirementIds))];
    const resolved = ['conflict', 'rejected', 'reviewed'].includes(plan.status) && ids.length && ids.every(id => {
      const review = c.st.reviewResults[id], batch = c.st.model.batches.find(b => b.batchId === review?.batchId);
      if (review?.status !== 'met' || !batch || original.some(a => a.batchId === batch.batchId)) return false;
      return review.evidenceRefs.some(ref => { const ev = c.facts.get(ref); return ev && ['diff', 'artifact'].includes(ev.kind) && ev.delivery !== false && require('./evidence-gate').bound(ev, tree) && c.st.model.attempts.some(a => a.attemptId === ev.attemptId && a.status === 'COMPLETED'); });
    });
    if (resolved) { plan.resolution = { kind: 'later_measured_rework', head: tree.head, requirements: ids }; plan.status = 'resolved_by_rework'; }
    else unresolved.push({ planId: plan.id, status: plan.status, rejectedAssignmentIds: plan.rejectedAssignmentIds || [], conflict: plan.conflict || null });
  }
  return unresolved;
}
module.exports = { prepareWriteLanes, abandonPlan, finalizeLane, reviewLanes, unresolvedLanes, policy, diffPaths, copyMeasured, accepted, candidateReviewRequirements };
