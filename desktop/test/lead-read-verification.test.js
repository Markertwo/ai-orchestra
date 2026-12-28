'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { Conductor } = require('../src/conductor'), git = require('../src/gitops');
const { buildReport } = require('../src/report');
const { completedCalls, containsWhole } = require('../src/native-read-proof');
const { obligations, verifiedSteps } = require('../src/lead-read-verification');
const protocol = require('../src/protocol'), beforePrompts = require('./fixtures/r1-lead-prompts-v1.json');

const codex = (output, exitCode = 0, file = 'final.txt', id = 'read-1') => [
  { kind: 'tool_call', phase: 'started', itemId: id, item: { id, type: 'commandExecution', command: `Get-Content '${file}'` } },
  ...[output.slice(0, 2), output.slice(2)].map(text => ({ kind: 'output_delta', itemId: id, text })),
  { kind: 'tool_call', phase: 'completed', itemId: id, item: { id, type: 'commandExecution', command: `Get-Content '${file}'`, exitCode, aggregatedOutput: '[stored in preceding output_delta records]' } },
];
const claude = (output, isError = false, file = 'final.txt', id = 'read-c') => [
  { kind: 'tool_call', phase: 'started', itemId: id, name: 'Read', input: { file_path: file } },
  { kind: 'tool_result', phase: 'completed', itemId: id, text: output, isError },
];
async function fixture(t, turns, { content = 'hi', expected = ['final.txt'], currentRef = true } = {}) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 't30-lead-'));
  const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace); fs.writeFileSync(path.join(workspace, 'final.txt'), content);
  await git.ensureWorkspace(workspace);
  const prompts = [], sessions = Object.fromEntries(['lead', 'worker'].map(role => {
    const session = new EventEmitter();
    Object.assign(session, { usage: {}, observed: {}, state: 'ready', submits: 0, async submit(body) {
      this.submits++; prompts.push({ role, body });
      if (role === 'worker') throw new Error('read repair must never dispatch Worker');
      for (const record of turns[Math.min(this.submits - 1, turns.length - 1)]) this.emit('public_event', record);
      return { text: 'candidate decision', seconds: 0 };
    } }); return [role, session];
  }));
  const c = new Conductor({ workspace, goal: 'read the delivered bytes', runsDir: path.join(root, 'runs'), sessions,
    roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } } });
  const events = []; c.on('event', e => events.push(e)); c.initUsage(); c.attachAudit();
  c.st.model.assignments.push({ assignmentId: 'a-001', batchId: 'b-001', workerId: 'worker-1', workspaceMode: 'primary_write', workspace, requirementIds: ['R-001'], expectedArtifacts: expected });
  c.st.model.batches.push({ batchId: 'b-001', assignmentIds: ['a-001'], status: 'collected' });
  c.ledger.applyLead([{ ref: 'r1', text: 'delivered content', kind: 'required', sourceMessageIds: ['m-001'] }], { decisionId: 'initial', round: 1 });
  const decision = { decision: 'done', conclusion: 'succeeded', decisionId: 'done-test', protocolVersion: 2,
    review: { batchId: 'b-001', results: [{ requirementId: 'R-001', status: 'met', evidenceRefs: currentRef ? ['ev-lead-current'] : ['ev-check-1'], basis: 'Direct Get-Content read returned hi' }] } };
  c.gateway.read = () => ({ ok: true, decision }); c.st.prompt = 'unchanged review context';
  t.after(() => c.detachAll()); // sandbox exit policy retains failed fixtures
  return { c, events, prompts, sessions, root, workspace, initialPrompt: c.st.prompt + c.controlText() };
}

test('T30 actual T29 shape: exit-1 ConstrainedLanguage read is rejected; one same-session repair succeeds', async t => {
  const failed = require('./fixtures/t29-lead-read-failure.json');
  const f = await fixture(t, [failed.records, codex('hi\r\n')]);
  const d = await f.c.leadStep(); assert.equal(d.decision, 'done');
  assert.equal(f.sessions.lead.submits, 2); assert.equal(f.sessions.worker.submits, 0);
  assert.match(f.prompts[1].body, /exec-d8c512a9-8ec9-4eba-a041-e63fff3b0ebc; exitCode 1; isError null/);
  assert.match(f.prompts[1].body, /UNTRUSTED native-tool-output/); assert.match(f.prompts[1].body, /MethodInvocationNotSupportedInConstrainedLanguage/);
  assert.ok(f.prompts[1].body.includes(JSON.stringify(path.join(f.workspace, 'final.txt'))));
  const verified = f.events.filter(e => e.type === 'lead_read_verification'); assert.deepEqual(verified.map(e => e.ok), [false, true]);
  assert.ok(verified[1].matches[0].sourceId); assert.ok(verified[1].matches[0].seq < verified[1].seq);
  assert.equal(f.c.gateway.stats.repairAttempts, 1); assert.equal(f.c.gateway.stats.firstTry, 0); assert.equal(f.c.gateway.stats.repaired, 1);
  assert.equal(f.c.facts.get(d.leadEvidence).verifiedNativeReads, true);
});
test('T30 second read failure cannot be accepted as met or done', async t => {
  const f = await fixture(t, [codex('PathNotFound', 1), codex('PathNotFound', 1)]);
  assert.equal(await f.c.leadStep(), null); assert.equal(f.sessions.lead.submits, 2); assert.equal(f.sessions.worker.submits, 0);
  assert.equal(f.c.leadReadOutcome.status, 'unverified'); assert.equal(f.c.st.gate.pass, false);
  assert.equal(f.c.st.reviewResults['R-001'], undefined); assert.equal(f.c.gateway.stats.failed, 1);
});
test('a successful read of a file that itself mentions ENOENT proves the read; the same words outside it still fail', async t => {
  const content = "if (e.code === 'ENOENT') return null; // FileNotFoundException elsewhere\n";
  const ok = await fixture(t, [codex(content), codex(content)], { content });
  assert.equal((await ok.c.leadStep()).decision, 'done'); assert.equal(ok.sessions.lead.submits, 1, 'no read repair was asked for');
  const bad = await fixture(t, [codex(content + 'Get-Content : Cannot find path'), codex(content + 'Get-Content : Cannot find path')], { content });
  assert.equal(await bad.c.leadStep(), null, 'error text outside the file still fails the call');
});
test('a file read in parts in one turn is proved read once the parts cover every line', async t => {
  const content = 'alpha\nbeta\n}\ngamma\n}\ndelta\n';
  const parts = [...claude('1\talpha\n2\tbeta\n3\t}', false, 'final.txt', 'read-a'), ...claude('4\tgamma\n5\t}\n6\tdelta', false, 'final.txt', 'read-b')];
  const f = await fixture(t, [parts, parts], { content });
  assert.equal((await f.c.leadStep()).decision, 'done'); assert.equal(f.sessions.lead.submits, 1, 'no read repair was asked for');
  const match = f.c.st.leadReadVerifications[0].matches[0];
  assert.equal(match.kind, 'segmented_read'); assert.deepEqual(match.itemIds, ['read-a', 'read-b']);
  // printed parts without line numbers (sed -n 1,3p / 4,6p) are placed where they occur
  const shell = [...codex('alpha\nbeta\n}\n', 0, 'final.txt', 'sed-1'), ...codex('gamma\n}\ndelta\n', 0, 'final.txt', 'sed-2')];
  const g = await fixture(t, [shell, shell], { content });
  assert.equal((await g.c.leadStep()).decision, 'done'); assert.equal(g.sessions.lead.submits, 1);
});
test('parts that leave a line out, or a part that fits several places, do not prove a read', async t => {
  const { segmentedRead } = require('../src/lead-read-verification');
  const call = (itemId, output, extra = {}) => ({ itemId, name: 'shell', ok: true, exitCode: 0, output, outputs: [{ source: 'streamed', output }], ...extra });
  const content = 'a\nb\nc\nd\n';
  assert.equal(segmentedRead([call('1', 'a\nb'), call('2', 'd')], content), null, 'line c was never shown');
  assert.equal(segmentedRead([call('1', 'a\nb'), call('2', 'c\nd')], content).length, 2);
  // "x\ny" occurs twice: shown once, it proves neither place
  assert.equal(segmentedRead([call('1', 'x\ny'), call('2', 'q')], 'x\ny\nq\nx\ny\n'), null);
  // the call's own error (outside the file's lines) keeps a natively successful call from counting; inside them it is the file's
  assert.equal(segmentedRead([call('1', 'a\nb\nENOENT: no such file', { ok: false }), call('2', 'c\nd')], content), null);
  assert.equal(segmentedRead([call('1', "a\nif (e.code === 'ENOENT')", { ok: false }), call('2', 'd')], "a\nif (e.code === 'ENOENT')\nd\n").length, 2);
  // a failed call never counts
  assert.equal(segmentedRead([call('1', 'a\nb', { ok: false, exitCode: 1 }), call('2', 'c\nd')], content), null);
});
test('T30 fragments cannot satisfy complete artifact reads', async t => {
  const f = await fixture(t, [claude('1\tfirst'), claude('1\tfirst')], { content: 'first\nsecond\n' });
  assert.equal(await f.c.leadStep(), null); assert.equal(f.c.st.leadReadVerifications[0].missing[0].sha256.length, 64);
  assert.match(f.prompts[1].body, /itemId read-c; exitCode null; isError false/);
  assert.match(f.prompts[1].body, /1\tfirst/);
});
// 20261026-031530-452000: the repair turn turned every verdict into not_met and asked for more work, yet the run ended unverified
test('a not_met or partial verdict citing ev-lead-current needs no read proof; met still does', async t => {
  const f = await fixture(t, [[]]);
  const review = status => ({ decision: 'delegate', review: { batchId: 'b-001', results: [{ requirementId: 'R-001', status, evidenceRefs: ['ev-lead-current'] }] } });
  assert.equal(obligations(f.c, review('not_met')).needed, false);
  assert.equal(obligations(f.c, review('partial')).needed, false);
  assert.equal(obligations(f.c, review('met')).needed, true);
});

