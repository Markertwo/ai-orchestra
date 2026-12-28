'use strict';
// ControlGateway (PRD §9): the only way the lead's words become an action of the app.
//
// Trust comes from WHERE the text was read (the reply of this run's lead session to this turn's marker), never from what it says:
// the conductor only hands this gateway the lead's own reply, and fences quoted inside <<<UNTRUSTED …>>> blocks are ignored.
// A block is checked against the run (runId, epoch, round, open/settled batch, known checks, requirements, the person's message ids),
// a repeated decisionId returns the first receipt instead of acting twice, and every lead turn's parse result is counted (AT58).
//
// Protocol v2, M1 subset (Appendix A): one block type, `lead_turn`, with action.kind delegate_batch (exactly one assignment, worker-1),
// request_checks, ask_user or finish. The older v1 block ({"decision": "delegate" | "done" | "ask"}) is still read and mapped.
const protocol = require('./protocol');
const { normalizeProposals } = require('./strategy-proposals');
const { validArtifactPath } = require('./delivery-evidence');

const FORBIDDEN = ['model', 'provider', 'account', 'role', 'workerTemplate'];
const PHASES = {
  M1: { maxAssignments: 1, kinds: ['delegate_batch', 'request_checks', 'ask_user', 'finish'], newWorkers: false },
  M2: { maxAssignments: 8, kinds: ['delegate_batch', 'request_checks', 'ask_user', 'finish'], newWorkers: true },
  M3: { maxAssignments: 8, kinds: ['delegate_batch', 'request_checks', 'ask_user', 'finish', 'strategy_proposals'], newWorkers: true },
};
const ALL_KINDS = ['delegate_batch', 'request_checks', 'ask_user', 'finish', 'strategy_proposals'];
const RESULT_STATUS = ['met', 'not_met', 'blocked', 'waived'];
const CONCLUSIONS = ['succeeded', 'partial', 'failed'];
const ID = /^[A-Za-z0-9._:-]{1,64}$/;

const fail = (code, message) => ({ ok: false, error: { code, message } });
const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const str = (x, max) => typeof x === 'string' && x.length <= max;
// A requirement named loosely ("r2", "R2", "r-02" for "R-002"; measured 2026-10-29: a whole Lead turn was refused for "r2")
// is read as the one known id it can only mean. Two or no matches leave it unknown.
const idKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^([a-z]*)0*(\d+)$/, '$1$2');
function knownId(id, known) {
  if (known.includes(id)) return id;
  const hits = [...new Set(known)].filter((k) => idKey(k) === idKey(id));
  return typeof id === 'string' && hits.length === 1 ? hits[0] : null;
}

