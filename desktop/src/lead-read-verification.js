'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { completedCalls, wholeReadSource, outputBodies, lf } = require('./native-read-proof');
const { contentHash, validArtifactPath } = require('./delivery-evidence');
const protocol = require('./protocol');
const { accepted: acceptedCandidate } = require('./workspace-coordinator');
const { candidateReviewPaths } = require('./candidate-review-context');
const { redactText } = require('./public-content');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
// The run's log, indexed. A review point looks at it up to three times each Lead turn and a long run's log grows to megabytes: it is
// parsed once, then only what was appended since (a line still being written waits for the next read). The journal only ever grows
// or has a torn tail cut off, so a shorter file is read again from the start. Only the event types the checks here (and
// verify-reuse.js) look at are kept, per type in log order, so a window of them is found without walking the whole history.
const INDEXED = ['executor_started', 'executor_finished', 'verify_result', 'public_events', 'batch_collected', 'checks_chosen'];
function runIndex(c) {
  const file = path.join(c.runDir, 'log.jsonl');
  let size; try { size = fs.statSync(file).size; } catch { return null; }
  if (!c.logEventsCache || c.logEventsCache.file !== file || size < c.logEventsCache.bytes) {
    c.logEventsCache = { file, bytes: 0, byType: new Map(INDEXED.map(type => [type, []])), ordered: true, sources: c.logEventsCache?.sources || new Map() };
  }
  const cache = c.logEventsCache;
  if (size > cache.bytes) {
    const buffer = Buffer.alloc(size - cache.bytes), fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buffer, 0, buffer.length, cache.bytes); } finally { fs.closeSync(fd); }
    const end = buffer.lastIndexOf(10) + 1;
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line), list = cache.byType.get(event.type);
      if (!list) continue;
      if (list.length && !(event.seq > list.at(-1).seq)) cache.ordered = false;
      list.push(event);
    }
    cache.bytes += end;
  }
  return cache;
}
// The indexed events of these types with after < seq < before, in log order.
function eventsOf(c, types, { after = -Infinity, before = Infinity } = {}) {
  const index = runIndex(c); if (!index) return [];
  const out = [];
  for (const type of types) {
    const list = index.byType.get(type) || [];
    let lo = 0;
    if (index.ordered) for (let hi = list.length; lo < hi;) { const mid = (lo + hi) >> 1; if (list[mid].seq > after) hi = mid; else lo = mid + 1; }
    for (let i = lo; i < list.length; i++) {
      if (!(list[i].seq > after)) continue;
      if (!(list[i].seq < before)) { if (index.ordered) break; continue; }
      out.push(list[i]);
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}
// The completed native calls of an archived Lead public-event source. Archived sources are content addressed and never change, so
// they are parsed once; the most recent SOURCE_CACHE stay in memory.
const SOURCE_CACHE = 64;
function sourceCalls(c, event, label) {
  const cache = runIndex(c)?.sources || (c.logSourcesCache ||= new Map()), id = event.evidence.sourceId;
  if (cache.has(id)) { const calls = cache.get(id); cache.delete(id); cache.set(id, calls); return calls; }
  const body = c.evidence.readSource(id);
  if (body.status !== 'ok') throw new Error(label + ' source is ' + body.status);
  const rows = body.text.trim() ? body.text.trim().split('\n').map(JSON.parse) : [];
  if (rows.length !== event.count) throw new Error(label + ' public event count mismatch');
  const calls = completedCalls(rows);
  cache.set(id, calls); if (cache.size > SOURCE_CACHE) cache.delete(cache.keys().next().value);
  return calls;
}
// The archived output is public content: a secret-looking span of a file (`TOKEN = secrets.token_urlsafe(16)` in source code)
// became "[REDACTED]" there, once or more (each pass leaves one more "]"; 20261026-080225-354000 ended unverified on it). Such an
// output still proves a whole read when the file, redacted the same way, is in it whole; only the masked spans go unchecked.
// (native-read-proof.js is a frozen rule file, so this sits around it.)
const masked = text => text.replace(/\[REDACTED\]+/g, '[REDACTED]');
// The frozen rule also fails a call whose output names a missing-file error ANYWHERE in it, so a file that itself contains
// "ENOENT" (error handling code, a log it parses) could never be proved read. A natively successful call (exit code 0, or no
// tool error) proves the read when its output holds the whole current bytes and such error text appears only inside them.
// The same words as the frozen rule's, kept here because that file cannot change.
const FAILURE_TEXT = /PathNotFound|Cannot find path|Could not find (?:file|a part of the path)|ENOENT|FileNotFoundException|FullyQualifiedErrorId\s*:/i;
function errorOnlyInFile(call, content) {
  if (call.ok || !(call.isError === false || call.exitCode === 0) || !String(content).length) return null;
  const whole = lf(content), outputs = call.outputs || [{ source: 'streamed', output: call.output }];
  const bodies = o => outputBodies({ ...call, output: o.output });
  if (!outputs.every(o => bodies(o).some(body => !FAILURE_TEXT.test(body.split(whole).join(''))))) return null;
  return outputs.find(o => bodies(o).some(body => body.includes(whole)))?.source || null;
}
function readSource(call, content) {
  const exact = wholeReadSource(call, content) || errorOnlyInFile(call, content);
  if (exact || !call.ok || !String(content).length) return exact;
  const hidden = masked(redactText(lf(content)));
  const match = (call.outputs || [{ source: 'streamed', output: call.output }]).find(o => String(o.output).includes('[REDACTED]') &&
    outputBodies({ ...call, output: o.output }).some(body => masked(body).includes(hidden)));
  return match?.source || null;
}
const readsWhole = (call, content) => readSource(call, content) !== null;
const OVERSIZE_TEXT_BYTES = 256 * 1024, MIN_EXCERPT_CHARS = 200;
// A successful native read whose output holds a run of whole consecutive lines (at least MIN_EXCERPT_CHARS, newline normalization
// only) that is part of the current bytes. A large output can arrive damaged in places (a split character, dropped chunks), so one
// intact run is enough; the windows tried per output are bounded.
function excerptRead(calls, content) {
  const whole = lf(content), known = new Set(whole.split('\n'));
  const intact = body => {
    const lines = body.split('\n');
    for (let i = 0, tried = 0; i < lines.length && tried < 400; i++) {
      if (!known.has(lines[i])) continue;           // only lines of the file can start a run; the full search below is the proof
      let j = i, part = lines[i];
      while (part.length < MIN_EXCERPT_CHARS && ++j < lines.length && known.has(lines[j])) part += '\n' + lines[j];
      if (part.length < MIN_EXCERPT_CHARS) continue;
      tried++;
      if (whole.includes(part)) return true;
    }
    return false;
  };
  return calls.find(call => call.ok && (call.outputs || [{ output: call.output }]).some(o => outputBodies({ ...call, output: o.output }).some(intact)));
}
// A text file read in parts (Read with offset/limit, sed -n 1,400p then 401,800p…): no single output holds it whole, together they
// do. Each successful output's runs of whole lines are placed in the current bytes: by the line numbers a Read prints, else where the
// run occurs only once (a run of "}" or blank lines that fits several places proves none of them). The file is read when every line
// is covered. A natively successful call whose output names a missing-file error only inside lines of the file still counts.
const MAX_SEGMENT_CANDIDATES = 2000;
function segmentedRead(calls, content) {
  const whole = lf(content), lines = whole.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();          // the final newline ends the last line; it is not a line
  const where = new Map();
  lines.forEach((line, i) => { const at = where.get(line); if (at) at.push(i); else where.set(line, [i]); });
  const covered = new Uint8Array(lines.length), used = [];
  for (const call of calls) {
    if (!call.ok && !(call.isError === false || call.exitCode === 0)) continue;
    const marks = [];   // [from, to) ranges of this call, kept only if the whole call counts
    let own = false;
    for (const o of call.outputs || [{ output: call.output }]) {
      // numbered lines: Claude's Read ("  12\t…" / "12→…") and the Antigravity CLI's read_file / view_file ("12: …", after a
      // "Created At / Completed At / Showing lines a-b of n" header; the line's own leading spaces are kept, measured with agy 1.5.2)
      const NUMBERED = call.name === 'Read' ? /^\s*(\d+)[\t→](.*)$/ : /^(?:read_file|view_file)$/.test(call.name) ? /^(\d+): ?(.*)$/ : null;
      const body = lf(o.output).split('\n'), numbered = NUMBERED && body.map(line => NUMBERED.exec(line));
      const rest = [];
      if (numbered && numbered.some(Boolean)) {
        // a Read output: its line numbers say where each line is
        numbered.forEach((m, k) => {
          const i = m ? Number(m[1]) - 1 : -1;
          if (m && lines[i] === m[2]) marks.push([i, i + 1]); else rest.push(m ? m[2] : body[k]);
        });
      } else {
        for (let s = 0; s < body.length;) {
          const starts = where.get(body[s]) || [];
          let best = 0, at = [];
          if (starts.length <= MAX_SEGMENT_CANDIDATES) for (const p of starts) {
            let n = 0; while (s + n < body.length && p + n < lines.length && body[s + n] === lines[p + n]) n++;
            if (n > best) { best = n; at = [p]; } else if (n === best) at.push(p);
          }
          if (best && at.length === 1) { marks.push([at[0], at[0] + best]); s += best; }
          else { rest.push(body[s]); s++; }
        }
      }
      if (!call.ok && FAILURE_TEXT.test(rest.join('\n'))) own = true;   // the error is the call's own, not the file's
    }
    if (own || !marks.length) continue;
    for (const [from, to] of marks) covered.fill(1, from, to);
    used.push(call);
  }
  return used.length && covered.every(Boolean) ? used : null;
}

// A native call that started but has no completion in the turn's record: the turn ended while it still ran (Codex hands the output
// so far of a long command to the model and keeps the process running). It has no exit status, so it is never a read; the Lead is
// told which one, because otherwise it believes it read the file (20261026-063822-339000: a whole 752 KB dump, still streaming).
function unfinishedCalls(records) {
  const rows = new Map();
  for (const r of records) if (r.itemId) rows.set(r.itemId, [...(rows.get(r.itemId) || []), r]);
  return [...rows.values()].flatMap(group => {
    const start = group.find(r => r.kind === 'tool_call' && r.phase === 'started');
    if (!start || group.some(r => (r.kind === 'tool_call' || r.kind === 'tool_result') && r.phase === 'completed')) return [];
    const command = start.item?.command || [start.name, start.input ? JSON.stringify(start.input) : ''].filter(Boolean).join(' ');
    return [{ itemId: start.itemId, command: String(command).slice(0, 300),
      streamedChars: group.filter(r => r.kind === 'output_delta').reduce((n, r) => n + String(r.text || '').length, 0) }];
  });
}

function finalAssignments(c, decision) {
  const reviews = { ...(c.st.reviewResults || {}) };
  for (const result of decision.review?.results || []) reviews[result.requirementId] = { ...result, batchId: decision.review.batchId };
  return (c.st.model?.assignments || []).filter(a => {
    if (a.workspaceMode === 'read_only' || ['abandoned', 'cancelled', 'failed'].includes(a.status)) return false;
    const attempts = (c.st.model.attempts || []).filter(t => t.assignmentId === a.assignmentId);
    if (attempts.length && attempts.at(-1).status !== 'COMPLETED') return false;
    if (a.lane?.planId) {
      const plan = c.st.lanePlans?.[a.lane.planId];
      return !!plan?.integrationHead && ['awaiting_final_review', 'reviewed', 'resolved_by_rework'].includes(plan.status) &&
        !!plan.acceptedAssignmentIds?.includes(a.assignmentId) && !plan.rejectedAssignmentIds?.includes(a.assignmentId);
    }
    if (a.requirementIds?.length) return a.requirementIds.some(id => reviews[id]?.status === 'met' && reviews[id].batchId === a.batchId);
    const batch = c.st.model.batches?.find(b => b.batchId === a.batchId);
    return batch?.status === 'reviewed' || decision.review?.batchId === a.batchId;
  });
}
function obligations(c, decision) {
  const assignments = c.st.model?.assignments || [], requirements = [];
  const reviewed = assignments.filter(a => a.batchId === decision.review?.batchId);
  const candidateAcceptance = reviewed.some(a => {
    const plan = c.st.lanePlans?.[a.lane?.planId];
    // Rejecting a candidate does not turn a later met revision into a final-tree
    // review. Its same sealed assignment and repair point still require proof.
    return plan?.status === 'ready' || (plan && !plan.integrationHead &&
      ['rejected', 'conflict', 'resolved_by_rework'].includes(plan.status) && acceptedCandidate(c, a, decision.review));
  });
  const final = decision.decision === 'done' && (!decision.conclusion || decision.conclusion === 'succeeded') && !candidateAcceptance;
  for (const result of decision.review?.results || []) {
    if (candidateAcceptance) continue; // accepted candidates use the patch OR all-artifacts rule below
    // only a met verdict accepts work on the Lead's word; not_met/partial accepts nothing and sends more work, as for candidates
    if (result.status !== 'met' || !(result.evidenceRefs || []).includes('ev-lead-current')) continue;
    const associated = reviewed.filter(a => a.requirementIds?.includes(result.requirementId));
    const artifacts = associated.flatMap(a => (a.expectedArtifacts || []).map(name => ({ name, root: candidateAcceptance ? a.candidateDirectory || a.workspace : c.workspace, assignmentId: a.assignmentId })));
    requirements.push({ requirementId: result.requirementId, artifacts, requireNonemptyRead: artifacts.length === 0 });
  }
  const candidates = candidateAcceptance ? reviewed.filter(a => a.workspaceMode !== 'read_only' && acceptedCandidate(c, a, decision.review)) : [];
  const accepted = final ? finalAssignments(c, decision) : [];
  const finalArtifacts = [...new Set(accepted.flatMap(a => a.expectedArtifacts || []))].map(name => ({ name, root: c.workspace }));
  const reviewPointIds = [...(decision.review?.batchId ? ['batch:' + decision.review.batchId] : []), ...(final ? ['final:done'] : [])];
  return { final, candidateAcceptance, candidates, requirements, finalArtifacts, finalAssignmentIds: accepted.map(a => a.assignmentId), reviewPointIds, needed: final || requirements.length > 0 || candidates.length > 0 };
}
function measuredArtifact(target) {
  const { root, name } = target;
  if (!root || !validArtifactPath(name)) return { ...target, error: 'unsafe or missing artifact location' };
  try {
    const expectedHash = contentHash(root, name);
    if (!expectedHash) return { ...target, error: 'declared artifact is missing' };
    const bytes = fs.readFileSync(path.resolve(root, name));
    if (sha(bytes) !== expectedHash) return { ...target, error: 'artifact changed while measured' };
    const measured = { ...target, absolutePath: path.resolve(root, name), sha256: expectedHash, bytes: bytes.length };
    // A screenshot or other binary file has no complete text a native read could show: the App's measured hash covers it.
    if (!Buffer.from(bytes.toString('utf8')).equals(bytes)) return { ...measured, binary: true };
    // Generated text this large (measurements, a built page with its data) cannot be read whole by a model either: the App's hash
    // covers the bytes, and the Lead must show a real excerpt of them (see excerptRead).
    if (bytes.length > OVERSIZE_TEXT_BYTES) return { ...measured, oversize: true, content: bytes.toString('utf8') };
    return { ...measured, content: bytes.toString('utf8') };
  } catch (error) { return { ...target, error: error.code || error.message }; }
}
function finalRepairBinding(c, assignmentIds) {
  const model = c.st.model || {}, ids = new Set(assignmentIds);
  const assignments = (model.assignments || []).filter(a => ids.has(a.assignmentId)).map(a => ({
    assignmentId: a.assignmentId, batchId: a.batchId, workspaceMode: a.workspaceMode, workspace: a.workspace,
    expectedArtifacts: a.expectedArtifacts, requirementIds: a.requirementIds, lane: a.lane,
    attemptId: a.result?.attempt_id || a.latestAttemptId || null,
    integrationHead: a.lane?.planId ? c.st.lanePlans?.[a.lane.planId]?.integrationHead : null,
  })).sort((a,b) => a.assignmentId.localeCompare(b.assignmentId));
  const requirements = new Set(assignments.flatMap(a => a.requirementIds || []));
  return sha(JSON.stringify({ runId: c.runId, epoch: model.epoch, assignments,
    attempts: (model.attempts || []).filter(a => ids.has(a.assignmentId)).map(a => ({ assignmentId: a.assignmentId, attemptId: a.attemptId, status: a.status })),
    requirements: (c.st.requirements?.items || []).filter(r => requirements.has(r.requirementId)),
  }));
}
function finalRepairReads(c, scope, sourceSeq) {
  const transaction = c.st.leadReadRepairPoints?.['final:done']?.transaction;
  const empty = { calls: [], sources: [] };
  if (!scope.final || !transaction || !sourceSeq || !scope.finalArtifacts.length ||
      transaction.binding !== finalRepairBinding(c, scope.finalAssignmentIds)) return empty;
  for (const target of scope.finalArtifacts) {
    const current = measuredArtifact(target);
    if (current.error || !transaction.artifacts.some(a => a.absolutePath === current.absolutePath && a.sha256 === current.sha256 && a.bytes === current.bytes)) return empty;
  }
  const window = { after: transaction.afterSeq, before: sourceSeq };
  // A different execution or an unproved/dirty check cannot carry the old read
  // across its boundary, even if a file later returns to the same bytes.
  if (eventsOf(c, ['executor_started', 'executor_finished', 'verify_result'], window).some(e => e.type !== 'verify_result' || e.tree_clean !== true || e.touched?.length)) return empty;
  const calls = [], sources = [];
  for (const event of eventsOf(c, ['public_events'], window).filter(e => e.role === 'lead')) {
    const read = sourceCalls(c, event, 'final repair');
    sources.push({ seq: event.seq, evidence: event.evidence, count: event.count });
    calls.push(...read.map(call => ({ ...call, sourceSeq: event.seq, sourceId: event.evidence.sourceId })));
  }
  return { calls, sources };
}
// Complete reads matched before this review point's repair began. They stay valid only while nothing could have changed the
// files in between (no Worker execution, no dirty or touching check); the caller still compares each file's current hash.
function carriedReads(c, pointId) {
  const carry = c.st.leadReadRepairPoints?.[pointId]?.carried;
  if (!carry?.reads?.length) return [];
  if (eventsOf(c, ['executor_started', 'executor_finished', 'verify_result'], { after: carry.afterSeq }).some(e => e.type !== 'verify_result' || e.tree_clean !== true || e.touched?.length)) return [];
  return carry.reads;
}
function verifyLeadReads(c, decision, { phase = 'decision' } = {}) {
  const scope = obligations(c, decision);
  const source = c.lastLeadPublicEvidence, records = [];
  let archiveError = null;
  try {
    if (!source) throw new Error('current Lead public event source is missing');
    const body = c.evidence.readSource(source.evidence.sourceId);
    if (body.status !== 'ok') throw new Error('current Lead public event source is ' + body.status);
    const parsed = body.text.trim() ? body.text.trim().split('\n').map(JSON.parse) : [];
    if (parsed.length !== source.count) throw new Error('current Lead public event count mismatch');
    records.push(...parsed);
  } catch (error) { archiveError = error.message; }
  const calls = completedCalls(records).map(call => ({ ...call, sourceSeq: source?.seq, sourceId: source?.evidence.sourceId })), missing = [], matches = [];
  const successfulCalls = calls.filter(call => call.ok && call.output.length > 0).map(call => ({
    itemId: call.itemId, sourceId: source?.evidence.sourceId,
    publicEventIds: call.publicEventIds, exitCode: call.exitCode, isError: call.isError, completed: true,
  }));
  if (!scope.needed) return { needed: false, ok: true, final: false, successfulCalls, reviewPointIds: scope.reviewPointIds };
  let repair = { calls: [], sources: [] };
  try { repair = finalRepairReads(c, scope, source?.seq); } catch (error) { archiveError = error.message; }
  const finalCalls = [...calls, ...repair.calls];
  const candidateCalls = [...calls], candidateSources = [];
  if (scope.candidates.length && source?.seq) {
    try {
      const collected = eventsOf(c, ['batch_collected']).findLast(e => e.batch_id === decision.review.batchId);
      if (collected) for (const event of eventsOf(c, ['public_events'], { after: collected.seq, before: source.seq }).filter(e => e.role === 'lead')) {
        const read = sourceCalls(c, event, 'candidate review');
        candidateSources.push({ seq: event.seq, evidence: event.evidence, count: event.count });
        candidateCalls.push(...read.map(call => ({ ...call, sourceSeq: event.seq, sourceId: event.evidence.sourceId })));
      }
    } catch (error) { archiveError = error.message; }
  }
  const pointId = scope.final || phase === 'final_measurement' ? 'final:done' : 'batch:' + decision.review?.batchId;
  const carried = carriedReads(c, pointId);
  const verify = (target, requirementId = null, available = scope.final ? finalCalls : calls) => {
    const measured = measuredArtifact(target);
    const evidence = { artifact: target.name, absolutePath: measured.absolutePath || path.resolve(target.root || c.workspace, target.name),
      requirementId, assignmentId: target.assignmentId || null, sha256: measured.sha256 || null, bytes: measured.bytes ?? null };
    if (measured.binary) { matches.push({ ...evidence, kind: 'binary_app_hash' }); return; }
    if (measured.oversize) {
      const excerpt = available.find(call => readsWhole(call, measured.content)) || excerptRead(available, measured.content);
      const earlier = !excerpt && carried.find(r => r.absolutePath === measured.absolutePath && r.sha256 === measured.sha256);
      if (excerpt) matches.push({ ...evidence, kind: 'oversize_app_hash', seq: excerpt.sourceSeq, sourceId: excerpt.sourceId, itemId: excerpt.itemId, publicEventIds: excerpt.publicEventIds });
      else if (earlier) matches.push({ ...evidence, kind: 'oversize_app_hash', seq: earlier.seq, sourceId: earlier.sourceId, itemId: earlier.itemId, publicEventIds: earlier.publicEventIds, carriedFrom: earlier.turn });
      else missing.push({ ...evidence, oversize: true, reason: `text over ${OVERSIZE_TEXT_BYTES} bytes: the App hash covers the bytes; a successful native read showing at least ${MIN_EXCERPT_CHARS} characters of them is required` });
      return;
    }
    // Match v2's content rule without restricting the native read method or
    // requiring a literal pathname in a command that may enumerate files.
    const read = !measured.error && available.find(call => readsWhole(call, measured.content));
    // The repair message asks only for the files still missing; a complete read of the same bytes earlier at this review
    // point still counts (see beginReadRepair).
    const earlier = !read && !measured.error && carried.find(r => r.absolutePath === measured.absolutePath && r.sha256 === measured.sha256);
    const parts = !read && !earlier && !measured.error && segmentedRead(available, measured.content);
    if (read) matches.push({ ...evidence, outputSource: readSource(read, measured.content), seq: read.sourceSeq, sourceId: read.sourceId, itemId: read.itemId, publicEventIds: read.publicEventIds });
    else if (earlier) matches.push({ ...evidence, outputSource: earlier.outputSource, seq: earlier.seq, sourceId: earlier.sourceId, itemId: earlier.itemId, publicEventIds: earlier.publicEventIds, carriedFrom: earlier.turn });
    else if (parts) matches.push({ ...evidence, kind: 'segmented_read', outputSource: 'segments', seq: parts[0].sourceSeq, sourceId: parts[0].sourceId, itemId: parts[0].itemId,
      itemIds: parts.map(call => call.itemId), publicEventIds: parts.flatMap(call => call.publicEventIds || []) });
    else missing.push({ ...evidence, reason: measured.error || 'no successful completed native reads together contain every line of the current bytes' });
  };
  for (const requirement of scope.requirements) {
    for (const target of requirement.artifacts) verify(target, requirement.requirementId);
    if (requirement.requireNonemptyRead) {
      const read = calls.find(call => call.ok && call.output.length > 0 &&
        (/Read|Get-Content|readFile|ReadAll|Select-String|\bcat\b|\btype\b|\brg\b/i.test(call.name + JSON.stringify(call.input))));
      if (read) matches.push({ requirementId: requirement.requirementId, artifact: null, seq: source.seq, sourceId: source.evidence.sourceId, itemId: read.itemId, publicEventIds: read.publicEventIds });
      else missing.push({ requirementId: requirement.requirementId, artifact: null, reason: 'no declared artifact: a completed successful nonempty native read is required' });
    }
  }
  for (const assignment of scope.candidates) {
    const paths = candidateReviewPaths(c, assignment, assignment.result);
    const patch = paths.patch && measuredArtifact({ root: path.dirname(paths.patch.absolutePath), name: 'patch.diff', assignmentId: assignment.assignmentId });
    const patchCall = patch && !patch.error && patch.sha256 === paths.patch.sha256 && candidateCalls.find(call => readsWhole(call, patch.content));
    if (patchCall) {
      matches.push({ assignmentId: assignment.assignmentId, kind: 'complete_patch', artifact: paths.patch.aliasRef, absolutePath: paths.patch.absolutePath,
        sha256: patch.sha256, bytes: patch.bytes, outputSource: readSource(patchCall, patch.content), seq: patchCall.sourceSeq, sourceId: patchCall.sourceId, itemId: patchCall.itemId, publicEventIds: patchCall.publicEventIds });
      continue;
    }
    const start = matches.length, missingStart = missing.length;
    for (const name of assignment.expectedArtifacts || []) verify({ name, root: assignment.candidateDirectory, assignmentId: assignment.assignmentId }, null, candidateCalls);
    for (const match of matches.slice(start)) match.kind = 'complete_artifact';
    if (!(assignment.expectedArtifacts || []).length || missing.length > missingStart) missing.push({ assignmentId: assignment.assignmentId,
      artifact: paths.patch?.aliasRef || null, absolutePath: paths.patch?.absolutePath || null,
      aliasRef: paths.patch?.aliasRef || null, leadRelativePath: paths.patch?.leadRelativePath || null,
      leadWorkingDirectory: paths.patch?.leadWorkingDirectory || null,
      reason: 'accepted candidate lacks a complete App patch read or complete reads of every candidate expectedArtifact' });
  }
  for (const target of scope.finalArtifacts) verify(target);
  if (archiveError) missing.push({ artifact: null, reason: archiveError });
  // Candidate acceptance is a batch point. A real final-tree done review has
  // its own stable point, including when it revisits that same sealed batch.
  const reviewPointId = pointId;
  return { needed: true, ok: missing.length === 0, final: scope.final, candidateAcceptance: scope.candidateAcceptance, phase, reviewPointId, reviewPointIds: scope.reviewPointIds,
    decisionId: decision.decisionId || null, round: c.st.round, turn: c.st.turns.lead,
    sourceSeq: source?.seq || null, sourceId: source?.evidence.sourceId || null, source: source?.evidence || null,
    ...(scope.candidateAcceptance ? { candidateSources, candidateCompletedSuccessfulCalls: candidateCalls.filter(call => call.ok).length } : {}),
    ...(repair.sources.length ? { finalRepairSources: repair.sources, finalRepairCompletedSuccessfulCalls: repair.calls.filter(call => call.ok).length } : {}),
    declaredFinalArtifacts: scope.finalArtifacts.map(a => a.name), finalAssignmentIds: scope.finalAssignmentIds, matches, missing, successfulCalls,
    unfinishedCalls: unfinishedCalls(records).map(call => ({ ...call, seq: source?.seq || null, sourceId: source?.evidence.sourceId || null })),
    failedCalls: calls.filter(call => !call.ok || !matches.some(match => match.itemId === call.itemId || match.itemIds?.includes(call.itemId))).map(call => ({ itemId: call.itemId, exitCode: call.exitCode ?? null, isError: call.isError ?? null,
      seq: source?.seq || null, sourceId: source?.evidence.sourceId || null, output: call.output })),
    completedSuccessfulCalls: calls.filter(call => call.ok).length, contentRule: 'completed native success, whole current measured bytes; newline normalization only' };
}
function verifiedSteps(trail, calls) {
  const seen = new Set();
  return (trail || []).flatMap(step => {
    const call = calls.find(call => call.completed === true && (call.exitCode === 0 || call.isError === false) &&
      ((step.publicEventId && call.publicEventIds.includes(step.publicEventId)) || (step.itemId && call.itemId === step.itemId)));
    if (!call || (step.sourceId && step.sourceId !== call.sourceId)) return [];
    const key = JSON.stringify([call.itemId, step.kind, step.file, step.query, step.command]);
    if (seen.has(key)) return []; seen.add(key);
    return [{ ...step, ...call }];
  });
}
function repairPoints(c, result) {
  const points = c.st.leadReadRepairPoints ||= {};
  // Old interrupted states have only a Run total. Do not silently grant a
  // second repair to the first ambiguous review point on such a resume.
  if (!Object.keys(points).length && c.st.leadReadRepairAttempts > 0 && result.reviewPointId) points[result.reviewPointId] = { repairAttempts: Math.min(1, c.st.leadReadRepairAttempts), inheritedLegacyBudget: true };
  for (const id of result.reviewPointIds || []) points[id] ||= { repairAttempts: 0 };
  if (result.reviewPointId) points[result.reviewPointId] ||= { repairAttempts: 0 };
  return points;
}
function beginReadRepair(c, result) {
  const points = repairPoints(c, result), point = points[result.reviewPointId];
  if (!point || point.repairAttempts >= 1) return false;
  point.repairAttempts++; c.st.leadReadRepairAttempts = (c.st.leadReadRepairAttempts || 0) + 1;
  point.carried = { afterSeq: c.seq, reads: (result.matches || []).filter(m => m.absolutePath && m.sha256 && m.itemId).map(m => ({
    absolutePath: m.absolutePath, sha256: m.sha256, itemId: m.itemId, seq: m.seq, sourceId: m.sourceId, publicEventIds: m.publicEventIds,
    outputSource: m.outputSource, turn: result.turn ?? null })) };
  if (result.final && result.finalAssignmentIds?.length && Number.isInteger(result.sourceSeq)) point.transaction = {
    afterSeq: c.seq, binding: finalRepairBinding(c, result.finalAssignmentIds),
    artifacts: result.declaredFinalArtifacts.map(name => measuredArtifact({ root: c.workspace, name })).filter(m => !m.error)
      .map(m => ({ absolutePath: m.absolutePath, sha256: m.sha256, bytes: m.bytes })),
  };
  return true;
}
function recordVerification(c, result) {
  const points = repairPoints(c, result);
  if (!result.needed) return null;
  const value = { ...result, repairAttempts: c.st.leadReadRepairAttempts || 0,
    pointRepairAttempts: points[result.reviewPointId]?.repairAttempts || 0, repairAttemptsByPoint: Object.fromEntries(Object.entries(points).map(([id, p]) => [id, p.repairAttempts])) };
  const evidence = c.archiveEvidence(JSON.stringify(value), { role: 'app', sourceEvent: 'lead_read_verification', kind: 'lead_read_verification', logicalId: `${c.runId}:lead-read:${c.st.turns.lead}:${result.phase || 'decision'}` });
  c.assertPersistence();
  c.emitEvent('lead_read_verification', { ...value, evidence });
  const stored = { ...value, seq: c.seq, evidence };
  (c.st.leadReadVerifications ||= []).push(stored); c.saveState();
  return stored;
}
function repairMessage(result) {
  const files = [...new Set(result.missing.map(m => m.absolutePath || m.artifact).filter(Boolean))];
  const aliases = result.candidateAcceptance ? result.missing.filter(m => m.aliasRef && m.leadRelativePath) : [];
  const candidatePaths = result.candidateAcceptance ?
    '\nCandidate proof alternatives: each full App patch OR all current expected artifacts for that assignment.\n' +
    aliases.map(m => `App patch alias ${m.aliasRef}; native path from Lead cwd ${JSON.stringify(m.leadWorkingDirectory)}: ${JSON.stringify(m.leadRelativePath)}`).join('\n') : '';
  let remaining = 48000;
  const diagnostics = result.failedCalls.length ? result.failedCalls.slice(0, 16).map(call => {
    const raw = call.output.slice(0, Math.min(8000, remaining)); remaining -= raw.length;
    return `itemId ${call.itemId}; exitCode ${call.exitCode}; isError ${call.isError}\n` + protocol.untrusted('native-tool-output', raw) +
      (raw.length < call.output.length ? `\n[App bounded this raw-output preview; complete original is archived at sourceId ${call.sourceId}, seq ${call.seq}.]` : '');
  }).join('\n') :
    protocol.untrusted('native-read-diagnostic', JSON.stringify(result.missing));
  // Windows PowerShell writes its own output in the console code page (e.g. cp936) and the Codex tool host decodes it as UTF-8:
  // the bytes are gone before the App sees them. A native program's raw output survives (see protocol.LEAD_READ_COMMAND).
  const lossy = result.failedCalls.some(call => call.output.includes('�')) ?
    'Some output below already contains U+FFFD: non-ASCII text was garbled before it reached you or the App (Windows PowerShell output in the ' +
    `console code page, decoded as UTF-8). Read each file again with ${protocol.LEAD_READ_COMMAND} (a Windows path): a native program's bytes ` +
    'pass through unchanged.\n' : '';
  return (result.candidateAcceptance ? 'App could not verify the accepted candidate reads from the archived native tool results in this collected batch review. ' : 'App could not verify the claimed Lead reads from this turn\'s archived native tool results. ') +
    'The proposed met/done has not been accepted. One same-session read repair is available; no Worker is dispatched. ' +
    (files.length ? 'Files requiring a successful complete read of their current measured bytes:\n' + files.map(f => JSON.stringify(f)).join('\n') : 'A successful native read with nonempty output is required.') +
    candidatePaths + (result.missing.some(m => m.oversize) ? `\nA file over ${OVERSIZE_TEXT_BYTES} bytes does not need a whole read: the App's hash covers its bytes. Do not print it whole. Print the raw bytes of the part you judge from (at least ${MIN_EXCERPT_CHARS} characters), e.g. python -c "import sys; sys.stdout.buffer.write(open(r'<path>','rb').read(4000))"; a summary or re-encoded dump (json.dumps) is not a read of its bytes.` : '') +
    unfinishedText(result) +
    '\nReturn a fresh decision after the missing read evidence is available. Basis text and Worker reports do not establish a read.\n' + lossy + diagnostics;
}
// Commands that were still running when the turn ended: what the Lead saw of them was only the output so far, with no exit status.
function unfinishedText(result) {
  const open = result.unfinishedCalls || [];
  if (!open.length) return '';
  return `\n${open.length} of your commands did not finish within your turn (your tool returned their output so far and they kept running), ` +
    'so they have no exit status and are not a read:\n' + open.slice(0, 8).map(call => `itemId ${call.itemId}: ${JSON.stringify(call.command)}`).join('\n') +
    `\nA read counts only when its command ends before your turn does. Read with a command that finishes quickly: a whole file only when it is small, ` +
    `and for a large one the raw bytes of a part (at least ${MIN_EXCERPT_CHARS} characters).`;
}
// After the one repair, a met verdict of a mid-run review whose read still is not proved is not accepted, yet the run goes on: the App
// records it as not_met (revisable with a proved read later) and carries out the rest of the Lead's decision. Ending the whole run
// over an unproved read lost the work in progress (20261026-063822-339000: round 1 of 20, the next task ready). A final done, a
// candidate acceptance or a gap the App cannot tie to a requirement keeps ending the run unverified.
function holdUnprovenVerdicts(decision, result) {
  if (result.final || result.candidateAcceptance || !decision.review?.results?.length || !result.missing.length) return null;
  if (result.missing.some(m => !m.requirementId)) return null;
  const unproved = new Set(result.missing.map(m => m.requirementId)), held = [];
  const results = decision.review.results.map(x => {
    if (x.status !== 'met' || !unproved.has(x.requirementId)) return x;
    const files = result.missing.filter(m => m.requirementId === x.requirementId).map(m => m.artifact).filter(Boolean);
    held.push({ requirementId: x.requirementId, files });
    return { ...x, status: 'not_met', evidenceRefs: (x.evidenceRefs || []).filter(ref => ref !== 'ev-lead-current'), heldByApp: true,
      basis: `[App: the Lead judged this met, but no completed native read proved ${files.length ? files.join(', ') : 'it'}; kept open] ${x.basis || ''}`.trim() };
  });
  if (!held.length) return null;
  return { decision: { ...decision, review: { ...decision.review, results } }, held };
}
function heldVerdictNote(held, result) {
  return '\n\nTHE APP DID NOT ACCEPT YOUR MET VERDICT' + (held.length > 1 ? 'S' : '') + ' (read not proved after the one repair): ' +
    held.map(h => `${h.requirementId}${h.files.length ? ` (${h.files.join(', ')})` : ''}`).join('; ') +
    '. Each is recorded as not_met and stays open; the rest of your decision was carried out. To accept it later, revise that batch ' +
    'review in a turn where you read the files with commands that finish before your turn ends.' + unfinishedText(result);
}
module.exports = { OVERSIZE_TEXT_BYTES, MIN_EXCERPT_CHARS, eventsOf, segmentedRead, obligations, finalAssignments, measuredArtifact, verifyLeadReads, verifiedSteps, beginReadRepair, recordVerification, repairMessage, holdUnprovenVerdicts, heldVerdictNote };
