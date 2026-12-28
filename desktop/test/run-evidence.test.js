'use strict';
const sandbox = require('../scripts/test-sandbox');
sandbox.root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EvidenceArchive } = require('../src/evidence-archive');
const { readEvidenceSource } = require('../src/history');
const { publicEvidenceFacts, publicEvidenceSources } = require('../src/run-evidence');
function fixture() {
  const base = fs.mkdtempSync(path.join(sandbox.fixturePath('run-evidence'), 'case-'));
  const runId = 'evidence-run';
  const runDir = path.join(base, runId);
  const archive = new EvidenceArchive(runDir);
  const text = '已归档的公开工具输出\n'.repeat(3000);
  const ref = archive.archive(text, {
    sourceEvent: 'native_turn', role: 'lead', kind: 'public_events_stream', logicalId: 'lead-turn-1',
  });
  return { base, runId, runDir, archive, text, ref };
}
test('AT42: evidence pages are read-only, scoped to an indexed Run source and pinned to its content hash', () => {
  const f = fixture();
  const before = fs.readFileSync(path.join(f.runDir, 'evidence/index.json'));
  const page = readEvidenceSource(f.base, f.runId, f.ref.sourceId, 0, f.ref.sha256);
  assert.equal(page.status, 'ok');
  assert.equal(page.text, f.text.slice(0, 20000));
  assert.equal(page.nextOffset, 20000);
  assert.equal(page.source.sha256, f.ref.sha256);
  const next = readEvidenceSource(f.base, f.runId, f.ref.sourceId, 20000);
  assert.equal(next.text, f.text.slice(20000, 40000));
  assert.deepEqual(fs.readFileSync(path.join(f.runDir, 'evidence/index.json')), before);
  assert.throws(() => readEvidenceSource(f.base, f.runId, f.ref.sourceId, 0, '0'.repeat(64)), /已变化/);
  assert.deepEqual(publicEvidenceSources(f.runDir).map(s => s.sourceId), [f.ref.sourceId]);
});
test('AT42: arbitrary paths and Run aliases cannot escape the bounded public evidence store', () => {
  const f = fixture();
  assert.throws(() => readEvidenceSource(f.base, '../outside', f.ref.sourceId), /invalid evidence identity/);
  assert.throws(() => readEvidenceSource(f.base, f.runId, '../config.toml'), /invalid evidence identity/);
  assert.equal(readEvidenceSource(f.base, f.runId, '0'.repeat(64)).status, 'missing_source');
  assert.ok(readEvidenceSource(f.base, f.runId, f.ref.sourceId).text.length <= 20000);
  const alias = path.join(f.base, 'aliased-run');
  fs.symlinkSync(f.runDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readEvidenceSource(f.base, 'aliased-run', f.ref.sourceId), /must not be an alias/);
});
test('AT42: source tampering is detected and report facts expose only the public projection', () => {
  const f = fixture();
  const changed = Buffer.from(f.text);
  changed[0] ^= 1;
  fs.writeFileSync(path.join(f.runDir, f.ref.ref), changed);
  assert.equal(readEvidenceSource(f.base, f.runId, f.ref.sourceId).status, 'corrupt');
  const facts = publicEvidenceFacts({ one: { id: 'ev-1', kind: 'check', producer: 'app', internalPrivate: 'omit' } });
  assert.deepEqual(facts, [{ id: 'ev-1', kind: 'check', producer: 'app' }]);
});