// Slips with exactly one possible meaning are corrected instead of refusing the whole Lead turn (each costs a full Lead turn;
// measured in the 2026-10-29 evaluation runs: a review sent when there was nothing to review, a requirement without its source
// when the person had sent one message, an assignment without its requirement when there was one). Returns what was changed;
// everything else is validated unchanged.
function repairLeadTurn(d, ctx) {
  const fixes = [];
  const target = ctx.reviewBatchId || ctx.reviewRevisionBatchId;
  // only an empty review is dropped: one with verdicts carries the Lead's judgement (measured 2026-10-29: dropping fresh verdicts
  // after a request_checks left the evidence gate with stale ones and the run ended unverified), so it goes back as before
  if (isObj(d.review) && !target && !(Array.isArray(d.review.results) && d.review.results.length)) { delete d.review; fixes.push('dropped an empty "review": there was no batch to review'); }
  else if (isObj(d.review) && target && d.review.batchId !== target && (d.review.batchId === undefined || idKey(d.review.batchId) === idKey(target))) {
    d.review.batchId = target; fixes.push(`review.batchId set to ${target}`);
  }
  const messages = ctx.messageIds || [];
  if (Array.isArray(d.requirements)) for (const r of d.requirements) {
    if (isObj(r) && (r.change === undefined || r.change === 'add') && (!Array.isArray(r.sourceMessageIds) || !r.sourceMessageIds.length) && messages.length === 1) {
      r.sourceMessageIds = [messages[0]]; fixes.push(`requirement ${r.ref || '?'} cites the person's only message ${messages[0]}`);
    }
  }
  // a task names a requirement this same decision adds by the id the App is about to give it ("R-004" for the next one): use its ref
  // (measured 2026-10-29: each note that added a requirement cost one refused Lead turn this way)
  const adds = Array.isArray(d.requirements) ? d.requirements.map((r, i) => [r, i]).filter(([r]) => isObj(r) && (r.change === undefined || r.change === 'add')) : [];
  if (adds.length && Number.isInteger(ctx.nextRequirementNumber)) {
    const upcoming = new Map(adds.map(([r, i], k) => [idKey(`R-${String(ctx.nextRequirementNumber + k).padStart(3, '0')}`), typeof r.ref === 'string' && r.ref ? r.ref : (r.ref = String(i + 1))]));
    const refs = new Set(upcoming.values());   // "r1" is this decision's own ref, never the id R-001 by loose spelling
    for (const a of isObj(d.action) && Array.isArray(d.action.assignments) ? d.action.assignments : []) {
      if (!isObj(a) || !Array.isArray(a.requirementIds)) continue;
      a.requirementIds = a.requirementIds.map((id) => {
        const ref = typeof id === 'string' && /^R-\d+$/i.test(id) && !refs.has(id) && !(ctx.requirementIds || []).includes(id) && upcoming.get(idKey(id));
        if (!ref || ref === id) return id;
        fixes.push(`assignment names the new requirement ${id} by its ref ${ref}`);
        return ref;
      });
    }
  }
  const known = [...new Set([...(ctx.requirementIds || []), ...(Array.isArray(d.requirements) ? d.requirements.filter((r) => isObj(r) && (r.change === undefined || r.change === 'add') && r.ref).map((r) => r.ref) : [])])];
  const assignments = isObj(d.action) && Array.isArray(d.action.assignments) ? d.action.assignments : [];
  for (const a of assignments) {
    if (isObj(a) && (!Array.isArray(a.requirementIds) || !a.requirementIds.length) && known.length === 1) { a.requirementIds = [known[0]]; fixes.push(`assignment serves the only requirement ${known[0]}`); }
  }
  return fixes;
}
const strList = (x) => Array.isArray(x) && x.every((s) => typeof s === 'string');

// Run 20261121-215500-679000: "line 48 column 5" alone did not show the Lead the closing brace it had left out. The line is quoted.
function jsonErrorLine(raw, message) {
  const lines = String(raw).split(/\r?\n/);
  let at = /line (\d+) column/.exec(message)?.[1];
  if (!at) { const pos = /position (\d+)/.exec(message)?.[1]; if (pos) at = String(raw).slice(0, Number(pos)).split('\n').length; }
  const n = Number(at);
  if (!n || n > lines.length) return '';
  const show = i => `${i}: ${lines[i - 1].length > 200 ? lines[i - 1].slice(0, 200) + '…' : lines[i - 1]}`;
  return `; the block's lines there:\n${[n - 1, n].filter(i => i >= 1).map(show).join('\n')}`;
}

