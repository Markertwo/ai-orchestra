'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { encodingObservation } = require('../src/native-output-encoding'), { CodexRpc } = require('../src/codex-rpc');
const { EvidenceArchive } = require('../src/evidence-archive'), { PublicEventJournal } = require('../src/public-events'), { EventEmitter } = require('node:events');
const { buildObservationReport } = require('../src/report');
test('T32 App adapter and archive preserve native Unicode exactly, including pre-existing replacement characters', t => {
  const dir = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'encoding-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = new EventEmitter(), adapter = new CodexRpc({}, { client }); adapter.activeId = 't'; adapter.turn = { id: 't' };
  const archive = new EvidenceArchive(dir), journal = new PublicEventJournal(archive, { role: 'lead', sourceEvent: 'test', logicalId: 'test' });
  const text = '正确中文\r\n\uFFFD already lost upstream'; let observation;
  adapter.on('public_event', event => { const id = journal.append(event); observation = encodingObservation(event, { role: 'lead', sourceId: journal.sourceId, publicEventId: id }); });
  adapter.onEvent('item/commandExecution/outputDelta', { turnId: 't', itemId: 'read', delta: text });
  const ref = journal.end(), saved = archive.readSource(ref.sourceId).text.trim().split('\n').map(JSON.parse).map(r => r.text).join('');
  assert.equal(saved, text); assert.equal(observation.code, 'native_output_encoding_loss'); assert.equal(observation.sourceId, ref.sourceId);
  const report = buildObservationReport({ runId: 'test', notices: [observation] });
  assert.equal(report.json.records[0].attribution.hypothesis, 'native tool text already lossy before App archival');
  assert.equal(report.json.extraModelCalls, 0); assert.ok(report.markdown.includes('U+FFFD'));
});
test('T32 valid non-ASCII native output produces no encoding warning or substitute text', () => {
  assert.equal(encodingObservation({ kind: 'output_delta', text: '正确中文 Δοκιμή café' }, { role: 'lead', sourceId: 's', publicEventId: 'e' }), null);
});
