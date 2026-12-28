'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const git = require('../src/gitops'), { FolderHistory } = require('../src/folder-history');
const { captureTree } = require('../src/delivery-evidence');
const { RunModel, createModel } = require('../src/run-model');
const { EvidenceIndex, createIndex, bound } = require('../src/evidence-gate');
const { EvidenceArchive } = require('../src/evidence-archive');
const { prepareWriteLanes, finalizeLane, reviewLanes, unresolvedLanes } = require('../src/workspace-coordinator');
function fixture(t) {
  const parent = require('../scripts/test-sandbox').root(); fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 't15-lanes-'));
  t.after(() => { const rel = path.relative(parent, root); assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel)); fs.rmSync(root, { recursive: true, force: true }); }); return root;
}
test('AT30: a plain folder uses durable content snapshots without creating Git or touching its parent', async t => {
  const root = fixture(t), project = path.join(root, '普通项目'); fs.mkdirSync(project);
  await git.ensureRepo(root); const parentHead = (await git.snapshot(root)).head, parentStatus = (await git.gitStrict(root, ['status', '--porcelain', '-z']));
  fs.writeFileSync(path.join(project, '说明.txt'), 'original\n');
  const info = await git.ensureWorkspace(project); assert.equal(info.kind, 'filesystem_snapshot'); assert.equal(fs.existsSync(path.join(project, '.git')), false);
  const before = await git.snapshot(project); fs.writeFileSync(path.join(project, '说明.txt'), 'revised\n'); fs.writeFileSync(path.join(project, 'output.txt'), 'result');
  assert.deepEqual(git.changedBetween(before, await git.snapshot(project)), ['output.txt', '说明.txt']);
  const committed = await git.commitRound(project, 1, 'actual content', before.head, { runId: 'plain-project' });
  assert.match(committed.head, /^folder:[a-f0-9]{64}$/); assert.equal(committed.kind, 'filesystem_snapshot'); assert.equal(await git.isClean(project), true);
  assert.deepEqual((await git.changedFiles(project, before.head, committed.head)).map(f => f.path), ['output.txt', '说明.txt']);
  assert.match(await git.diffText(project, before.head, committed.head), /original[\s\S]*revised/);
  assert.equal((await git.commitDetails(project, before.head, committed.head))[0].body, git.runTrailer('plain-project'));
  assert.equal(await git.isAncestor(project, before.head, committed.head), true); assert.equal(await git.isAncestor(project, committed.head, before.head), false);
  assert.equal((await git.git(root, ['rev-parse', 'HEAD'])).out.trim(), parentHead); assert.equal(parentStatus, '');
  assert.equal((await git.git(project, ['add', '-A'])).code, 1, 'raw Git must refuse parent discovery');
  const reopened = new FolderHistory(project); assert.equal(reopened.head(), committed.head); assert.equal(reopened.content(before.head, '说明.txt').toString(), 'original\n');
  const a = await captureTree(project); fs.writeFileSync(path.join(project, 'output.txt'), 'changed later'); const b = await captureTree(project); assert.notEqual(a.fingerprint, b.fingerprint);
});
test('AT30: original folder data and deletions survive measured restoration; a junction is refused', async t => {
  const root = fixture(t), project = path.join(root, 'project'); fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'original.txt'), 'keep bytes');
  await git.ensureWorkspace(project); const initial = await git.snapshot(project);
  fs.unlinkSync(path.join(project, 'original.txt')); fs.writeFileSync(path.join(project, 'new.txt'), 'new bytes');
  await git.commitRound(project, 1, 'replace', initial.head); const h = new FolderHistory(project);
  h.restorePaths(initial.head, ['original.txt', 'new.txt']); assert.equal(fs.readFileSync(path.join(project, 'original.txt'), 'utf8'), 'keep bytes'); assert.equal(fs.existsSync(path.join(project, 'new.txt')), false);
  assert.equal(h.read(h.head()).subject, 'round 1: replace', 'restoration must not rewrite previous snapshots');
  const external = path.join(root, 'external'); fs.mkdirSync(external); fs.symlinkSync(external, path.join(project, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(git.snapshot(project), /symlink|junction/); assert.equal(fs.readdirSync(external).length, 0);
});
test('AT31: real Git worktrees share one canonical transaction lock; failures release it', async t => {
  const root = fixture(t), primary = path.join(root, '项目'), lane = path.join(root, '独立工作树'); fs.mkdirSync(primary); fs.writeFileSync(path.join(primary, 'a.txt'), 'a'); await git.ensureRepo(primary);
  await git.gitStrict(primary, ['worktree', 'add', '-b', 'lane', lane, 'HEAD']); assert.equal(git.commonDir(primary), git.commonDir(lane));
  if (process.platform === 'win32') assert.equal(git.commonDir(primary.toUpperCase()), git.commonDir(lane));
  const order = []; let release; const held = new Promise(resolve => { release = resolve; });
  const first = git.withRepoLock(primary, async () => { order.push('first-start'); await held; await git.gitStrict(primary, ['rev-parse', 'HEAD']); order.push('first-end'); });
  const second = git.withRepoLock(lane, async () => { order.push('second'); throw new Error('intentional metadata failure'); });
  await new Promise(resolve => setTimeout(resolve, 25)); assert.deepEqual(order, ['first-start']); release(); await first; await assert.rejects(second, /intentional metadata failure/);
  await git.withRepoLock(lane, async () => order.push('third')); assert.deepEqual(order, ['first-start', 'first-end', 'second', 'third']);
  await git.gitStrict(primary, ['worktree', 'remove', lane]);
});
async function coordinator(t, files = { 'a.txt': 'original a\n', 'b.txt': 'original b\n' }, artifacts = [[], []], longRoot = false) {
  const root = fixture(t), workspace = path.join(root, 'primary'); fs.mkdirSync(workspace);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
    fs.writeFileSync(path.join(workspace, name), text);
  }
  await git.ensureRepo(workspace); let next = 2; const slots = [{ workerId: 'worker-1', workspace, lifecycle: 'idle', currentAssignment: null }];
  const m = createModel(), archive = new EvidenceArchive(path.join(root, 'proofs'));
  const c = { runId: 'lane-test', workspace, workerLaneRoot: path.join(root, 'lanes'), runDir: path.join(root, 'proofs'), scope: [], st: { model: m, round: 1, reviewResults: {} }, model: new RunModel(m), facts: new EvidenceIndex(createIndex()), events: [], checks: [],
    workerRegistry: { enabled: true, snapshot: () => ({ slots }) },
    createWorker: async ({ workspace }) => { const slot = { workerId: 'worker-' + next++, workspace, lifecycle: 'idle' }; slots.push(slot); return slot; },
    saveState() {}, assertPersistence() {}, emitEvent(type, value) { this.events.push({ type, ...value }); },
    archiveEvidence: (text, meta) => archive.archive(text, meta), enforceScope: async () => [], moveTo() {},
    async verifyStep(phase) { this.checks.push(phase); const tree = await captureTree(workspace); return { ok: true, output: 'actual final tree inspected by test', evidenceId: this.facts.check({ head: tree.head, snapshotFingerprint: tree.fingerprint, status: 'pass' }) }; },
  };
  c.model.start(); c.model.ensure('LEAD_DECIDING');
  const specs = [{ workerId: 'worker-1', workspaceMode: 'primary_write', objective: 'first change', requirementIds: ['R-001'], expectedArtifacts: [] }, { workerId: 'new', workspaceMode: 'isolated_write', objective: 'independent change', requirementIds: ['R-002'], expectedArtifacts: [] }];
  specs.forEach((spec, index) => { spec.expectedArtifacts = artifacts[index]; });
  if (longRoot) c.workerLaneRoot = path.join(root, 'long-' + 'x'.repeat(Math.max(1, 172 - root.length)));
  const prepared = await prepareWriteLanes(c, specs, 'independent changes');
  const batch = c.model.sealBatch({ roundIndex: 1, baseSnapshot: (await git.snapshot(workspace)).head, assignments: prepared });
  return { c, batch, as: batch.assignmentIds.map(id => c.model.assignment(id)), root, workspace };
}
async function finishCandidates(c, as) {
  for (const a of as) {
    const attempt = c.model.planAttempt(a.assignmentId); c.model.setAttempt(attempt, 'STARTING');
    const facts = await finalizeLane(c, a, attempt); c.model.finish({ runId: c.runId, expectedRunId: c.runId, epoch: c.model.epoch, attemptId: attempt.attemptId }, 'COMPLETED');
    a.result = { status: 'COMPLETED', attempt_id: attempt.attemptId, ...facts };
  }
  c.model.settleBatch(as[0].batchId, 'collected');
}
function candidateReview(batch, as, rejected = []) {
  return { decisionId: 'accept-candidates', review: { batchId: batch.batchId, results: as.map(a => ({ requirementId: a.requirementIds[0], status: rejected.includes(a.assignmentId) ? 'not_met' : 'met', evidenceRefs: [a.diffEvidenceId], basis: 'measured candidate examined' })) } };
}