// 20261025-211449-885000 / 20261026-031530-452000: a 352 KB and a 10.7 MB generated JSON, a 2.2 MB built page
const oversize = Array.from({ length: 6000 }, (_, i) => `{"id":${i},"title":"条目 ${i}","rect":[${i},${i * 2},120,48]}`).join('\n') + '\n';
test('a text artifact over the size limit is covered by the App hash once the Lead shows a real excerpt of it', async t => {
  assert.ok(Buffer.byteLength(oversize) > 256 * 1024);
  const f = await fixture(t, [codex(oversize.slice(0, 4000) + '\r\n')], { content: oversize });
  const d = await f.c.leadStep(); assert.equal(d.decision, 'done');
  assert.equal(f.sessions.lead.submits, 1);
  const proof = f.c.st.leadReadVerifications.at(-1);
  assert.equal(proof.ok, true); assert.equal(proof.matches[0].kind, 'oversize_app_hash'); assert.equal(proof.matches[0].sha256.length, 64);
});
test('a fragment too short to be an excerpt still asks for a read, and the repair says a part is enough', async t => {
  const f = await fixture(t, [codex(oversize.slice(0, 50)), codex(oversize.slice(100000, 103000))], { content: oversize });
  const d = await f.c.leadStep(); assert.equal(d.decision, 'done');
  assert.equal(f.sessions.lead.submits, 2);
  assert.match(f.prompts[1].body, /does not need a whole read: the App's hash covers its bytes/);
  assert.deepEqual(f.c.st.leadReadVerifications.map(v => v.ok), [false, true]);
});
// isolated run 20261026-035055-228000: a whole `cmd /c type` of 4.6 MB came back with a split character and dropped records
test('an oversize read damaged in places still counts by an intact run of the file\'s lines', async t => {
  const damaged = oversize.slice(0, 30) + '��\n' + oversize.slice(5000, 9000);
  const f = await fixture(t, [codex(damaged)], { content: oversize });
  const d = await f.c.leadStep(); assert.equal(d.decision, 'done'); assert.equal(f.sessions.lead.submits, 1);
  assert.equal(f.c.st.leadReadVerifications.at(-1).matches[0].kind, 'oversize_app_hash');
});
test('the oversize repair asks for raw bytes of a part, not a whole dump or a re-encoded summary', async t => {
  const f = await fixture(t, [codex(JSON.stringify({ count: 6000 })), codex(oversize.slice(0, 4000))], { content: oversize });
  assert.equal((await f.c.leadStep()).decision, 'done');
  assert.match(f.prompts[1].body, /Do not print it whole/); assert.match(f.prompts[1].body, /sys\.stdout\.buffer\.write/);
});
test('an excerpt of other bytes does not cover an oversize artifact', async t => {
  const f = await fixture(t, [codex('x'.repeat(500)), codex('y'.repeat(500))], { content: oversize });
  assert.equal(await f.c.leadStep(), null); assert.equal(f.c.leadReadOutcome.status, 'unverified');
});

test('T30 old-version bytes cannot satisfy a final current-hash read even without ev-lead-current', async t => {
  const f = await fixture(t, [codex('old-version'), codex('old-version')], { content: 'new-version', currentRef: false });
  assert.equal(await f.c.leadStep(), null); assert.equal(f.c.leadReadOutcome.status, 'unverified');
});

test('T30 final measurement catches a checker that changes bytes after the successful native read', async t => {
  const f = await fixture(t, [codex('hi'), codex('changed-final')]);
  const d = await f.c.leadStep();
  f.c.checkWorkspaceStable = async () => true;
  f.c.verifyStep = async () => { fs.writeFileSync(path.join(f.workspace, 'final.txt'), 'changed-final'); return { ok: true }; };
  const feedback = await f.c.checkDone(d);
  assert.match(feedback, /one same-session read repair/i);
  assert.equal(f.c.st.leadReadRepairAttempts, 1); assert.equal(f.c.gateway.stats.firstTry, 0);
  assert.equal(f.c.st.leadReadVerifications.at(-1).phase, 'final_measurement');
  assert.equal(f.c.st.leadReadVerifications.at(-1).ok, false);
  const repaired = await f.c.leadStep();
  assert.ok(repaired); assert.equal(f.sessions.lead.submits, 2); assert.equal(f.sessions.worker.submits, 0);
  assert.equal(f.c.gateway.stats.firstTry, 0); assert.equal(f.c.gateway.stats.repairAttempts, 1);
});
test('T30 Claude whole numbered content is accepted and produces no extra message', async t => {
  const f = await fixture(t, [claude('1\tfirst\n2\tsecond\n3\t')], { content: 'first\nsecond\n' });
  assert.ok(await f.c.leadStep()); assert.equal(f.sessions.lead.submits, 1); assert.equal(f.c.gateway.stats.firstTry, 1);
  assert.equal(f.c.gateway.stats.repairAttempts, 0); assert.equal(f.prompts[0].body, f.initialPrompt);
  assert.equal(protocol.leadFirst(beforePrompts.args), beforePrompts.first); assert.equal(protocol.leadResume(beforePrompts.resumeArgs), beforePrompts.resume);
});
test('T30 every declared expectedArtifact is required, not only one matching filename', async t => {
  const f = await fixture(t, [codex('hi'), codex('hi')], { expected: ['final.txt', 'second.txt'] });
  fs.writeFileSync(path.join(f.workspace, 'second.txt'), 'second artifact');
  assert.equal(await f.c.leadStep(), null); assert.ok(f.c.st.leadReadVerifications[0].missing.some(m => m.artifact === 'second.txt'));
});
test('T30 no declared artifact requires an actual successful nonempty read for ev-lead-current', async t => {
  const f = await fixture(t, [codex('', 0), codex('hi')], { expected: [] });
  assert.ok(await f.c.leadStep()); assert.equal(f.sessions.lead.submits, 2);
});
test('T30 failed Claude reads and interleaved Codex output cannot establish successful whole content', () => {
  assert.equal(containsWhole(completedCalls(claude('hi', true))[0], 'hi'), false);
  const rows = codex('firstsecond'); rows.splice(2, 0, { kind: 'output_delta', itemId: 'unrelated', text: 'WRONG' });
  assert.equal(containsWhole(completedCalls(rows)[0], 'firstsecond'), true);
  assert.equal(containsWhole(completedCalls(rows)[0], 'firstWRONGsecond'), false);
});
test('T30 candidate acceptance is not falsely treated as the deferred final-primary review', () => {
  const c = { workspace: 'primary', st: { lanePlans: { p: { status: 'ready' } }, model: { assignments: [{ batchId: 'b', lane: { planId: 'p' }, expectedArtifacts: ['not-integrated.json'], requirementIds: ['R'] }] } } };
  const x = obligations(c, { decision: 'done', conclusion: 'succeeded', review: { batchId: 'b', results: [] } });
  assert.equal(x.candidateAcceptance, true); assert.equal(x.final, false);
});
test('T30 both reports retain verification event links, item IDs and read repair counts', async t => {
  const f = await fixture(t, [codex('bad', 1), claude('1\thi')]); await f.c.leadStep();
  const r = buildReport({ runId: f.c.runId, goal: 'review', status: 'done', leadReadVerifications: f.c.st.leadReadVerifications, leadReadRepairAttempts: 1 });
  for (const report of [r.json, r.observation.json]) { assert.equal(report.leadReadRepairAttempts, 1); assert.equal(report.leadReadVerifications.length, 2); }
  for (const markdown of [r.markdown, r.observation.markdown]) { assert.match(markdown, /Lead native read verification/); assert.match(markdown, /read-c/); assert.match(markdown, /repairAttempts: 1/); }
});

test('T38 separate sealed batches each receive one read repair and can then finish', async t => {
  const f = await fixture(t, [codex('PathNotFound', 1), codex('hi'), codex('PathNotFound', 1), codex('hi'), codex('hi')]);
  const assignment = { ...f.c.st.model.assignments[0], assignmentId: 'a-002', batchId: 'b-002' };
  f.c.st.model.assignments.push(assignment);
  f.c.st.model.batches.push({ batchId: 'b-002', assignmentIds: ['a-002'], status: 'collected' });
  const review = id => ({ batchId: id, results: [{ requirementId: 'R-001', status: 'met', evidenceRefs: ['ev-lead-current'], basis: 'read actual contents' }] });
  f.c.gateway.read = () => ({ ok: true, decision: f.sessions.lead.submits <= 4 ? {
    decision: 'checks', decisionId: 'review-' + f.sessions.lead.submits, review: review(f.sessions.lead.submits <= 2 ? 'b-001' : 'b-002'),
  } : { decision: 'done', decisionId: 'final', conclusion: 'succeeded', review: review('b-002') } });
  assert.ok(await f.c.leadStep(), 'first batch repair succeeds');
  assert.ok(await f.c.leadStep(), 'second batch has its own repair budget');
  assert.equal((await f.c.leadStep()).decision, 'done');
  assert.equal(f.sessions.lead.submits, 5); assert.equal(f.sessions.worker.submits, 0);
  assert.equal(f.c.st.leadReadRepairAttempts, 2);
  assert.equal(f.c.st.leadReadRepairPoints['batch:b-001'].repairAttempts, 1);
  assert.equal(f.c.st.leadReadRepairPoints['batch:b-002'].repairAttempts, 1);
  assert.equal(f.c.gateway.stats.repairAttempts, 2);
});

test('T38 rejected unintegrated x.json cannot remain a final artifact after accepted rework', async t => {
  const f = await fixture(t, [codex('hi'), codex('hi')]);
  const original = f.c.st.model.assignments[0]; original.expectedArtifacts = ['x.json']; original.lane = { planId: 'p-001' };
  f.c.st.lanePlans = { 'p-001': { id: 'p-001', status: 'resolved_by_rework', rejectedAssignmentIds: ['a-001'], acceptedAssignmentIds: [], resolution: { kind: 'later_measured_rework', requirements: ['R-001'] } } };
  f.c.st.model.batches[0].status = 'reviewed';
  f.c.st.model.assignments.push({ assignmentId: 'a-002', batchId: 'b-002', workerId: 'worker-1', workspaceMode: 'primary_write', workspace: f.workspace, expectedArtifacts: ['final.txt'], requirementIds: ['R-001'], status: 'ended' });
  f.c.st.model.batches.push({ batchId: 'b-002', assignmentIds: ['a-002'], status: 'reviewed' });
  f.c.st.reviewResults['R-001'] = { batchId: 'b-002', status: 'met', evidenceRefs: ['ev-check-1'] };
  f.c.gateway.read = () => ({ ok: true, decision: { decision: 'done', conclusion: 'succeeded', decisionId: 'reworked-final', review: { batchId: 'b-002', results: [{ requirementId: 'R-001', status: 'met', evidenceRefs: ['ev-lead-current'] }] } } });
  assert.equal(fs.existsSync(path.join(f.workspace, 'x.json')), false);
  const d = await f.c.leadStep();
  assert.ok(d, 'accepted rework final content was successfully read; rejected x.json is not required: ' + JSON.stringify(f.c.st.leadReadVerifications.flatMap(v => v.missing)));
  assert.deepEqual(d.leadReadVerification.declaredFinalArtifacts, ['final.txt']);
});

for (const engine of ['claude', 'codex']) test(`T37 ${engine}: only the successful completed native step enters the fact with its original semantics`, async t => {
  const format = engine === 'claude' ? claude : codex;
  const records = [...format('PathNotFound', engine === 'claude' ? true : 1, 'final.txt', 'failed-same-file'),
    ...format('hi', engine === 'claude' ? false : 0, 'final.txt', 'successful-read'),
    { kind: 'tool_call', phase: 'started', itemId: 'unfinished-same-file', name: 'Read', input: { file_path: 'final.txt' } }];
  const f = await fixture(t, [records]); const d = await f.c.leadStep();
  assert.ok(d); const fact = f.c.facts.get(d.leadEvidence);
  assert.equal(fact.steps.length, 1); assert.equal(fact.steps[0].itemId, 'successful-read');
  if (engine === 'claude') { assert.equal(fact.steps[0].kind, 'read'); assert.equal(fact.steps[0].file, 'final.txt'); }
  else { assert.equal(fact.steps[0].kind, 'command'); assert.equal(fact.steps[0].command, "Get-Content 'final.txt'"); }
  assert.equal(fact.steps[0].completed, true);
});
test('T37 binding uses native event/item identity, never a matching filename; search fields survive', () => {
  const calls = [{ itemId: 'success', publicEventIds: ['s:1','s:2'], sourceId: 's', completed: true, isError: false }];
  const trail = [{ kind: 'read', file: 'same.txt', publicEventId: 's:wrong', itemId: 'failed' },
    { kind: 'search', file: 'same.txt', query: 'needle', publicEventId: 's:1', sourceId: 's' },
    { kind: 'read', file: 'other.txt', itemId: 'success' }, { kind: 'read', file: 'same.txt' }];
  const bound = verifiedSteps(trail, calls);
  assert.equal(bound.length, 2); assert.equal(bound[0].kind, 'search'); assert.equal(bound[0].query, 'needle');
  assert.equal(bound[1].file, 'other.txt');
});
test('T38 a missing artifact of an accepted published lane remains required', async t => {
  const f = await fixture(t, [codex('hi'), codex('hi')], { expected: ['final.txt','must-exist.json'] });
  f.c.st.model.assignments[0].lane = { planId: 'p-001' };
  f.c.st.lanePlans = { 'p-001': { id: 'p-001', status: 'reviewed', integrationHead: 'published-head', acceptedAssignmentIds: ['a-001'], rejectedAssignmentIds: [] } };
  assert.equal(await f.c.leadStep(), null);
  assert.ok(f.c.st.leadReadVerifications[0].missing.some(m => m.artifact === 'must-exist.json'));
});
test('T38 final done has a separate repair after an earlier repair of the same sealed batch', async t => {
  const f = await fixture(t, [codex('bad', 1), codex('hi'), codex('bad', 1), codex('hi')]);
  const review = { batchId: 'b-001', results: [{ requirementId: 'R-001', status: 'met', evidenceRefs: ['ev-lead-current'] }] };
  f.c.gateway.read = () => ({ ok: true, decision: { decision: f.sessions.lead.submits <= 2 ? 'checks' : 'done', conclusion: 'succeeded', decisionId: 'd-' + f.sessions.lead.submits, review } });
  assert.ok(await f.c.leadStep());
  assert.equal((await f.c.leadStep()).decision, 'done');
  assert.equal(f.c.st.leadReadRepairPoints['batch:b-001'].repairAttempts, 1);
  assert.equal(f.c.st.leadReadRepairPoints['final:done'].repairAttempts, 1);
  assert.equal(f.c.st.leadReadRepairAttempts, 2);
  const r = buildReport({ runId: f.c.runId, goal: 'read', status: 'done', leadReadVerifications: f.c.st.leadReadVerifications,
    leadReadRepairAttempts: 2, leadReadRepairPoints: f.c.st.leadReadRepairPoints });
  for (const report of [r.json, r.observation.json]) { assert.equal(report.leadReadRepairPoints['final:done'].repairAttempts, 1); assert.equal(report.leadReadRepairAttempts, 2); }
  for (const markdown of [r.markdown, r.observation.markdown]) { assert.match(markdown, /batch:b-001=1/); assert.match(markdown, /final:done=1/); }
});
test('T38 a superseded primary assignment cannot require its obsolete missing output', async t => {
  const f = await fixture(t, [codex('hi')]);
  const old = f.c.st.model.assignments[0]; old.expectedArtifacts = ['obsolete.json'];
  f.c.st.model.assignments.push({ ...old, assignmentId: 'a-002', batchId: 'b-002', expectedArtifacts: ['final.txt'] });
  f.c.st.reviewResults['R-001'] = { batchId: 'b-002', status: 'met' };
  f.c.gateway.read = () => ({ ok: true, decision: { decision: 'done', conclusion: 'succeeded', decisionId: 'new-final' } });
  const d = await f.c.leadStep(); assert.ok(d); assert.deepEqual(d.leadReadVerification.declaredFinalArtifacts, ['final.txt']);
});

async function candidateFixture(t, turns) {
  const f = await fixture(t, turns);
  f.c.ledger.applyLead([{ ref: 'r2', text: 'second candidate', kind: 'required', sourceMessageIds: ['m-001'] }], { decisionId: 'second', round: 1 });
  const first = f.c.st.model.assignments[0], second = { ...first, assignmentId: 'a-002', workerId: 'worker-2', workspaceMode: 'isolated_write', requirementIds: ['R-002'], expectedArtifacts: ['second.txt'] };
  f.c.st.model.assignments.push(second);
  const patches = ['diff --git a/final.txt b/final.txt\n+RED\n', 'diff --git a/second.txt b/second.txt\n+BLUE\n'];
  for (const [i, a] of [first, second].entries()) {
    a.lane = { planId: 'candidate-plan' }; a.result = { status: 'COMPLETED', attempt_id: 'attempt-' + i };
    a.candidateDirectory = path.join(f.root, 'candidate-' + i); fs.mkdirSync(a.candidateDirectory);
    fs.writeFileSync(path.join(a.candidateDirectory, a.expectedArtifacts[0]), i ? 'BLUE\n' : 'RED\n');
    a.patchEvidence = f.c.archiveEvidence(patches[i], { kind: 'lane_diff', logicalId: 'test-patch-' + i });
    a.diffEvidenceId = f.c.facts.diff({ attemptId: a.result.attempt_id, assignmentId: a.assignmentId, files: { [a.expectedArtifacts[0]]: 'hash' }, delivery: false });
  }
  f.c.st.lanePlans = { 'candidate-plan': { id: 'candidate-plan', status: 'ready' } };
  const review = { batchId: 'b-001', results: [first, second].map(a => ({ requirementId: a.requirementIds[0], status: 'met', evidenceRefs: [a.diffEvidenceId], basis: 'read candidate' })) };
  f.c.gateway.read = () => ({ ok: true, decision: { decision: 'checks', decisionId: 'candidate-' + f.sessions.lead.submits, review } });
  return { ...f, patches };
}
for (const engine of ['codex', 'claude']) {
  const format = engine === 'codex' ? codex : claude;
  const p1 = 'diff --git a/final.txt b/final.txt\n+RED\n', p2 = 'diff --git a/second.txt b/second.txt\n+BLUE\n';
  test(`T43 ${engine}: diff-only candidate review repairs missing a-001 then accepts complete patches`, async t => {
    const f = await candidateFixture(t, [format(p2), format(p1 + p2)]);
    assert.ok(await f.c.leadStep()); assert.equal(f.sessions.lead.submits, 2); assert.equal(f.sessions.worker.submits, 0);
    assert.match(f.prompts[1].body, /review[\\/]b-001[\\/]a-001[\\/]patch\.diff/);
    assert.equal(f.c.st.leadReadRepairPoints['batch:b-001'].repairAttempts, 1);
    assert.deepEqual(f.c.st.leadReadVerifications.map(v => v.ok), [false, true]);
    assert.ok(f.c.st.leadReadVerifications[1].matches.some(m => m.assignmentId === 'a-001' && m.kind === 'complete_patch'));
  });
  test(`T43 ${engine}: a second incomplete candidate read cannot accept met`, async t => {
    const f = await candidateFixture(t, [format(p2), format(p2)]);
    assert.equal(await f.c.leadStep(), null); assert.equal(f.sessions.lead.submits, 2);
    assert.equal(f.c.st.reviewResults['R-001'], undefined); assert.equal(f.c.st.leadReadRepairPoints['batch:b-001'].repairAttempts, 1);
  });
  test(`T43 ${engine}: complete candidate artifacts can replace the full patch proof`, async t => {
    const f = await candidateFixture(t, [format('RED\nBLUE\n')]);
    assert.ok(await f.c.leadStep()); assert.equal(f.sessions.lead.submits, 1);
    assert.equal(f.c.st.leadReadVerifications[0].matches.filter(m => m.kind === 'complete_artifact').length, 2);
  });
  test(`T43 ${engine}: ev-lead-current does not require artifacts in addition to a complete accepted patch`, async t => {
    const patch = 'diff --git a/final.txt b/final.txt\n+RED\n+TAIL\n';
    const f = await candidateFixture(t, [format(patch + p2)]), a = f.c.st.model.assignments[0];
    fs.writeFileSync(path.join(a.candidateDirectory, 'final.txt'), 'RED\nTAIL\n');
    a.patchEvidence = f.c.archiveEvidence(patch, { kind: 'lane_diff', logicalId: 'multiline-patch' });
    const read = f.c.gateway.read; f.c.gateway.read = () => { const d = read(); d.decision.review.results[0].evidenceRefs.push('ev-lead-current'); return d; };
    assert.ok(await f.c.leadStep()); assert.equal(f.sessions.lead.submits, 1);
  });
}
test('L2-F01 gateway enforces own App evidence for candidate met, while final and non-lane reviews keep ev-lead-current', async t => {
  const { validateLeadTurn } = require('../src/control-gateway');
  const f = await candidateFixture(t, [codex('read')]);
  f.c.ledger.applyLead(['first','second'].map((text,i)=>({change:'add',ref:'owned-'+i,text,kind:'required',sourceMessageIds:['m-001']})),{decisionId:'real-gateway-fixture',round:1});
  const ctx = { ...f.c.gatewayContext(), runId: f.c.runId, phase: 'M2' };
  const raw = { protocolVersion: 2, type: 'lead_turn', decisionId: 'own-source', runId: ctx.runId, runEpoch: ctx.epoch, roundIndex: ctx.round,
    review: { batchId: 'b-001', results: f.c.st.model.assignments.map(a=>({ requirementId:a.requirementIds[0],status:'met',evidenceRefs:['ev-lead-current'] })) },
    action: { kind: 'finish', conclusion: 'succeeded', summary: 'candidate review' } };
  const bad = validateLeadTurn(raw, ctx, 'M2'); assert.equal(bad.ok,false,JSON.stringify(bad)); assert.equal(bad.error.code,'E_CANDIDATE_EVIDENCE',JSON.stringify(bad));
  assert.match(bad.error.message,/a-001/); assert.ok(bad.error.message.includes(f.c.st.model.assignments[0].diffEvidenceId));
  for(const [i,r] of raw.review.results.entries()) r.evidenceRefs.push(f.c.st.model.assignments[i].diffEvidenceId);
  assert.equal(validateLeadTurn(raw,ctx,'M2').ok,true);
  raw.review.results.forEach(r=>{r.status='not_met';r.evidenceRefs=['ev-lead-current'];}); assert.equal(validateLeadTurn(raw,ctx,'M2').ok,true);
  f.c.st.lanePlans['candidate-plan'].status='awaiting_final_review'; raw.review.results.forEach(r=>r.status='met');
  assert.equal(validateLeadTurn(raw,{...f.c.gatewayContext(),runId:ctx.runId},'M2').ok,true);
});
test('L2-F03 candidate proof before this batch collection cannot be reused', async t => {
  const f = await candidateFixture(t,[codex('RED\nBLUE\n'),codex(''),codex('')]), original=f.c.gateway.read;
  f.c.gateway.read=()=>f.sessions.lead.submits===1?{ok:true,decision:{decision:'checks',decisionId:'before-collection'}}:original();
  assert.ok(await f.c.leadStep()); f.c.emitEvent('batch_collected',{batch_id:'b-001'});
  assert.equal(await f.c.leadStep(),null); assert.equal(f.c.st.leadReadVerifications.at(-1).matches.length,0);
});
test('L2-F03 reused candidate reads still require every whole CURRENT artifact', async t => {
  const f = await candidateFixture(t,[codex('RED\nBLUE\n'),codex(''),codex('')]), original=f.c.gateway.read;
  f.c.emitEvent('batch_collected',{batch_id:'b-001'});
  f.c.gateway.read=()=>f.sessions.lead.submits===1?{ok:true,decision:{decision:'checks',decisionId:'earlier-read'}}:original();
  assert.ok(await f.c.leadStep()); fs.writeFileSync(path.join(f.c.st.model.assignments[0].candidateDirectory,'final.txt'),'CHANGED\n');
  assert.equal(await f.c.leadStep(),null); assert.ok(f.c.st.leadReadVerifications.at(-1).missing.some(x=>x.assignmentId==='a-001'));
});

// M0001 seq87 rejects unread candidates; seq97 revises that same sealed batch
// to met without another native read. Its existing repair must stay consumed.
for (const engine of ['codex', 'claude']) {
  const format = engine === 'codex' ? codex : claude;
  test(`M-F03 ${engine}: rejected candidate met revision cannot bypass its consumed read repair`, async t => {
    const f = await candidateFixture(t, [format('native read failed', engine === 'codex' ? 1 : true)]);
    f.c.st.lanePlans['candidate-plan'].status = 'rejected';
    f.c.st.lanePlans['candidate-plan'].rejectedAssignmentIds = ['a-001','a-002'];
    f.c.st.model.batches[0].status = 'reviewed';
    f.c.st.leadReadRepairPoints = { 'batch:b-001': { repairAttempts: 1 } };
    f.c.st.leadReadRepairAttempts = 1;
    f.c.emitEvent('batch_collected', { batch_id: 'b-001' });
    assert.equal(await f.c.leadStep(), null, 'unread met revision remains unverified');
    assert.equal(f.c.leadReadOutcome.status, 'unverified');
    assert.equal(f.sessions.lead.submits, 1, 'no second repair at the same point');
    assert.equal(f.sessions.worker.submits, 0);
    assert.equal(f.c.st.leadReadRepairPoints['batch:b-001'].repairAttempts, 1);
    assert.ok(f.c.st.leadReadVerifications.at(-1).missing.some(x=>x.assignmentId==='a-001'));
  });
  test(`M-F03 ${engine}: complete native proof is recorded for a revised rejected candidate without publishing it`, async t => {
    const p1='diff --git a/final.txt b/final.txt\n+RED\n',p2='diff --git a/second.txt b/second.txt\n+BLUE\n';
    const f=await candidateFixture(t,[format(p1+p2)]);
    f.c.st.lanePlans['candidate-plan'].status='rejected';
    f.c.st.lanePlans['candidate-plan'].rejectedAssignmentIds=['a-001','a-002'];
    f.c.emitEvent('batch_collected',{batch_id:'b-001'});
    assert.ok(await f.c.leadStep());
    const proof=f.c.st.leadReadVerifications?.at(-1);assert.ok(proof,'App must record native proof instead of skipping verification');
    assert.equal(proof.candidateAcceptance,true);
    assert.equal(proof.matches.filter(x=>x.kind==='complete_patch').length,2);
    assert.equal(f.c.st.lanePlans['candidate-plan'].status,'rejected');
    assert.equal(f.c.st.lanePlans['candidate-plan'].integrationHead,undefined);
    assert.equal(f.sessions.lead.submits,1);assert.equal(f.sessions.worker.submits,0);
  });
}

test('M-F03 candidate repair advertises a resolvable short alias from the actual Lead cwd',async t=>{
  const f=await candidateFixture(t,[codex('unrelated'),codex('diff --git a/final.txt b/final.txt\n+RED\ndiff --git a/second.txt b/second.txt\n+BLUE\n')]);
  assert.ok(await f.c.leadStep());
  assert.match(f.prompts[1].body,/full App patch OR all/,'the repair states the enforced alternatives, rather than implying both reads are necessary');
  for(const a of f.c.st.model.assignments){
    const relative=path.relative(f.c.workspace,path.join(f.c.runDir,'review',a.batchId,a.assignmentId,'patch.diff')).replaceAll(path.sep,'/');
    assert.ok(f.prompts[1].body.includes(JSON.stringify(relative)),'repair supplies a real cwd-relative path instead of a guessed runs/ path');
    assert.ok(f.prompts[1].body.includes('review/'+a.batchId+'/'+a.assignmentId+'/patch.diff'));
  }
  assert.equal(f.c.st.leadReadRepairPoints['batch:b-001'].repairAttempts,1);
});

test('M-F03 non-lane R1 repair message bytes keep the pre-fix gold standard',()=>{
  const vm=require('node:vm'),file=path.resolve(__dirname,'../src/lead-read-verification.js'),real=require('node:module').createRequire(file),moduleValue={exports:{}};
  const load=id=>id==='./protocol'?{...protocol,untrusted:(name,text)=>`<<<UNTRUSTED ${name} abcdef01>>>\n${text}\n<<<END abcdef01>>>`}:real(id);
  vm.runInNewContext(fs.readFileSync(file,'utf8'),{require:load,module:moduleValue,exports:moduleValue.exports,__dirname:path.dirname(file),Buffer},{filename:file});
  for(const c of require('./fixtures/r1-read-repair-v1.json').cases)assert.equal(Buffer.compare(Buffer.from(moduleValue.exports.repairMessage(c.args)),Buffer.from(c.text)),0);
});

test('M-F03 an honest not_met revision remains allowed after native read failure',async t=>{
  const f=await candidateFixture(t,[codex('PathNotFound',1)]),read=f.c.gateway.read;
  f.c.st.lanePlans['candidate-plan'].status='rejected';
  f.c.st.leadReadRepairPoints={'batch:b-001':{repairAttempts:1}};f.c.st.leadReadRepairAttempts=1;
  f.c.gateway.read=()=>{const r=read();r.decision.review.results.forEach(x=>x.status='not_met');return r;};
  assert.ok(await f.c.leadStep());assert.equal(f.c.leadReadOutcome,null);
  assert.equal(f.sessions.lead.submits,1);assert.equal(f.sessions.worker.submits,0);
  assert.equal(f.c.st.leadReadRepairPoints['batch:b-001'].repairAttempts,1);
});

// T29i 20261024-131218-867000: complete repair read at source59, clean
// request_checks, then source71 finishes without repeating that same read.
async function repairThenChecks(t, { engine = 'codex', failed = false, secondArtifact = false, partialAtStart = false } = {}) {
  const content = '{"seed":"a88749cc-1a2b-464c-9b81-59aaa45ecd1e","kind":"plain"}\n';
  const readContent = content + (secondArtifact ? 'second complete artifact\n' : '');
  const records = engine === 'claude' ? claude(readContent, failed, 'final.txt', 'repair-read') : [
    { kind: 'tool_call', phase: 'started', itemId: 'repair-read', item: { id: 'repair-read', type: 'commandExecution', command: 'Get-Content -Raw final.txt' } },
    { kind: 'tool_call', phase: 'completed', itemId: 'repair-read', item: { id: 'repair-read', type: 'commandExecution', command: 'Get-Content -Raw final.txt', exitCode: failed ? 1 : 0, aggregatedOutput: readContent + '\r\n' } },
  ];
  const f = await fixture(t, [partialAtStart ? codex(content) : [], records, []], { content, currentRef: false, expected: secondArtifact ? ['final.txt','second.txt'] : ['final.txt'] });
  if (secondArtifact) fs.writeFileSync(path.join(f.workspace, 'second.txt'), 'second complete artifact\n');
  f.c.personVerify = true;
  f.c.verifyChecks = [{ name: 'clean acceptance', command: `"${process.execPath}" -e "process.stdout.write('CLEAN')"`, timeoutMs: 30000 }];
  f.c.gateway.read = () => {
    const checking = f.sessions.lead.submits === 2;
    return { ok: true, decision: { decision: checking ? 'checks' : 'done', conclusion: 'succeeded', decisionId: 'repair-check-' + f.sessions.lead.submits, checks: ['verify'],
      review: { batchId: 'b-001', results: [{ requirementId: 'R-001', status: checking ? 'not_met' : 'met', evidenceRefs: ['ev-check-1'], basis: 'actual current bytes and App check' }] } } };
  };
  const checks = await f.c.leadStep(); assert.equal(checks.decision, 'checks');
  assert.equal(f.c.st.leadReadRepairPoints['final:done'].repairAttempts, 1);
  await f.c.requestChecksStep(checks);
  const verified = f.events.findLast(e => e.type === 'verify_result');
  assert.equal(verified.phase, 'requested'); assert.equal(verified.status, 'pass'); assert.equal(verified.tree_clean, true);
  return f;
}

for (const engine of ['codex', 'claude']) test(`M-F01 ${engine}: same final repair read survives a clean App check without another native read`, async t => {
  const f = await repairThenChecks(t, { engine });
  const done = await f.c.leadStep();
  assert.ok(done, 'T29i: a complete hash-bound read from the active repair must not be discarded by request_checks');
  assert.equal(done.decision, 'done'); assert.equal(f.sessions.lead.submits, 3); assert.equal(f.sessions.worker.submits, 0);
  assert.equal(f.c.st.leadReadRepairPoints['final:done'].repairAttempts, 1);
  assert.ok(done.leadReadVerification.matches.some(m => m.itemId === 'repair-read' && m.seq < done.leadReadVerification.sourceSeq));
  const final = require('../src/lead-read-verification').verifyLeadReads(f.c, done, { phase: 'final_measurement' });
  assert.equal(final.ok, true); assert.equal(final.matches[0].itemId, 'repair-read');
});

for (const change of ['bytes', 'epoch', 'assignment', 'worker-boundary', 'dirty-check', 'corrupt-source']) test(`M-F01 repair proof cannot cross changed ${change}`, async t => {
  const f = await repairThenChecks(t);
  if (change === 'bytes') fs.writeFileSync(path.join(f.workspace, 'final.txt'), 'different current bytes');
  if (change === 'epoch') f.c.st.model.epoch++;
  if (change === 'assignment') f.c.st.model.assignments.push({ ...f.c.st.model.assignments[0], assignmentId: 'a-002' });
  if (change === 'worker-boundary') f.c.emitEvent('executor_finished', { assignment_id: 'a-new', batch_id: 'b-new', ok: true });
  if (change === 'dirty-check') f.c.emitEvent('verify_result', { phase: 'requested', status: 'pass', tree_clean: false, touched: ['changed-and-restored.txt'] });
  if (change === 'corrupt-source') {
    const sourceId = f.c.lastLeadPublicEvidence.evidence.sourceId, read = f.c.evidence.readSource.bind(f.c.evidence);
    f.c.evidence.readSource = id => id === sourceId ? { status: 'changed' } : read(id);
  }
  assert.equal(await f.c.leadStep(), null);
  assert.equal(f.c.st.leadReadRepairPoints['final:done'].repairAttempts, 1); assert.equal(f.sessions.lead.submits, 3);
});

test('M-F01 a repair that reads all final artifacts can retain both after an initially partial read', async t => {
  const f = await repairThenChecks(t, { secondArtifact: true, partialAtStart: true });
  const done = await f.c.leadStep(); assert.ok(done, 'all final artifact hashes must be bound at repair start, including an artifact not listed as missing');
  assert.deepEqual(done.leadReadVerification.matches.map(m => m.artifact).sort(), ['final.txt','second.txt']);
  assert.equal(f.c.st.leadReadRepairPoints['final:done'].repairAttempts, 1);
});

test('M-F01 unsuccessful native repair output remains unverified even when it contains the file bytes', async t => {
  const f = await repairThenChecks(t, { failed: true });
  assert.equal(await f.c.leadStep(), null); assert.equal(f.c.st.leadReadRepairPoints['final:done'].repairAttempts, 1);
});

test('M-F01 a complete read before the repair transaction does not become reusable final proof', async t => {
  const f = await fixture(t, [codex('hi'), [], []], { currentRef: false });
  f.c.gateway.read = () => ({ ok: true, decision: { decision: f.sessions.lead.submits === 1 ? 'checks' : 'done', conclusion: 'succeeded', decisionId: 'old-read-' + f.sessions.lead.submits,
    review: { batchId: 'b-001', results: [{ requirementId: 'R-001', status: f.sessions.lead.submits === 1 ? 'not_met' : 'met', evidenceRefs: ['ev-check-1'] }] } } });
  assert.ok(await f.c.leadStep()); assert.equal(await f.c.leadStep(), null);
  assert.equal(f.c.st.leadReadRepairPoints['final:done'].repairAttempts, 1);
});

test('garbled PowerShell output (U+FFFD) gets a raw-byte read command in the repair; that read proves a Chinese file under ConstrainedLanguage', { skip: process.platform !== 'win32' }, t => {
  const { repairMessage } = require('../src/lead-read-verification');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'orch-utf8-read-')), file = path.join(dir, 'README.md');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(file, '# 比赛清单\n- 比赛A 2026-11-01\n');
  const content = fs.readFileSync(file, 'utf8'), ps = path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // the Codex Lead sandbox runs PowerShell in ConstrainedLanguage (measured: setting [Console]::OutputEncoding is refused there)
  const read = command => require('node:child_process').execFileSync(ps, ['-NoProfile', '-Command', `$ExecutionContext.SessionState.LanguageMode='ConstrainedLanguage'; ${command}`],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
  const plain = read(`Get-Content -LiteralPath '${file}' -Raw -Encoding UTF8`), raw = read(protocol.LEAD_READ_COMMAND.replace('<file>', file));
  const call = output => completedCalls(codex(output, 0, file))[0];
  // measured on a cp936 host; a UTF-8 console code page would not garble the plain read
  if (plain.includes('\uFFFD')) {
    assert.equal(containsWhole(call(plain), content), false);
    const text = repairMessage({ missing: [{ artifact: 'README.md', absolutePath: file }], failedCalls: [{ itemId: 'read-1', exitCode: 0, isError: null, seq: 1, sourceId: 's', output: plain }] });
    assert.match(text, /U\+FFFD/); assert.ok(text.includes(protocol.LEAD_READ_COMMAND));
  }
  assert.equal(containsWhole(call(raw), content), true, JSON.stringify(raw));
  const clean = repairMessage({ missing: [{ artifact: 'README.md', absolutePath: file }], failedCalls: [{ itemId: 'read-1', exitCode: 1, isError: null, seq: 1, sourceId: 's', output: 'PathNotFound' }] });
  assert.doesNotMatch(clean, /U\+FFFD/);
  // only a Codex Lead on Windows is told; every other prompt keeps its frozen bytes
  assert.ok(protocol.leadFirst({ ...beforePrompts.args, leadShell: 'windows-powershell' }).includes(protocol.LEAD_READ_COMMAND));
  assert.ok(protocol.leadResume({ ...beforePrompts.resumeArgs, leadShell: 'windows-powershell' }).includes(protocol.LEAD_READ_COMMAND));
  assert.equal(protocol.leadFirst(beforePrompts.args).includes(protocol.LEAD_READ_COMMAND), false);
});

