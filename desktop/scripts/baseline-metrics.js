'use strict';

// Stable, read-only T01 metrics over immutable run-log snapshots.
// Keep this as an adapter over run-forensics: parsing/analysis stays in the shared core.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { analyseSnapshot, canonicalRun, listRuns } = require('../src/run-forensics');

const METRIC_VERSION = 't01-baseline-v2';
const SUBSTANTIAL_MS = 300000;
const ACTIVE_BEFORE_MS = 180000;
const INVALID_DECISION = 'invalid_decision';
const DEFAULT_RUNS = path.resolve(__dirname, '..', '..', 'runs');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KNOWN_STATUSES = new Set(['done', 'blocked', 'stopped', 'error', 'executor_failures', 'quota', 'max_rounds', 'stagnation', 'transport_error']);
const TEST_TASK_RE = /\b(npm (--prefix \S+ )?(run )?test|pytest|unittest|node --test|go test|cargo test)\b/i;
const CODEPOINT_ORDER = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function stableJson(value) { return `${JSON.stringify(value, null, 2)}\n`; }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function sortIds(ids) { return [...ids].sort(CODEPOINT_ORDER); }
function hasOwn(value, key) { return Object.prototype.hasOwnProperty.call(value, key); }
function parseTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function safeStatus(value) { return typeof value === 'string' && KNOWN_STATUSES.has(value) ? value : (value == null ? 'unknown' : 'other'); }
function safeVerificationStatus(value) {
  return typeof value === 'string' && ['pass', 'fail', 'failed', 'na', 'timeout', 'error', 'skipped'].includes(value) ? value : (value == null ? 'missing' : 'other');
}

function validateBytes(bytes) {
  const events = [];
  const badLines = [];
  const seqLines = new Map();
  const duplicateSeq = [];
  let missingSeqCount = 0;
  let lineNo = 0;
  for (const line of bytes.toString('utf8').split('\n')) {
    lineNo++;
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { badLines.push({ line: lineNo, code: 'bad_json_line' }); continue; }
    if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string' || !event.type) {
      badLines.push({ line: lineNo, code: 'missing_event_type' });
      continue;
    }
    const row = { event, line: lineNo };
    events.push(row);
    if (Number.isSafeInteger(event.seq)) {
      if (seqLines.has(event.seq)) duplicateSeq.push({ seq: event.seq, firstLine: seqLines.get(event.seq), duplicateLine: lineNo });
      else seqLines.set(event.seq, lineNo);
    } else missingSeqCount++;
  }
  return { events, badLines, duplicateSeq, missingSeqCount };
}

function locator(runId, row) {
  const event = row.event;
  return Number.isSafeInteger(event.seq)
    ? { runId, seq: event.seq, type: event.type }
    : { runId, line: row.line, type: event.type };
}

function readStateMeta(runDir) {
  for (const name of ['state.json', 'state.json.bak']) {
    const file = path.join(runDir, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      const error = new Error('unsafe state');
      error.code = 'UNSAFE_STATE';
      throw error;
    }
    const bytes = fs.readFileSync(file);
    let validJson = true;
    try { const parsed = JSON.parse(bytes.toString('utf8')); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) validJson = false; } catch { validJson = false; }
    return { kind: name, bytes: bytes.length, sha256: sha256(bytes), quality: validJson ? 'valid_json' : 'bad_json' };
  }
  return { kind: 'missing', bytes: null, sha256: null, quality: 'missing' };
}

function safeAnalyseSnapshot(bytes, id, validation) {
  try {
    return { analysis: analyseSnapshot(bytes, id), fallbackCode: null };
  } catch {
    // Some core paths call Date#toISOString for closed turns. A bad source timestamp
    // can throw RangeError. Keep the raw Buffer for the one attempted core analysis
    // and hash; use a neutral analysis result rather than reparsing modified bytes.
    const hasBadTimestamp = validation.events.some(({ event }) => parseTimestamp(event.ts) === null);
    return {
      analysis: { finished: null, turns: [], wall: null, findings: [] },
      fallbackCode: hasBadTimestamp ? 'core_analysis_invalid_timestamp' : 'core_analysis_failed',
    };
  }
}

function loadOne(runsDir, id) {
  const canonical = canonicalRun(runsDir, id);
  // The only log read: parsing, shared-core analysis, and the digest all use this Buffer.
  const bytes = fs.readFileSync(canonical.file);
  const validation = validateBytes(bytes);
  const analysed = safeAnalyseSnapshot(bytes, id, validation);
  const state = readStateMeta(canonical.dir);
  return { id, bytes, validation, analysis: analysed.analysis, analysisFallbackCode: analysed.fallbackCode, state };
}

function prepareBuffer(id, bytes, state = { kind: 'missing', bytes: null, sha256: null, quality: 'missing' }) {
  const validation = validateBytes(bytes);
  const analysed = safeAnalyseSnapshot(bytes, id, validation);
  return { id, bytes, validation, analysis: analysed.analysis, analysisFallbackCode: analysed.fallbackCode, state };
}

function makeManifest(selection, loaded) {
  return {
    schemaVersion: 1,
    metricDefinitionVersion: METRIC_VERSION,
    selection,
    inputs: loaded.map((item) => ({
      runId: item.id,
      log: { bytes: item.bytes.length, sha256: sha256(item.bytes) },
      state: item.state,
    })),
  };
}

function fileErrorCode(error) {
  if (error && error.code === 'EACCES') return 'read_denied';
  if (error && error.code === 'ENOENT') return 'input_missing';
  if (error && error.code === 'UNSAFE_STATE') return 'unsafe_state_path';
  if (error && /directory|linked|symlink|invalid run id|too large/i.test(error.message || '')) return 'unsafe_run_path';
  return 'input_unavailable';
}

function readManifest(manifestPath) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { throw Object.assign(new Error('manifest cannot be parsed'), { code: 'manifest_invalid' }); }
  if (!manifest || manifest.schemaVersion !== 1 || manifest.metricDefinitionVersion !== METRIC_VERSION || !manifest.selection || !Array.isArray(manifest.selection.runIds) || !Array.isArray(manifest.inputs)) {
    throw Object.assign(new Error('manifest schema is unsupported'), { code: 'manifest_invalid' });
  }
  const ids = manifest.selection.runIds;
  if (ids.some((id) => typeof id !== 'string' || !ID_RE.test(id)) || new Set(ids).size !== ids.length || JSON.stringify(ids) !== JSON.stringify(sortIds(ids))) {
    throw Object.assign(new Error('manifest run set is invalid'), { code: 'manifest_invalid' });
  }
  if (manifest.selection.excludedUnsafeCandidates !== undefined && (!Array.isArray(manifest.selection.excludedUnsafeCandidates) || manifest.selection.excludedUnsafeCandidates.some((item) => !item || item.code !== 'unsafe_run_path_excluded' || typeof item.runId !== 'string' || !ID_RE.test(item.runId)))) {
    throw Object.assign(new Error('manifest diagnostics are invalid'), { code: 'manifest_invalid' });
  }
  if (manifest.inputs.length !== ids.length || manifest.inputs.some((item, index) => !item || item.runId !== ids[index] || !item.log || !Number.isSafeInteger(item.log.bytes) || !/^[a-f0-9]{64}$/.test(item.log.sha256) || !item.state)) {
    throw Object.assign(new Error('manifest input table is invalid'), { code: 'manifest_invalid' });
  }
  return manifest;
}

