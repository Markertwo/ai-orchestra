'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { EvidenceArchive } = require('../src/evidence-archive');
const { candidateReviewPaths, candidateReviewText } = require('../src/candidate-review-context');
const protocol = require('../src/protocol'), { controlText } = require('../src/control-text');
const before = require('./fixtures/r1-lead-prompts-v1.json');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'review-package-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'primary'), candidateDirectory = path.join(root, 'candidate');
  fs.mkdirSync(workspace); fs.mkdirSync(candidateDirectory); fs.writeFileSync(path.join(candidateDirectory, 'result.json'), '{"result":1}');
  const runDir = path.join(root, 'runs', 'review-run'), archive = new EvidenceArchive(runDir);
  const patchEvidence = archive.archive('diff --git a/result.json b/result.json\n+{"result":1}\n', { role: 'app', kind: 'lane_diff', logicalId: 'original-patch' });
  return { c: { workspace, runDir, runId: 'review-run', archiveEvidence: (body, metadata) => archive.archive(body, metadata) },
    a: { assignmentId: 'a-001', batchId: 'b-001', workspace, candidateDirectory, diffEvidenceId: 'ev-diff-1', expectedArtifacts: ['result.json'], patchEvidence } };
}
test('review package exposes existing short patch and exact candidate/primary paths, bound to original evidence hash', t => {
  const { c, a } = fixture(t), result = candidateReviewPaths(c, a, {}), patch = result.patch;
  assert.equal(fs.existsSync(patch.absolutePath), true); assert.ok(path.isAbsolute(patch.absolutePath));
  assert.match(patch.absolutePath.replaceAll('\\', '/'), /\/review\/b-001\/a-001\/patch\.diff$/);
  assert.equal(sha(fs.readFileSync(patch.absolutePath)), a.patchEvidence.sha256);
  const index = JSON.parse(fs.readFileSync(path.join(c.runDir, 'evidence/index.json')));
  const source = index.sources.find(s => s.sourceId === patch.sourceId);
  assert.equal(source.sha256, a.patchEvidence.sha256); assert.equal(source.logicalId, c.runId + ':' + patch.aliasRef);
  assert.deepEqual(source.relatedRefs, [{ sourceId: a.patchEvidence.sourceId, ref: a.patchEvidence.ref }]);
  assert.deepEqual(result.artifacts[0], { expectedArtifact: 'result.json', candidateAbsolutePath: path.join(a.candidateDirectory, 'result.json'), candidateExists: true, primaryAbsolutePath: path.join(c.workspace, 'result.json'), primaryExists: false });
  const text = candidateReviewText(result); assert.ok(text.includes(patch.absolutePath)); assert.ok(text.includes('ev-diff-1')); assert.match(text, /not present before integration/);
});
test('missing original patch is never advertised as verified', t => {
  const { c, a } = fixture(t); fs.unlinkSync(path.join(c.runDir, a.patchEvidence.ref));
  assert.throws(() => candidateReviewPaths(c, a, {}), /missing/);
});

test('M-F03 candidate context provides a short native path resolved from the real Lead cwd',()=>{
  // Keep this red fixture: an unconditional cleanup would erase the counterexample.
  const {c,a}=fixture({after(){}}),result=candidateReviewPaths(c,a,{}),p=result.patch;
  assert.equal(typeof p.leadRelativePath,'string');
  assert.equal(path.resolve(c.workspace,p.leadRelativePath),p.absolutePath);
  assert.equal(fs.readFileSync(path.resolve(c.workspace,p.leadRelativePath),'utf8'),fs.readFileSync(p.absolutePath,'utf8'));
  const text=candidateReviewText(result);
  assert.ok(text.includes(JSON.stringify(p.leadRelativePath)));
  assert.ok(text.includes(p.aliasRef));
  assert.equal(sha(fs.readFileSync(p.absolutePath)),a.patchEvidence.sha256);
});
test('a changed alias is refused and preserved for inspection', t => {
  const { c, a } = fixture(t), p = candidateReviewPaths(c, a, {}).patch.absolutePath;
  fs.writeFileSync(p, 'changed'); assert.throws(() => candidateReviewPaths(c, a, {}), /differs/); assert.equal(fs.readFileSync(p, 'utf8'), 'changed');
});
test('single Worker first and resume prompt bytes match the pre-change fixture', () => {
  for (const enabled of [undefined, false]) {
    assert.equal(Buffer.compare(Buffer.from(protocol.leadFirst({ ...before.args, multiWorkerEnabled: enabled })), Buffer.from(before.first)), 0);
    assert.equal(Buffer.compare(Buffer.from(protocol.leadResume({ ...before.resumeArgs, multiWorkerEnabled: enabled })), Buffer.from(before.resume)), 0);
  }
  assert.match(before.first, /`workerId` is always "worker-1"/);
});
test('M2 first/resume and live team context have no contradictory single Worker restriction or precedence patch', () => {
  const c = { runId: 'fixture', gateway: { phase: 'M2' }, gatewayContext: () => ({ availableWorkerIds: ['worker-1'], maxWorkers: 2, multiAssignmentWorkspaceModes: ['read_only', 'primary_write', 'isolated_write'], epoch: 1, round: 1, firstTurn: true, checkIds: [] }),
    facts: { state: { items: {} } }, ledger: { text: () => '' }, st: { messages: [], config: {} } };
  const team = controlText(c);
  for (const prompt of [protocol.leadFirst({ ...before.args, multiWorkerEnabled: true }), protocol.leadResume({ ...before.resumeArgs, multiWorkerEnabled: true }), team]) {
    assert.doesNotMatch(prompt, /workerId` is always "worker-1"|takes precedence|\[ONE assignment\]/);
  }
  assert.match(team, /"worker":\{"kind":"new"\}/);
});