test('T15 explicit .tmp artifact is bound and copied exactly without copying unrelated scratch files', async t => {
  const declared = '.tmp/result.json';
  const { c, batch, as, workspace } = await coordinator(t, undefined, [[declared], []]);
  fs.mkdirSync(path.join(workspace, '.tmp'), { recursive: true });
  fs.writeFileSync(path.join(workspace, declared), '{"measured":true}');
  fs.writeFileSync(path.join(workspace, '.tmp/unrelated.txt'), 'private scratch');
  fs.writeFileSync(path.join(as[1].workspace, 'b.txt'), 'worker two');
  await finishCandidates(c, as);
  assert.ok(as[0].laneFiles[declared], 'declared scratch artifact needs its own measured hash');
  assert.equal(fs.readFileSync(path.join(as[0].candidateDirectory, declared), 'utf8'), '{"measured":true}');
  assert.equal(fs.existsSync(path.join(as[0].candidateDirectory, '.tmp/unrelated.txt')), false);
  await reviewLanes(c, candidateReview(batch, as));
  assert.equal(fs.readFileSync(path.join(workspace, declared), 'utf8'), '{"measured":true}');
  const plan = Object.values(c.st.lanePlans)[0];
  assert.equal(fs.existsSync(path.join(plan.integrationWorkspace, '.tmp/unrelated.txt')), false);
  assert.ok(c.facts.get(plan.diffEvidenceId).files[declared]);
});

