'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { implementationChoices, checkedImplementation } = require('../src/observation-implementation');
const { inventory } = require('../src/self-dev-files');
function fixture(t) {
  const candidate = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'implementation-'));
  t.after(() => fs.rmSync(candidate, { recursive: true, force: true }));
  fs.writeFileSync(path.join(candidate, 'feature.js'), 'true;');
  fs.mkdirSync(path.join(candidate, 'node_modules'));
  fs.writeFileSync(path.join(candidate, 'node_modules/dependency.js'), 'true;');
  const source = { runId: 'original-run', manifestHash: 'manifest', eventHash: 'event' };
  const group = { fingerprint: 'fingerprint', basisHash: 'initial-basis', sources: [source] };
  const receipt = { authorizationId: 'auth', runId: 'native-run', candidateCommit: 'c'.repeat(40), candidate,
    sourceChanged: true, status: 'verified', sourceObservation: { ...group }, checkReceiptHash: 'check', rollbackReceiptHash: 'rollback',
    candidateHash: inventory(candidate).sha256, candidateFullHash: inventory(candidate, { dependencies: true }).sha256 };
  return { candidate, group, receipt, receipts: new Map([['auth', receipt]]) };
}
test('AT45/AT48: new supporting Runs require explicit current-source review; withdrawn original evidence cannot be re-bound', t => {
  const f = fixture(t);
  const expanded = { ...f.group, basisHash: 'expanded', sources: [...f.group.sources,
    { runId: 'later-run', manifestHash: 'later', eventHash: 'later-event' }] };
  assert.equal(checkedImplementation(f.receipts, { authorizationId: 'auth' }, expanded, 'implemented'), null);
  const proof = { authorizationId: 'auth', rebindBasisHash: expanded.basisHash };
  assert.equal(checkedImplementation(f.receipts, proof, expanded, 'verified').candidateCommit, f.receipt.candidateCommit);
  assert.equal(implementationChoices(f.receipts, expanded)[0].requiresSourceReview, true);
  const withdrawn = { ...expanded, sources: expanded.sources.slice(1) };
  assert.equal(checkedImplementation(f.receipts, proof, withdrawn, 'verified'), null);
  assert.deepEqual(implementationChoices(f.receipts, withdrawn), []);
});
test('AT48/AT51: forged IDs, unchanged source, unverified results and mutated dependencies cannot become verified', t => {
  const f = fixture(t);
  const input = { authorizationId: 'auth' };
  assert.equal(checkedImplementation(f.receipts, { authorizationId: 'forged' }, f.group, 'verified'), null);
  f.receipt.sourceChanged = false;
  assert.deepEqual(implementationChoices(f.receipts, f.group), []);
  f.receipt.sourceChanged = true;
  f.receipt.status = 'checks_passed';
  assert.equal(checkedImplementation(f.receipts, input, f.group, 'verified'), null);
  assert.ok(checkedImplementation(f.receipts, input, f.group, 'implemented'));
  f.receipt.status = 'verified';
  fs.appendFileSync(path.join(f.candidate, 'node_modules/dependency.js'), 'false;');
  assert.equal(checkedImplementation(f.receipts, input, f.group, 'verified'), null);
  fs.appendFileSync(path.join(f.candidate, 'feature.js'), 'false;');
  assert.deepEqual(implementationChoices(f.receipts, f.group), []);
});
