'use strict';
require('../scripts/test-sandbox').root();
const { fixturePath } = require('../scripts/test-sandbox');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { LessonStore } = require('../src/lessons');
const { ContextBuilder } = require('../src/context-builder');
const { RunStore, atomicWrite } = require('../src/run-store');
const { Conductor } = require('../src/conductor');
const { EvidenceArchive } = require('../src/evidence-archive');

function fixture() {
  const root = fixturePath(`lessons-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const runsDir = path.join(root, 'runs'), workspace = path.join(root, 'project');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new LessonStore({ runsDir });
  return { root, runsDir, workspace, store, clean: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const definitionHash = (command = 'npm run check', timeoutMs = 300000) => crypto.createHash('sha256').update(JSON.stringify({ version: 1, command, timeoutMs })).digest('hex');
function run(f, id, { status = 'done', verdict = 'accepted', checkStatus = 'pass', treeClean = true, goal = 'lint focused unit test', commit = 'a'.repeat(40), report = true, checks = null, reportMutator = null, legacyHashes = false, attachmentText = `check output ${id}\n` } = {}) {
  const dir = path.join(f.runsDir, id); fs.mkdirSync(dir, { recursive: true });
  const journal = new RunStore(dir);
  const event = (type, data) => journal.append({ seq: journal.lastSeq + 1, type, ...data });
  event('run_started', { runId: id, goal, workspace: f.workspace });
  fs.writeFileSync(path.join(dir, 'verify-01-final.txt'), attachmentText, 'utf8');
  const checkRows = (checks || [{ id: 'check-1', name: 'lint focused unit test', status: checkStatus }]).map((c) => {
    const command = c.command || 'npm run check', timeoutMs = c.timeoutMs || 300000;
    return { id: c.id, name: c.name, status: c.status, ...(!legacyHashes ? { checkDefinitionHash: c.checkDefinitionHash || definitionHash(command, timeoutMs) } : {}), timeoutMs, output: `check output ${id}` };
  });
  const verifyEvent = { phase: 'on_done', round: 1, status: checkRows.some((c) => c.status !== 'pass') ? 'fail' : 'pass', attachment: 'verify-01-final.txt', tree_clean: treeClean, checks: checkRows };
  event('verify_result', verifyEvent);
  if (report) {
    const reportLast = { phase: verifyEvent.phase, round: verifyEvent.round, status: verifyEvent.status, treeClean, checks: checkRows.map(({ id, name, status, checkDefinitionHash, timeoutMs }) => ({ id, name, status, checkDefinitionHash, timeoutMs })) };
    const data = { v: 1, runId: id, verdict: { code: verdict }, changes: { final: commit, uncommitted: [] }, evidenceGaps: [], verify: { configured: true, last: reportLast, runs: [reportLast] } };
    if (reportMutator) reportMutator(data);
    atomicWrite(path.join(dir, 'report.json'), `${JSON.stringify(data)}\n`);
  }
  event('run_finished', { status, final_head: commit, verdict: { code: verdict } });
  return dir;
}

function fakeSession() {
  const s = new EventEmitter();
  Object.assign(s, { usage: {}, observed: {}, state: 'ready', submitted: [], submit: async function (body) { this.submitted.push(body); return { text: 'public reply', seconds: 0 }; } });
  return s;
}

test('failed check candidate is idempotent, source-bound, validated from saved records and only enabled explicitly', () => {
  const f = fixture();
  try {
    const sourceDir = run(f, 'failed-run', { status: 'executor_failures', verdict: 'not_done', checkStatus: 'fail' });
    const [first] = f.store.discover('failed-run');
    const [retry] = f.store.discover('failed-run');
    assert.equal(first.id, retry.id, 're-reading one failure is idempotent');
    assert.equal(first.status, 'candidate');
    assert.deepEqual(first.source && [first.source.runId, first.source.eventSeq], ['failed-run', 2]);
    assert.equal(f.store.verifyEvent(first.source).event.checks[0].status, 'fail');
    assert.match(f.store.readSource(first.id).text, /check output failed-run/);
    assert.throws(() => f.store.readSource('../report'), /invalid lesson id/);
    assert.throws(() => f.store.validateCandidate(first.id, 'no-such-run'));

    run(f, 'dirty-pass', { treeClean: false, verdict: 'accepted_unclean' });
    assert.equal(f.store.validationRuns(first.id).length, 0, 'dirty trees are never offered as validation');
    assert.throws(() => f.store.validateCandidate(first.id, 'dirty-pass'));
    run(f, 'missing-report', { report: false });
    assert.throws(() => f.store.validateCandidate(first.id, 'missing-report'));
    run(f, 'clean-pass');
    const validated = f.store.validateCandidate(first.id, 'clean-pass');
    assert.equal(validated.status, 'validated');
    assert.equal(validated.validation.source.runId, 'clean-pass');
    assert.equal(f.store.verifyEvent(validated.validation.source).event.status, 'pass');
    assert.equal(f.store.activate(first.id).status, 'active');
    assert.throws(() => f.store.validateCandidate(first.id, 'clean-pass'), /only a candidate/);
    assert.equal(f.store.revoke(first.id).status, 'revoked');
    assert.equal(f.store.list({ workspace: f.workspace, statuses: ['active'] }).length, 0);
    assert.ok(fs.existsSync(sourceDir));
  } finally { f.clean(); }
});

test('saved accepted evidence rejects failed, absent, cross-project, and forged caller claims', () => {
  const f = fixture();
  try {
    run(f, 'source', { checkStatus: 'fail', verdict: 'not_done' });
    const [lesson] = f.store.discover('source');
    run(f, 'fail-validation', { checkStatus: 'fail', verdict: 'not_done' });
    assert.throws(() => f.store.validateCandidate(lesson.id, 'fail-validation'));
    run(f, 'no-acceptance', { verdict: 'reviewed' });
    assert.throws(() => f.store.validateCandidate(lesson.id, 'no-acceptance'));
    const other = path.join(f.root, 'other'); fs.mkdirSync(other);
    const original = f.workspace; f.workspace = other;
    run(f, 'other-project'); f.workspace = original;
    assert.throws(() => f.store.validateCandidate(lesson.id, 'other-project'), /same canonical project/);
    assert.equal(f.store.list({ workspace: other }).length, 0);
    assert.throws(() => f.store.validateCandidate(lesson.id, { runId: 'no-acceptance', passed: true }));
  } finally { f.clean(); }
});

test('legacy checks remain viewable but cannot be claimed as the same check without a definition fingerprint', () => {
  const f = fixture();
  try {
    run(f, 'legacy-fail', { checkStatus: 'fail', verdict: 'not_done', legacyHashes: true });
    const [candidate] = f.store.discover('legacy-fail');
    assert.match(candidate.validationReason, /旧格式.*缺少检查定义指纹/);
    run(f, 'new-pass');
    assert.throws(() => f.store.validateCandidate(candidate.id, 'new-pass'), /缺少完整检查定义指纹/);
    assert.match(f.store.readSource(candidate.id).text, /verify_result/);
  } finally { f.clean(); }
});

test('older active policy records are downgraded on read while preserving source access, and source text is paged', () => {
  const f = fixture();
  try {
    run(f, 'paged-source', { checkStatus: 'fail', verdict: 'not_done', attachmentText: 'long-visible-output-😀\n'.repeat(1500) });
    const [candidate] = f.store.discover('paged-source');
    run(f, 'paged-pass'); f.store.validateCandidate(candidate.id, 'paged-pass'); f.store.activate(candidate.id);
    const record = f.store.read(candidate.id); record.policyVersion = 1; f.store.write(record);
    assert.equal(f.store.list({ workspace: f.workspace, statuses: ['active'] }).length, 0);
    const downgraded = f.store.list({ workspace: f.workspace, statuses: ['candidate'] })[0];
    assert.equal(downgraded.compatible, false);
    assert.match(downgraded.invalidReason, /规则版本已过期/);
    assert.match(f.store.readSource(candidate.id).text, /long-visible-output/);
    const first = f.store.readSource(candidate.id, 'source', { offset: 0, limit: 20000 });
    assert.equal(first.text.length, 20000);
    assert.equal(first.truncated, true);
    const second = f.store.readSource(candidate.id, 'source', { offset: first.nextOffset, limit: 20000 });
    assert.equal(second.offset, first.nextOffset);
    assert.ok(second.totalChars > 20000);
  } finally { f.clean(); }
});

test('same check name with a different command or effective timeout is not the same validation evidence', () => {
  const f = fixture();
  try {
    run(f, 'source', { checkStatus: 'fail', verdict: 'not_done', checks: [{ id: 'check-1', name: 'lint focused unit test', status: 'fail', command: 'npm test' }] });
    const [candidate] = f.store.discover('source');
    run(f, 'changed-command', { checks: [{ id: 'check-1', name: 'lint focused unit test', status: 'pass', command: 'npm run check' }] });
    assert.equal(f.store.validationRuns(candidate.id).length, 0);
    assert.throws(() => f.store.validateCandidate(candidate.id, 'changed-command'));
  } finally { f.clean(); }
});

test('validation preserves every originally required check and requires the final on_done event to match report', () => {
  const f = fixture();
  try {
    run(f, 'source', { checkStatus: 'fail', verdict: 'not_done', checks: [
      { id: 'check-1', name: 'lint focused unit test', status: 'fail' },
      { id: 'check-2', name: 'focused typecheck', status: 'fail' },
    ] });
    const [candidate] = f.store.discover('source');
    run(f, 'missing-required', { checks: [{ id: 'check-1', name: 'lint focused unit test', status: 'pass' }] });
    assert.throws(() => f.store.validateCandidate(candidate.id, 'missing-required'));

    run(f, 'report-mismatch', { checks: [
      { id: 'check-1', name: 'lint focused unit test', status: 'pass' },
      { id: 'check-2', name: 'focused typecheck', status: 'pass' },
    ], reportMutator: (report) => { report.verify.last.checks[0].checkDefinitionHash = '0'.repeat(64); } });
    assert.equal(f.store.validationRuns(candidate.id).some((x) => x.runId === 'report-mismatch'), false);
    assert.throws(() => f.store.validateCandidate(candidate.id, 'report-mismatch'));

    run(f, 'older-pass-then-final-fail', { checks: [
      { id: 'check-1', name: 'lint focused unit test', status: 'pass' },
      { id: 'check-2', name: 'focused typecheck', status: 'pass' },
    ] });
    const dir = path.join(f.runsDir, 'older-pass-then-final-fail'), log = new RunStore(dir);
    log.append({ seq: log.lastSeq + 1, type: 'verify_result', phase: 'on_done', round: 2, status: 'fail', tree_clean: true,
      checks: [{ id: 'check-1', name: 'lint focused unit test', status: 'fail', checkDefinitionHash: definitionHash() },
        { id: 'check-2', name: 'focused typecheck', status: 'fail', checkDefinitionHash: definitionHash() }] });
    assert.throws(() => f.store.validateCandidate(candidate.id, 'older-pass-then-final-fail'));
  } finally { f.clean(); }
});

test('a user answer or correction alone is not generalized into an experience candidate', () => {
  const f = fixture();
  try {
    const dir = path.join(f.runsDir, 'correction-only'); fs.mkdirSync(dir, { recursive: true });
    const log = new RunStore(dir);
    log.append({ seq: 1, type: 'run_started', runId: 'correction-only', goal: 'one request', workspace: f.workspace });
    log.append({ seq: 2, type: 'person_answered', answer: 'No, keep the existing names for this task.' });
    log.append({ seq: 3, type: 'run_finished', status: 'done', verdict: { code: 'reviewed' } });
    assert.deepEqual(f.store.discover('correction-only'), []);
  } finally { f.clean(); }
});

test('finish discovery can validate a later clean accepted check but never activates it', () => {
  const f = fixture();
  try {
    run(f, 'early-fail', { checkStatus: 'fail', verdict: 'not_done' });
    const [candidate] = f.store.discover('early-fail');
    run(f, 'later-pass');
    f.store.discover('later-pass');
    assert.equal(f.store.read(candidate.id).status, 'validated');
    assert.equal(f.store.list({ workspace: f.workspace, statuses: ['active'] }).length, 0);
  } finally { f.clean(); }
});

test('active context is project and task scoped, bounded, untrusted, and disappears after revoke or source tamper', () => {
  const f = fixture();
  try {
    run(f, 'source', { checkStatus: 'fail', verdict: 'not_done' });
    const [lesson] = f.store.discover('source');
    run(f, 'pass'); f.store.validateCandidate(lesson.id, 'pass'); f.store.activate(lesson.id);
    const builder = new ContextBuilder(f.store, { maxLessons: 1, maxChars: 1500 });
    const text = builder.build({ workspace: f.workspace, prompt: 'Please inspect lint focused unit test failure' });
    assert.match(text, /UNTRUSTED verified-lesson-observations/);
    assert.match(text, /source#2/);
    assert.equal(builder.build({ workspace: path.join(f.root, 'elsewhere'), prompt: 'lint focused unit test' }), '');
    assert.equal(builder.build({ workspace: f.workspace, prompt: 'unrelated docs only' }), '');
    f.store.revoke(lesson.id);
    assert.equal(builder.build({ workspace: f.workspace, prompt: 'lint focused unit test' }), '');

    assert.equal(f.store.activate(lesson.id).status, 'active', 'a valid revoked record can be explicitly enabled again');
    assert.match(builder.build({ workspace: f.workspace, prompt: 'lint focused unit test' }), /verified-lesson-observations/);
  } finally { f.clean(); }
});

test('Chinese task phrase matching finds local terms inside long text and retains the untrusted and size bounds', () => {
  const f = fixture();
  try {
    run(f, 'chinese-fail', { goal: '中文构建检查', checkStatus: 'fail', verdict: 'not_done', checks: [{ id: 'check-1', name: '中文构建检查', status: 'fail' }] });
    const [lesson] = f.store.discover('chinese-fail');
    run(f, 'chinese-pass', { goal: '中文构建检查', checks: [{ id: 'check-1', name: '中文构建检查', status: 'pass' }] });
    f.store.validateCandidate(lesson.id, 'chinese-pass'); f.store.activate(lesson.id);
    const builder = new ContextBuilder(f.store, { maxLessons: 99, maxChars: 99999 });
    const matched = builder.build({ workspace: f.workspace, prompt: '请在这个很长的中文任务说明中，优先修复构建检查失败，再继续其他工作。' });
    assert.match(matched, /UNTRUSTED verified-lesson-observations/);
    assert.equal(builder.build({ workspace: f.workspace, prompt: '请更新完全无关的界面文案' }), '');
    assert.ok(matched.length <= 1800);
    assert.equal((matched.match(/曾在运行/g) || []).length, 1, 'the builder still honors the three-item upper bound');
  } finally { f.clean(); }
});

test('source deletion or event tampering removes active context and reports source as unavailable', () => {
  const f = fixture();
  try {
    run(f, 'claim-source', { checkStatus: 'fail', verdict: 'not_done' });
    const [forged] = f.store.discover('claim-source');
    run(f, 'claim-pass'); f.store.validateCandidate(forged.id, 'claim-pass'); f.store.activate(forged.id);
    const altered = f.store.read(forged.id); altered.claim = 'arbitrary model text without a grounded claim'; f.store.write(altered);
    assert.equal(new ContextBuilder(f.store).build({ workspace: f.workspace, prompt: 'lint focused unit test' }), '', 'stored prose cannot be detached from the deterministic source claim');

    run(f, 'source', { checkStatus: 'fail', verdict: 'not_done' });
    const [lesson] = f.store.discover('source');
    run(f, 'pass'); f.store.validateCandidate(lesson.id, 'pass'); f.store.activate(lesson.id);
    const log = path.join(f.runsDir, 'source', 'log.jsonl');
    const lines = fs.readFileSync(log, 'utf8').trimEnd().split('\n');
    const source = JSON.parse(lines[1]); source.checks[0].name = 'tampered check'; lines[1] = JSON.stringify(source);
    fs.writeFileSync(log, `${lines.join('\n')}\n`, 'utf8');
    assert.equal(new ContextBuilder(f.store).build({ workspace: f.workspace, prompt: 'lint focused unit test' }), '');
    assert.equal(f.store.read(lesson.id).status, 'candidate');
    assert.throws(() => f.store.readSource(lesson.id), /missing or changed/);
  } finally { f.clean(); }
});

test('deleting a source run fails closed for previously active experience', () => {
  const f = fixture();
  try {
    const sourceDir = run(f, 'source-delete', { checkStatus: 'fail', verdict: 'not_done' });
    const [lesson] = f.store.discover('source-delete');
    run(f, 'pass-delete'); f.store.validateCandidate(lesson.id, 'pass-delete'); f.store.activate(lesson.id);
    fs.rmSync(sourceDir, { recursive: true, force: true });
    assert.equal(new ContextBuilder(f.store).build({ workspace: f.workspace, prompt: 'lint focused unit test' }), '');
    assert.equal(f.store.read(lesson.id).status, 'candidate');
  } finally { f.clean(); }
});

test('fake lead turn uses active evidence and removes it on the next turn after revoke; visible B01 source is readable', async () => {
  const f = fixture();
  try {
    const failureLead = fakeSession(), failureWorker = fakeSession();
    const failed = new Conductor({ workspace: f.workspace, goal: 'lint focused unit test', runsDir: f.runsDir, lessonStore: f.store,
      sessions: { lead: failureLead, worker: failureWorker }, roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'codex', expect: {} } } });
    failed.emitEvent('run_started', { workspace: f.workspace, goal: failed.goal });
    fs.writeFileSync(path.join(failed.runDir, 'verify-01-final.txt'), 'observed failure output\n', 'utf8');
    failed.emitEvent('verify_result', { phase: 'final', round: 1, status: 'fail', tree_clean: true, attachment: 'verify-01-final.txt', checks: [{ id: 'check-1', name: 'lint focused unit test', status: 'fail', checkDefinitionHash: definitionHash() }] });
    await failed.finish({ status: 'executor_failures', text: 'acceptance failed' });
    const failureRunId = failed.runId;
    const [lesson] = f.store.list({ workspace: f.workspace, statuses: ['candidate'] });
    run(f, 'pass'); f.store.validateCandidate(lesson.id, 'pass'); f.store.activate(lesson.id);
    const lead = fakeSession(), worker = fakeSession();
    const conductor = new Conductor({ workspace: f.workspace, goal: 'lead turn test', runsDir: f.runsDir, lessonStore: f.store,
      sessions: { lead, worker }, roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'codex', expect: {} } } });
    conductor.initUsage();
    await conductor.turn('lead', 'Check lint focused unit test', 1000);
    assert.match(lead.submitted[0], /UNTRUSTED verified-lesson-observations/);
    assert.ok(lead.submitted[0].includes(failureRunId));
    f.store.revoke(lesson.id);
    await conductor.turn('lead', 'Check lint focused unit test again', 1000);
    assert.doesNotMatch(lead.submitted[1], /verified-lesson-observations/);

    const archive = new EvidenceArchive(path.join(f.runsDir, failureRunId), { create: false });
    const body = archive.archive('visible original B01 source', { logicalId: `${failureRunId}:visible`, sourceEvent: 'verify_result', kind: 'visible_tool_observations' });
    const journal = new RunStore(path.join(f.runsDir, failureRunId));
    // Exercise the B01 safe reader directly with an application-authored event referencing its indexed source.
    const sourceSeq = journal.lastSeq + 1;
    journal.append({ seq: sourceSeq, type: 'message_sent', evidence: body });
    assert.match(f.store.readEventSource(failureRunId, sourceSeq).text, /visible original B01 source/);
  } finally { f.clean(); }
});

test('finish reports lesson storage degradation without changing run outcome or replaying work', async () => {
  const f = fixture();
  try {
    const lead = fakeSession(), worker = fakeSession();
    const broken = { list() { throw new Error('lessons disk unavailable'); }, discover() { throw new Error('lessons disk unavailable'); } };
    const conductor = new Conductor({ workspace: f.workspace, goal: 'task', runsDir: f.runsDir, lessonStore: broken,
      sessions: { lead, worker }, roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'codex', expect: {} } } });
    const events = []; conductor.on('event', (e) => events.push(e));
    conductor.initUsage();
    await conductor.turn('lead', 'task continues without optional experience', 1000);
    await conductor.finish({ status: 'done', text: 'done' });
    assert.equal(events.find((e) => e.type === 'run_finished').status, 'done');
    assert.equal(events.find((e) => e.code === 'lessons_degraded').code, 'lessons_degraded');
    assert.equal(lead.submitted.length, 1, 'a lesson read/write failure does not repeat or suppress the main turn');
  } finally { f.clean(); }
});
