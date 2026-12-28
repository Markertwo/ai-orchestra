'use strict';
require('../scripts/test-sandbox').root();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EvidenceArchive } = require('../src/evidence-archive');

const root = require('../scripts/test-sandbox').fixturePath('evidence-archive');
function fresh(name) {
  const dir = path.join(root, `${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('round trips Chinese, emoji and long text; source index links role and marker; workspace cleanup leaves run evidence', () => {
  const dir = fresh('long');
  const run = path.join(dir, 'runs', 'r1');
  const archive = new EvidenceArchive(run);
  const text = `\u4e2d\u6587 🚀 ${'\u957f\u6587\u672c🙂'.repeat(6000)}`;
  const ref = archive.archive(text, { sourceEvent: 'message_sent', role: 'worker', marker: 'm-1', logicalId: 'run:turn:worker:m-1:request' });
  assert.ok(Buffer.byteLength(text, 'utf8') > 20000);
  assert.deepEqual(archive.read(ref.ref, ref), { status: 'ok', text, bytes: Buffer.byteLength(text, 'utf8'), sha256: ref.sha256 });
  const index = JSON.parse(fs.readFileSync(path.join(run, 'evidence', 'index.json'), 'utf8'));
  assert.equal(index.format, 'orchestra-evidence-v1');
  assert.equal(index.sources[0].role, 'worker');
  assert.equal(index.sources[0].marker, 'm-1');
  assert.equal(index.sources[0].sourceEvent, 'message_sent');
  fs.mkdirSync(path.join(dir, 'workspace', '.orchestra'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'workspace', '.orchestra', 'message.md'), 'ephemeral');
  fs.rmSync(path.join(dir, 'workspace', '.orchestra'), { recursive: true, force: true });
  assert.equal(archive.read(ref.ref).text, text);
});

test('legacy absence, missing blob, corruption, traversal, symlink escape and deduplication are explicit', (t) => {
  const dir = fresh('integrity');
  const archive = new EvidenceArchive(path.join(dir, 'run'));
  assert.equal(archive.read(null).status, 'legacy_missing');
  assert.throws(() => archive.read('../outside'), /invalid evidence reference/);
  const ref = archive.archive('original', { sourceEvent: 'x', role: 'lead', marker: 'm', logicalId: 'run:lead:m:request' });
  const file = path.join(dir, 'run', ref.ref.replaceAll('/', path.sep));
  assert.equal(archive.archive('original', { sourceEvent: 'x', role: 'lead', marker: 'm', logicalId: 'run:lead:m:request' }).sourceId, ref.sourceId);
  fs.unlinkSync(file);
  assert.equal(archive.read(ref.ref).status, 'missing');
  const corrupt = archive.archive('again', { sourceEvent: 'x', marker: 'c', logicalId: 'run:corrupt:c' });
  fs.writeFileSync(path.join(dir, 'run', corrupt.ref.replaceAll('/', path.sep)), 'tampered');
  assert.equal(archive.read(corrupt.ref).status, 'corrupt');
  const outside = path.join(dir, 'outside'); fs.writeFileSync(outside, 'secret');
  const shard = path.join(dir, 'run', 'evidence', 'sha256');
  fs.rmSync(shard, { recursive: true, force: true });
  try { fs.symlinkSync(dir, shard, 'junction'); }
  catch (e) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) { t.skip(`symlinks unavailable: ${e.code}`); return; } throw e; }
  const hash = 'a'.repeat(64);
  fs.copyFileSync(outside, path.join(shard, `${hash}.utf8`));
  assert.throws(() => archive.read(`evidence/sha256/${hash}.utf8`), /symbolic link/);

  const mappedRun = path.join(dir, 'mapped-run');
  const mappedArchive = new EvidenceArchive(mappedRun);
  const mappedRef = mappedArchive.archive('mapped root', { sourceEvent: 'test', logicalId: 'run:mapped-root' });
  const alias = path.join(dir, 'run-alias');
  fs.symlinkSync(mappedRun, alias, 'junction');
  assert.equal(new EvidenceArchive(alias).readSource(mappedRef.sourceId).text, 'mapped root', 'a canonicalized runsDir alias is accepted');

  const escapeRun = path.join(dir, 'escape-run');
  const escapedEvidence = path.join(dir, 'escaped-evidence');
  fs.mkdirSync(escapeRun); fs.mkdirSync(escapedEvidence);
  fs.symlinkSync(escapedEvidence, path.join(escapeRun, 'evidence'), 'junction');
  assert.throws(() => new EvidenceArchive(escapeRun).read('evidence/sha256/' + 'b'.repeat(64) + '.utf8'), /symbolic link/);
});

test('an existing content addressed blob is never overwritten on retry', () => {
  const dir = fresh('retry');
  const archive = new EvidenceArchive(path.join(dir, 'run'));
  const ref = archive.archive('immutable', { sourceEvent: 'message_sent', marker: 'same', logicalId: 'run:immutable' });
  assert.equal(archive.archive('immutable', { sourceEvent: 'message_sent', marker: 'same', logicalId: 'run:immutable' }).sourceId, ref.sourceId);
  const file = path.join(dir, 'run', ref.ref.replaceAll('/', path.sep));
  fs.writeFileSync(file, 'changed');
  assert.throws(() => archive.archive('immutable', { sourceEvent: 'message_sent', marker: 'same', logicalId: 'run:immutable' }), /existing evidence blob/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed');
});