// The block's text: the last ```orchestra fence (or bare JSON object) that is not inside an UNTRUSTED block the lead quoted.
function extractBlock(text) {
  const clean = String(text || '').replace(/<<<UNTRUSTED [^\n>]* ([0-9a-f]{8})>>>[\s\S]*?<<<END \1>>>/g, '');
  // The closing fence starts a line. Run 20261116-224720-015000: a Lead's question held a ```powershell example inside its JSON
  // string (written with \n escapes), and ending the block at that inner ``` cut the JSON in half. A JSON string cannot hold a real
  // line break, so a fence at the start of a line is never inside one. A block the first ``` already closes as valid JSON (a closing
  // fence written right after the JSON included) is read exactly as before.
  const lastOf = re => { let m, last = null; while ((m = re.exec(clean))) last = m[1]; return last; };
  const first = lastOf(/```[ \t]*orchestra(?:-decision)?[ \t]*\r?\n([\s\S]*?)```/gi);
  if (first !== null) {
    try { JSON.parse(first); return first; } catch { /* maybe cut at a ``` inside a string */ }
    return lastOf(/```[ \t]*orchestra(?:-decision)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/gi) ?? first;
  }
  for (let end = clean.lastIndexOf('}'); end >= 0; end = clean.lastIndexOf('}', end - 1)) {
    let depth = 0;
    for (let i = end; i >= 0; i--) {
      if (clean[i] === '}') depth++;
      else if (clean[i] === '{' && --depth === 0) {
        const candidate = clean.slice(i, end + 1);
        if (/"(decision|type)"/.test(candidate)) return candidate;
        break;
      }
    }
  }
  return null;
}

function forbiddenIn(obj, where) {
  if (!isObj(obj)) return null;
  const hit = FORBIDDEN.find((k) => Object.prototype.hasOwnProperty.call(obj, k));
  return hit ? `${where}${where ? '.' : ''}${hit}` : null;
}

// ctx: { runId, epoch, round, phase, checkIds: string[], requirementIds: string[] (active + withdrawn ids the ledger knows),
//        messageIds: string[] (the person's messages the lead may cite), waiverMessageIds: string[] (person messages other than the goal),
//        reviewBatchId: the batch whose result the lead got and has not judged yet (null: none), openBatchId, firstTurn: boolean }
function validateLeadTurn(d, ctx) {
  const phase = PHASES[ctx.phase || 'M1'];
  if (d.protocolVersion !== 2) return fail('E_SCHEMA', '"protocolVersion" must be 2');
  if (d.type !== 'lead_turn') return fail('E_SCHEMA', '"type" must be "lead_turn"');
  const f = forbiddenIn(d, '') || forbiddenIn(d.action, 'action') || (Array.isArray(d.action && d.action.assignments) && d.action.assignments.map((a, i) => forbiddenIn(a, `action.assignments[${i}]`) || forbiddenIn(a && a.worker, `action.assignments[${i}].worker`)).find(Boolean));
  if (f) return fail('E_FORBIDDEN_FIELD', `"${f}" is not allowed: models, providers, accounts and roles are chosen by the person, not in a decision`);
  if (!str(d.decisionId, 64) || !ID.test(d.decisionId)) return fail('E_SCHEMA', '"decisionId" must be a short id (letters, digits, . _ : -), unique in this run');
  if (d.runId !== ctx.runId) return fail('E_SCHEMA', `"runId" must be "${ctx.runId}"`);
  if (d.runEpoch !== ctx.epoch) return fail('E_EPOCH', `"runEpoch" must be ${ctx.epoch} (the current epoch of this run)`);
  if (d.roundIndex !== ctx.round) return fail('E_ROUND', `"roundIndex" must be ${ctx.round} (this round)`);
  for (const k of ['summary', 'title', 'brief']) if (d[k] !== undefined && !str(d[k], 4000)) return fail('E_SCHEMA', `"${k}" must be a string`);

  // requirements: the lead's list (first turn) or its changes to it (later); the app gives the ids
  let requirements = null;
  if (d.requirements !== undefined) {
    if (!Array.isArray(d.requirements) || d.requirements.length > 40) return fail('E_SCHEMA', '"requirements" must be a list (at most 40)');
    requirements = [];
    for (const [i, r] of d.requirements.entries()) {
      const at = `requirements[${i}]`;
      if (!isObj(r)) return fail('E_SCHEMA', `${at} must be an object`);
      const change = r.change === undefined ? 'add' : r.change;
      if (!['add', 'modify', 'withdraw_proposal'].includes(change)) return fail('E_SCHEMA', `${at}.change must be add, modify or withdraw_proposal`);
      if (change !== 'withdraw_proposal' && (!str(r.text, 500) || !r.text.trim())) return fail('E_SCHEMA', `${at}.text must be a statement of at most 500 characters`);
      if (r.kind !== undefined && !['required', 'optional'].includes(r.kind)) return fail('E_SCHEMA', `${at}.kind must be "required" or "optional"`);
      if (r.suggestedCheck !== undefined && !str(r.suggestedCheck, 500)) return fail('E_SCHEMA', `${at}.suggestedCheck must be a string`);
      if (!strList(r.sourceMessageIds) || !r.sourceMessageIds.length) return fail('E_SCHEMA', `${at}.sourceMessageIds must list at least one of the person's message ids (${ctx.messageIds.join(', ')})`);
      const unknownMsg = r.sourceMessageIds.find((m) => !ctx.messageIds.includes(m));
      if (unknownMsg) return fail('E_SCHEMA', `${at}.sourceMessageIds names "${unknownMsg}", not a message of the person (${ctx.messageIds.join(', ')})`);
      const targetId = change === 'add' ? r.targetId : knownId(r.targetId, ctx.requirementIds);
      if (change !== 'add' && !targetId) return fail('E_UNKNOWN_REQUIREMENT', `${at}.targetId must be one of ${ctx.requirementIds.join(', ') || '(none yet)'}`);
      if (change === 'withdraw_proposal' && !r.sourceMessageIds.some((m) => ctx.waiverMessageIds.includes(m))) {
        return fail('E_WAIVER_SOURCE', `${at}: only the person can drop a requirement; cite the message in which they did (${ctx.waiverMessageIds.join(', ') || 'none so far'})`);
      }
      requirements.push({ ref: str(r.ref, 64) ? r.ref : `${i + 1}`, text: change === 'withdraw_proposal' ? '' : r.text.trim(), kind: r.kind || 'required', suggestedCheck: r.suggestedCheck || '', sourceMessageIds: [...new Set(r.sourceMessageIds)], change, targetId: targetId || null });
    }
  }
  if (ctx.firstTurn && !(requirements && requirements.some((r) => r.change === 'add'))) {
    return fail('E_SCHEMA', 'your first decision must list the goal\'s `requirements` (at least one; a simple goal can be a single requirement)');
  }

  // review: the lead's judgement of the batch it was just shown; required whenever there is one
  let review = null;
  if (d.review !== undefined && d.review !== null) {
    const v = d.review;
    if (!isObj(v)) return fail('E_SCHEMA', '"review" must be an object');
    const target = ctx.reviewBatchId || ctx.reviewRevisionBatchId;
    if (!target || v.batchId !== target) {
      const message = target ? `"review.batchId" must be "${target}" (the batch whose result you were just given)`
        : 'there is no batch to review now: leave out "review"';
      return fail('E_STALE_BATCH', message);
    }
    if (!Array.isArray(v.results)) return fail('E_SCHEMA', '"review.results" must be a list');
    const results = [];
    for (let [i, x] of v.results.entries()) {
      const at = `review.results[${i}]`;
      if (!isObj(x)) return fail('E_SCHEMA', `${at} must be an object`);
      const requirementId = knownId(x.requirementId, ctx.requirementIds);
      if (!requirementId) return fail('E_UNKNOWN_REQUIREMENT', `${at}.requirementId must be one of ${ctx.requirementIds.join(', ')}`);
      x = { ...x, requirementId };
      if (!RESULT_STATUS.includes(x.status)) return fail('E_SCHEMA', `${at}.status must be met, not_met, blocked or waived`);
      if (x.evidenceRefs !== undefined && !strList(x.evidenceRefs)) return fail('E_SCHEMA', `${at}.evidenceRefs must be a list of evidence ids`);
      if (x.basis !== undefined && !str(x.basis, 1000)) return fail('E_SCHEMA', `${at}.basis must be at most 1000 characters`);
      if (x.status === 'waived' && !ctx.waiverMessageIds.includes(x.waiverMessageId)) return fail('E_WAIVER_SOURCE', `${at}: "waived" needs waiverMessageId, the person's message that dropped it (${ctx.waiverMessageIds.join(', ') || 'they have sent none in this run'})`);
      const candidates = (ctx.candidateReviews || []).filter(a => a.requirementIds.includes(x.requirementId));
      if (x.status === 'met' && candidates.length && !candidates.some(a => a.evidenceRefs.some(id => (x.evidenceRefs || []).includes(id)))) {
        return fail('E_CANDIDATE_EVIDENCE', `${at}: candidate met must select an assignment using its own App diff/artifact fact: ${candidates.map(a => a.assignmentId + ': ' + (a.evidenceRefs.join(', ') || '(no completed App result)')).join('; ')}. ev-lead-current may accompany that fact but does not select a candidate for integration.`);
      }
      const rework = (ctx.reworkReview?.requirements || []).filter(r => r.requirementId === x.requirementId);
      if (x.status === 'met' && rework.some(r => !r.evidenceRefs.some(id => (x.evidenceRefs || []).includes(id)))) {
        return fail('E_REWORK_EVIDENCE', `${at}: this requirement belongs to an unpublished conflict/rejected lane result. A later-batch met review must cite its completed App delivery diff/artifact matching the CURRENT files. Available facts: ${rework.map(r => r.planId + ': ' + (r.evidenceRefs.join(', ') || '(no current completed rework fact)')).join('; ')}. Candidate facts and ev-lead-current alone cannot resolve the old lane. The review batch remains open for correction.`);
      }
      if (x.status === 'met' && x.evidenceRefs?.length && x.evidenceRefs.every(id => ctx.reworkReview?.unpublishedEvidenceRefs.includes(id))) {
        return fail('E_UNPUBLISHED_EVIDENCE', `${at}: only unpublished candidate facts were cited. They cannot settle delivered work. Current completed App delivery facts: ${ctx.reworkReview.deliveryEvidenceRefs.join(', ') || '(none)'}. The review batch remains open for correction.`);
      }
      results.push({ requirementId: x.requirementId, status: x.status, evidenceRefs: [...new Set(x.evidenceRefs || [])].slice(0, 20), basis: String(x.basis || '').slice(0, 1000), ...(x.status === 'waived' ? { waiverMessageId: x.waiverMessageId } : {}) });
    }
    if (v.parallelNote !== undefined && v.parallelNote !== null && !str(v.parallelNote, 500)) return fail('E_SCHEMA', '"review.parallelNote" must be at most 500 characters');
    if (v.notes !== undefined && !str(v.notes, 2000)) return fail('E_SCHEMA', '"review.notes" must be at most 2000 characters');
    review = { batchId: v.batchId, results, parallelNote: v.parallelNote || null, notes: v.notes || '' };
  } else if (ctx.reviewBatchId) {
    return fail('E_SCHEMA', `"review" is required: judge the result of batch ${ctx.reviewBatchId} for each requirement before deciding the next step`);
  }

  const a = d.action;
  if (!isObj(a) || !ALL_KINDS.includes(a.kind)) return fail('E_SCHEMA', `"action.kind" must be one of ${phase.kinds.join(', ')}`);
  if (!phase.kinds.includes(a.kind) && !(a.kind === 'strategy_proposals' && ctx.strategyEnabled === true)) {
    return fail('E_PHASE', `"${a.kind}" is not available yet in this version`);
  }
  const checksOf = (list, at) => {
    if (list === undefined) return { ok: true, value: undefined };
    if (!strList(list)) return fail('E_SCHEMA', `${at} must be a list of check ids`);
    const unknown = list.find((c) => !ctx.checkIds.includes(c));
    if (unknown) return fail('E_UNKNOWN_CHECK', `${at} names "${unknown}"; the checks you can choose are ${ctx.checkIds.join(', ') || '(none)'}`);
    return { ok: true, value: [...new Set(list)] };
  };
  if (ctx.strategyRequired && (a.kind === 'delegate_batch' || (a.kind === 'finish' && a.conclusion === 'succeeded'))) {
    return fail('E_STRATEGY_REQUIRED',
      'The person opted in: propose strategies and wait for their versioned selection before dispatch or success.');
  }
  const out = {
    protocolVersion: 2, decisionId: d.decisionId, summary: (d.summary || '').trim(), title: (d.title || '').trim(), requirements, review,
    ...(Array.isArray(d.plan) ? { plan: d.plan } : {}), ...(d.brief ? { brief: d.brief } : {}), ...(d.explore !== undefined ? { explore: d.explore } : {}),
  };
  if (a.kind === 'strategy_proposals') {
    if (ctx.strategyEnabled !== true) return fail('E_PHASE', 'organization choices are not enabled for this run');
    if (ctx.openBatchId) return fail('E_ACTIVE_BATCH', 'collect the active batch before proposing a strategy');
    try {
      return { ok: true, decision: { ...out, kind: a.kind, decision: 'strategy', ...normalizeProposals(a) } };
    } catch (error) { return fail('E_SCHEMA', error.message); }
  }
  if (a.kind === 'delegate_batch') {
    if (ctx.openBatchId) return fail('E_ACTIVE_BATCH', `batch ${ctx.openBatchId} is still going`);
    if (!Array.isArray(a.assignments) || !a.assignments.length) return fail('E_SCHEMA', '"action.assignments" must list the task');
    if (a.assignments.length > phase.maxAssignments) return fail('E_PHASE', `this version runs exactly ${phase.maxAssignments} assignment per batch (worker-1)`);
    if (ctx.maxWorkers && a.assignments.length > ctx.maxWorkers) return fail('E_WORKER_LIMIT', `batch exceeds configured Worker limit ${ctx.maxWorkers}`);
    const expanded = a.assignments.length > 1 || a.assignments.some(x => x?.worker?.kind === 'new' || (x?.worker?.workerId && x.worker.workerId !== 'worker-1'));
    if (expanded && phase.newWorkers && (!str(a.reason, 2000) || !a.reason.trim())) return fail('E_PARALLEL_REASON', 'explain the independent work and material benefit of using additional Workers in action.reason');
    if (a.assignments.length > 1) for (const key of ['parallelBenefit', 'integrationPlan']) if (!str(a[key], 2000) || !a[key].trim()) return fail('E_SCHEMA', `action.${key} is required for several assignments (at most 2000 characters)`);
    const asg = [];
    const workers = new Set();
    for (const [i, x] of a.assignments.entries()) {
      const at = `action.assignments[${i}]`;
      if (!isObj(x)) return fail('E_SCHEMA', `${at} must be an object`);
      const w = x.worker === undefined ? { kind: 'existing', workerId: 'worker-1' } : x.worker;
      if (!isObj(w) || !['existing', 'new'].includes(w.kind)) return fail('E_SCHEMA', `${at}.worker must be {"kind": "existing", "workerId": "worker-1"}`);
      const misplaced = Object.keys(w).find(key => !['kind', 'workerId'].includes(key));
      if (misplaced) return fail('E_SCHEMA', `${at}.worker.${misplaced} is misplaced: worker contains only kind/workerId. workspaceMode belongs BESIDE worker on the assignment, e.g. {"worker":{"kind":"new"},"workspaceMode":"read_only","objective":"...","requirementIds":["R-001"]}`);
      if (w.kind === 'new' && !phase.newWorkers) return fail('E_PHASE', 'this version has one worker (worker-1); a new worker cannot be requested');
      const workerId = w.kind === 'existing' ? w.workerId : null;
      if (w.kind === 'existing' && (!/^worker-[1-9]\d*$/.test(String(workerId)) || (ctx.workerIds && !ctx.workerIds.includes(workerId)))) return fail('E_UNKNOWN_WORKER', `${at}: Worker is not registered and available`);
      if (w.kind === 'existing' && workerId !== 'worker-1' && !phase.newWorkers) return fail('E_SCHEMA', `${at}.worker.workerId must be "worker-1"`);
      if (workerId && workers.has(workerId)) return fail('E_DUP_WORKER', `${workerId} gets two assignments in one batch`);
      if (workerId) workers.add(workerId);
      if (!str(x.objective, 20000) || !x.objective.trim()) return fail('E_SCHEMA', `${at}.objective must be the task for the worker (self-contained)`);
      if (phase.newWorkers && x.objective.length > 2000) return fail('E_SCHEMA', `${at}.objective must be at most 2000 characters`);
      const mode = x.workspaceMode === undefined ? 'primary_write' : x.workspaceMode;
      if (!['read_only', 'primary_write', 'isolated_write'].includes(mode)) return fail('E_SCHEMA', `${at}.workspaceMode must be read_only or primary_write`);
      if (expanded && ctx.multiAssignmentWorkspaceModes && !ctx.multiAssignmentWorkspaceModes.includes(mode)) return fail('E_PHASE', `${at}.workspaceMode must explicitly be ${ctx.multiAssignmentWorkspaceModes.join(' or ')} in the current multi-assignment phase; no Worker was dispatched`);
      if (mode === 'primary_write' && workerId !== 'worker-1') return fail('E_WORKSPACE_MODE', 'only W1 may write the primary directory');
      if (mode === 'isolated_write' && workerId === 'worker-1') return fail('E_WORKSPACE_MODE', 'W1 retains its original directory/session; use primary_write for W1');
      if (mode === 'isolated_write' && !phase.newWorkers) return fail('E_PHASE', 'isolated_write needs several workers, not in this version');
      for (const k of ['inputEvidenceIds', 'expectedArtifacts', 'requirementIds']) if (x[k] !== undefined && !strList(x[k])) return fail('E_SCHEMA', `${at}.${k} must be a list of texts`);
      if ((x.expectedArtifacts || []).some(p => !validArtifactPath(p))) return fail('E_SCHEMA', `${at}.expectedArtifacts must contain exact relative files inside the workspace (no credentials, traversal or Git metadata)`);
      const named = x.requirementIds || [];
      if (!named.length) return fail('E_SCHEMA', `${at}.requirementIds must name the requirement(s) this task serves`);
      const knownReq = [...new Set([...ctx.requirementIds, ...((requirements || []).filter((r) => r.change === 'add').map((r) => r.ref))])];
      const unknownReq = named.find((r) => !knownId(r, knownReq));
      if (unknownReq) return fail('E_UNKNOWN_REQUIREMENT', `${at}.requirementIds names "${unknownReq}"; known: ${knownReq.join(', ')}`);
      const reqIds = named.map((r) => knownId(r, knownReq));
      asg.push({ ref: str(x.assignmentId, 64) ? x.assignmentId : null, workerId: workerId || 'new', objective: x.objective.trim(), title: str(x.title, 200) ? x.title.trim() : '', workspaceMode: mode,
        inputEvidenceIds: x.inputEvidenceIds || [], expectedArtifacts: x.expectedArtifacts || [], requirementIds: [...new Set(reqIds)] });
    }
    const c = checksOf(a.checks, 'action.checks');
    if (!c.ok) return c;
    return { ok: true, decision: { ...out, kind: 'delegate_batch', decision: 'delegate', assignments: asg, task: asg[0].objective, title: out.title || asg[0].title || 'step', reason: str(a.reason, 2000) ? a.reason : '', parallelBenefit: a.parallelBenefit || null, integrationPlan: a.integrationPlan || null, ...(c.value ? { checks: c.value } : {}) } };
  }
  if (a.kind === 'request_checks') {
    const c = checksOf(a.checks, 'action.checks');
    if (!c.ok) return c;
    if (!c.value || !c.value.length) return fail('E_SCHEMA', '"action.checks" must name at least one check');
    return { ok: true, decision: { ...out, kind: 'request_checks', decision: 'checks', checks: c.value, why: str(a.why, 1000) ? a.why : '' } };
  }
  if (a.kind === 'ask_user') {
    // 2000, as for a protocol-1 question: the Lead is told to put the exact commands of a step only the person can take into the
    // question, and run 20261116-224720-015000 lost a Lead turn to a 1073-character question holding such commands.
    if (!str(a.question, 2000) || !a.question.trim()) return fail('E_SCHEMA', '"action.question" must be the question for the person (at most 2000 characters' +
      (typeof a.question === 'string' && a.question.length > 2000 ? `; yours has ${a.question.length}` : '') + ')');
    const optionText = (o) => (typeof o === 'string' ? o : isObj(o) && typeof o.label === 'string' ? o.label : null);
    if (a.options !== undefined && (!Array.isArray(a.options) || a.options.some((o) => optionText(o) === null))) return fail('E_SCHEMA', '"action.options" must be a list of texts');
    const options = [...new Set((a.options || []).map((o) => optionText(o).trim().slice(0, 300)).filter(Boolean))].slice(0, 4);
    return { ok: true, decision: { ...out, kind: 'ask_user', decision: 'ask', question: a.question.trim(), options, questionId: str(a.questionId, 64) ? a.questionId : d.decisionId } };
  }
  if (a.kind === 'finish') {
    if (!CONCLUSIONS.includes(a.conclusion)) return fail('E_SCHEMA', '"action.conclusion" must be succeeded, partial or failed');
    if (a.summary !== undefined && !str(a.summary, 2000)) return fail('E_SCHEMA', '"action.summary" must be at most 2000 characters');
    return { ok: true, decision: { ...out, kind: 'finish', decision: 'done', conclusion: a.conclusion, summary: (a.summary || out.summary || '').trim(), approved: a.conclusion === 'succeeded' } };
  }
  return fail('E_PHASE', `"${a.kind}" is not available yet in this version`);
}

