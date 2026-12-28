'use strict';
// Identities and state machines of a run (PRD §7): batches, assignments, attempts, the run's state and its epoch.
// The app makes every id; a model never names one. All of it lives in state.json (st.model) and is written before anything is
// dispatched, so a resumed run knows which attempt was in flight and never sends it again on a guess.
//
//   Run:     DRAFT → PREFLIGHT → [WAITING_STRATEGY] → READY → LEAD_DECIDING → DISPATCHING → WORKERS_RUNNING → COLLECTING
//            → CHECKING → LEAD_DECIDING … → SUCCEEDED | PARTIAL | FAILED | CANCELLED | STOPPED_LIMIT | UNVERIFIED → REPORTING → ARCHIVED
//            (PAUSED with a reason while a person, an approval, a login or quota is awaited; it returns to the state it left)
//   Attempt: PLANNED → STARTING → RUNNING → COMPLETED | FAILED | CANCELLED | UNKNOWN
//
// A resume starts a new epoch: an attempt of an older epoch that was in flight becomes UNKNOWN (not "failed, safe to retry"), and a
// late callback carrying an older epoch, a finished attempt or a stale state revision is refused (kept as evidence by the caller).
const MODEL_VERSION = 1;

const TERMINAL = ['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'STOPPED_LIMIT', 'UNVERIFIED'];
const WORKING = ['LEAD_DECIDING', 'DISPATCHING', 'WORKERS_RUNNING', 'COLLECTING', 'CHECKING'];
const RUN_NEXT = {
  DRAFT: ['PREFLIGHT', ...TERMINAL],
  PREFLIGHT: ['WAITING_STRATEGY', 'READY', 'LEAD_DECIDING', 'PAUSED', ...TERMINAL],
  WAITING_STRATEGY: ['READY', 'PAUSED', ...TERMINAL],
  READY: ['LEAD_DECIDING', 'PAUSED', ...TERMINAL],
  LEAD_DECIDING: ['LEAD_DECIDING', 'DISPATCHING', 'CHECKING', 'PAUSED', ...TERMINAL],
  DISPATCHING: ['WORKERS_RUNNING', 'LEAD_DECIDING', 'PAUSED', ...TERMINAL],
  WORKERS_RUNNING: ['COLLECTING', 'PAUSED', ...TERMINAL],
  COLLECTING: ['CHECKING', 'LEAD_DECIDING', 'PAUSED', ...TERMINAL],
  CHECKING: ['LEAD_DECIDING', 'CHECKING', 'PAUSED', ...TERMINAL],
  PAUSED: [...WORKING, 'PREFLIGHT', 'READY', 'WAITING_STRATEGY', ...TERMINAL],
  ...Object.fromEntries(TERMINAL.map((s) => [s, ['REPORTING']])),
  REPORTING: ['ARCHIVED', 'FAILED'],
  ARCHIVED: [],
};
const RUN_STATES = Object.keys(RUN_NEXT);
const ATTEMPT_NEXT = {
  PLANNED: ['STARTING', 'CANCELLED', 'FAILED', 'UNKNOWN'],
  STARTING: ['RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN'],
  COMPLETED: [], FAILED: [], CANCELLED: [], UNKNOWN: [],
};
const ATTEMPT_DONE = ['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN'];
const TRANSITIONS_KEPT = 400;

// How a run that ended reads as a state (the conductor's outcome status → §7.2). "done" is SUCCEEDED here; the evidence gate (T10)
// turns a done without evidence into UNVERIFIED before this is applied.
const OUTCOME_STATE = {
  done: 'SUCCEEDED', unverified: 'UNVERIFIED', partial: 'PARTIAL', stopped: 'CANCELLED', blocked: 'PARTIAL',
  max_rounds: 'STOPPED_LIMIT', budget: 'STOPPED_LIMIT', stagnation: 'STOPPED_LIMIT', quota: 'STOPPED_LIMIT',
};
const stateForOutcome = (status) => OUTCOME_STATE[status] || 'FAILED';

function createModel() {
  return {
    v: MODEL_VERSION, epoch: 0, stateRevision: 0, state: 'DRAFT', pausedFrom: null, pauseReason: null,
    counters: { batch: 0, assignment: 0, attempt: 0, decision: 0 },
    batches: [], assignments: [], attempts: [], transitions: [],
  };
}

const pad = (n) => String(n).padStart(3, '0');
const now = () => new Date().toISOString();
const err = (code, message) => Object.assign(new Error(message), { code });

class RunModel {
  // m: the plain object kept in state.json (st.model); this class only changes it
  constructor(m) { this.m = m || createModel(); }

  get state() { return this.m.state; }
  get epoch() { return this.m.epoch; }

  transition(to, reason = '') {
    const from = this.m.state;
    if (!RUN_STATES.includes(to)) throw err('E_STATE', `unknown run state ${to}`);
    if (!RUN_NEXT[from].includes(to)) throw err('E_STATE', `run state ${from} cannot go to ${to}${reason ? ` (${reason})` : ''}`);
    if (to === 'PAUSED') { this.m.pausedFrom = from; this.m.pauseReason = reason || 'waiting'; }
    else if (from === 'PAUSED') { this.m.pausedFrom = null; this.m.pauseReason = null; }
    this.m.state = to;
    this.m.transitions.push({ from, to, reason, epoch: this.m.epoch, at: now() });
    if (this.m.transitions.length > TRANSITIONS_KEPT) this.m.transitions.splice(0, this.m.transitions.length - TRANSITIONS_KEPT);
    return to;
  }

  // Moves to `to` unless already there (most steps of the loop are re-entered without a change of state).
  ensure(to, reason = '') { return this.m.state === to ? to : this.transition(to, reason); }

  pause(reason) { return this.m.state === 'PAUSED' ? 'PAUSED' : this.transition('PAUSED', reason); }
  unpause() { return this.m.state === 'PAUSED' ? this.transition(this.m.pausedFrom || 'LEAD_DECIDING', 'resumed') : this.m.state; }

  isTerminal() { return TERMINAL.includes(this.m.state) || this.m.state === 'REPORTING' || this.m.state === 'ARCHIVED'; }

  // A fresh run: epoch 1, preflight.
  start() { this.m.epoch = 1; return this.transition('PREFLIGHT', 'new run'); }

  // An interrupted run continues in new terminals: a new epoch; whatever was in flight is UNKNOWN, never assumed not to have run.
  resume() {
    const from = this.m.state;
    if (this.isTerminal()) throw err('E_STATE', `a run in state ${from} cannot be resumed`);
    this.m.epoch += 1;
    const unknown = [];
    for (const a of this.m.attempts) {
      if (ATTEMPT_DONE.includes(a.status)) continue;
      this.setAttempt(a, 'UNKNOWN', { outcome: 'interrupted: the app stopped before its result was recorded' });
      unknown.push(a.attemptId);
    }
    // the batch that was going is closed: the resumed lead decides afresh from what is in the workspace
    for (const b of this.m.batches) if (b.status === 'sealed') this.settleBatch(b.batchId, 'interrupted');
    this.m.pausedFrom = null; this.m.pauseReason = null;
    this.m.state = 'PREFLIGHT';
    this.m.transitions.push({ from, to: 'PREFLIGHT', reason: 'resumed in a new epoch', epoch: this.m.epoch, at: now() });
    return unknown;
  }

  // Every saved checkpoint gets the next revision; a callback that expected an older one is stale.
  nextRevision() { this.m.stateRevision += 1; return this.m.stateRevision; }

  nextDecisionId() { this.m.counters.decision += 1; return `d-${pad(this.m.counters.decision)}`; }

  openBatch() { return this.m.batches.find((b) => b.status === 'sealed') || null; }

  // One batch at a time (D03); sealed as soon as it is made: its assignments never change. M1: exactly one assignment, worker-1.
  sealBatch({ roundIndex, baseSnapshot = null, assignments, reason = null, parallelBenefit = null, integrationPlan = null }) {
    if (this.openBatch()) throw err('E_ACTIVE_BATCH', `batch ${this.openBatch().batchId} is not settled yet`);
    if (!Array.isArray(assignments) || !assignments.length) throw err('E_SCHEMA', 'a batch needs at least one assignment');
    const workers = assignments.map((a) => a.workerId || 'worker-1');
    if (new Set(workers).size !== workers.length) throw err('E_DUP_WORKER', 'one worker cannot get two assignments in one batch');
    this.m.counters.batch += 1;
    const batch = { batchId: `b-${pad(this.m.counters.batch)}`, roundIndex, baseSnapshot, assignmentIds: [], status: 'sealed', epoch: this.m.epoch, sealedAt: now(), settledAt: null, reason, parallelBenefit, integrationPlan };
    for (const spec of assignments) {
      this.m.counters.assignment += 1;
      const a = {
        assignmentId: `a-${pad(this.m.counters.assignment)}`, batchId: batch.batchId, workerId: spec.workerId || 'worker-1',
        objective: String(spec.objective || ''), title: String(spec.title || ''), requirementIds: [...(spec.requirementIds || [])],
        expectedArtifacts: [...(spec.expectedArtifacts || [])], inputEvidenceIds: [...(spec.inputEvidenceIds || [])], decisionId: spec.decisionId || null, status: 'open',
        workspaceMode: spec.workspaceMode || 'primary_write', workspace: spec.workspace || null, lane: spec.lane || null,
      };
      this.m.assignments.push(a);
      batch.assignmentIds.push(a.assignmentId);
    }
    this.m.batches.push(batch);
    return batch;
  }

  // collected: every assignment ended; reviewed: the lead's next turn judged it; abandoned: the run ended first
  settleBatch(batchId, status = 'collected') {
    const b = this.m.batches.find((x) => x.batchId === batchId);
    if (!b) throw err('E_STALE_BATCH', `no batch ${batchId}`);
    if (b.status !== 'sealed' && status === 'collected') throw err('E_STALE_BATCH', `batch ${batchId} is already ${b.status}`);
    if (status === 'collected' && b.assignmentIds.length > 1 && b.assignmentIds.some(id => !this.attemptsOf(id).length || this.attemptsOf(id).some(a => !ATTEMPT_DONE.includes(a.status)))) throw err('E_ACTIVE_ATTEMPT', 'all assignments must settle before collection');
    b.status = status;
    b.settledAt = now();
    for (const id of b.assignmentIds) { const a = this.assignment(id); if (a.status === 'open') a.status = status === 'collected' || status === 'reviewed' ? 'ended' : status; }
    return b;
  }

  assignment(id) { return this.m.assignments.find((a) => a.assignmentId === id) || null; }
  attempt(id) { return this.m.attempts.find((a) => a.attemptId === id) || null; }
  attemptsOf(assignmentId) { return this.m.attempts.filter((a) => a.assignmentId === assignmentId); }

  // An attempt is written down (PLANNED) before the task is sent; the caller saves the state before dispatching it.
  planAttempt(assignmentId, { marker = null, parentAttemptId = null } = {}) {
    const asg = this.assignment(assignmentId);
    if (!asg) throw err('E_SCHEMA', `no assignment ${assignmentId}`);
    const live = this.attemptsOf(assignmentId).find((a) => !ATTEMPT_DONE.includes(a.status));
    if (live) throw err('E_ACTIVE_ATTEMPT', `assignment ${assignmentId} already has attempt ${live.attemptId} in flight`);
    this.m.counters.attempt += 1;
    const a = {
      attemptId: `att-${pad(this.m.counters.attempt)}`, assignmentId, workerId: asg.workerId, epoch: this.m.epoch, status: 'PLANNED', marker,
      parentAttemptId: parentAttemptId || (this.attemptsOf(assignmentId).slice(-1)[0] || {}).attemptId || null,
      launchReceipt: null, nativeTurnId: null, outcome: null, plannedAt: now(), startedAt: null, endedAt: null, lateResults: [],
    };
    this.m.attempts.push(a);
    return a;
  }

  setAttempt(a, status, extra = {}) {
    if (!ATTEMPT_NEXT[a.status].includes(status)) throw err('E_STATE', `attempt ${a.attemptId} is ${a.status} and cannot become ${status}`);
    a.status = status;
    if (status === 'STARTING' || status === 'RUNNING') a.startedAt ||= now();
    if (ATTEMPT_DONE.includes(status)) a.endedAt = now();
    Object.assign(a, extra);
    return a;
  }

  // Whether a callback for an attempt may still change it: same run, same epoch, the attempt still open and (when the caller knows
  // it) the state revision it was based on still current. Returns { ok } or { ok: false, code, reason }.
  checkCallback({ runId, expectedRunId, attemptId, epoch, expectedStateRevision } = {}) {
    if (expectedRunId !== undefined && runId !== expectedRunId) return { ok: false, code: 'E_RUN', reason: `callback for run ${runId}, this is ${expectedRunId}` };
    const a = this.attempt(attemptId);
    if (!a) return { ok: false, code: 'E_UNKNOWN_ATTEMPT', reason: `no attempt ${attemptId}` };
    if (epoch !== this.m.epoch || a.epoch !== this.m.epoch) return { ok: false, code: 'E_EPOCH', reason: `callback of epoch ${epoch}; the run is in epoch ${this.m.epoch}` };
    if (ATTEMPT_DONE.includes(a.status)) return { ok: false, code: 'E_SETTLED', reason: `attempt ${attemptId} is already ${a.status}` };
    if (expectedStateRevision !== undefined && expectedStateRevision !== this.m.stateRevision) return { ok: false, code: 'E_REVISION', reason: `based on revision ${expectedStateRevision}; current is ${this.m.stateRevision}` };
    return { ok: true };
  }

  // A launch receipt from the adapter (the turn was really sent / really not sent). "not sent" settles the attempt at once.
  receipt(ref, { sent, detail = '', nativeTurnId = null }) {
    const c = this.checkCallback(ref);
    if (!c.ok) return this.late(ref, c, { kind: 'receipt', sent, detail });
    const a = this.attempt(ref.attemptId);
    a.launchReceipt = { sent: Boolean(sent), detail, at: now() };
    if (nativeTurnId) a.nativeTurnId = nativeTurnId;
    if (sent) {
      if (a.status === 'PLANNED') this.setAttempt(a, 'STARTING');
      if (a.status === 'STARTING') this.setAttempt(a, 'RUNNING');
    }
    else this.setAttempt(a, 'FAILED', { outcome: `not dispatched: ${detail}` });
    return { accepted: true, attempt: a };
  }

  // The attempt's end. A result that arrives too late (older epoch, already settled) is not applied; it is kept on the attempt.
  finish(ref, status, outcome = '') {
    if (!ATTEMPT_DONE.includes(status)) throw err('E_STATE', `${status} is not an end state of an attempt`);
    const c = this.checkCallback(ref);
    if (!c.ok) return this.late(ref, c, { kind: 'result', status, outcome });
    const a = this.attempt(ref.attemptId);
    if (a.status === 'PLANNED') this.setAttempt(a, 'STARTING');
    this.setAttempt(a, status, { outcome: String(outcome || '').slice(0, 2000) });
    return { accepted: true, attempt: a };
  }

  late(ref, check, record) {
    const a = this.attempt(ref.attemptId);
    if (a) a.lateResults.push({ ...record, epoch: ref.epoch, refused: check.code, at: now() });
    return { accepted: false, code: check.code, reason: check.reason };
  }

  // The identity fields the run's events carry for the worker turn of an attempt.
  refsFor(attemptId) {
    const a = this.attempt(attemptId);
    if (!a) return {};
    const asg = this.assignment(a.assignmentId);
    return { batch_id: asg.batchId, assignment_id: asg.assignmentId, attempt_id: a.attemptId, worker_id: a.workerId, epoch: a.epoch };
  }
}

// What a run saved before this model existed becomes: its delegated rounds as settled batches (one assignment each), their worker
// turns as attempts whose end is known from the history, nothing in flight. Deterministic and idempotent: the same old state always
// gives the same model, and a state that has a model is left as it is. An interrupted old run gets epoch 1 and resumes into epoch 2.
function migrateModel(st, fromVersion = st && st.v) {
  if (st && st.model && st.model.v === MODEL_VERSION) return st.model;
  const m = createModel();
  const history = Array.isArray(st && st.history) ? st.history : [];
  m.epoch = 1;
  m.state = !st || st.status === 'finished' ? 'ARCHIVED' : 'LEAD_DECIDING';
  for (const h of history) {
    if (!h || h.decision !== 'delegate') continue;
    m.counters.batch += 1; m.counters.assignment += 1; m.counters.attempt += 1;
    const batchId = `b-${pad(m.counters.batch)}`, assignmentId = `a-${pad(m.counters.assignment)}`;
    const ran = h.ok !== undefined || h.sha !== undefined;
    m.batches.push({ batchId, roundIndex: h.round || null, baseSnapshot: null, assignmentIds: [assignmentId], status: ran ? 'reviewed' : 'abandoned', epoch: 1, sealedAt: null, settledAt: null, migrated: true });
    m.assignments.push({ assignmentId, batchId, workerId: 'worker-1', objective: String(h.task || ''), title: String(h.title || ''), requirementIds: [], expectedArtifacts: [], inputEvidenceIds: [], decisionId: null, status: ran ? 'ended' : 'abandoned' });
    m.attempts.push({ attemptId: `att-${pad(m.counters.attempt)}`, assignmentId, workerId: 'worker-1', epoch: 1, status: !ran ? 'UNKNOWN' : h.ok ? 'COMPLETED' : 'FAILED', marker: null, parentAttemptId: null, launchReceipt: null, nativeTurnId: null, outcome: ran ? (h.sha ? `commit ${h.sha}` : 'no change') : 'migrated: not recorded', plannedAt: null, startedAt: null, endedAt: null, lateResults: [], migrated: true });
  }
  m.counters.decision = history.length;
  m.migratedFrom = fromVersion || 1;
  return m;
}

module.exports = { RunModel, createModel, migrateModel, stateForOutcome, MODEL_VERSION, RUN_STATES, RUN_NEXT, TERMINAL, ATTEMPT_NEXT, ATTEMPT_DONE };
