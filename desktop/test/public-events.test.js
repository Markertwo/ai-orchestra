'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EvidenceArchive } = require('../src/evidence-archive');
const { ContentRedactor, publicContent, redactText } = require('../src/public-content');
const { PublicEventJournal } = require('../src/public-events');
function fresh() {
  const root = require('../scripts/test-sandbox').fixturePath('public-events');
  return fs.mkdtempSync(path.join(root, 'run-'));
}

test('AT17: public tool events retain the first and last event, long input and UTF-8 beyond preview limits', () => {
  const dir = fresh(), a = new EvidenceArchive(dir), j = new PublicEventJournal(a, { logicalId: 'r:worker:1:public', role: 'worker', marker: 'm' });
  const command = 'PUBLIC_START ' + '中文🙂'.repeat(1500) + ' PUBLIC_END';
  for (let i = 0; i < 95; i++) j.append({ kind: 'tool_call', phase: 'started', itemId: 'tool-' + i, input: { command: i === 0 ? command : 'cmd ' + i } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'evidence/pending', j.sourceId + '.part'), 'utf8').split('\n')[0]).input.command, command, 'full source is already durable before any preview');
  const ref = j.end(), body = a.readSource(ref.sourceId);
  const events = body.text.trim().split('\n').map(x => JSON.parse(x));
  assert.equal(events.length, 95); assert.equal(events[0].input.command, command); assert.equal(events.at(-1).itemId, 'tool-94');
  assert.equal(new Set(events.map(x => x.eventId)).size, 95); assert.equal(body.status, 'ok');
  const moved = fresh(); fs.cpSync(dir, moved, { recursive: true });
  assert.equal(new EvidenceArchive(moved).readSource(ref.sourceId).text, body.text, 'stored source ID survives relocation');
});

test('AT17: output streams exceed the old 5 MiB preview cap with complete first/last bytes and valid multibyte text', () => {
  const dir = fresh(), a = new EvidenceArchive(dir), j = new PublicEventJournal(a, { logicalId: 'r:output', role: 'worker' });
  j.append({ kind: 'tool_call', phase: 'started', itemId: 'cmd', item: { command: 'generate data' } });
  const chunk = '中文🙂'.repeat(3000);
  for (let i = 0; i < 200; i++) j.append({ kind: 'output_delta', itemId: 'cmd', text: (i === 0 ? 'FIRST' : '') + chunk + (i === 199 ? 'LAST' : '') });
  j.append({ kind: 'tool_call', phase: 'completed', itemId: 'cmd', item: { exitCode: 0, aggregatedOutput: 'not used when streamed' } });
  const ref = j.end(); assert.ok(ref.bytes > 5 * 1024 * 1024);
  const events = a.read(ref.ref).text.trim().split('\n').map(x => JSON.parse(x));
  const text = events.filter(e => e.kind === 'output_delta').map(e => e.text).join('');
  assert.equal(text, 'FIRST' + chunk.repeat(200) + 'LAST'); assert.equal(text.includes('\uFFFD'), false);
});

test('AT54: credentials split across chunks are removed without collecting account/authentication input or reasoning', () => {
  const secret = 'sk-' + 'abcdefghij0123456789'.repeat(50);
  const r = new ContentRedactor(); let clean = '';
  const raw = 'before🙂 API_KEY="' + secret + '"\nBearer bearer_private_value_123456789\nafter中文';
  for (let i = 0; i < raw.length; i += 7) clean += r.write(raw.slice(i, i + 7)); clean += r.end();
  assert.match(clean, /before🙂/); assert.match(clean, /after中文/); assert.doesNotMatch(clean, /abcdefghij|bearer_private/);
  assert.deepEqual(publicContent({ token: 14, access_token: 'private', nested: { password: 'private' } }), { token: 14, access_token: '[REDACTED]', nested: { password: '[REDACTED]' } });
  const dir = fresh(), a = new EvidenceArchive(dir), j = new PublicEventJournal(a, { logicalId: 'r:auth', role: 'worker' });
  j.append({ kind: 'tool_call', itemId: 'auth', input: { file_path: 'C:/Users/person/.codex/auth.json' } });
  j.append({ kind: 'tool_result', itemId: 'auth', text: 'PRIVATE_AUTH_FILE_BODY' });
  const ref = j.end(); assert.doesNotMatch(a.read(ref.ref).text, /PRIVATE_AUTH_FILE_BODY/);
  assert.equal(redactText('ordinary analysis and token counts 123'), 'ordinary analysis and token counts 123');
  assert.doesNotMatch(redactText('apiKey="PRIVATE_CAMEL" bearer PRIVATE_BEARER https://example.test/?token=PRIVATE_QUERY&x=1'), /PRIVATE_CAMEL|PRIVATE_BEARER|PRIVATE_QUERY/);
});