// measured in run 20261025-112324-469000: a batch review declared screenshots and three text files; turn 2 read the text files,
// the repair turn read the one file still missing, and the repair still failed because only the repair turn's reads counted
const batchReview = f => { f.c.gateway.read = () => ({ ok: true, decision: { decision: 'checks', decisionId: 'checks-' + f.sessions.lead.submits, protocolVersion: 2,
  review: { batchId: 'b-001', results: [{ requirementId: 'R-001', status: 'met', evidenceRefs: ['ev-lead-current'], basis: 'read the delivered files' }] } } }); };
test('read repair at a batch review keeps the earlier turn\'s complete reads of files that did not change', async t => {
  const f = await fixture(t, [codex('hi', 0, 'final.txt', 'read-1'), codex('second artifact', 0, 'second.txt', 'read-2')], { expected: ['final.txt', 'second.txt'] });
  fs.writeFileSync(path.join(f.workspace, 'second.txt'), 'second artifact'); batchReview(f);
  assert.ok(await f.c.leadStep(), 'final.txt (turn 1) and second.txt (repair turn) together prove the review');
  const verified = f.c.st.leadReadVerifications; assert.deepEqual(verified.map(v => v.ok), [false, true]);
  assert.ok(verified[1].matches.some(m => m.artifact === 'final.txt' && m.carriedFrom), 'the carried read names the turn it came from');
  assert.equal(f.sessions.worker.submits, 0);
});
test('a carried read does not survive a change to the file after it was read', async t => {
  const f = await fixture(t, [codex('hi', 0, 'final.txt', 'read-1'), codex('second artifact', 0, 'second.txt', 'read-2')], { expected: ['final.txt', 'second.txt'] });
  fs.writeFileSync(path.join(f.workspace, 'second.txt'), 'second artifact'); batchReview(f);
  // changed between the two Lead turns (not by the read-only Lead)
  f.c.on('event', e => { if (e.type === 'lead_read_verification' && !e.ok) fs.writeFileSync(path.join(f.workspace, 'final.txt'), 'changed'); });
  const d = await f.c.leadStep();
  assert.ok(f.c.st.leadReadVerifications[1].missing.some(m => m.artifact === 'final.txt'));
  assert.equal(d.review.results[0].status, 'not_met', 'the stale read does not get the met verdict accepted');
});
test('a binary artifact (screenshot) is covered by the App\'s measured hash instead of an impossible complete text read', async t => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01]);
  const f = await fixture(t, [codex('hi')], { expected: ['final.txt', 'shot.png'] });
  fs.writeFileSync(path.join(f.workspace, 'shot.png'), png);
  assert.ok(await f.c.leadStep(), 'the text file read proves the review; the screenshot is not text');
  const v = f.c.st.leadReadVerifications[0], shot = v.matches.find(m => m.artifact === 'shot.png');
  assert.equal(v.ok, true); assert.equal(shot.kind, 'binary_app_hash'); assert.equal(shot.sha256.length, 64); assert.equal(shot.bytes, png.length);
  assert.equal(f.sessions.lead.submits, 1);
});