test('T15 declared scratch baseline is copied exactly; a post-collection scratch edit blocks publication', async t => {
  const name = '.tmp/data.json';
  const f = await coordinator(t, { 'a.txt': 'original', [name]: 'original data' }, [[], [name]]);
  assert.equal(fs.readFileSync(path.join(f.as[1].workspace, name), 'utf8'), 'original data');
  fs.writeFileSync(path.join(f.as[0].workspace, 'a.txt'), 'first worker');
  fs.writeFileSync(path.join(f.as[1].workspace, name), 'measured data');
  await finishCandidates(f.c, f.as);
  fs.writeFileSync(path.join(f.as[1].workspace, name), 'human change after collection');
  await assert.rejects(reviewLanes(f.c, candidateReview(f.batch, f.as)), /待集成lane已变化/);
  assert.equal(fs.readFileSync(path.join(f.as[1].workspace, name), 'utf8'), 'human change after collection');
  assert.equal(fs.readFileSync(path.join(f.workspace, name), 'utf8'), 'original data');
  assert.equal(fs.readFileSync(path.join(f.as[1].candidateDirectory, name), 'utf8'), 'measured data');
});

test('T15 Windows Git uses compact worktree paths and canonical declared artifact separators', async t => {
  const f = await coordinator(t, undefined, [['.tmp\\result.json'], []], true);
  fs.mkdirSync(path.join(f.workspace, '.tmp'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, '.tmp/result.json'), 'exact result');
  fs.writeFileSync(path.join(f.as[1].workspace, 'b.txt'), 'second result');
  await finishCandidates(f.c, f.as);
  await reviewLanes(f.c, candidateReview(f.batch, f.as));
  assert.equal(fs.readFileSync(path.join(f.workspace, '.tmp/result.json'), 'utf8'), 'exact result');
  assert.equal(fs.readFileSync(path.join(f.workspace, 'b.txt'), 'utf8'), 'second result');
  assert.equal(f.c.events.some(event => event.type === 'lane_integration_published'), true);
  assert.deepEqual(f.as[0].expectedArtifacts, ['.tmp/result.json']);
});
// Evaluation 2026-10-29: a Lead on Windows read `...\src\slugify.js`; the plan names `src/slugify.js`, so the final review
// never counted and a correct multi-Worker run always ended "unverified".
test('final-tree review counts a read of a nested file written with Windows separators', async () => {
  const plan = { status: 'awaiting_final_review', integratedFiles: { 'src/slugify.js': 'h1', 'test/basic.test.js': 'h2' } };
  const batch = { batchId: 'b-001', assignmentIds: ['a-001'], status: 'reviewed' };
  const make = (steps) => ({ st: { model: { batches: [batch] }, lanePlans: { p: plan } }, model: { assignment: () => ({ workspaceMode: 'write', lane: { planId: 'p' } }) },
    facts: { get: () => ({ steps }) }, saveState() {}, assertPersistence() {} });
  const unrelated = await reviewLanes(make([{ kind: 'read', file: 'C:\\w\\README.md' }]), { review: { batchId: 'b-001' }, leadEvidence: 'ev' });
  assert.match(unrelated.feedback, /Read the actual final delivery files/);
  plan.status = 'awaiting_final_review';
  assert.equal(await reviewLanes(make([{ kind: 'read', file: 'C:\\Users\\u\\proj\\src\\slugify.js' }]), { review: { batchId: 'b-001' }, leadEvidence: 'ev' }), null);
  assert.equal(plan.status, 'reviewed');
});

