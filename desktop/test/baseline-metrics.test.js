'use strict';
require('../scripts/test-sandbox').root();

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const metrics = require('../scripts/baseline-metrics');

const repo = path.resolve(__dirname, '..', '..');
const tempRoot = require('../scripts/test-sandbox').root();
const iso = (ms) => new Date(ms).toISOString();
const baseTime = Date.parse('2026-10-01T12:00:00.000Z');

function event(type, seq, offsetMs = 0, fields = {}) {
  return { v: 1, seq, ts: iso(baseTime + offsetMs), type, ...fields };
}
function bytes(events) { return Buffer.from(events.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8'); }
function makeRun(id, report, extra = []) {
  const events = [event('run_started', 1), event('executor_started', 2, 10, { round: 1, task: 'work' })];
  if (report === 'missing') events.push(event('executor_finished', 3, 20, { round: 1, ok: true }));
  else if (report !== 'open') events.push(event('executor_finished', 3, 20, { round: 1, ok: true, report }));
  events.push(...extra);
  events.push(event('run_finished', events.length + 1, 30, { status: 'done', changed_files: [] }));
  return { id, events };
}
function build(items) {
  const loaded = items.map(({ id, events, raw, state }) => metrics.prepareBuffer(id, raw || bytes(events), state));
  const ids = loaded.map((item) => item.id).sort();
  const manifest = {
    schemaVersion: 1,
    metricDefinitionVersion: metrics.METRIC_VERSION,
    selection: { method: 'test-fixed-set', excludedRunIds: [], runIds: ids },
    inputs: loaded.map((item) => ({ runId: item.id, log: { bytes: item.bytes.length, sha256: crypto.createHash('sha256').update(item.bytes).digest('hex') }, state: item.state })),
  };
  return metrics.buildMetrics(loaded, manifest);
}
function createTemp(t) {
  fs.mkdirSync(tempRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(tempRoot, 'baseline-metrics-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function writeFixtureRun(runsDir, id, events) {
  const dir = path.join(runsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'log.jsonl'), bytes(events));
}
function invoke(args) {
  const chunks = [];
  const exitCode = metrics.main(args, {
    workspaceRoot: tempRoot,
    stdout: { write(value) { chunks.push(Buffer.from(value)); } },
  });
  return { status: exitCode, stdout: Buffer.concat(chunks) };
}

test('substantial run threshold is exactly 300000 ms and ISO offsets normalize to the same instant', () => {
  const start = Date.parse('2026-10-01T12:00:00Z');
  const row = (id, duration, startText = iso(start)) => metrics.analyseBytes(id, bytes([
    { v: 1, seq: 1, ts: startText, type: 'run_started' },
    event('run_finished', 2, duration, { status: 'done' }),
  ]));
  assert.equal(row('before', 299999).substantive, false);
  assert.equal(row('exact', 300000).substantive, true);
  assert.equal(row('after', 300001).substantive, true);
  assert.equal(row('offset', 300000, '2026-10-01T08:00:00-04:00').wallMs, 300000);
});

test('blank report, missing/non-string report, and an open Worker turn remain distinct', () => {
  const blank = makeRun('blank', '');
  const missing = makeRun('missing', 'missing');
  const nonString = makeRun('non-string', { report: 'object' });
  const open = makeRun('open', 'open');
  const result = build([blank, missing, nonString, open]).metrics.emptyWorkerReport;
  assert.equal(result.independentRun.numerator, 1);
  assert.equal(result.independentRun.denominator, 4);
  assert.equal(result.completedWorkerEvents.emptyKinds.blankString, 1);
  assert.equal(result.completedWorkerEvents.emptyKinds.missing, 1);
  assert.equal(result.completedWorkerEvents.emptyKinds.nonString, 1);
  assert.equal(result.openWorkerTurns.count, 1);
  assert.equal(result.oldForensicsCompatibility.runCount, 2);

  const replaced = makeRun('replaced-start', 'open');
  replaced.events.splice(-1, 0, event('executor_started', 20, 25, { round: 2, task: 'still running' }));
  replaced.events.at(-1).seq = 21;
  replaced.events.at(-2).seq = 20;
  const replacementBuild = build([replaced]);
  const replacementMetrics = replacementBuild.metrics.emptyWorkerReport;
  assert.equal(replacementMetrics.openWorkerTurns.count, 2);
  assert.equal(replacementMetrics.workerPairCoverage.unquantifiableWorkerPairCount, 0);
  assert.equal(replacementBuild.diagnostics.filter((item) => item.code === 'worker_start_replaced_unclosed').length, 1);

  const malformedPairs = [
    event('executor_finished', 1, 0, { round: 1, report: 'orphan' }),
    event('executor_started', 2, 1, { round: 2 }),
    event('executor_finished', 3, 2, { round: 3, report: 'wrong round' }),
    event('executor_started', 4, 3, {}),
    event('executor_finished', 5, 4, { round: 4, report: 'missing start round' }),
  ];
  const malformedPairBuild = build([{ id: 'malformed-pairs', events: malformedPairs }]);
  assert.equal(malformedPairBuild.metrics.emptyWorkerReport.workerPairCoverage.orphanFinishEventCount, 1);
  assert.equal(malformedPairBuild.metrics.emptyWorkerReport.workerPairCoverage.roundMismatchCount, 1);
  assert.equal(malformedPairBuild.metrics.emptyWorkerReport.workerPairCoverage.missingRoundPairCount, 1);
  assert.equal(malformedPairBuild.metrics.emptyWorkerReport.pairedWorkerTurnCount, 0);
  assert.equal(malformedPairBuild.metrics.emptyWorkerReport.coreCompletedWorkerTurns, null);
  assert(malformedPairBuild.diagnostics.some((item) => item.code === 'orphan_executor_finished'));
  assert(malformedPairBuild.diagnostics.some((item) => item.code === 'worker_turn_round_mismatch'));
  assert(malformedPairBuild.diagnostics.some((item) => item.code === 'worker_turn_missing_round'));

  const mixed = [
    event('run_started', 1),
    event('executor_started', 2, 1, { round: 1 }),
    event('executor_finished', 3, 2, { round: 1, report: '' }),
    event('executor_started', 4, 3, { round: 2 }),
    event('executor_finished', 5, 4, { round: 2, report: 'non-empty' }),
    event('run_finished', 6, 5, { status: 'done' }),
  ];
  const mixedResult = build([{ id: 'mixed-reports', events: mixed }]).metrics.emptyWorkerReport;
  assert.equal(mixedResult.oldForensicsCompatibility.blankEventCount, 1);
  assert.deepEqual(mixedResult.oldForensicsCompatibility.evidence, [{ runId: 'mixed-reports', seq: 3, type: 'executor_finished' }]);
});

test('done verification separates no result, latest failure after pass, and final-tree review unknown', () => {
  const noApp = makeRun('no-app', 'ok');
  const noAppRows = noApp.events;
  noAppRows.splice(-1, 0, event('executor_started', 10, 21, { round: 2, task: 'follow-up' }));
  noAppRows.at(-1).seq = 11;
  noAppRows.at(-2).seq = 10;
  const failed = makeRun('old-pass-new-fail', 'ok');
  failed.events.splice(-1, 0,
    event('verify_result', 10, 22, { phase: 'final', round: 1, status: 'pass' }),
    event('verify_started', 11, 23, { phase: 'final', round: 2 }),
    event('verify_result', 12, 24, { phase: 'final', round: 2, status: 'fail' }));
  failed.events.at(-1).seq = 13;
  failed.events.at(-2).seq = 12;
  const pass = makeRun('pass-unbound', 'ok');
  pass.events.splice(-1, 0, event('verify_result', 10, 22, { phase: 'final', round: 1, status: 'pass', tree_clean: true }));
  pass.events.at(-1).seq = 11;
  pass.events.at(-2).seq = 10;
  const missingAfterPass = makeRun('old-pass-new-check-missing', 'ok');
  missingAfterPass.events.splice(-1, 0,
    event('verify_result', 10, 22, { phase: 'final', round: 1, status: 'pass' }),
    event('verify_started', 11, 23, { phase: 'final', round: 2 }));
  missingAfterPass.events.at(-1).seq = 12;
  missingAfterPass.events.at(-2).seq = 11;
  const missingStatus = makeRun('missing-verify-status', 'ok');
  missingStatus.events.splice(-1, 0, event('verify_result', 10, 22, { phase: 'final', round: 1 }));
  missingStatus.events.at(-1).seq = 11;
  missingStatus.events.at(-2).seq = 10;
  const result = build([noApp, failed, pass, missingAfterPass, missingStatus]).metrics.doneWithoutCredibleVerification;
  assert.equal(result.noAppAcceptanceCount, 1);
  assert.equal(result.latestFailedCount, 1);
  assert.equal(result.latestAppCheckMissingCount, 3);
  assert.equal(result.missingVerifyStatusCount, 1);
  assert.equal(result.historicalPassOnlyCount, 2);
  assert.equal(result.finalTreeBindingOrLeadReviewUnknownCount, 3);
  assert.equal(result.wideProxy.numerator, 1);
  assert.equal(result.wideProxy.unknownCount, 1);
  assert.equal(result.formal.unknownCount, 5);
  assert.equal(result.formal.numerator, null);

  const timeout = makeRun('latest-timeout', 'ok');
  timeout.events.splice(-1, 0, event('verify_result', 10, 22, { status: 'timeout' }));
  timeout.events.at(-1).seq = 11;
  timeout.events.at(-2).seq = 10;
  const errored = makeRun('latest-error', 'ok');
  errored.events.splice(-1, 0, event('verify_result', 10, 22, { status: 'error' }));
  errored.events.at(-1).seq = 11;
  errored.events.at(-2).seq = 10;
  const pendingAfterPass = makeRun('pass-then-pending', 'ok');
  pendingAfterPass.events.splice(-1, 0,
    event('verify_result', 10, 22, { status: 'pass' }),
    event('verify_started', 11, 23, {}));
  pendingAfterPass.events.at(-1).seq = 12;
  pendingAfterPass.events.at(-2).seq = 11;
  const statuses = build([timeout, errored, pendingAfterPass]).metrics.doneWithoutCredibleVerification;
  assert.equal(statuses.latestTimeoutCount, 1);
  assert.equal(statuses.latestErrorCount, 1);
  assert.equal(statuses.latestIncompleteCount, 1);
  assert.equal(statuses.historicalPassOnlyCount, 1);
});

test('logical Lead rounds close on acceptance, exact three-invalid exhaustion, or unknown incomplete evidence', () => {
  const accepted = [
    event('leader_started', 1, 0, { round: 1 }), event('notice', 2, 1, { code: 'invalid_decision' }),
    event('leader_started', 3, 2, { round: 1 }), event('notice', 4, 3, { code: 'invalid_decision' }),
    event('leader_started', 5, 4, { round: 1 }), event('leader_decision', 6, 5, { round: 1, decision: 'delegate' }),
  ];
  const exhausted = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    exhausted.push(event('leader_started', attempt * 2 + 1, attempt * 2, { round: 2 }));
    exhausted.push(event('notice', attempt * 2 + 2, attempt * 2 + 1, { code: 'invalid_decision' }));
  }
  const incomplete = [event('leader_started', 1, 0, { round: 3 }), event('notice', 2, 1, { code: 'invalid_decision' })];
  const roundMismatch = [event('leader_started', 1, 0, { round: 4 }), event('leader_decision', 2, 1, { round: 5 })];
  const missingRound = [event('leader_started', 1, 0), event('leader_decision', 2, 1, { round: 1 })];
  const orphaned = [event('notice', 1, 0, { code: 'invalid_decision' }), event('leader_decision', 2, 1, { round: 1 })];
  assert.equal(metrics.rebuildLeadRounds({ rows: accepted.map((event) => ({ event })) }).groups[0].result, 'accepted');
  assert.equal(metrics.rebuildLeadRounds({ rows: exhausted.map((event) => ({ event })) }).groups[0].result, 'reask_exhausted');
  assert.equal(metrics.rebuildLeadRounds({ rows: incomplete.map((event) => ({ event })) }).groups[0].result, 'unknown');
  assert.equal(metrics.rebuildLeadRounds({ rows: roundMismatch.map((event) => ({ event })) }).groups[0].result, 'unknown');
  assert.equal(metrics.rebuildLeadRounds({ rows: missingRound.map((event) => ({ event })) }).groups[0].result, 'unknown');
  const orphanResult = metrics.rebuildLeadRounds({ rows: orphaned.map((event) => ({ event })) });
  assert.equal(orphanResult.orphanNotices, 1);
  assert.equal(orphanResult.orphanDecisions, 1);
});

test('activity cutoff uses strict 180000 ms and ignores non-Worker activity roles', () => {
  const makeActivity = (id, distance, role) => {
    const start = event('executor_started', 1, 0, { round: 1 });
    const activity = event('agent_progress', 2, 300000 - distance, { role, text: 'redacted fixture text' });
    const finish = event('executor_finished', 3, 300000, { round: 1, problems: ['no reply within worker limit'], report: '' });
    const run = metrics.analyseBytes(id, bytes([start, activity, finish]));
    return metrics.assessActivity(run);
  };
  assert.equal(makeActivity('under', 179999, 'worker').cutoff, 1);
  assert.equal(makeActivity('boundary', 180000, 'worker').cutoff, 0);
  assert.equal(makeActivity('wrong-role', 1000, 'lead').unknown, 1);
  const pair = makeActivity('locator-pair', 1000, 'worker');
  assert.deepEqual(pair.cutoffEvidence[0], {
    finish: { runId: 'locator-pair', seq: 3, type: 'executor_finished' },
    lastWorkerActivity: { runId: 'locator-pair', seq: 2, type: 'agent_progress' },
  });
});

test('timestamp boundaries and interior anomalies make formal spans unknown without losing compatibility spans', () => {
  const missingFirst = [
    { v: 1, seq: 1, type: 'run_started' },
    event('run_finished', 2, 300000, { status: 'done' }),
  ];
  const missingLast = [event('run_started', 1), { v: 1, seq: 2, type: 'run_finished', status: 'done' }];
  const missingInterior = [event('run_started', 1), { v: 1, seq: 2, type: 'notice' }, event('run_finished', 3, 300000, { status: 'done' })];
  const reversedInterior = [event('run_started', 1), event('notice', 2, 200000), event('notice', 3, 100000), event('run_finished', 4, 300000, { status: 'done' })];
  const invalidClosedWorker = [
    event('run_started', 1),
    event('executor_started', 2, 1, { round: 1 }),
    { v: 1, seq: 3, ts: 'not-a-date', type: 'executor_finished', round: 1, report: '' },
    event('run_finished', 4, 300000, { status: 'done' }),
  ];
  const first = metrics.analyseBytes('missing-first-ts', bytes(missingFirst));
  const last = metrics.analyseBytes('missing-last-ts', bytes(missingLast));
  const interior = metrics.analyseBytes('missing-interior-ts', bytes(missingInterior));
  const reversed = metrics.analyseBytes('reversed-interior-ts', bytes(reversedInterior));
  const closed = metrics.analyseBytes('invalid-worker-ts', bytes(invalidClosedWorker));
  assert.equal(first.substantive, null);
  assert.equal(first.compatibilityWallMs, null);
  assert.equal(last.substantive, null);
  assert.equal(interior.substantive, null);
  assert.equal(interior.compatibilityWallMs, 300000);
  assert.equal(reversed.substantive, null);
  assert.equal(reversed.compatibilityWallMs, 300000);
  assert.equal(closed.analysisFallbackCode, 'core_analysis_invalid_timestamp');
  assert.equal(closed.substantive, null);
  assert.equal(closed.turnPairs.completed.length, 1);
});

test('missing state is diagnostic; bad JSON, duplicate finish, and duplicate seq are visible', () => {
  const missingStart = bytes([event('notice', 1, 0, { code: 'sample' })]);
  const duplicateFinish = bytes([event('run_started', 1), event('run_finished', 2, 1, { status: 'done' }), event('run_finished', 3, 2, { status: 'done' })]);
  const duplicateSeq = bytes([event('run_started', 1), event('notice', 1, 1, { code: 'sample' })]);
  const malformed = Buffer.concat([bytes([event('run_started', 1)]), Buffer.from('{bad json}\n')]);
  const result = build([
    { id: 'missing-start', raw: missingStart },
    { id: 'duplicate-finish', raw: duplicateFinish },
    { id: 'duplicate-seq', raw: duplicateSeq },
    { id: 'bad-json', raw: malformed },
    { id: 'project-scan-fixture', raw: bytes([event('boundary_check', 1)]) },
  ]);
  const codes = new Set(result.diagnostics.map((item) => item.code));
  assert(codes.has('missing_run_started'));
  assert(codes.has('duplicate_run_finished'));
  assert(codes.has('duplicate_seq'));
  assert(codes.has('bad_json_line'));
  assert(codes.has('nonstandard_project_scan_run_excluded'));
  assert.equal(result.runs.every((row) => row.stateQuality === 'missing'), true);
  assert.equal(result.cohort.invalidLogRunCount, 2);
  assert.equal(result.cohort.nonstandardRunCount, 1);
  assert.equal(result.metrics.substantialRunCause.invalidLogRunCount, 2);
  assert.equal(result.metrics.substantialRunCause.excludedNonstandardRunCount, 1);
  assert.equal(result.metrics.invalidLeadDecision.unknownRoundCount, 0);
  assert.equal(result.metrics.invalidLeadDecision.invalidLogRunCount, 2);
  assert.equal(result.metrics.activeWorkerCutoff.invalidLogRunCount, 2);
});

test('manifest rejects traversal IDs and repeated CLI output is byte-stable; changed input fails replay', (t) => {
  const temp = createTemp(t);
  const runs = path.join(temp, 'runs');
  const runsAlt = path.join(temp, 'runs-alt');
  const evidence = path.join(temp, 'input-manifest.json');
  fs.mkdirSync(runs, { recursive: true });
  const baselineEvents = [event('run_started', 1), event('run_finished', 2, 300000, { status: 'done', changed_files: [] })];
  writeFixtureRun(runs, 'zeta-01', baselineEvents);
  writeFixtureRun(runs, '20261021-230933-872000', [event('run_started', 1), event('run_finished', 2, 1, { status: 'stopped' })]);
  writeFixtureRun(runs, 'baseline-01', baselineEvents);
  writeFixtureRun(runs, 'alpha-01', baselineEvents);
  const create = invoke(['--runs', runs, '--exclude', '20261021-230933-872000', '--write-manifest', evidence]);
  assert.equal(create.status, 0, create.stdout.toString('utf8'));
  const replayArgs = ['--runs', runs, '--manifest', evidence];
  const first = invoke(replayArgs);
  const second = invoke(replayArgs);
  assert.equal(first.status, 0, first.stdout.toString('utf8'));
  assert.equal(second.status, 0, second.stdout.toString('utf8'));
  assert.deepEqual(first.stdout, second.stdout);
  const manifest = JSON.parse(fs.readFileSync(evidence, 'utf8'));
  assert.deepEqual(manifest.selection.runIds, ['alpha-01', 'baseline-01', 'zeta-01']);
  fs.mkdirSync(runsAlt, { recursive: true });
  for (const id of manifest.selection.runIds) writeFixtureRun(runsAlt, id, baselineEvents);
  const otherRoot = invoke(['--runs', runsAlt, '--manifest', evidence]);
  assert.deepEqual(first.stdout, otherRoot.stdout);
  fs.appendFileSync(path.join(runs, 'baseline-01', 'log.jsonl'), Buffer.from(' '));
  const changed = invoke(replayArgs);
  assert.equal(changed.status, 2);
  assert.equal(JSON.parse(changed.stdout.toString('utf8')).error.code, 'manifest_mismatch');

  const unsafeManifest = path.join(temp, 'unsafe.json');
  fs.writeFileSync(unsafeManifest, JSON.stringify({ schemaVersion: 1, metricDefinitionVersion: metrics.METRIC_VERSION, selection: { runIds: ['../escape'] }, inputs: [] }));
  const unsafe = invoke(['--runs', runs, '--manifest', unsafeManifest]);
  assert.equal(unsafe.status, 2);
  assert.equal(JSON.parse(unsafe.stdout.toString('utf8')).error.code, 'manifest_invalid');

  const cwdManifest = path.join(temp, 'cwd-manifest.json');
  const cwdOutput = path.join(temp, 'cwd-output.json');
  const cwdArgs = ['--runs', runs, '--exclude', '20261021-230933-872000', '--write-manifest', cwdManifest, '--output', cwdOutput];
  assert.equal(metrics.assertWorkspaceOutput(cwdManifest.toUpperCase(), tempRoot), path.resolve(cwdManifest.toUpperCase()));
  assert.throws(() => metrics.assertWorkspaceOutput(cwdManifest), error => error.code === 'unsafe_output_path');
  assert.throws(() => metrics.assertWorkspaceOutput(path.resolve(repo, '..', 'outside-workspace.json')), (error) => error.code === 'unsafe_output_path');
  const originalCwd = process.cwd();
  try {
    process.chdir(repo);
    const fromRoot = invoke(cwdArgs);
    assert.equal(fromRoot.status, 0, fromRoot.stdout.toString('utf8'));
    const refuseOverwrite = invoke(cwdArgs);
    assert.equal(refuseOverwrite.status, 2);
    assert.equal(JSON.parse(refuseOverwrite.stdout.toString('utf8')).error.code, 'manifest_output_exists');
    fs.rmSync(cwdManifest);
    fs.rmSync(cwdOutput);
    process.chdir(path.join(repo, 'desktop'));
    const fromDesktop = invoke(cwdArgs);
    assert.equal(fromDesktop.status, 0, fromDesktop.stdout.toString('utf8'));
  } finally {
    process.chdir(originalCwd);
    for (const file of [cwdManifest, cwdOutput]) if (fs.existsSync(file)) fs.rmSync(file);
  }

  for (const args of [
    ['--output'], ['--output', '--help'], ['--output', '-h'], ['--manifest'], ['--manifest', '--runs'],
    ['--write-manifest'], ['--write-manifest', '--output'], ['--runs'], ['--runs', '--exclude'],
    ['--exclude'], ['--exclude', '--runs'], ['--exclude', 'undefined'],
  ]) {
    const invalid = invoke(args);
    assert.equal(invalid.status, 2);
    assert.equal(JSON.parse(invalid.stdout.toString('utf8')).error.code, 'usage_error');
  }
  for (const args of [['--output', null], ['--manifest', 7], ['--runs', {}], ['--exclude', null], ['--write-manifest', false]]) {
    assert.throws(() => metrics.parseArgs(args), (error) => error.code === 'usage_error');
  }
});

test('changed_files candidates remain lower bounds when the source list is truncated', () => {
  const events = [
    event('run_started', 1),
    event('run_finished', 2, 10, { status: 'done', changed_files: ['desktop/src/a.js', 'docs/readme.md'], changed_count: 250 }),
  ];
  const result = build([{ id: 'truncated-files', events }]).metrics.unauthorizedAppChange;
  assert.equal(result.appPathCandidateRuns, 1);
  assert.equal(result.appPathCandidateEntries, 1);
  assert.equal(result.changedFilesTruncatedRuns, 1);
  assert.equal(result.formalUnauthorizedCount, null);
});

test('invalid and nonstandard logs stay outside Worker turn and logical Lead round unknown units', () => {
  const eligibleOpen = [event('run_started', 1), event('executor_started', 2, 1, { round: 1 })];
  const invalid = [
    event('run_started', 1),
    event('executor_started', 1, 1, { round: 2 }),
    event('leader_started', 2, 2, { round: 2 }),
    event('notice', 3, 3, { code: 'invalid_decision' }),
  ];
  const nonstandard = [event('executor_started', 1, 0, { round: 3 }), event('leader_started', 2, 1, { round: 3 })];
  const result = build([
    { id: 'eligible-open', events: eligibleOpen },
    { id: 'invalid-open', raw: bytes(invalid) },
    { id: 'project-scan-open', events: nonstandard },
  ]);
  assert.equal(result.cohort.eligibleRunCount, 1);
  assert.equal(result.cohort.invalidLogRunCount, 1);
  assert.equal(result.cohort.nonstandardRunCount, 1);
  assert.equal(result.metrics.emptyWorkerReport.openWorkerTurns.count, 1);
  assert.equal(result.metrics.emptyWorkerReport.workerPairCoverage.invalidLogRunCount, 1);
  assert.equal(result.metrics.emptyWorkerReport.workerPairCoverage.excludedNonstandardRunCount, 1);
  assert.equal(result.metrics.invalidLeadDecision.leadInvocationCount, 0);
  assert.equal(result.metrics.invalidLeadDecision.unknownRoundCount, 0);
  assert.equal(result.metrics.invalidLeadDecision.invalidLogRunCount, 1);
  assert.equal(result.metrics.invalidLeadDecision.excludedNonstandardRunCount, 1);
  assert.equal(result.metrics.activeWorkerCutoff.openWorkerTurns, 1);
  assert.equal(result.metrics.activeWorkerCutoff.unknownWorkerTurns, 1);
});

