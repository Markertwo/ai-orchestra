'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const gitops = require('../src/gitops');
const { captureTree, artifactManifest, contentHash, validArtifactPath, progressSignature } = require('../src/delivery-evidence');
const { EvidenceIndex, bound } = require('../src/evidence-gate');

function fixture(t) {
  const base = require('../scripts/test-sandbox').fixturePath('delivery-evidence'); fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'fixture-')), ws = path.join(root, 'workspace'); fs.mkdirSync(ws);
  t.after(() => fs.rmSync(root, { recursive: true, force: true })); return { root, ws };
}

test('AT20: a live content fingerprint changes even if HEAD, size, status and mtime remain the same', async t => {
  const { ws } = fixture(t), file = path.join(ws, 'result.txt');
  fs.writeFileSync(file, 'aaaa'); await gitops.ensureRepo(ws);
  fs.writeFileSync(file, 'bbbb'); const time = new Date('2026-01-01T00:00:00Z'); fs.utimesSync(file, time, time);
  const before = await captureTree(ws), oldSnapshot = await gitops.snapshot(ws), idx = new EvidenceIndex();
  const check = idx.check({ head: before.head, snapshotFingerprint: before.fingerprint, status: 'pass', treeClean: false });
  assert.equal(bound(idx.get(check), { ...before }), true, 'an actually checked dirty tree is still measured');
  fs.writeFileSync(file, 'cccc'); fs.utimesSync(file, time, time);
  const after = await captureTree(ws), newSnapshot = await gitops.snapshot(ws);
  assert.equal(before.head, after.head); assert.deepEqual(oldSnapshot.sig, newSnapshot.sig);
  assert.notEqual(before.fingerprint, after.fingerprint);
  assert.equal(bound(idx.get(check), after), false, 'old check cannot verify different bytes');
});

test('AT22: declared ignored data is measured, missing files are explicit and stale artifacts cannot verify a result', async t => {
  const { ws } = fixture(t); await gitops.ensureRepo(ws);
  const names = ['.tmp/研究 结果.json'];
  const absent = artifactManifest(ws, names); assert.deepEqual(absent.missing, names);
  fs.mkdirSync(path.join(ws, '.tmp')); fs.writeFileSync(path.join(ws, names[0]), '{"seed":42,"negative":true}');
  const manifest = artifactManifest(ws, names), before = await captureTree(ws, names), idx = new EvidenceIndex();
  assert.deepEqual((await gitops.uncommitted(ws)), []);
  const ev = idx.artifact({ ...manifest });
  assert.equal(bound(idx.get(ev), { blob: p => contentHash(ws, p) }), true);
  fs.writeFileSync(path.join(ws, names[0]), '{"seed":43,"negative":true}');
  const after = await captureTree(ws, names); assert.notEqual(before.fingerprint, after.fingerprint);
  assert.equal(bound(idx.get(ev), { blob: p => contentHash(ws, p) }), false);
});

test('artifact evidence rejects traversal, credentials, metadata and junction escapes without reading target bytes', t => {
  const { root, ws } = fixture(t);
  for (const name of ['../outside', 'C:/outside', '.git/config', '.codex/auth.json', 'src/**', 'bad\0name']) assert.equal(validArtifactPath(name), false, name);
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'private.txt'), 'NOT_READ');
  fs.symlinkSync(outside, path.join(ws, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => contentHash(ws, 'alias/private.txt'), /alias escapes/);
});

test('AT22: progress uses the full App output and ignores timing noise; a worker narrative is never an evidence kind', () => {
  const prefix = 'same visible prefix '.repeat(100);
  assert.notEqual(progressSignature({ ok: true, full: prefix + 'counterexample=7' }), progressSignature({ ok: true, full: prefix + 'counterexample=17' }));
  assert.equal(progressSignature({ ok: false, full: 'failed in 100 ms' }), progressSignature({ ok: false, full: 'failed in 200 ms' }));
  assert.equal(bound({ kind: 'report', producer: 'worker', files: { 'x': 'hash' } }, { blob: () => 'hash' }), false);
});

test('a Lead read/search is an observed access; a claim in a reply does not create an access record', () => {
  const { toolProgress } = require('../src/watchers');
  assert.deepEqual(toolProgress('Read', { file_path: '报告.txt' }).step, { kind: 'read', file: '报告.txt' });
  assert.deepEqual(toolProgress('Grep', { pattern: 'counterexample', path: 'results' }).step, { kind: 'search', query: 'counterexample', file: 'results' });
  assert.equal(toolProgress('I read the report', {}), null);
});