// A v1 block ({"decision": ...}) as the internal decision. Kept for runs and leads that still write it (PRD §9.3 compatibility).
function fromLegacy(text, ctx) {
  const parsed = protocol.parseDecision(text);
  if (!parsed.ok) return fail('E_SCHEMA', parsed.error);
  const raw = (() => { try { return JSON.parse(extractBlock(text)); } catch { return {}; } })();
  const f = forbiddenIn(raw, '');
  if (f) return fail('E_FORBIDDEN_FIELD', `"${f}" is not allowed: models, providers, accounts and roles are chosen by the person, not in a decision`);
  const d = parsed.decision;               // (unknown v1 check ids stay a note to the lead, as before: Conductor.chooseChecks)
  const kind = d.decision === 'delegate' ? 'delegate_batch' : d.decision === 'done' ? 'finish' : 'ask_user';
  return { ok: true, decision: { ...d, protocolVersion: 1, kind, legacy: true, ...(kind === 'finish' ? { conclusion: 'succeeded' } : {}) } };
}

class ControlGateway {
  // state: the part of state.json the gateway keeps (receipts by decisionId, parse statistics); kept across a resume
  constructor({ runId, phase = 'M1', maxRepairs = 2, state = null } = {}) {
    this.runId = runId;
    this.phase = phase;
    this.maxRepairs = maxRepairs;
    this.s = state || { receipts: {}, stats: emptyStats() };
    this.s.stats ||= emptyStats();
    this.s.receipts ||= {};
  }