function collectRuns(runsDir, ids, expectedInputs) {
  const loaded = [];
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    let item;
    try { item = loadOne(runsDir, id); } catch (error) {
      return { error: { code: fileErrorCode(error), runId: id }, loaded: [] };
    }
    if (expectedInputs) {
      const expected = expectedInputs[index];
      if (item.bytes.length !== expected.log.bytes) return { error: { code: 'manifest_mismatch', runId: id, part: 'log_length' }, loaded: [] };
      if (sha256(item.bytes) !== expected.log.sha256) return { error: { code: 'manifest_mismatch', runId: id, part: 'log_sha256' }, loaded: [] };
      if (JSON.stringify(item.state) !== JSON.stringify(expected.state)) return { error: { code: 'manifest_mismatch', runId: id, part: 'state_snapshot' }, loaded: [] };
    }
    loaded.push(item);
  }
  return { loaded };
}

function scanUnsafeCandidates(runsDir, included) {
  const diagnostics = [];
  let root;
  try { root = fs.realpathSync.native(path.resolve(runsDir)); } catch (error) { return [{ code: fileErrorCode(error), runId: null }]; }
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (error) { return [{ code: fileErrorCode(error), runId: null }]; }
  entries.sort((a, b) => CODEPOINT_ORDER(a.name, b.name));
  for (const entry of entries) {
    if (!ID_RE.test(entry.name) || included.has(entry.name)) continue;
    if (entry.isSymbolicLink()) { diagnostics.push({ code: 'unsafe_run_path_excluded', runId: entry.name }); continue; }
    if (!entry.isDirectory()) continue;
    const log = path.join(root, entry.name, 'log.jsonl');
    let logStat;
    try { logStat = fs.lstatSync(log); } catch (error) { if (error.code === 'ENOENT') continue; diagnostics.push({ code: 'unsafe_run_path_excluded', runId: entry.name }); continue; }
    if (!logStat.isFile() || logStat.isSymbolicLink()) { diagnostics.push({ code: 'unsafe_run_path_excluded', runId: entry.name }); continue; }
    try { canonicalRun(root, entry.name); } catch { diagnostics.push({ code: 'unsafe_run_path_excluded', runId: entry.name }); }
  }
  return diagnostics;
}

function createSnapshot(runsDir, excludedIds) {
  let ids;
  try { ids = sortIds(listRuns(runsDir)); } catch (error) { return { error: { code: fileErrorCode(error), runId: null } }; }
  const excluded = new Set(excludedIds);
  const selected = ids.filter((id) => !excluded.has(id));
  const result = collectRuns(runsDir, selected);
  if (result.error) return result;
  const diagnostics = scanUnsafeCandidates(runsDir, new Set(ids));
  const selection = { method: 'run-forensics-listRuns-minus-explicit-exclusions', excludedRunIds: sortIds([...excluded]), runIds: selected, excludedUnsafeCandidates: diagnostics };
  const manifest = makeManifest(selection, result.loaded);
  return { loaded: result.loaded, manifest, diagnostics };
}