// 20261026-063822-339000: a whole 752 KB dump was still running when the Lead's turn ended (no completion, no exit status). The one
// repair did not prove it either, and the run ended unverified in round 1 of 20 with the next task ready.
const unfinished = (output, file = 'final.txt', id = 'read-open') => [
  { kind: 'tool_call', phase: 'started', itemId: id, item: { id, type: 'commandExecution', command: `cmd /c type "${file}"`, status: 'inProgress' } },
  { kind: 'output_delta', itemId: id, text: output },
];
test('a command still running when the Lead\'s turn ended is named in the repair as no read', async t => {
  const f = await fixture(t, [unfinished('h'), codex('hi')]);
  batchReview(f);
  assert.ok(await f.c.leadStep());
  assert.deepEqual(f.c.st.leadReadVerifications[0].unfinishedCalls.map(c => c.itemId), ['read-open']);
  assert.match(f.prompts[1].body, /did not finish within your turn/);
  assert.match(f.prompts[1].body, /itemId read-open: "cmd \/c type \\"final\.txt\\""/);
});
test('a mid-run met verdict still unproved after the repair is kept open as not_met and the run goes on', async t => {
  const f = await fixture(t, [unfinished('h'), unfinished('h')]);
  batchReview(f);
  const d = await f.c.leadStep();
  assert.ok(d, 'the decision is carried out instead of ending the run');
  assert.equal(f.c.leadReadOutcome, null); assert.equal(f.c.st.gate, undefined);
  assert.equal(f.sessions.lead.submits, 2); assert.equal(f.sessions.worker.submits, 0);
  const held = d.review.results[0];
  assert.equal(held.status, 'not_met'); assert.equal(held.heldByApp, true);
  assert.ok(!held.evidenceRefs.includes('ev-lead-current'));
  assert.match(held.basis, /no completed native read proved final\.txt/);
  const notice = f.events.find(e => e.code === 'lead_read_verdict_held');
  assert.deepEqual(notice.held, [{ requirementId: 'R-001', files: ['final.txt'] }]); assert.deepEqual(notice.unfinished, ['read-open']);
  assert.match(f.c.st.leadNote, /THE APP DID NOT ACCEPT YOUR MET VERDICT/);
  f.c.applyDecision(d);
  assert.equal(f.c.st.reviewResults['R-001'].status, 'not_met', 'nothing unproved is accepted');
  assert.equal(f.c.gateway.stats.failed, 1);
});
// 20261026-080225-354000: the Lead read server.py whole, but the archived output had "TOKEN = [REDACTED]])" where the file says
// "TOKEN = secrets.token_urlsafe(16)", so the run ended unverified after 137 minutes
const tokenFile = 'import secrets\nTOKEN = secrets.token_urlsafe(16)\nLOCK = 1\n';
const redacted = (lock) => 'import secrets\nTOKEN = [REDACTED]])\nLOCK = ' + lock + '\n';
test('a whole read whose archived output had a secret-looking span redacted still proves the read', async t => {
  const f = await fixture(t, [codex(redacted(1))], { content: tokenFile });
  assert.ok(await f.c.leadStep()); assert.equal(f.sessions.lead.submits, 1, 'no read repair was asked for');
});
test('a redacted output of other bytes still does not prove the read', async t => {
  const f = await fixture(t, [codex(redacted(2)), codex(redacted(2))], { content: tokenFile });
  assert.equal(await f.c.leadStep(), null); assert.ok(f.c.st.leadReadVerifications[0].missing.every((m) => m.artifact === 'final.txt'));
});
test('the run log index finds a window of event types and picks up only what was appended since', t => {
  const { eventsOf } = require('../src/lead-read-verification');
  const runDir = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'log-index-')), log = path.join(runDir, 'log.jsonl'), c = { runDir };
  const write = rows => fs.appendFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  write([{ seq: 1, type: 'run_started' }, { seq: 2, type: 'public_events', role: 'lead' }, { seq: 3, type: 'executor_started' }, { seq: 4, type: 'verify_result' }]);
  assert.deepEqual(eventsOf(c, ['public_events', 'verify_result']).map(e => e.seq), [2, 4]);
  assert.deepEqual(eventsOf(c, ['executor_started', 'verify_result'], { after: 2, before: 4 }).map(e => e.seq), [3]);
  fs.appendFileSync(log, JSON.stringify({ seq: 5, type: 'public_events', role: 'lead' }) + '\n' + '{"seq":6,"type":"verify_res');   // a line still being written
  assert.deepEqual(eventsOf(c, ['public_events'], { after: 2 }).map(e => e.seq), [5]);
  fs.appendFileSync(log, 'ult"}\n');
  assert.deepEqual(eventsOf(c, ['verify_result'], { after: 4 }).map(e => e.seq), [6]);
  assert.deepEqual(eventsOf(c, ['run_started']), [], 'types the checks never look at are not kept');
});

