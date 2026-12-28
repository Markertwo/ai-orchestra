'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { EvidenceArchive } = require('../src/evidence-archive');
const { PublicEventJournal } = require('../src/public-events');
const { completedCalls, containsWhole, wholeReadSource } = require('../src/native-read-proof');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function output(streamed, aggregated) {
  const dir = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 't42-'));
  const a = new EvidenceArchive(dir), notices = [], j = new PublicEventJournal(a, { logicalId: 'test' }, { onMismatch: e => notices.push(e) });
  j.append({ kind: 'tool_call', phase: 'started', itemId: 'exec', item: { type: 'commandExecution', command: 'read files' } });
  j.append({ kind: 'output_delta', itemId: 'exec', text: streamed });
  j.append({ kind: 'tool_call', phase: 'completed', itemId: 'exec', item: { type: 'commandExecution', exitCode: 0, aggregatedOutput: aggregated } });
  const ref = j.end(), rows = a.readSource(ref.sourceId).text.trim().split('\n').map(JSON.parse);
  return { rows, notices, call: completedCalls(rows)[0] };
}
test('T42 a missing streamed prefix retains complete aggregated output and proves its source', () => {
  const f = output('BLUE\n', 'RED\nBLUE\n');
  assert.equal(f.rows.find(e => e.phase === 'completed').item.aggregatedOutput, 'RED\nBLUE\n');
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].itemId, 'exec');
  assert.equal(f.rows.filter(e => e.kind === 'native_output_mismatch').length, 1);
  assert.equal(containsWhole(f.call, 'RED\nBLUE\n'), true);
  assert.equal(wholeReadSource(f.call, 'RED\nBLUE\n'), 'aggregated');
});
test('T42 equal output normalizes only newlines and retains a hash/byte receipt', () => {
  const f = output('中文\r\n', '中文\n'), end = f.rows.find(e => e.phase === 'completed');
  assert.equal(end.item.aggregatedOutput, '[stored in preceding output_delta records]');
  assert.equal(end.outputComparison.equal, true); assert.equal(end.outputComparison.streamed.sha256, sha('中文\n'));
  assert.equal(end.outputComparison.aggregated.bytes, Buffer.byteLength('中文\n'));
  assert.equal(f.notices.length, 0); assert.equal(wholeReadSource(f.call, '中文\n'), 'streamed');
  const space = output('x ', 'x'); assert.equal(space.notices.length, 1, 'spaces must not be normalized');
});
test('T42 both archived output variants are redacted before comparison and storage', () => {
  const f = output('tail\n', 'API_KEY="fixture-secret-value"\ntail\n');
  assert.doesNotMatch(JSON.stringify(f.rows), /fixture-secret-value/); assert.match(JSON.stringify(f.rows), /REDACTED/);
});
test('T42 either whole output is sufficient, but exit failures and cross-item fragments are not', () => {
  const f = output('WHOLE', 'other'); assert.equal(containsWhole(f.call, 'WHOLE'), true); assert.equal(wholeReadSource(f.call, 'WHOLE'), 'streamed');
  assert.equal(containsWhole({ ...f.call, ok: false }, 'WHOLE'), false); assert.equal(containsWhole(f.call, 'WHOLEother'), false);
});