function assessRun(item) {
  const { id, validation, analysis, analysisFallbackCode, state } = item;
  const rows = validation.events;
  const eventTypes = rows.map((row) => row.event.type);
  const starts = rows.filter((row) => row.event.type === 'run_started');
  const finishes = rows.filter((row) => row.event.type === 'run_finished');
  const timestamps = rows.map((row) => parseTimestamp(row.event.ts));
  const firstTs = timestamps.length ? timestamps[0] : null;
  const lastTs = timestamps.length ? timestamps[timestamps.length - 1] : null;
  const timestampOrderDecreased = timestamps.some((value, index) => value !== null && index > 0 && timestamps[index - 1] !== null && value < timestamps[index - 1]);
  const missingTimestampCount = timestamps.filter((value) => value === null).length;
  const compatibilityWallMs = firstTs === null || lastTs === null ? null : lastTs - firstTs;
  const edgeSpanValid = compatibilityWallMs !== null && Number.isFinite(compatibilityWallMs) && compatibilityWallMs >= 0;
  const wallMs = edgeSpanValid && missingTimestampCount === 0 && !timestampOrderDecreased ? compatibilityWallMs : null;
  let spanUnknownReason = null;
  if (firstTs === null || lastTs === null) spanUnknownReason = 'missing_or_invalid_edge_timestamp';
  else if (compatibilityWallMs < 0) spanUnknownReason = 'negative_edge_span';
  else if (missingTimestampCount > 0) spanUnknownReason = 'missing_or_invalid_event_timestamp';
  else if (timestampOrderDecreased) spanUnknownReason = 'event_timestamp_order_decreased';
  const standardId = !id.startsWith('project-scan-');
  const structurallyUsable = validation.badLines.length === 0 && validation.duplicateSeq.length === 0;
  const metricEligible = standardId && structurallyUsable;
  const finish = finishes.length ? finishes.at(-1).event : analysis.finished || null;
  const status = finish ? safeStatus(finish.status) : null;
  let substantive = null;
  if (wallMs !== null) substantive = wallMs >= SUBSTANTIAL_MS;
  const workerStarts = rows.filter((row) => row.event.type === 'executor_started');
  const workerFinishes = rows.filter((row) => row.event.type === 'executor_finished');
  const turnPairs = workerTurnRows({ rows });
  const corePairingAmbiguous = turnPairs.replacedStarts.length > 0 || turnPairs.orphanFinishes.length > 0 || turnPairs.unquantifiablePairs.length > 0;
  const coreCompletedWorkerTurns = analysisFallbackCode || corePairingAmbiguous ? null : analysis.turns.filter((turn) => turn.role === 'worker').length;
  const emptyKinds = { blankString: 0, missing: 0, nonString: 0, nonBlankString: 0 };
  let legacyEmptyCount = 0;
  for (const row of workerFinishes) {
    const event = row.event;
    if (!hasOwn(event, 'report')) emptyKinds.missing++;
    else if (typeof event.report !== 'string') emptyKinds.nonString++;
    else if (event.report.trim() === '') emptyKinds.blankString++;
    else emptyKinds.nonBlankString++;
    if (!String(event.report || '').trim()) legacyEmptyCount++;
  }
  const done = status === 'done';
  const verifyResults = rows.filter((row) => row.event.type === 'verify_result');
  const unknownStatusResults = verifyResults.filter((row) => typeof row.event.status !== 'string');
  const nonNaResults = verifyResults.filter((row) => typeof row.event.status === 'string' && row.event.status !== 'na');
  const latestResult = nonNaResults.at(-1) || null;
  const latestResultAny = verifyResults.at(-1) || null;
  const latestVerifyStarted = rows.filter((row) => row.event.type === 'verify_started').at(-1) || null;
  const passes = nonNaResults.filter((row) => row.event.status === 'pass');
  const testTaskRows = rows.filter((row) => row.event.type === 'executor_started' && typeof row.event.task === 'string' && TEST_TASK_RE.test(row.event.task));
  let verifyAssessment = null;
  if (done) {
    const hasHistoricalPass = passes.length > 0;
    const latestCheckMissing = !!latestVerifyStarted && (!latestResultAny || latestVerifyStarted.line > latestResultAny.line);
    const latestIsFailure = !!latestResultAny && (latestResultAny.event.status === 'fail' || latestResultAny.event.status === 'failed');
    const commitAfterLatestPass = !!latestResultAny && rows.some((row) => row.line > latestResultAny.line && row.event.type === 'commit');
    if (!nonNaResults.length && unknownStatusResults.length) verifyAssessment = { bucket: 'unknown_missing_verify_status', historicalPassOnly: false, latestCheck: 'missing_status', finalTreeAndLeadReview: 'unknown' };
    else if (latestCheckMissing) verifyAssessment = { bucket: 'latest_app_check_incomplete', historicalPassOnly: hasHistoricalPass, latestCheck: 'started_without_result', finalTreeAndLeadReview: 'unknown' };
    else if (!nonNaResults.length) verifyAssessment = { bucket: 'no_app_acceptance', historicalPassOnly: false, latestCheck: typeof latestResultAny?.event.status !== 'string' ? 'missing_status' : 'missing_or_na', finalTreeAndLeadReview: 'unknown' };
    else if (!latestResultAny || typeof latestResultAny.event.status !== 'string' || latestResultAny.event.status === 'na') verifyAssessment = {
      bucket: 'latest_app_check_missing_or_nonpass', historicalPassOnly: hasHistoricalPass,
      latestCheck: typeof latestResultAny?.event.status !== 'string' ? 'missing_status' : 'missing_or_na', finalTreeAndLeadReview: 'unknown',
    };
    else if (latestIsFailure) verifyAssessment = {
      bucket: 'latest_app_check_failed', historicalPassOnly: hasHistoricalPass,
      latestCheck: 'failed', finalTreeAndLeadReview: 'unknown',
    };
    else if (latestResultAny.event.status === 'pass' && commitAfterLatestPass) verifyAssessment = {
      bucket: 'historical_pass_only', historicalPassOnly: true,
      latestCheck: 'pass_before_later_commit', finalTreeAndLeadReview: 'unknown',
    };
    else if (latestResultAny.event.status === 'timeout') verifyAssessment = { bucket: 'latest_app_check_timeout', historicalPassOnly: false, latestCheck: 'timeout', finalTreeAndLeadReview: 'unknown' };
    else if (latestResultAny.event.status === 'error') verifyAssessment = { bucket: 'latest_app_check_error', historicalPassOnly: false, latestCheck: 'error', finalTreeAndLeadReview: 'unknown' };
    else if (latestResultAny.event.status === 'skipped') verifyAssessment = { bucket: 'latest_app_check_skipped', historicalPassOnly: false, latestCheck: 'skipped', finalTreeAndLeadReview: 'unknown' };
    else if (latestResultAny.event.status === 'pass') verifyAssessment = { bucket: 'unknown_final_tree_binding_or_lead_review', historicalPassOnly: false, latestCheck: 'pass', finalTreeAndLeadReview: 'unknown' };
    else verifyAssessment = { bucket: 'latest_app_check_other_non_success', historicalPassOnly: false, latestCheck: safeVerificationStatus(latestResultAny.event.status), finalTreeAndLeadReview: 'unknown' };
  }
  const changedFilesRow = finishes.at(-1) || null;
  const changedFilesKnown = !!changedFilesRow && Array.isArray(changedFilesRow.event.changed_files);
  const changedFilesReportedCount = changedFilesRow && Number.isSafeInteger(changedFilesRow.event.changed_count) && changedFilesRow.event.changed_count >= 0 ? changedFilesRow.event.changed_count : null;
  const changedFilesComplete = changedFilesKnown && changedFilesReportedCount !== null && changedFilesReportedCount === changedFilesRow.event.changed_files.length;
  const appPathCandidates = changedFilesKnown
    ? changedFilesRow.event.changed_files.filter((entry) => typeof entry === 'string' && /^desktop\/src(?:\/|$)/i.test(entry.replace(/\\/g, '/'))).length
    : null;
  return {
    id, rows, analysis, analysisFallbackCode, status, finish, starts, finishes, wallMs, compatibilityWallMs, substantive, spanUnknownReason,
    timestampOrderDecreased, missingTimestampCount, state, standardId, metricEligible,
    workerStarts, workerFinishes, turnPairs, coreCompletedWorkerTurns, emptyKinds, legacyEmptyCount,
    verifyResults, unknownStatusResults, nonNaResults, latestResult, passes, testTaskRows, verifyAssessment,
    changedFilesRow, changedFilesKnown, changedFilesReportedCount, changedFilesComplete, appPathCandidates,
    eventCounts: Object.fromEntries([...new Set(eventTypes)].sort(CODEPOINT_ORDER).map((type) => [type, eventTypes.filter((candidate) => candidate === type).length])),
    quality: {
      badJsonOrShapeLines: validation.badLines.length,
      duplicateSeqCount: validation.duplicateSeq.length,
      missingSeqCount: validation.missingSeqCount,
      runStartedCount: starts.length,
      runFinishedCount: finishes.length,
      stateQuality: state.quality,
    },
  };
}

function evidence(rows, id) { return rows.map((row) => locator(id, row)); }
function sortedCounts(counts) { return Object.fromEntries(Object.keys(counts).sort(CODEPOINT_ORDER).map((key) => [key, counts[key]])); }