test('AT18: failed stream writes cannot publish a complete source and retain an explicit incomplete record', () => {
  const dir = fresh(), a = new EvidenceArchive(dir), s = a.beginStream({ logicalId: 'r:failure' });
  s.write('durable before failure\n');
  const original = fs.writeSync;
  fs.writeSync = () => { throw Object.assign(new Error('disk full fixture'), { code: 'ENOSPC' }); };
  try { assert.throws(() => s.write('not saved'), /disk full/); } finally { fs.writeSync = original; }
  assert.throws(() => s.end(), /incomplete/);
  const pending = fs.readFileSync(path.join(dir, 'evidence/pending', s.sourceId + '.part'), 'utf8');
  assert.equal(pending, 'durable before failure\n');
  assert.equal(fs.existsSync(path.join(dir, 'evidence/index.json')), false);
});

test('stable source pages are bounded, preserve Unicode, and reject traversal identities', () => {
  const { readEvidenceSource } = require('../src/history');
  const root = fresh(), dir = path.join(root, 'r1'), a = new EvidenceArchive(dir);
  const text = 'FIRST' + '中文🙂'.repeat(8000) + 'LAST';
  const ref = a.archive(text, { logicalId: 'r1:public' });
  let offset = 0, got = '';
  do { const page = readEvidenceSource(root, 'r1', ref.sourceId, offset); assert.ok(page.text.length <= 20000); got += page.text; offset = page.nextOffset; } while (offset !== null);
  assert.equal(got, text); assert.equal(got.includes('\uFFFD'), false);
  assert.throws(() => readEvidenceSource(root, '../escape', ref.sourceId), /invalid evidence identity/);
  assert.throws(() => readEvidenceSource(root, 'r1', '../escape'), /invalid evidence identity/);
});

test('AT17/18: an interrupted first journal remains explicitly incomplete across restart without an index', () => {
  const dir = fresh(), a = new EvidenceArchive(dir), j = new PublicEventJournal(a, { logicalId: 'first:public' });
  j.append({ kind: 'message', text: 'durable before interruption' }); j.abort();
  assert.equal(fs.existsSync(path.join(dir, 'evidence/index.json')), false);
  const restarted = new EvidenceArchive(dir);
  assert.equal(restarted.readSource(j.sourceId).status, 'incomplete');
  assert.match(fs.readFileSync(path.join(dir, 'evidence/pending', j.sourceId + '.part'), 'utf8'), /durable before interruption/);
  assert.throws(() => restarted.beginStream({ logicalId: 'first:public' }), { code: 'EEXIST' }, 'never overwrite an unresolved stream');
});

test('AT54: private event kinds and structured credential material are excluded at the archive boundary', () => {
  const dir = fresh(), a = new EvidenceArchive(dir), j = new PublicEventJournal(a, { logicalId: 'boundary:public' });
  for (const kind of ['reasoning', 'thinking', 'analysis', 'authentication_input', 'login_input']) j.append({ kind, text: 'PRIVATE_BODY_' + kind });
  j.append({ kind: 'tool_result', itemId: 'config', credentials: { arbitraryField: 'PRIVATE_STRUCTURED_VALUE' }, text: 'ordinary public result' });
  const ref = j.end(), body = a.readSource(ref.sourceId).text;
  assert.doesNotMatch(body, /PRIVATE_BODY_|PRIVATE_STRUCTURED_VALUE/);
  assert.match(body, /ordinary public result/); assert.match(body, /REDACTED/);
});

test('AT54: absent native usage is null, while a measured zero remains zero', () => {
  const { reportUsage } = require('../src/report');
  const raw = { tokens: { lead: 0, worker: 0 }, cost: { lead: 0, worker: 0 }, detail: { lead: {}, worker: {} }, measured: { lead: true, worker: false } };
  const published = reportUsage(raw);
  assert.equal(published.tokens.lead, 0); assert.equal(published.cost.lead, 0);
  assert.equal(published.tokens.worker, null); assert.equal(published.cost.worker, null); assert.equal(published.detail.worker, null);
  assert.equal(raw.tokens.worker, 0, 'internal arithmetic is not mutated by report projection');
});