  get state() { return this.s; }
  get stats() { return this.s.stats; }

  // One attempt to read the lead's reply. Returns { ok, decision } | { ok: false, error: { code, message } } | { ok: true, duplicate, receipt }.
  read(text, ctx) {
    const raw = extractBlock(text);
    const st = this.s.stats;
    st.attempts++;
    let result;
    const fixes = [];
    if (!raw) result = fail('E_SCHEMA', 'no decision block found');
    else {
      let d;
      try { d = JSON.parse(raw); } catch (e) {
        d = undefined; result = fail('E_SCHEMA', `the decision block is not valid JSON (${e.message})${jsonErrorLine(raw, e.message)}`);
        try { d = JSON.parse(raw.replace(/,(\s*[}\]])/g, '$1')); fixes.push('removed trailing commas from the JSON'); result = undefined; } catch { /* the first error stands */ }
      }
      if (d !== undefined) {
        const full = { ...ctx, runId: this.runId, phase: ctx.phase || this.phase };
        if (!isObj(d)) result = fail('E_SCHEMA', 'the decision block must be a JSON object');
        else if (d.protocolVersion !== undefined || d.type !== undefined) { fixes.push(...repairLeadTurn(d, full)); result = validateLeadTurn(d, full); }
        else if (ctx.strategyRequired && ['delegate', 'done'].includes(d.decision)) {
          result = fail('E_STRATEGY_REQUIRED', 'Use strategy_proposals and wait for the person before dispatch or success.');
        } else result = fromLegacy(text, ctx);
      }
    }
    if (result.ok && this.s.receipts[result.decision.decisionId]) {
      st.duplicates++;
      return { ok: true, duplicate: true, receipt: this.s.receipts[result.decision.decisionId], decision: result.decision };
    }
    if (!result.ok) { st.errors[result.error.code] = (st.errors[result.error.code] || 0) + 1; st.lastError = result.error; }
    if (result.ok && fixes.length) { result.decision.autoFixes = fixes; st.autoFixed = (st.autoFixed || 0) + 1; }
    return result;
  }

  // The result of one logical lead turn (after its repairs): counted for §2.2 "invalid decision blocks" (AT58).
  countTurn({ ok, repairs, legacy = false }) {
    const st = this.s.stats;
    st.turns++;
    if (ok && repairs === 0) st.firstTry++;
    else if (ok) st.repaired++;
    else st.failed++;
    if (ok && legacy) st.legacy++;
    st.repairAttempts += repairs;
  }

  // What the app did with a decision, kept by its id: a decision sent again gets this back and nothing happens twice (AT12).
  record(decisionId, receipt) {
    if (!decisionId) return receipt;
    this.s.receipts[decisionId] = { ...receipt, decisionId, at: new Date().toISOString() };
    const ids = Object.keys(this.s.receipts);
    if (ids.length > 500) delete this.s.receipts[ids[0]];
    return this.s.receipts[decisionId];
  }
}

function emptyStats() { return { turns: 0, firstTry: 0, repaired: 0, failed: 0, legacy: 0, attempts: 0, repairAttempts: 0, duplicates: 0, errors: {}, lastError: null }; }

module.exports = { ControlGateway, validateLeadTurn, extractBlock, emptyStats, FORBIDDEN, PHASES };