function rebuildLeadRounds(run) {
  const groups = [];
  let current = null;
  let orphanNotices = 0;
  let orphanDecisions = 0;
  const close = (closure) => {
    if (!current) return;
    const roundsConsistent = current.rounds.every((round) => round !== null) && new Set(current.rounds).size === 1;
    if (closure === 'accepted' && current.decisionRow && current.attemptRows.length <= 3 && current.invalidRows.length === current.attemptRows.length - 1 && roundsConsistent) current.result = 'accepted';
    else if (closure === 'exhausted' && current.attemptRows.length === 3 && current.invalidRows.length === 3 && roundsConsistent) current.result = 'reask_exhausted';
    else current.result = 'unknown';
    groups.push(current);
    current = null;
  };
  for (const row of run.rows) {
    const event = row.event;
    if (event.type === 'leader_started') {
      if (current) {
        const retry = current.attemptRows.length < 3
          && current.invalidRows.length === current.attemptRows.length
          && Number.isSafeInteger(event.round)
          && current.round === event.round;
        if (retry) {
          current.attemptRows.push(row);
          current.rounds.push(event.round);
          continue;
        }
        if (current.attemptRows.length === 3 && current.invalidRows.length === 3) close('exhausted');
        else close('unknown');
      }
      current = { round: Number.isSafeInteger(event.round) ? event.round : null, rounds: [], attemptRows: [], invalidRows: [], decisionRow: null, result: 'unknown' };
      current.attemptRows.push(row);
      current.rounds.push(Number.isSafeInteger(event.round) ? event.round : null);
    } else if (event.type === 'notice' && event.code === INVALID_DECISION) {
      if (current) current.invalidRows.push(row);
      else orphanNotices++;
    } else if (event.type === 'leader_decision') {
      if (!current) orphanDecisions++;
      else {
        current.decisionRow = row;
        current.rounds.push(Number.isSafeInteger(event.round) ? event.round : null);
        close('accepted');
      }
    } else if (current && ['executor_started', 'run_finished', 'run_resumed'].includes(event.type)) {
      if (current.attemptRows.length === 3 && current.invalidRows.length === 3) close('exhausted');
      else close('unknown');
    }
  }
  if (current) {
    if (current.attemptRows.length === 3 && current.invalidRows.length === 3) close('exhausted');
    else close('unknown');
  }
  return { groups, orphanNotices, orphanDecisions };
}

function workerTurnRows(run) {
  const completed = [];
  let open = null;
  const replacedStarts = [];
  const orphanFinishes = [];
  const unquantifiablePairs = [];
  let missingRoundPairs = 0;
  let roundMismatches = 0;
  for (const row of run.rows) {
    if (row.event.type === 'executor_started') {
      if (open) replacedStarts.push(open);
      open = row;
    } else if (row.event.type === 'executor_finished') {
      if (!open) orphanFinishes.push(row);
      else {
        const pair = { start: open, finish: row };
        open = null;
        if (!Number.isSafeInteger(pair.start.event.round) || !Number.isSafeInteger(pair.finish.event.round)) {
          missingRoundPairs++;
          unquantifiablePairs.push({ ...pair, reason: 'missing_round' });
        } else if (pair.start.event.round !== pair.finish.event.round) {
          roundMismatches++;
          unquantifiablePairs.push({ ...pair, reason: 'round_mismatch' });
        } else completed.push(pair);
      }
    }
  }
  return {
    completed,
    open: open ? [open] : [],
    replacedStarts,
    orphanFinishes,
    unquantifiablePairs,
    missingRoundPairs,
    roundMismatches,
    openStartCount: replacedStarts.length + (open ? 1 : 0),
  };
}

function assessActivity(run) {
  const pair = workerTurnRows(run);
  let cutoff = 0;
  let notCutoff = 0;
  let unknownCompleted = 0;
  const cutoffEvidence = [];
  const notCutoffEvidence = [];
  const activityTypes = { agent_progress: 0, guard_blocked: 0, usage: 0 };
  for (const { start, finish } of pair.completed) {
    const fromRound = start.event.round;
    const toRound = finish.event.round;
    const startTs = parseTimestamp(start.event.ts);
    const endTs = parseTimestamp(finish.event.ts);
    if (fromRound !== toRound || startTs === null || endTs === null || endTs < startTs || !Array.isArray(finish.event.problems)) { unknownCompleted++; continue; }
    const activities = run.rows.filter((row) => row.line > start.line && row.line < finish.line && (
      (row.event.type === 'agent_progress' && row.event.role === 'worker') ||
      (row.event.type === 'guard_blocked' && row.event.role === 'worker') ||
      (row.event.type === 'usage' && row.event.role === 'worker')
    ));
    for (const row of activities) activityTypes[row.event.type]++;
    const timedOut = finish.event.problems.some((problem) => /no reply within|no activity for|still working after/.test(String(problem)));
    if (!timedOut) { notCutoff++; notCutoffEvidence.push(locator(run.id, finish)); continue; }
    if (!activities.length) { unknownCompleted++; continue; }
    const lastActivity = activities.at(-1);
    const activityTs = parseTimestamp(lastActivity.event.ts);
    if (activityTs === null || activityTs > endTs) { unknownCompleted++; continue; }
    if (endTs - activityTs < ACTIVE_BEFORE_MS) { cutoff++; cutoffEvidence.push({ finish: locator(run.id, finish), lastWorkerActivity: locator(run.id, lastActivity) }); }
    else { notCutoff++; notCutoffEvidence.push(locator(run.id, finish)); }
  }
  const openWorkerTurns = pair.openStartCount;
  return {
    cutoff, notCutoff, unknownCompleted, openWorkerTurns,
    unquantifiableCompletedPairs: pair.unquantifiablePairs.length,
    orphanFinishEvents: pair.orphanFinishes.length,
    unknown: unknownCompleted + openWorkerTurns + pair.unquantifiablePairs.length,
    cutoffEvidence, notCutoffEvidence, activityTypes, pair,
  };
}