test('AT27/AT28: accepted real worktrees integrate serially; final-tree review keeps the batch immutable', async t => {
  const { c, batch, as, workspace } = await coordinator(t), base = as[0].lane.baseHead;
  fs.writeFileSync(path.join(as[0].workspace, 'a.txt'), 'worker one\n'); fs.writeFileSync(path.join(as[1].workspace, 'b.txt'), 'worker two\n');
  assert.equal(fs.readFileSync(path.join(as[1].workspace, 'a.txt'), 'utf8'), 'original a\n'); assert.equal(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8'), 'original b\n');
  await finishCandidates(c, as); const ids = [...batch.assignmentIds], candidate = c.facts.get(as[0].diffEvidenceId);
  assert.equal(bound(candidate, { head: as[0].laneHead, blob: name => candidate.files[name] }), false, 'unintegrated facts must never pass the delivery gate');
  const outcome = await reviewLanes(c, candidateReview(batch, as)); assert.match(outcome.feedback, /FINAL primary delivery tree/);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'worker one\n'); assert.equal(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8'), 'worker two\n');
  assert.equal((await git.gitStrict(workspace, ['symbolic-ref', '--short', 'HEAD'])).trim(), 'main'); assert.equal(await git.isAncestor(workspace, base, c.st.checkpointHead), true);
  assert.deepEqual(batch.assignmentIds, ids); assert.equal(c.st.model.batches.length, 1); assert.equal(batch.status, 'collected'); assert.deepEqual(c.checks, ['after_integration']);
  c.model.settleBatch(batch.batchId, 'reviewed'); const plan = Object.values(c.st.lanePlans)[0], tree = await captureTree(workspace);
  const leadEvidence = c.facts.lead({ head: tree.head, snapshotFingerprint: tree.fingerprint, steps: [{ kind: 'read', file: path.join(workspace, 'a.txt') }] });
  assert.equal(await reviewLanes(c, { ...candidateReview(batch, as), leadEvidence }), null); assert.equal(plan.status, 'reviewed'); assert.deepEqual(unresolvedLanes(c, { head: tree.head, blob: name => require('../src/delivery-evidence').contentHash(workspace, name) }), []);
});
test('a prepared write batch that is never sent gives W1 back its branch and leaves the run resumable', async t => {
  const { dropUnsent } = require('../src/batch-dispatch'), { resumeProblem } = require('../src/conductor');
  const { c, batch, as, workspace } = await coordinator(t), branch = async () => (await git.gitStrict(workspace, ['symbolic-ref', '--short', 'HEAD'])).trim();
  assert.ok((await branch()).startsWith('orchestra/lane-test/'), 'W1 works on its lane branch once the batch is prepared');
  const retired = []; c.workerRegistry.retire = async id => { retired.push(id); return true; };
  c.st.pendingTask = { batchId: batch.batchId, multiple: true };
  await dropUnsent(c, 'the person sent the task back');
  const plan = Object.values(c.st.lanePlans)[0];
  assert.equal(await branch(), 'main'); assert.equal(plan.status, 'abandoned'); assert.equal(plan.restoreFailure, undefined);
  assert.ok(retired.includes(as[1].workerId)); assert.equal(fs.existsSync(as[1].workspace), true, 'the worktree stays for the manual cleanup');
  assert.equal(await resumeProblem(workspace, { status: 'running', checkpointHead: as[0].lane.baseHead, lanePlans: c.st.lanePlans }), null);
});
test('a run interrupted with a prepared write batch that never ran resumes: the batch is given back, W1 is on its branch again', async t => {
  const { resumeProblem } = require('../src/conductor'), { settleLanesOnResume, laneResumeNote } = require('../src/lane-resume');
  const { c, batch, as, workspace } = await coordinator(t), branch = async () => (await git.gitStrict(workspace, ['symbolic-ref', '--short', 'HEAD'])).trim();
  const st = () => ({ status: 'running', checkpointHead: as[0].lane.baseHead, lanePlans: c.st.lanePlans, model: c.st.model });
  assert.equal(await resumeProblem(workspace, st()), null, 'no attempt of the plan exists: nothing of it ran');
  const settled = await settleLanesOnResume(c), plan = Object.values(c.st.lanePlans)[0];
  assert.deepEqual(settled.unsent, [batch.batchId]); assert.equal(plan.status, 'abandoned'); assert.equal(await branch(), 'main');
  assert.match(laneResumeNote(settled), /never sent to any Worker/);
  // a Worker of the plan had started: what it did is unknown, so the run stays refused
  const g = await coordinator(t); g.c.model.planAttempt(g.as[0].assignmentId);
  assert.match(await resumeProblem(g.workspace, { status: 'running', checkpointHead: g.as[0].lane.baseHead, lanePlans: g.c.st.lanePlans, model: g.c.st.model }), /未对账/);
});
test('a run interrupted while integrated results awaited the final review resumes on the integrated tree only', async t => {
  const { resumeProblem } = require('../src/conductor'), { settleLanesOnResume, laneResumeNote } = require('../src/lane-resume');
  const { c, batch, as, workspace } = await coordinator(t);
  fs.writeFileSync(path.join(as[0].workspace, 'a.txt'), 'worker one\n'); fs.writeFileSync(path.join(as[1].workspace, 'b.txt'), 'worker two\n');
  await finishCandidates(c, as); await reviewLanes(c, candidateReview(batch, as));
  const plan = Object.values(c.st.lanePlans)[0], st = { status: 'running', checkpointHead: c.st.checkpointHead, lanePlans: c.st.lanePlans, model: c.st.model };
  assert.equal(plan.status, 'awaiting_final_review');
  assert.equal(await resumeProblem(workspace, st), null);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'changed by hand\n');
  assert.match(await resumeProblem(workspace, st), /等待最终审查/, 'a changed tree is not the integrated result');
  await git.gitStrict(workspace, ['checkout', '--', 'a.txt']);
  const settled = await settleLanesOnResume(c);
  assert.deepEqual(settled.finalReview.map(f => [f.batchIds, f.head]), [[[batch.batchId], plan.integrationHead]]);
  assert.match(laneResumeNote(settled), /review batch .* again/); assert.equal(plan.status, 'awaiting_final_review', 'the review itself is the Lead\'s');
});
test('AT27/AT28: an actual merge conflict stays isolated; rework is a new batch and all sources survive', async t => {
  const { c, batch, as, workspace } = await coordinator(t, { 'shared.txt': 'baseline\n' });
  fs.writeFileSync(path.join(as[0].workspace, 'shared.txt'), 'red\n'); fs.writeFileSync(path.join(as[1].workspace, 'shared.txt'), 'blue\n'); await finishCandidates(c, as);
  const outcome = await reviewLanes(c, candidateReview(batch, as)), plan = Object.values(c.st.lanePlans)[0];
  assert.match(outcome.feedback, /Integration conflict/); assert.deepEqual(plan.conflict.files, ['shared.txt']); assert.equal(plan.conflict.sources.length, 2);
  assert.equal(plan.conflict.nextWorkerExecution.workspace, workspace);
  assert.equal(plan.conflict.nextWorkerExecution.baseHead, (await git.snapshot(workspace)).head);
  assert.ok(outcome.feedback.includes(JSON.stringify(workspace)));
  assert.ok(outcome.feedback.includes(plan.conflict.nextWorkerExecution.baseHead));
  assert.match(outcome.feedback, /read-only reference/);
  assert.equal(fs.readFileSync(path.join(workspace, 'shared.txt'), 'utf8'), 'baseline\n'); assert.match(fs.readFileSync(path.join(plan.integrationWorkspace, 'shared.txt'), 'utf8'), /<<<<<<<[\s\S]*=======/);
  for (const a of as) { assert.equal((await git.git(workspace, ['cat-file', '-e', a.laneHead])).code, 0); assert.equal(fs.existsSync(path.join(a.candidateDirectory, 'shared.txt')), true); }
  c.model.settleBatch(batch.batchId, 'reviewed'); const next = c.model.sealBatch({ roundIndex: 2, assignments: [{ workerId: 'worker-1', objective: 'combine both', requirementIds: ['R-001', 'R-002'] }] });
  const attempt = c.model.planAttempt(next.assignmentIds[0]); c.model.setAttempt(attempt, 'STARTING'); fs.writeFileSync(path.join(workspace, 'shared.txt'), 'red\nblue\n');
  assert.equal(c.model.assignment(attempt.assignmentId).workerId, plan.conflict.nextWorkerExecution.workerId);
  assert.equal(plan.conflict.nextWorkerExecution.baseHead, plan.baseHead);
  const commit = await git.commitRound(workspace, 2, 'rework', plan.baseHead); c.model.finish({ runId: c.runId, expectedRunId: c.runId, epoch: c.model.epoch, attemptId: attempt.attemptId }, 'COMPLETED');
  const ev = c.facts.diff({ head: commit.head, attemptId: attempt.attemptId, files: { 'shared.txt': require('../src/delivery-evidence').contentHash(workspace, 'shared.txt') } });
  for (const id of ['R-001', 'R-002']) c.st.reviewResults[id] = { batchId: next.batchId, status: 'met', evidenceRefs: [ev] };
  assert.deepEqual(unresolvedLanes(c, { head: commit.head, blob: name => require('../src/delivery-evidence').contentHash(workspace, name) }), []); assert.equal(plan.status, 'resolved_by_rework'); assert.equal(batch.assignmentIds.length, 2);
});
test('AT27: rejected ignored artifacts retain original bytes and never enter the delivery tree', async t => {
  const { c, batch, as, workspace } = await coordinator(t, { '.gitignore': 'output.json\n', 'a.txt': 'original\n' });
  as[0].expectedArtifacts = ['output.json']; fs.writeFileSync(path.join(workspace, 'output.json'), '{"rejected":true}'); fs.writeFileSync(path.join(as[1].workspace, 'a.txt'), 'accepted\n');
  await finishCandidates(c, as); const outcome = await reviewLanes(c, candidateReview(batch, as, [as[0].assignmentId]));
  assert.match(outcome.feedback, /FINAL primary/); assert.equal(fs.existsSync(path.join(workspace, 'output.json')), false);
  assert.equal(fs.readFileSync(path.join(as[0].candidateDirectory, 'output.json'), 'utf8'), '{"rejected":true}'); assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'accepted\n');
  assert.equal(Object.values(c.st.lanePlans)[0].rejectedAssignmentIds.length, 1);
});
test('AT29: a candidate changed after collection is refused without overwriting primary or replaying work', async t => {
  const { c, batch, as, workspace } = await coordinator(t); fs.writeFileSync(path.join(as[0].workspace, 'a.txt'), 'candidate one'); fs.writeFileSync(path.join(as[1].workspace, 'b.txt'), 'candidate two'); await finishCandidates(c, as);
  fs.writeFileSync(path.join(as[1].workspace, 'b.txt'), 'unknown external edit');
  await assert.rejects(reviewLanes(c, candidateReview(batch, as)), /待集成lane已变化/);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'candidate one'); assert.equal(fs.readFileSync(path.join(as[1].workspace, 'b.txt'), 'utf8'), 'unknown external edit'); assert.equal(c.st.model.attempts.length, 2);
});
test('AT30: the full Conductor delivers and reports a plain folder using measured file history', { timeout: 30000 }, async () => {
  const { setup, v2delegate, v2finish, worker } = require('./helpers');
  const h = await setup({ git: false, script: { lead: [v2delegate('Create ok.txt'), v2finish('succeeded', { step: { actions: [{ tool: 'Read', path: 'ok.txt' }] } })], worker: [worker('created actual file', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] } });
  try {
    assert.equal((await h.conductor.run()).status, 'done'); assert.equal(fs.existsSync(path.join(h.ws, '.git')), false);
    const report = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'delivery_report.json'), 'utf8'));
    assert.equal(report.workspaceStorage.kind, 'filesystem_snapshot'); assert.match(report.changes.final, /^folder:/); assert.equal(report.gate.pass, true);
    assert.match(fs.readFileSync(path.join(h.conductor.runDir, 'delivery_report.md'), 'utf8'), /未初始化Git/);
    assert.equal(fs.readFileSync(path.join(h.ws, 'ok.txt'), 'utf8'), 'x'); assert.equal(h.of('executor_started').length, 1);
  } finally { h.cleanup(); }
});
test('AT27: nonconflicting edits to the same file preserve both contributors rather than the last full file', async t => {
  const original = Array.from({ length: 14 }, (_, i) => 'line-' + i), { c, batch, as, workspace } = await coordinator(t, { 'shared.txt': original.join('\n') + '\n' });
  const first = [...original], second = [...original]; first[0] = 'left contribution'; second[13] = 'right contribution';
  fs.writeFileSync(path.join(as[0].workspace, 'shared.txt'), first.join('\n') + '\n'); fs.writeFileSync(path.join(as[1].workspace, 'shared.txt'), second.join('\n') + '\n');
  await finishCandidates(c, as); const result = await reviewLanes(c, candidateReview(batch, as)); assert.match(result.feedback, /FINAL primary/);
  const expected = [...original]; expected[0] = 'left contribution'; expected[13] = 'right contribution';
  assert.deepEqual(fs.readFileSync(path.join(workspace, 'shared.txt'), 'utf8').split(/\r?\n/), [...expected, '']); assert.equal(Object.values(c.st.lanePlans)[0].integratedFiles['shared.txt'].length, 2);
});
test('AT30/AT31: long Unicode folder paths work without Git and corrupt snapshot bytes are refused', async t => {
  const root = fixture(t), project = path.join(root, ...Array.from({ length: 9 }, (_, i) => '长目录-' + i + '-abcdefghijklmnop'));
  fs.mkdirSync(project, { recursive: true }); assert.ok(project.length > 260); fs.writeFileSync(path.join(project, '输入.txt'), 'measured source'); await git.ensureWorkspace(project);
  const h = new FolderHistory(project), before = h.head(); fs.writeFileSync(h.file('snapshots/' + before.slice(7) + '.json'), '{}');
  assert.throws(() => h.head(), /校验失败/); assert.equal(fs.readFileSync(path.join(project, '输入.txt'), 'utf8'), 'measured source'); assert.equal(fs.existsSync(path.join(project, '.git')), false);
});
test('AT29/AT52: a raw fixture Git command cannot discover or stage its parent across the test ceiling', async t => {
  const root = fixture(t), project = path.join(root, 'plain'); fs.mkdirSync(project); await git.ensureRepo(root); const head = (await git.snapshot(root)).head;
  fs.writeFileSync(path.join(project, 'data.txt'), 'uncommitted child data');
  const { spawnSync } = require('node:child_process'), result = spawnSync('git', ['add', '-A'], { cwd: project, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: root } });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /not a git repository/); assert.equal((await git.snapshot(root)).head, head); assert.equal((await git.gitStrict(root, ['diff', '--cached', '--raw'])), '');
});