// Runs 20261108-011029, 20261116-224720, 20261122-043408 and 20261122-064312: the Lead judged met on its own reading, skipped a
// declared file it was never told it had to read, and the App spent a repair turn. The review message now names each such file.
test('the review message names each declared file the Lead must read before a met on its own reading', async t => {
  const f = await fixture(t, [claude('hi')], { expected: ['final.txt', '.tmp/big.json', '.tmp/gone.json'] });
  fs.mkdirSync(path.join(f.workspace, '.tmp'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, '.tmp', 'big.json'), 'x'.repeat(300 * 1024));
  const text = f.c.controlText();
  assert.match(text, /FILES TO READ BEFORE A MET ON YOUR OWN READING: if a result cites "ev-lead-current"/);
  assert.match(text, /- final\.txt \(1 KB: read it whole; R-001\)/);
  assert.match(text, /- \.tmp\/big\.json \(300 KB, over 256 KB: a read showing at least 200 consecutive characters of it is enough; R-001\)/);
  assert.match(text, /- \.tmp\/gone\.json \(missing now; R-001\)/);
  // nothing to review: nothing to list
  f.c.st.model.batches[0].status = 'reviewed'; f.c.st.model.assignments[0].batchId = 'b-none';
  assert.doesNotMatch(f.c.controlText(), /FILES TO READ/);
});