function buildMetrics(loaded, manifest) {
  const runs = loaded.map(assessRun);
  const eligible = runs.filter((run) => run.metricEligible);
  const excludedNonstandard = runs.filter((run) => !run.standardId);
  const invalidLogs = runs.filter((run) => run.standardId && !run.metricEligible);
  const manifestDigest = sha256(Buffer.from(stableJson(manifest), 'utf8'));

  // 1. Substantial span and status buckets. Root cause is deliberately not inferred from prose/status.
  const substantialRows = eligible.filter((run) => run.substantive === true);
  const substantialUnknownRows = eligible.filter((run) => run.substantive === null);
  const endedSubstantial = substantialRows.filter((run) => run.finishes.length > 0);
  const unendedSubstantial = substantialRows.filter((run) => run.finishes.length === 0);
  const statusBuckets = {};
  for (const run of endedSubstantial) statusBuckets[run.status || 'unknown'] = (statusBuckets[run.status || 'unknown'] || 0) + 1;
  const failedStatusBuckets = ['blocked', 'error', 'executor_failures', 'quota', 'max_rounds', 'stagnation', 'transport_error'];
  const statusFailureRows = endedSubstantial.filter((run) => failedStatusBuckets.includes(run.status));
  const substantial = {
    thresholdMs: SUBSTANTIAL_MS,
    span: 'all event timestamps must be valid and nondecreasing; formal span is last minus first only then',
    compatibilitySpan: 'first/last event timestamp difference when both boundary timestamps are valid; retained even if interior timestamps make the formal span unknown',
    ended: { count: endedSubstantial.length, statusBuckets: sortedCounts(statusBuckets), evidence: [] },
    unended: { count: unendedSubstantial.length, evidence: unendedSubstantial.map((run) => ({ runId: run.id, ...(run.rows.length ? locator(run.id, run.rows.at(-1)) : {}) })) },
    timestampUnknownCount: substantialUnknownRows.length,
    unknownCount: substantialUnknownRows.length,
    excludedNonstandardRunCount: excludedNonstandard.length,
    invalidLogRunCount: invalidLogs.length,
    failureStatusProxy: { numerator: statusFailureRows.length, denominator: endedSubstantial.length, unit: 'runs', buckets: sortedCounts(Object.fromEntries(failedStatusBuckets.map((status) => [status, statusFailureRows.filter((run) => run.status === status).length]))), evidence: statusFailureRows.map((run) => locator(run.id, run.finishes.at(-1))) },
    formalAppOrEnvironmentCause: { numerator: null, denominator: endedSubstantial.length, unit: 'runs', unknownCount: endedSubstantial.length + unendedSubstantial.length + substantialUnknownRows.length, excludedNonstandardRunCount: excludedNonstandard.length, invalidLogRunCount: invalidLogs.length, evidence: [] },
  };
  substantial.ended.evidence = endedSubstantial.map((run) => locator(run.id, run.finishes.at(-1)));

  // 2. Explicit blank/missing/type distinctions plus old forensics-compatible blank rule.
  const workerPairs = eligible.map((run) => ({ run, pair: run.turnPairs }));
  const workerFinishRows = eligible.flatMap((run) => run.workerFinishes.map((row) => ({ run, row })));
  const emptyRunRows = eligible.filter((run) => run.emptyKinds.blankString > 0);
  const reportUnknownRunRows = eligible.filter((run) => run.emptyKinds.missing > 0 || run.emptyKinds.nonString > 0);
  const openWorkerRunRows = workerPairs.filter(({ pair }) => pair.openStartCount + pair.orphanFinishes.length + pair.unquantifiablePairs.length > 0).map(({ run }) => run);
  const emptyKindsTotal = { blankString: 0, missing: 0, nonString: 0, nonBlankString: 0 };
  for (const run of eligible) for (const [key, value] of Object.entries(run.emptyKinds)) emptyKindsTotal[key] += value;
  const openWorkerCount = workerPairs.reduce((sum, row) => sum + row.pair.openStartCount, 0);
  const orphanWorkerFinishCount = workerPairs.reduce((sum, row) => sum + row.pair.orphanFinishes.length, 0);
  const unquantifiableWorkerPairCount = workerPairs.reduce((sum, row) => sum + row.pair.unquantifiablePairs.length, 0);
  const legacyEmptyRows = workerFinishRows.filter(({ row }) => !String(row.event.report || '').trim()).map(({ run, row }) => locator(run.id, row));
  const reportUnknownRunIds = new Set([...reportUnknownRunRows, ...openWorkerRunRows].map((run) => run.id));
  const emptyReport = {
    independentRun: { numerator: emptyRunRows.length, denominator: eligible.length, unit: 'runs', unknownCount: [...reportUnknownRunIds].filter((id) => !emptyRunRows.some((run) => run.id === id)).length, excludedNonstandardRunCount: excludedNonstandard.length, invalidLogRunCount: invalidLogs.length, openWorkerRunCount: openWorkerRunRows.length, evidence: emptyRunRows.flatMap((run) => run.workerFinishes.filter((row) => typeof row.event.report === 'string' && row.event.report.trim() === '').map((row) => locator(run.id, row))) },
    completedWorkerEvents: { blankStringCount: emptyKindsTotal.blankString, emptyKinds: emptyKindsTotal, count: workerFinishRows.length, unit: 'executor_finished events', unknownCount: emptyKindsTotal.missing + emptyKindsTotal.nonString, excludedNonstandardRunCount: excludedNonstandard.length, invalidLogRunCount: invalidLogs.length, openWorkerTurns: openWorkerCount, unquantifiableWorkerPairs: unquantifiableWorkerPairCount, orphanFinishEvents: orphanWorkerFinishCount, evidence: workerFinishRows.filter(({ row }) => typeof row.event.report === 'string' && row.event.report.trim() === '').map(({ run, row }) => locator(run.id, row)) },
    coreCompletedWorkerTurns: eligible.some((run) => run.coreCompletedWorkerTurns === null) ? null : eligible.reduce((sum, run) => sum + run.coreCompletedWorkerTurns, 0),
    pairedWorkerTurnCount: workerPairs.reduce((sum, entry) => sum + entry.pair.completed.length, 0),
    openWorkerTurns: { count: openWorkerCount, unit: 'executor_started events without a valid matching finish', unknownCount: openWorkerCount, unquantifiableWorkerPairCount, orphanFinishEventCount: orphanWorkerFinishCount },
    workerPairCoverage: { unquantifiableWorkerPairCount, missingRoundPairCount: workerPairs.reduce((sum, row) => sum + row.pair.missingRoundPairs, 0), roundMismatchCount: workerPairs.reduce((sum, row) => sum + row.pair.roundMismatches, 0), orphanFinishEventCount: orphanWorkerFinishCount, excludedNonstandardRunCount: excludedNonstandard.length, invalidLogRunCount: invalidLogs.length },
    oldForensicsCompatibility: { blankEventCount: eligible.reduce((sum, run) => sum + run.legacyEmptyCount, 0), runCount: new Set(legacyEmptyRows.map((item) => item.runId)).size, unit: 'events and runs', rule: '!String(report || "").trim()', evidence: legacyEmptyRows },
  };

  // 3. Done verification: broad proxy is separate from formal evidence sufficiency.
  const doneRows = eligible.filter((run) => run.status === 'done');
  const verifyBuckets = {};
  for (const run of doneRows) {
    const bucket = run.verifyAssessment.bucket;
    verifyBuckets[bucket] = (verifyBuckets[bucket] || 0) + 1;
  }
  const wideUnverified = doneRows.filter((run) => run.nonNaResults.length === 0 && run.unknownStatusResults.length === 0);
  const wideUnknown = doneRows.filter((run) => run.unknownStatusResults.length > 0);
  const formalUnknown = doneRows.length;
  const doneVerification = {
    formal: { numerator: null, denominator: doneRows.length, unit: 'done runs', unknownCount: formalUnknown, excludedNonstandardRunCount: excludedNonstandard.length, invalidLogRunCount: invalidLogs.length, reason: 'logs do not prove final-tree binding and Lead actually reviewed the result', evidence: doneRows.map((run) => locator(run.id, run.finishes.at(-1))) },
    wideProxy: { numerator: wideUnverified.length, denominator: doneRows.length, unit: 'done runs', unknownCount: wideUnknown.length, excludedNonstandardRunCount: excludedNonstandard.length, invalidLogRunCount: invalidLogs.length, definition: 'done with no verify_result whose known status is other than na; missing status is unknown', evidence: wideUnverified.map((run) => locator(run.id, run.finishes.at(-1))) },
    assessmentBuckets: sortedCounts(verifyBuckets),
    noAppAcceptanceCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'no_app_acceptance').length,
    latestFailedCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'latest_app_check_failed').length,
    latestTimeoutCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'latest_app_check_timeout').length,
    latestErrorCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'latest_app_check_error').length,
    latestSkippedCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'latest_app_check_skipped').length,
    latestOtherNonSuccessCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'latest_app_check_other_non_success').length,
    latestIncompleteCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'latest_app_check_incomplete').length,
    latestMissingOrNonpassCount: doneRows.filter((run) => ['latest_app_check_missing_or_nonpass', 'latest_app_check_incomplete', 'latest_app_check_timeout', 'latest_app_check_error', 'latest_app_check_skipped', 'latest_app_check_other_non_success'].includes(run.verifyAssessment.bucket)).length,
    latestAppCheckMissingCount: doneRows.filter((run) => ['started_without_result', 'missing_or_na', 'missing_status'].includes(run.verifyAssessment.latestCheck)).length,
    missingVerifyStatusCount: doneRows.filter((run) => run.unknownStatusResults.length > 0).length,
    historicalPassOnlyCount: doneRows.filter((run) => run.verifyAssessment.historicalPassOnly).length,
    finalTreeBindingOrLeadReviewUnknownCount: doneRows.filter((run) => run.verifyAssessment.bucket === 'unknown_final_tree_binding_or_lead_review' || run.verifyAssessment.historicalPassOnly).length,
    testTaskTextCompatibilityHeuristic: { runs: doneRows.filter((run) => run.testTaskRows.length > 0).length, doneRunsWithoutAppResult: doneRows.filter((run) => run.testTaskRows.length > 0 && run.nonNaResults.length === 0).length, unit: 'done runs', evidence: doneRows.filter((run) => run.testTaskRows.length > 0).map((run) => locator(run.id, run.testTaskRows[0])) },
  };

  // 4. Notice counts stay separate from reconstructed logical leadStep groups.
  const invalidNoticeRows = eligible.flatMap((run) => run.rows.filter((row) => row.event.type === 'notice' && row.event.code === INVALID_DECISION).map((row) => ({ run, row })));
  const logicalRuns = eligible.map((run) => ({ run, rebuilt: rebuildLeadRounds(run) }));
  const knownRounds = logicalRuns.flatMap(({ run, rebuilt }) => rebuilt.groups.filter((group) => group.result !== 'unknown').map((group) => ({ run, group })));
  const exhaustedRounds = knownRounds.filter(({ group }) => group.result === 'reask_exhausted');
  const unknownRounds = logicalRuns.reduce((sum, entry) => sum + entry.rebuilt.groups.filter((group) => group.result === 'unknown').length, 0);
  const orphanInvalidNotices = logicalRuns.reduce((sum, entry) => sum + entry.rebuilt.orphanNotices, 0);
  const orphanLeadDecisions = logicalRuns.reduce((sum, entry) => sum + entry.rebuilt.orphanDecisions, 0);
  const invalidLead = {
    noticeCount: invalidNoticeRows.length,
    noticeRunCount: new Set(invalidNoticeRows.map(({ run }) => run.id)).size,
    leadInvocationCount: eligible.reduce((sum, run) => sum + run.rows.filter((row) => row.event.type === 'leader_started').length, 0),
    reaskExhaustedRounds: exhaustedRounds.length,
    determinateLogicalLeadRounds: knownRounds.length,
    formalProxyRate: { numerator: exhaustedRounds.length, denominator: knownRounds.length, unit: 'reask-exhausted rounds / determinate logical leadStep rounds', value: knownRounds.length ? exhaustedRounds.length / knownRounds.length : null, unknownCount: unknownRounds, structuralRepairProof: 'not recorded; reask exhaustion is a log proxy' },
    unknownRoundCount: unknownRounds,
    orphanInvalidNoticeCount: orphanInvalidNotices,
    orphanLeadDecisionCount: orphanLeadDecisions,
    excludedNonstandardRunCount: excludedNonstandard.length,
    invalidLogRunCount: invalidLogs.length,
    exhaustedEvidence: exhaustedRounds.flatMap(({ run, group }) => [...evidence(group.attemptRows, run.id), ...evidence(group.invalidRows, run.id)]),
    noticeEvidence: invalidNoticeRows.map(({ run, row }) => locator(run.id, row)),
  };

  // 5. Activity cutoff proxy follows the shared core's strict 180 s threshold, but filters role explicitly.
  const activityRows = eligible.map((run) => ({ run, result: assessActivity(run) }));
  const activityCutoffs = activityRows.flatMap(({ run, result }) => result.cutoffEvidence.map((evidenceItem) => ({ run, evidenceItem })));
  const activity = {
    thresholdMs: ACTIVE_BEFORE_MS,
    comparator: '<',
    activeEventTypes: ['agent_progress', 'guard_blocked', 'usage'],
    roleFilter: 'event.role === worker',
    completedWorkerTurns: activityRows.reduce((sum, row) => sum + row.result.pair.completed.length, 0),
    cutoffWorkerTurns: activityCutoffs.length,
    cutoffRuns: new Set(activityCutoffs.map(({ run }) => run.id)).size,
    notCutoffWorkerTurns: activityRows.reduce((sum, row) => sum + row.result.notCutoff, 0),
    unknownCompletedWorkerTurns: activityRows.reduce((sum, row) => sum + row.result.unknownCompleted, 0),
    openWorkerTurns: activityRows.reduce((sum, row) => sum + row.result.openWorkerTurns, 0),
    unquantifiableCompletedPairs: activityRows.reduce((sum, row) => sum + row.result.unquantifiableCompletedPairs, 0),
    orphanFinishEvents: activityRows.reduce((sum, row) => sum + row.result.orphanFinishEvents, 0),
    unknownWorkerTurns: activityRows.reduce((sum, row) => sum + row.result.unknown, 0),
    excludedNonstandardRunCount: excludedNonstandard.length,
    invalidLogRunCount: invalidLogs.length,
    activityEventCounts: sortedCounts(activityRows.reduce((counts, row) => {
      for (const [type, count] of Object.entries(row.result.activityTypes)) counts[type] = (counts[type] || 0) + count;
      return counts;
    }, {})),
    evidence: activityCutoffs.map(({ evidenceItem }) => evidenceItem),
    proxyOnly: true,
  };

  // 6. App path candidates do not imply absence of authorization.
  const changedKnown = eligible.filter((run) => run.changedFilesKnown);
  const appChanges = eligible.filter((run) => run.appPathCandidates !== null && run.appPathCandidates > 0);
  const changedFilesTruncated = eligible.filter((run) => run.changedFilesKnown && run.changedFilesReportedCount !== null && run.changedFilesReportedCount > run.changedFilesRow.event.changed_files.length);
  const changedFilesCountMismatch = eligible.filter((run) => run.changedFilesKnown && run.changedFilesReportedCount !== null && run.changedFilesReportedCount !== run.changedFilesRow.event.changed_files.length);
  const changedFilesCompletenessUnknown = eligible.filter((run) => run.changedFilesKnown && !run.changedFilesComplete);
  const unauthorizedApp = {
    appPathCandidateRuns: appChanges.length,
    appPathCandidateEntries: appChanges.reduce((sum, run) => sum + run.appPathCandidates, 0),
    changedFilesKnownRuns: changedKnown.length,
    changedFilesMissingRuns: eligible.length - changedKnown.length,
    changedFilesTruncatedRuns: changedFilesTruncated.length,
    changedFilesCountMismatchRuns: changedFilesCountMismatch.length,
    changedFilesCompletenessUnknownRuns: changedFilesCompletenessUnknown.length,
    formalUnauthorizedCount: null,
    denominator: null,
    unknownCount: eligible.length,
    excludedNonstandardRunCount: excludedNonstandard.length,
    invalidLogRunCount: invalidLogs.length,
    reason: 'logs do not record task category or per-change user authorization',
    evidence: appChanges.map((run) => locator(run.id, run.changedFilesRow)),
  };

  const diagnostics = [];
  for (const run of runs) {
    for (const bad of loaded.find((item) => item.id === run.id).validation.badLines) diagnostics.push({ code: bad.code, runId: run.id, line: bad.line });
    for (const duplicate of loaded.find((item) => item.id === run.id).validation.duplicateSeq) diagnostics.push({ code: 'duplicate_seq', runId: run.id, seq: duplicate.seq, firstLine: duplicate.firstLine, duplicateLine: duplicate.duplicateLine });
    if (!run.starts.length) diagnostics.push({ code: 'missing_run_started', runId: run.id });
    if (!run.finishes.length) diagnostics.push({ code: 'missing_run_finished', runId: run.id });
    if (run.finishes.length > 1) diagnostics.push({ code: 'duplicate_run_finished', runId: run.id, count: run.finishes.length });
    if (run.missingTimestampCount) diagnostics.push({ code: 'missing_or_invalid_timestamp', runId: run.id, count: run.missingTimestampCount });
    if (run.timestampOrderDecreased) diagnostics.push({ code: 'timestamp_order_decreased', runId: run.id });
    if (run.spanUnknownReason) diagnostics.push({ code: 'substantive_span_unknown', runId: run.id, reason: run.spanUnknownReason });
    if (run.analysisFallbackCode) diagnostics.push({ code: run.analysisFallbackCode, runId: run.id });
    for (const start of run.turnPairs.replacedStarts) diagnostics.push({ code: 'worker_start_replaced_unclosed', runId: run.id, ...locator(run.id, start) });
    for (const finish of run.turnPairs.orphanFinishes) diagnostics.push({ code: 'orphan_executor_finished', runId: run.id, ...locator(run.id, finish) });
    for (const pair of run.turnPairs.unquantifiablePairs) diagnostics.push({ code: pair.reason === 'round_mismatch' ? 'worker_turn_round_mismatch' : 'worker_turn_missing_round', runId: run.id, start: locator(run.id, pair.start), finish: locator(run.id, pair.finish) });
    if (run.quality.missingSeqCount) diagnostics.push({ code: 'missing_seq', runId: run.id, count: run.quality.missingSeqCount });
    if (run.state.quality === 'missing') diagnostics.push({ code: 'missing_state', runId: run.id });
    if (run.state.quality === 'bad_json') diagnostics.push({ code: 'bad_state_json', runId: run.id });
    if (!run.standardId) diagnostics.push({ code: 'nonstandard_project_scan_run_excluded', runId: run.id });
  }
  diagnostics.sort((a, b) => CODEPOINT_ORDER(a.code, b.code) || CODEPOINT_ORDER(a.runId || '', b.runId || '') || (a.line || a.seq || 0) - (b.line || b.seq || 0));

  return {
    schemaVersion: 2,
    metricDefinitionVersion: METRIC_VERSION,
    inputManifestSha256: manifestDigest,
    cohort: {
      selectedRunCount: runs.length,
      eligibleRunCount: eligible.length,
      invalidLogRunCount: invalidLogs.length,
      nonstandardRunCount: excludedNonstandard.length,
      excludedNonstandardRuns: excludedNonstandard.map((run) => run.id),
      invalidLogRuns: invalidLogs.map((run) => run.id),
      statusBuckets: sortedCounts(runs.filter((run) => run.metricEligible && run.finishes.length).reduce((counts, run) => { const key = run.status || 'unknown'; counts[key] = (counts[key] || 0) + 1; return counts; }, {})),
    },
    metrics: { substantialRunCause: substantial, emptyWorkerReport: emptyReport, doneWithoutCredibleVerification: doneVerification, invalidLeadDecision: invalidLead, activeWorkerCutoff: activity, unauthorizedAppChange: unauthorizedApp },
    runs: runs.map((run) => ({
      runId: run.id,
      eligible: run.metricEligible,
      exclusion: !run.standardId ? 'nonstandard_project_scan' : !run.metricEligible ? 'invalid_log_structure' : null,
      status: run.metricEligible ? run.status : null,
      ended: run.metricEligible ? run.finishes.length > 0 : null,
      firstLastEventSpanMs: run.metricEligible ? run.compatibilityWallMs : null,
      formalSubstantiveSpanMs: run.metricEligible ? run.wallMs : null,
      substantive: run.metricEligible ? run.substantive : null,
      timestampCoverage: { missingOrInvalidCount: run.missingTimestampCount, orderDecreased: run.timestampOrderDecreased, formalSpanUnknownReason: run.spanUnknownReason },
      stateQuality: run.state.quality,
      workerEvents: { started: run.workerStarts.length, finished: run.workerFinishes.length, emptyReportKinds: run.emptyKinds, legacyEmptyCount: run.legacyEmptyCount },
      coreCompletedWorkerTurns: run.coreCompletedWorkerTurns,
      workerPairCoverage: { validCompleted: run.turnPairs.completed.length, openStarts: run.turnPairs.openStartCount, replacedStarts: run.turnPairs.replacedStarts.length, orphanFinishes: run.turnPairs.orphanFinishes.length, missingRoundPairs: run.turnPairs.missingRoundPairs, roundMismatches: run.turnPairs.roundMismatches, unquantifiablePairs: run.turnPairs.unquantifiablePairs.length },
      doneVerification: run.verifyAssessment,
      appPathCandidateCount: run.metricEligible ? run.appPathCandidates : null,
      changedFilesComplete: run.metricEligible ? run.changedFilesComplete : null,
      eventCounts: run.eventCounts,
      quality: { ...run.quality, sharedCoreAnalysisFallback: run.analysisFallbackCode },
    })),
    diagnostics,
  };
}

