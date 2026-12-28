'use strict';
// Serial integration and publication of accepted, measured lane candidates.
const path = require('node:path');
const git = require('./gitops');
const tree = require('./tree-worker');
const { contentHash } = require('./delivery-evidence');

async function stateOf(c, workspace, plan) {
  return {
    head: (await git.snapshot(workspace)).head,
    fingerprint: (await tree.manifest(c, workspace, plan.baseline.declaredArtifacts)).fingerprint,
  };
}

async function begin(c, plan, assignments, h) {
  plan.status = 'integrating';
  plan.acceptedAssignmentIds = assignments.map(a => a.assignmentId);
  plan.integrationWorkspace = path.join(plan.root, 'j');
  plan.integrationBranch = `orchestra/${c.runId}/${plan.id}/integration`;
  h.save(c);
  await git.gitStrict(c.workspace, ['worktree', 'add', '-b', plan.integrationBranch, plan.integrationWorkspace, plan.baseHead]);
  await git.excludeAppFolders(plan.integrationWorkspace);
  h.copyMeasured(plan.input, plan.integrationWorkspace, Object.keys(plan.baseline.files), plan.baseline.files);
  await h.refreshCanonicalIndex(plan.integrationWorkspace);
  if (!(await git.isClean(plan.integrationWorkspace))) throw new Error('集成工作树与共同 Git 基线不符，未合流');
}

async function conflict(c, plan, expected, a, applied, files, output, h) {
  plan.status = 'conflict';
  plan.conflict = {
    files, currentAssignmentId: a.assignmentId, sources: [...applied, a.assignmentId],
    output, workspace: plan.integrationWorkspace,
  };
  await h.returnPrimary(c, plan, expected);
  c.st.checkpointHead = (await git.snapshot(c.workspace)).head;
  plan.conflict.planId = plan.id;
  plan.conflict.nextWorkerExecution = { workerId: 'worker-1', workspace: c.workspace, baseHead: c.st.checkpointHead };
  plan.evidence = h.record(c, 'lane_integration_conflict', plan.conflict);
  h.save(c);
  return { conflict: plan.conflict };
}

async function mergeCandidate(c, plan, expected, a, applied, h) {
  const workspace = plan.integrationWorkspace;
  const merged = await git.git(workspace, ['merge', '--no-commit', '--no-ff', a.laneHead]);
  if (merged.code !== 0) {
    const raw = await git.gitStrict(workspace, ['diff', '--name-only', '--diff-filter=U', '-z']);
    return conflict(c, plan, expected, a, applied, raw.split('\0').filter(Boolean), merged.err + merged.out, h);
  }
  for (const name of a.supplementary || []) {
    const current = contentHash(workspace, name);
    const base = plan.baseline.files[name] ?? null;
    if (current !== base && current !== a.laneFiles[name]) {
      return conflict(c, plan, expected, a, applied, [name], 'Artifact conflict; both measured sources retained', h);
    }
    h.copyMeasured(a.workspace, workspace, [name], a.laneFiles);
  }
  const merging = (await git.git(workspace, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'])).code === 0;
  if (merging || !(await git.isClean(workspace))) {
    await git.commitAll(workspace, `orchestra: integrate ${a.assignmentId}\n\n${git.runTrailer(c.runId)}`);
  }
  return null;
}

async function preserveCandidateBytes(plan, assignments, sources, h) {
  for (const [name, ids] of Object.entries(sources)) {
    if (ids.length !== 1) continue;
    const a = assignments.find(a => a.assignmentId === ids[0]);
    const merged = await git.gitStrict(plan.integrationWorkspace, ['ls-tree', '-r', '-z', 'HEAD', '--', name]);
    const candidate = await git.gitStrict(a.workspace, ['ls-tree', '-r', '-z', a.laneHead, '--', name]);
    if (merged === candidate) h.copyMeasured(a.candidateDirectory, plan.integrationWorkspace, [name], a.laneFiles);
  }
}

async function publish(c, plan, expected, sources, h) {
  await h.refreshCanonicalIndex(plan.integrationWorkspace);
  plan.integrationHead = (await git.snapshot(plan.integrationWorkspace)).head;
  plan.integratedFiles = sources;
  plan.status = 'publishing';
  plan.publishExpected = expected;
  h.save(c);
  await h.returnPrimary(c, plan, expected);
  await git.gitStrict(c.workspace, ['merge', '--ff-only', plan.integrationHead]);
  if (!(await git.isClean(c.workspace))) throw new Error('快进后检测到额外未提交修改，未覆盖');
  const integrated = await tree.manifest(c, plan.integrationWorkspace, plan.baseline.declaredArtifacts);
  h.copyMeasured(plan.integrationWorkspace, c.workspace, Object.keys(integrated.files), integrated.files);
  await h.refreshCanonicalIndex(c.workspace);
  if ((await tree.manifest(c, c.workspace, plan.baseline.declaredArtifacts)).fingerprint !== integrated.fingerprint) {
    throw new Error('合流后原目录与集成树不一致，不能核验为完成');
  }
  c.st.checkpointHead = plan.integrationHead;
  plan.status = 'awaiting_final_review';
  const files = Object.fromEntries(Object.keys(sources).map(name => [name, contentHash(c.workspace, name)]));
  plan.diffEvidenceId = c.facts.diff({
    delivery: true, hashAlgorithm: 'sha256', head: plan.integrationHead, files, integrationPlanId: plan.id, sources,
  });
  plan.evidence = h.record(c, 'lane_integration_published', {
    planId: plan.id, head: plan.integrationHead, files, sources, evidenceId: plan.diffEvidenceId,
  });
  h.save(c);
  return { published: true };
}

async function integrateLanes(c, plan, assignments, helpers) {
  return git.withRepoLock(c.workspace, async () => {
    const expected = await stateOf(c, c.workspace, plan);
    for (const a of assignments) {
      const actual = await stateOf(c, a.workspace, plan);
      if (actual.head !== a.laneHead || actual.fingerprint !== a.laneFingerprint) {
        throw new Error('待集成lane已变化，未接受：' + a.workerId);
      }
    }
    await begin(c, plan, assignments, helpers);
    const applied = [];
    const sources = {};
    const ordered = [...assignments].sort((a, b) => Number(a.workerId.slice(7)) - Number(b.workerId.slice(7)));
    for (const a of ordered) {
      const failure = await mergeCandidate(c, plan, expected, a, applied, helpers);
      if (failure) return failure;
      applied.push(a.assignmentId);
      for (const name of Object.keys(a.laneFiles)) (sources[name] ||= []).push(a.assignmentId);
    }
    await preserveCandidateBytes(plan, assignments, sources, helpers);
    return publish(c, plan, expected, sources, helpers);
  });
}

module.exports = { integrateLanes };