function parseArgs(argv) {
  const opts = { runsDir: DEFAULT_RUNS, excludes: [], manifest: null, writeManifest: null, output: null };
  const takeValue = (option, index) => {
    const value = argv[index + 1];
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--') || value === '-h') throw Object.assign(new Error('option requires a value'), { code: 'usage_error' });
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--runs') { opts.runsDir = takeValue(arg, index); index++; }
    else if (arg === '--exclude') { const value = takeValue(arg, index); if (value === 'undefined' || !ID_RE.test(value)) throw Object.assign(new Error('invalid run id'), { code: 'usage_error' }); opts.excludes.push(value); index++; }
    else if (arg === '--manifest') { opts.manifest = takeValue(arg, index); index++; }
    else if (arg === '--write-manifest') { opts.writeManifest = takeValue(arg, index); index++; }
    else if (arg === '--output') { opts.output = takeValue(arg, index); index++; }
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw Object.assign(new Error('unknown argument'), { code: 'usage_error' });
  }
  if (typeof opts.runsDir !== 'string' || !opts.runsDir || (opts.manifest && (opts.excludes.length || opts.writeManifest)) || (opts.manifest && opts.writeManifest)) throw Object.assign(new Error('invalid options'), { code: 'usage_error' });
  return opts;
}

function normalizedPath(file) {
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}
function isWithinPath(root, target) {
  const relative = path.relative(normalizedPath(root), normalizedPath(target));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function isWithinOrEqualPath(root, target) {
  const relative = path.relative(normalizedPath(root), normalizedPath(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
function assertWorkspaceOutput(file, workspaceRoot = WORKSPACE_ROOT) {
  if (typeof file !== 'string' || !file) throw Object.assign(new Error('output path is required'), { code: 'unsafe_output_path' });
  // Relative input/output paths are resolved against the caller's cwd. The allowed
  // destination remains the actual repository root derived from this script location.
  const target = path.resolve(process.cwd(), file);
  const lexicalRoot = path.resolve(workspaceRoot);
  if (!isWithinPath(lexicalRoot, target)) throw Object.assign(new Error('output must be inside workspace'), { code: 'unsafe_output_path' });
  try { fs.lstatSync(target); throw Object.assign(new Error('output must be new'), { code: 'EEXIST' }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  let realRoot;
  let realParent;
  try {
    realRoot = fs.realpathSync.native(lexicalRoot);
    realParent = fs.realpathSync.native(path.dirname(target));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw Object.assign(new Error('output parent must exist inside workspace'), { code: 'unsafe_output_path' });
    throw error;
  }
  if (!isWithinOrEqualPath(realRoot, realParent) || !fs.statSync(realParent).isDirectory()) throw Object.assign(new Error('output resolves outside workspace'), { code: 'unsafe_output_path' });
  return target;
}

function main(argv = process.argv.slice(2), io = process) {
  let opts;
  try { opts = parseArgs(argv); } catch (error) { io.stdout.write(`${stableJson({ error: { code: error.code || 'usage_error' } })}`); return 2; }
  if (opts.help) {
    io.stdout.write('Usage: node desktop/scripts/baseline-metrics.js [--runs DIR] [--exclude RUN_ID ...] [--write-manifest FILE] [--output FILE]\n       node desktop/scripts/baseline-metrics.js [--runs DIR] --manifest FILE [--output FILE]\nRelative paths resolve from the caller working directory; output destinations must resolve inside the repository root and must be new files.\n');
    return 0;
  }
  let manifest;
  let loaded;
  let snapshotDiagnostics = [];
  if (opts.manifest) {
    try { manifest = readManifest(opts.manifest); } catch (error) { io.stdout.write(`${stableJson({ error: { code: error.code || 'manifest_invalid' } })}`); return 2; }
    const result = collectRuns(opts.runsDir, manifest.selection.runIds, manifest.inputs);
    if (result.error) { io.stdout.write(`${stableJson({ error: result.error })}`); return 2; }
    loaded = result.loaded;
    snapshotDiagnostics = manifest.selection.excludedUnsafeCandidates || [];
  } else {
    const snapshot = createSnapshot(opts.runsDir, opts.excludes);
    if (snapshot.error) { io.stdout.write(`${stableJson({ error: snapshot.error })}`); return 2; }
    loaded = snapshot.loaded;
    manifest = snapshot.manifest;
    snapshotDiagnostics = snapshot.diagnostics;
  }
  if (opts.writeManifest) {
    try {
      const outputPath = assertWorkspaceOutput(opts.writeManifest, io.workspaceRoot);
      fs.writeFileSync(outputPath, stableJson(manifest), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      io.stdout.write(`${stableJson({ error: { code: error.code === 'EEXIST' ? 'manifest_output_exists' : error.code || 'manifest_write_failed' } })}`);
      return 2;
    }
  }
  const result = buildMetrics(loaded, manifest);
  result.diagnostics.push(...snapshotDiagnostics);
  result.diagnostics.sort((a, b) => CODEPOINT_ORDER(a.code, b.code) || CODEPOINT_ORDER(a.runId || '', b.runId || '') || (a.line || a.seq || 0) - (b.line || b.seq || 0));
  const serialized = stableJson(result);
  if (opts.output) {
    try {
      const outputPath = assertWorkspaceOutput(opts.output, io.workspaceRoot);
      fs.writeFileSync(outputPath, serialized, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      io.stdout.write(`${stableJson({ error: { code: error.code === 'EEXIST' ? 'metric_output_exists' : error.code || 'metric_output_write_failed' } })}`);
      return 2;
    }
  }
  io.stdout.write(serialized);
  return 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { METRIC_VERSION, SUBSTANTIAL_MS, ACTIVE_BEFORE_MS, WORKSPACE_ROOT, analyseBytes: (id, bytes) => assessRun(prepareBuffer(id, bytes)), prepareBuffer, buildMetrics, main, parseArgs, parseTimestamp, rebuildLeadRounds, assessActivity, workerTurnRows, assertWorkspaceOutput };
