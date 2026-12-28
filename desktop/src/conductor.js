'use strict';
// The loop between the two terminals, and the referee of the boundary between them.
//
//   lead (read-only) --decision--> app --task--> worker (workspace only) --report--> app
//        ^                                                                           |
//        +-------- report + diff + verify output, all measured by the app <----------+
//
// The app, not an agent, commits and runs the verification command. After every turn it re-reads the real git state and
// compares it with what that role is allowed to have done. Events use the protocol of docs/EVENTS.md, so run logs replay in
// the history view.
//
// Lifecycle: ONE cancel signal covers every wait of a run (terminal start-up, dialogs, agent turns, re-asks, the verify
// command, the confirmation). Everything a run attaches (listeners, timers, child processes) is released when it ends.
// State: after every step the run's state is written to state.json, so a run interrupted by a crash or a closed app can be
// resumed later in new terminals (see resume / prepareResume).
// Evidence: a run ends with a delivery report (report.md / report.json) that says on what evidence it is "done".
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { strategyStep } = require('./strategy-step');
const roundBudget = require('./round-budget');
const { buildReviewChecklist } = require('./review-checklist');
const inputOwnership = require('./input-ownership');
const orchestrationPause = require('./orchestration-pause');
const { publicEvidenceFacts, publicEvidenceSources } = require('./run-evidence');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const gitops = require('./gitops');
const { captureBaseline } = require('./workspace-baseline');
const protocol = require('./protocol');
const { writeReport, buildReport, unpersistedReport, reportUsage } = require('./report');
const { emptyUsage, asUsage, addUsage, subUsage } = require('./usage');
const { createProgress, reduceProgress } = require('./shared/progress');
const { RunStore, STATE_FILE, STATE_VERSION } = require('./run-store');
const { EvidenceArchive, fingerprint } = require('./evidence-archive');
const { PublicEventJournal } = require('./public-events');
const { publicContent, ContentRedactor } = require('./public-content');
const { LessonStore } = require('./lessons');
const { ContextBuilder } = require('./context-builder');
const { normalizeChecks, describeChecks, runChecks } = require('./verification');
const { MODES, normalizeMode } = require('./shared/modes');
const fastMode = require('./fast-mode');
const { reviewRevisionBatch } = require('./review-batches');
const { controlText } = require('./control-text');
const { recordRound, forgetUnsent, ledgerText } = require('./explore');
const { normalizeScope, inScope, SCOPE_FILE } = require('./scope');
const { suggestChecks } = require('./workspace-files');
const { RunModel, createModel, migrateModel, stateForOutcome } = require('./run-model');
const { ControlGateway } = require('./control-gateway');
const { RequirementLedger, createLedger } = require('./requirements');
const { EvidenceIndex, createIndex, gate, bound } = require('./evidence-gate');
const { captureTree, artifactManifest, contentHash, progressSignature } = require('./delivery-evidence');
const { toolProgress } = require('./watchers');
const { prepareAssignments, runBatch, dispatchRefused, dropUnsent } = require('./batch-dispatch');
const { beginWorkerTurn, endWorkerTurn, activeWorkerTurns, rejectCancelledReply } = require('./worker-control');
const { collectWorkerCancellations, retireCollectedWorkers } = require('./worker-cancellation');
const { unresolvedRequiredWorkers } = require('./worker-collection');
const { reviewLanes } = require('./workspace-coordinator');
const { verifyLeadReads, verifiedSteps, beginReadRepair, recordVerification, repairMessage: leadReadRepairMessage, holdUnprovenVerdicts, heldVerdictNote } = require('./lead-read-verification');
const { encodingObservation } = require('./native-output-encoding');

const MAX_REASKS = 2;
const MAX_CHECK_REQUESTS = 6;          // request_checks per run (each is a lead turn plus a check run)
const WRAP_UP_MS = 180000;            // how long a worker that hit its limit gets to write its short report (see wrapUp)
const TRAIL_MAX = 40;                 // steps of a worker turn kept for the lead (see roundResult)
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function isoWithOffset(d = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
const runStamp = (d = new Date()) => {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}000`;
};

// A new run's id, with its folder created at once: two windows starting a run in the same millisecond must not share a folder.
// (If the runs folder cannot be written, the plain stamp is returned and the run reports the problem when it starts.)
function reserveRunId(runsDir, d = new Date()) {
  const base = runStamp(d).slice(0, -3);
  try { fs.mkdirSync(runsDir, { recursive: true }); } catch { return base + '000'; }
  for (let i = 0; i < 1000; i++) {
    const id = base + String(i).padStart(3, '0');
    try { fs.mkdirSync(path.join(runsDir, id)); return id; } catch (e) { if (e.code !== 'EEXIST') return id; }
  }
  return base + '999';
}

// Where the loop is, as the window shows it (lead / confirm / worker / verify), derived from the events it emits.
const STAGE_OF = { leader_started: 'lead', awaiting_confirmation: 'confirm', awaiting_answer: 'confirm', executor_started: 'worker', commit: 'verify', verify_started: 'verify', run_finished: null, resume_refused: null, run_held: null };
STAGE_OF.strategy_proposals = 'confirm';
STAGE_OF.strategy_selected = 'lead';

const stopped = () => ({ status: 'stopped', text: 'stopped by user' });
const cancelledError = () => Object.assign(new Error('the run was stopped'), { cancelled: true });
// quota / account / provider-at-capacity patterns, shared with the multi-Worker assignment runner
const { QUOTA, AUTH, OVERLOADED, PROVIDER_BUSY_WAITS_MS } = require('./provider-errors');

class Conductor extends EventEmitter {
  // sessions: { lead, worker } (AgentSession-like: submit(text,{marker,timeoutMs,signal}), abortTurn(), observed, usage, on/off)
  // roles:    { lead: {engine, model, effort, speed, expect}, worker: {...} }
  // maxTokens: budget for the whole run, both roles together (0 = none): a warning at 80%; at 100% the turn in progress is
  //            interrupted and the run ends.
  // maxStagnation: rounds in a row without progress (no file changed AND the same verify result) before the run is stopped.
  // autonomy: the lead's first question of a run is sent back to it once (most are choices it can make itself) before it reaches
  //           the person; a question that does reach them pauses the run until they answer, and the run then goes on.
  // priorCost: what the earlier runs of the same conversation cost ({ lead, worker }, USD), so the window can show the conversation's total.
  // priorUsage: the same runs' tokens and cost split into billed parts ({ lead, worker } of usage.js; `missing`: how many of them are
  //             from before the split was recorded, so they are only in priorCost).
  // mode: how much the team does on its own (shared/modes.js): 'quick', 'standard' or 'explore'. It sets what the lead is told, how
  //       many questions reach the person, and (explore) how progress is judged.
  // scope: the folders the person allows changes in (scope.js); empty: the whole workspace
  // resume: the saved state of an interrupted run, to continue it (see prepareResume)
  constructor({ workspace, goal, verify = '', verifyChecks = [], hideVerify = false, maxRounds = 5, maxFailures = 2, confirm = false, maxTokens = 0, maxStagnation = 2, autonomy = true, mode = 'standard', scope = [], autoChecks = true,
    runsDir, lessonStore = undefined, leadTimeoutMs = 600000, workerTimeoutMs = 1200000, verifyTimeoutMs = 300000, sessions, roles, resume = null, threadId = '', earlier = '', priorCost = null, priorUsage = null, runId = null, jobContext = null, environment = null, sessionResets = [], baseline = null, reportWriter = writeReport, workerRegistry = null, multiWorkerEnabled = false, maxWorkers = 4, createWorker = null, workerLaneRoot = null,
    strategyEnabled = false, selfDevelopment = null, providerBusyWaitsMs = PROVIDER_BUSY_WAITS_MS }) {
    super();
    this.providerBusyWaitsMs = providerBusyWaitsMs;
    Object.assign(this, { workspace, goal, verify, hideVerify, maxRounds, maxFailures, confirm, maxTokens, maxStagnation, runsDir, leadTimeoutMs, workerTimeoutMs, verifyTimeoutMs, sessions, roles });
    this.workerRegistry = workerRegistry;
    this.selfDevelopment = selfDevelopment;
    this.createWorker = createWorker; this.workerLaneRoot = workerLaneRoot;
    this.accountingSessions = new Map(); this.batchWaits = new Set();
    this.verifyChecks = normalizeChecks(verify, verifyChecks);
    this.verify = describeChecks(this.verifyChecks);
    this.autonomy = resume && resume.config && resume.config.autonomy !== undefined ? resume.config.autonomy !== false : autonomy !== false;
    this.mode = normalizeMode(resume && resume.config ? resume.config.mode : mode);
    this.scope = normalizeScope(resume && resume.config ? resume.config.scope : scope);
    // without a verify command of the person's, the lead may choose among the project's own checks (see chooseChecks)
    this.personVerify = Boolean(this.verify);
    if (!this.personVerify) this.hideVerify = false;                  // hiding is for the person's own acceptance suite only
    this.autoChecks = (resume && resume.config && resume.config.autoChecks !== undefined ? resume.config.autoChecks : autoChecks) !== false;
    this.priorCost = Object.fromEntries(['lead', 'worker'].map(role => [role, priorCost?.[role] === null ? null : Number(priorCost?.[role]) || 0]));
    this.priorUsage = { lead: priorUsage ? priorUsage.lead : emptyUsage(), worker: priorUsage ? priorUsage.worker : emptyUsage(), known: priorUsage?.known || null, complete: priorUsage?.complete ?? true, missing: Number(priorUsage && priorUsage.missing) || 0 };
    this.sessionResets = sessionResets;
    this.resumeState = resume;
    this.resumePrepared = false;
    this.opened = false;                 // run_started / run_resumed has been emitted: the run's events may follow
    this.registryHeld = false;
    this.recoveredState = resume?._recovery || null;
    this.runId = resume ? resume.runId : (runId || reserveRunId(runsDir));
    // what the app measured about the worker's environment before the run (TerminalManager.workerEnvironment)
    this.environment = environment || (resume && resume.environment) || null;
    this.jobContext = jobContext && typeof jobContext === 'object' ? { jobId: jobContext.jobId, requestId: jobContext.requestId, attempt: jobContext.attempt, launchKey: jobContext.launchKey } : null;
    // the conversation this run belongs to (a new conversation is named after its first run) and what came before it in there
    this.threadId = (resume && resume.config && resume.config.threadId) || threadId || this.runId;
    this.earlier = (resume && resume.config && resume.config.earlier) || earlier || '';
    this.runDir = path.join(runsDir, this.runId);
    this.store = new RunStore(this.runDir);
    this.evidence = new EvidenceArchive(this.runDir);
    this.lessonStore = lessonStore || null;
    this.lessonInitError = null;
    if (!this.lessonStore && runsDir) try { this.lessonStore = new LessonStore({ runsDir }); } catch (e) { this.lessonInitError = e.message || String(e); }
    this.lessonDegradedReported = false;
    this.contextBuilder = this.lessonStore ? new ContextBuilder(this.lessonStore) : null;
    this.evidenceSequence = this.evidence.nextSequence(`${this.runId}:guard:`) - 1;
    this.seq = this.store.lastSeq;
    this.ac = new AbortController();
    this.stopRequested = false;
    this.confirmResolver = null;
    this.answerResolver = null;        // while the lead's question waits for the person
    this.usageSeen = {};
    this.softWarned = false;
    this.budgetHit = false;
    this.blocked = [];                 // actions the guard refused
    this.violations = [];
    this.notices = [];
    this.lastCheck = {};               // the latest boundary check per role
    this.checked = new Set();
    this.detachers = [];
    this.stage = null;                 // see STAGE_OF
    // a note while the worker works is read by the lead at once (see consult): the round the worker is busy with, its own stop
    // signal (a redirect stops that turn alone), the consult going on, and the lead's request to stop the worker
    this.workerRound = null;
    this.workerStartedAt = 0;
    this.workerAc = null;
    this.consulting = null;
    this.redirect = null;
    this.awaiting = null;              // { kind: 'task', round, task } while the person is asked to approve a task,
                                       // { kind: 'question', round, question, options } while the lead's question waits for them
    this.saveError = null;             // why the last state write failed (null: the run can be resumed from its last step)
    this.logError = null;
    this.evidenceError = null;
    this.storageFailure = false;
    this.answerEvidence = null;
    this.startedAt = Date.now();
    this.st = resume ? JSON.parse(JSON.stringify(resume)) : {
      v: STATE_VERSION, runId: this.runId, status: 'running', phase: 'lead', round: 1, roundsStarted: 0, prompt: null, pendingTask: null,
      roundAccounting: 'pending',
      fails: 0, stagnation: 0, prevProgressKey: null, lastTask: null, doneNudged: false, finalChecklist: null, lastDecision: null,
      askNudged: false, pendingQuestion: null, bonusRounds: 0,    // rounds spent on questions do not count against the round limit
      tokens: { lead: 0, worker: 0 }, cost: { lead: 0, worker: 0 }, seconds: { lead: 0, worker: 0 }, turns: { lead: 0, worker: 0 },
      detail: { lead: emptyUsage(), worker: emptyUsage() },         // tokens and cost split into billed parts (usage.js)
      baseHead: null, checkpointHead: null, history: [], verifyRuns: [], lastVerify: null, verifyCount: 0, resumed: 0,
      commits: [], pendingCommit: null,     // the app's own commits (full sha), and the one it is about to make (see commit())
      config: {
        workspace, goal, verify, verifyChecks, hideVerify, maxRounds, maxFailures, confirm, maxTokens, maxStagnation, leadTimeoutMs, workerTimeoutMs, verifyTimeoutMs,
        roles: strip(roles), threadId: this.threadId, earlier: this.earlier, autonomy: this.autonomy, mode: this.mode, scope: this.scope, autoChecks: this.autoChecks,
        multiWorkerEnabled: multiWorkerEnabled === true, maxWorkers,
        ...(strategyEnabled === true ? { strategyEnabled: true } : {}),
        ...(selfDevelopment ? { selfDevelopment } : {}),
        ...(this.jobContext ? { job: this.jobContext } : {}),
      },
      startedAt: new Date().toISOString(),
    };
    this.st.ownerPid = process.pid;
    this.reportWriter = reportWriter;
    if (!resume) this.st.baseline = baseline;
    if (!this.st.cost) this.st.cost = { lead: 0, worker: 0 };          // a run saved by an older version, resumed now
    if (!this.st.detail) this.st.detail = { lead: emptyUsage(), worker: emptyUsage(), partial: true };   // (its split starts now)
    if (!Array.isArray(this.st.notes)) this.st.notes = [];             // what the person wrote to the lead that it has not seen yet
    if (!this.st.progress) this.st.progress = createProgress();
    if (!Array.isArray(this.st.ledger)) this.st.ledger = [];          // explore mode: [{ round, hypothesis, result }] (see explore.js)
    this.st.questions ??= 0;                                          // questions that reached the person in this run
    // the project's checks offered to the lead [{ id, name, command, why }], the ids it chose, and the ones it dropped again
    this.st.offeredChecks ??= [];
    this.st.chosenChecks ??= [];
    this.st.droppedChecks ??= [];
    this.st.leadNote ??= '';                                          // said to the lead with its next message, whatever that is
    this.evidenceError = this.st.evidenceError || null;
    this.storageFailure = Boolean(this.evidenceError);
    this.st.evidenceGaps ??= [];
    for (const note of this.st.notes) note.logicalId ||= `${this.runId}:user_note:${crypto.randomUUID()}`;
    if (!this.personVerify && this.st.chosenChecks.length) this.applyChecks();
    this.st.metrics ??= { turns: { lead: { calls: 0, completed: 0, failed: 0, cancelled: 0, durationMs: 0 }, worker: { calls: 0, completed: 0, failed: 0, cancelled: 0, durationMs: 0 } }, compactions: { lead: 0, worker: 0 } };
    for (const role of ['lead', 'worker']) if (this.st.metrics.turns?.[role]) this.st.metrics.turns[role].cancelled ??= 0;   // a run saved before stops were counted apart from failures
    this.unpriced = { lead: false, worker: false, ...this.st.usageUnpriced }; // a role ran on a model without a known price
    this.liveAt = 0;
    // ids, states and the epoch of the run (run-model.js); a state saved before them gets a model made from its history
    this.st.model = resume ? migrateModel(this.st) : createModel();
    this.model = new RunModel(this.st.model);
    this.attemptRef = null;            // the worker attempt in flight: { runId, attemptId, epoch }
    // protocol 2 (control-gateway.js), the requirement ledger (requirements.js) and the evidence the lead may cite (evidence-gate.js)
    this.st.requirements ??= createLedger();
    this.st.environment = this.environment;
    this.ledger = new RequirementLedger(this.st.requirements);
    this.gateway = new ControlGateway({ runId: this.runId, phase: this.st.config.multiWorkerEnabled === true ? 'M2' : 'M1', maxRepairs: MAX_REASKS, state: this.st.gateway || null });
    this.st.gateway = this.gateway.state;
    this.st.facts ??= createIndex();
    this.facts = new EvidenceIndex(this.st.facts);
    // the person's messages, by id: what a requirement, a withdrawal or a waiver can cite (m-001 is the goal)
    this.st.messages ??= [{ id: 'm-001', kind: 'goal', label: 'the goal', at: this.st.startedAt || new Date().toISOString() }];
    this.st.reviewResults ??= {};       // the latest judgement per requirement { R-001: { status, evidenceRefs, basis, decisionId, round } }
    this.st.gateRefused ??= 0;
    this.st.checkRequests ??= 0;
    this.leadTrail = null;              // the lead's own tool calls in the turn going on (evidence ev-lead-N)
  }

  // A message of the person gets the next id m-00N (the goal is m-001). kind: note | answer | feedback
  personMessage(kind, text = '') {
    const id = `m-${String(this.st.messages.length + 1).padStart(3, '0')}`;
    // the label names the message, never repeats it: the lead got its text once, where it was delivered
    const label = { note: 'a message while the run went on', answer: 'their answer to your question', feedback: 'their feedback on a task' }[kind] || kind;
    const at = new Date();
    this.st.messages.push({ id, kind, label: `${label}, ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`, at: at.toISOString(), chars: String(text).length });
    return id;
  }

  declaredArtifacts() { return [...new Set(this.model.m.assignments.flatMap(a => a.expectedArtifacts || []))]; }

  // The batch whose result the lead was shown and has not judged yet.
  reviewBatch() { return this.st.model.batches.find((b) => b.status === 'collected') || null; }

  gatewayContext() {
    return {
      epoch: this.model.epoch, round: this.st.round, checkIds: this.checkIds(), requirementIds: this.ledger.ids(), nextRequirementNumber: this.ledger.state.nextId,
      messageIds: this.st.messages.map((m) => m.id),
      waiverMessageIds: this.st.messages.filter(m => !['goal', 'worker_stop'].includes(m.kind)).map(m => m.id),
      reviewBatchId: (this.reviewBatch() || {}).batchId || null, openBatchId: (this.model.openBatch() || {}).batchId || null,
      reviewRevisionBatchId: reviewRevisionBatch(this)?.batchId || null,
      candidateReviews: require('./workspace-coordinator').candidateReviewRequirements(this, this.reviewBatch()?.batchId),
      reworkReview: require('./rework-review').reworkReviewContext(this, (this.reviewBatch() || reviewRevisionBatch(this))?.batchId),
      firstTurn: this.ledger.state.items.length === 0,
      strategyEnabled: this.st.config.strategyEnabled === true,
      strategyRequired: this.st.config.strategyEnabled === true && !this.st.strategySelection,
      maxWorkers: this.workerRegistry?.maxWorkers || 1, workerIds: this.workerRegistry?.snapshot().slots.map(s => s.workerId) || ['worker-1'],
      availableWorkerIds: this.workerRegistry?.snapshot().slots.filter(s => s.lifecycle === 'idle' && !s.currentAssignment).map(s => s.workerId) || ['worker-1'],
      multiAssignmentWorkspaceModes: gitops.isRepoDir(this.workspace) ? ['read_only', 'primary_write', 'isolated_write'] : ['read_only'],
    };
  }

  // The values the lead copies into its block, and the state it decides on: appended to each lead message, never saved in st.prompt.
  controlText() { return controlText(this); }

  // What a decision the gateway accepted changes before it is acted on: the requirement ledger (the lead's list or changes), the
  // judgement of the batch it was shown, and the batch's state. A v1 block gets an app-made id and no requirements.
  applyDecision(d) {
    roundBudget.chooseAccounting(this, d);
    const st = this.st;
    if (!d.decisionId) d.decisionId = this.model.nextDecisionId();
    if (d.requirements && d.requirements.length) {
      const { refs, changed } = this.ledger.applyLead(d.requirements, { decisionId: d.decisionId, round: st.round });
      // a task of the first decision names its requirements by the refs the lead gave them (r1, r2…)
      for (const a of d.assignments || []) a.requirementIds = a.requirementIds.map((id) => refs[id] || id);
      if (changed) this.emitEvent('requirements_changed', { round: st.round, by: 'lead', decision_id: d.decisionId, ledger: this.ledger.view() });
    }
    const judged = this.reviewBatch();
    if (d.review) {
      for (const x of d.review.results) {
        // "ev-lead-current": the lead's own observed tool calls of this turn (none observed: it stays unresolved and proves nothing)
        const evidenceRefs = x.evidenceRefs.map((ref) => (ref === 'ev-lead-current' && d.leadEvidence ? d.leadEvidence : ref));
        // the requirement's revision it judged: a later edit by the person (or the lead) makes this judgement stale for the gate
        const requirementRevision = this.ledger.get(x.requirementId)?.revision;
        st.reviewResults[x.requirementId] = { ...x, evidenceRefs, decisionId: d.decisionId, round: st.round, batchId: d.review.batchId, ...(requirementRevision !== undefined ? { requirementRevision } : {}) };
        if (st.gateRevisable && !(st.gateRevisable = st.gateRevisable.filter((id) => id !== x.requirementId)).length) delete st.gateRevisable;
      }
      if (d.review.parallelNote) (st.parallelNotes ||= []).push({ round: st.round, note: d.review.parallelNote });
    }
    if (judged && (d.review || d.legacy)) this.model.settleBatch(judged.batchId, 'reviewed');
  }

  // The person changes the requirement ledger from the window (a trusted UI operation, never a model's words). The lead learns it
  // with its next message; a requirement the person withdraws no longer counts for the evidence gate.
  // op: { action: 'add'|'edit'|'withdraw'|'restore', id?, text?, kind? }
  editRequirement(op) {
    if (this.stopRequested) throw new Error('这次运行正在停止，需求不能再改');
    const r = this.ledger.applyUser(op || {});
    const what = { add: 'added', edit: 'changed', withdraw: 'WITHDREW', restore: 'restored' }[op.action] || op.action;
    this.st.leadNote += `\n\nTHE PERSON CHANGED THE REQUIREMENTS (operation ${r.uiOpId}): they ${what} ${r.requirement.requirementId}` +
      `${op.action === 'withdraw' ? ' (it no longer has to be met)' : `: "${r.requirement.text}" [${r.requirement.kind}]`}. The current list is in the DECISION CONTEXT.`;
    this.saveState();
    this.emitEvent('requirements_changed', { round: this.st.round, by: 'person', ui_op: r.uiOpId, ledger: this.ledger.view() });
    return { uiOpId: r.uiOpId, ledger: this.ledger.view() };
  }

  // A step of the run's state machine. A transition the machine does not allow is a bug of the app: it is said (notice) and the state
  // stays as it was, instead of ending the person's run over bookkeeping.
  moveTo(state, reason = '') {
    try { return this.model.ensure(state, reason); }
    catch (e) {
      if (e.code !== 'E_STATE') throw e;
      this.emitEvent('notice', { level: 'warn', code: 'state_transition_invalid', from: this.model.state, to: state, message: e.message });
      return this.model.state;
    }
  }
  pauseFor(reason) { try { this.model.pause(reason); } catch (e) { if (e.code !== 'E_STATE') throw e; this.emitEvent('notice', { level: 'warn', code: 'state_transition_invalid', from: this.model.state, to: 'PAUSED', message: e.message }); } }
  unpause() { try { this.model.unpause(); } catch (e) { if (e.code !== 'E_STATE') throw e; this.emitEvent('notice', { level: 'warn', code: 'state_transition_invalid', from: this.model.state, to: 'resume', message: e.message }); } }

  emitEvent(type, fields = {}, storageNotice = false) {
    if (this.jobContext && ['run_started', 'run_resumed', 'run_finished'].includes(type) && !fields.job) fields = { ...fields, job: this.jobContext };
    const ev = publicContent({ v: 1, seq: ++this.seq, ts: isoWithOffset(), type, ...fields });
    if (type === 'notice') this.notices.push({ code: ev.code, level: ev.level, message: ev.message, source: { file: 'log.jsonl', seq: ev.seq, eventType: type } });
    if (type in STAGE_OF) this.stage = STAGE_OF[type];
    else if (type === 'leader_decision' && ev.decision === 'done') this.stage = 'verify';
    this.st.progress = reduceProgress(this.st.progress, ev);
    let health = null;
    try {
      this.store.append(ev);
      if (this.logError && !storageNotice) { this.logError = null; health = { level: 'info', code: 'log_save_recovered', message: 'event writes recovered; earlier missing events are not reconstructed' }; }
    } catch (e) {
      const first = !this.logError;
      this.logError = e.message || String(e);
      if (first && !storageNotice) health = { level: 'warn', code: 'log_save_failed', detail: this.logError, message: 'the event journal could not be written; no further agent task will be dispatched' };
    }
    this.emit('event', ev);
    if (health) this.emitEvent('notice', health, true);
    if (type === 'run_started' || type === 'run_resumed') {
      this.opened = true;
      for (const role of ['lead', 'worker']) if (this.sessions[role].attention) this.emitEvent('terminal_attention', { role, on: true });
      if (this.registryHeld && this.workerRegistry) { this.registryHeld = false; this.emitEvent('worker_registry', { workers: this.workerRegistry.snapshot() }); }
    }
    return ev;
  }

  // The worker seats changed (a new terminal became ready, a seat was taken or retired). While the run is still being set up the
  // change is held and told, as the seats are then, right after the run's opening event: the run's events never come before it.
  workerRegistryChanged(workers) {
    if (!this.opened) { this.registryHeld = true; return; }
    this.emitEvent('worker_registry', { workers });
  }

  // What is needed to continue this run after an interruption. Written atomically after every step.
  // Which conversation of each agent this run used (Claude: its session id; Codex: the id of its session file, known after its first
  // message). It lets the conversation be opened again later in the real programs, with the agents' own memory (see TerminalManager).
  agentRefs() {
    const out = {};
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      let ref = null;
      try { ref = s && s.agentRef ? s.agentRef() : null; } catch { /* not known (yet) */ }
      out[role] = ref || (this.st.agents && this.st.agents[role]) || null;
    }
    return out;
  }

  saveState() {
    this.st.agents = this.agentRefs();
    if (this.workerRegistry) this.st.workerRegistry = this.workerRegistry.snapshot();
    this.st.updatedAt = new Date().toISOString();
    if (this.model) this.model.nextRevision();
    try {
      this.store.save(publicContent(this.st));
      // Only the live attempt's callback token follows checkpoints made by this same coordinator.
      // Detached callbacks retain their old attempt/epoch and cannot attach to a replacement.
      if (this.attemptRef) this.attemptRef.expectedStateRevision = this.model.m.stateRevision;
    } catch (e) {
      // Report once; dispatch and commit boundaries refuse to proceed while this checkpoint is unhealthy.
      const first = !this.saveError;
      this.saveError = (e && e.message) || String(e);
      if (first) this.emitEvent('notice', { level: 'warn', code: 'state_save_failed', detail: this.saveError, message: `the run's progress could not be saved (${this.saveError}); further agent tasks are suspended` });
      return false;
    }
    if (this.saveError) {
      this.saveError = null;
      this.emitEvent('notice', { level: 'info', code: 'state_save_recovered', message: 'the progress of the run is being saved again' });
    }
    return true;
  }

  assertPersistence() {
    if (this.saveError || this.logError || this.evidenceError || this.storageFailure) throw Object.assign(new Error(`运行记录无法可靠保存，已停止派发任务：${this.saveError || this.logError || this.evidenceError || '完整运行证据保存失败'}`), { storage: true });
  }

  recordStorageFailure(error, metadata = {}) {
    const first = !this.storageFailure;
    this.storageFailure = true;
    this.evidenceError = error.message || String(error);
    this.st.evidenceError = this.evidenceError;
    if (metadata.sourceEvent === 'agent_reply') {
      const gap = { logicalId: metadata.logicalId, sourceEvent: metadata.sourceEvent, role: metadata.role || null, marker: metadata.marker || null, status: 'missing_public_reply', detectedAt: new Date().toISOString() };
      if (!this.st.evidenceGaps.some((item) => item.logicalId === gap.logicalId)) this.st.evidenceGaps.push(gap);
    }
    try { this.store.save(publicContent(this.st)); } catch (saveErr) { this.saveError = saveErr.message || String(saveErr); }
    // Cancel in-flight work, but leave user stopRequested false so the run takes the storage_error path.
    if (!this.ac.signal.aborted) this.ac.abort();
    if (this.workerAc && !this.workerAc.signal.aborted) this.workerAc.abort();
    if (first) this.emitEvent('notice', { level: 'error', code: 'evidence_archive_failed', detail: this.evidenceError, source_event: metadata.sourceEvent || null, role: metadata.role || null, marker: metadata.marker || null, message: '完整运行证据无法保存；当前运行将停止派发和提交，已执行但缺失的回复会保留为证据缺口' }, true);
  }

  archiveEvidence(text, metadata) {
    try { return this.evidence.archive(text, metadata); }
    catch (e) {
      this.recordStorageFailure(e, metadata);
      return null;
    }
  }

  recordNativePolicyReceipt(role, policy, refs = {}) {
    const metadata = { sourceEvent: 'native_turn_policy', role, marker: policy.marker, kind: 'native_policy_receipt', logicalId: `${this.runId}:native-policy:${policy.threadId}:${policy.turnId}` };
    const evidence = this.archiveEvidence(JSON.stringify(policy), metadata);
    if (evidence) this.emitEvent('native_turn_policy', { role, ...refs, policy, evidence });
  }

  runtimeFingerprint(reason = 'capture') {
    const value = fingerprint({ workspace: this.workspace, roles: this.roles, sessions: this.sessions });
    let sequence;
    try { sequence = Math.max((this.st.fingerprints || []).length, this.evidence.nextSequence(`${this.runId}:fingerprint:`) - 1) + 1; }
    catch (e) { this.recordStorageFailure(e, { sourceEvent: 'runtime_fingerprint' }); this.assertPersistence(); }
    value.sequence = sequence;
    value.captureReason = reason;
    const ref = this.archiveEvidence(JSON.stringify(value), { sourceEvent: 'runtime_fingerprint', kind: 'runtime_fingerprint', logicalId: `${this.runId}:fingerprint:${sequence}` });
    if (!ref) this.assertPersistence();
    const record = { ...value, evidence: ref };
    this.st.fingerprints = [...(this.st.fingerprints || []), record];
    if (this.evidenceError) {
      this.evidenceError = null;
      this.storageFailure = false;
      delete this.st.evidenceError;
      try { this.store.save(publicContent(this.st)); } catch (e) { this.saveError = e.message || String(e); }
      this.emitEvent('notice', { level: 'info', code: 'evidence_storage_recovered', message: `证据存储已恢复；此前记录的 ${this.st.evidenceGaps.length} 个证据缺口仍未补齐` }, true);
    }
    return record;
  }

  // What a window needs to show this run as it is NOW (after a reload, or in another window): the log replays what happened, this
  // says what is pending. Plain data, nothing an agent wrote except the goal and the task waiting for approval.
  snapshot() {
    const c = this.st.config || {};
    const usage = this.publishedUsage(true);
    return {
      runId: this.runId, threadId: this.threadId, workspace: this.workspace, goal: String(this.goal || '').trim().split(/\r?\n/)[0].slice(0, 120),
      stage: this.stage, round: this.st.round, maxRounds: this.roundLimit(), awaiting: this.awaiting ? { ...this.awaiting } : null, priorCost: { ...this.priorCost }, priorUsage: this.priorUsage,
      manualControl: this.st.manualControl ? { ...this.st.manualControl } : null,
      selfDevelopment: c.selfDevelopment || null,
      workerTurns: activeWorkerTurns(this),
      orchestrationPause: this.st.orchestrationPause ? { ...this.st.orchestrationPause } : null,
      roundAccounting: this.st.roundAccounting || 'legacy_turns',
      ...(roundBudget.batchMode(this) ? { workerRounds: roundBudget.workerRounds(this) } : {}),
      saveError: this.saveError || this.logError, logError: this.logError, startedAt: this.startedAt, stopping: this.stopRequested,
      progress: JSON.parse(JSON.stringify(this.st.progress)),
      requirements: this.ledger.view(), reviewResults: { ...this.st.reviewResults }, runState: this.model.state, epoch: this.model.epoch,
      tokens: Object.values(usage.tokens).every(Number.isFinite) ? usage.tokens.lead + usage.tokens.worker : null, maxTokens: this.maxTokens,
      cost: Object.values(usage.cost).every(Number.isFinite) ? usage.cost.lead + usage.cost.worker : null, costs: usage.cost, details: usage.detail, usageMeasured: usage.measured, unpriced: this.unpriced.lead || this.unpriced.worker,
      settings: {
        ...(c.strategyEnabled === true ? { strategyEnabled: true } : {}),
        multiWorkerEnabled: c.multiWorkerEnabled === true, ...(c.maxWorkers ? { maxWorkers: c.maxWorkers } : {}),
        workspace: this.workspace, roles: c.roles, verify: c.verify || '', verifyChecks: c.verifyChecks || [], verifyTimeoutMs: this.verifyTimeoutMs, hideVerify: Boolean(c.hideVerify), maxRounds: this.maxRounds, maxTokens: c.maxTokens,
        maxStagnation: c.maxStagnation, confirm: Boolean(c.confirm), autonomy: this.autonomy, autoChecks: this.autoChecks, mode: this.mode, scope: this.scope, leadTimeoutMs: c.leadTimeoutMs, workerTimeoutMs: c.workerTimeoutMs, threadId: this.threadId,
      },
    };
  }

  // Stop now: every wait of the run ends (the agent turn in progress is interrupted, the verify command is killed).
  stopGraceful() {
    this.stopRequested = true;
    if (!this.ac.signal.aborted) this.ac.abort();
    this.respond(false);
    this.answer(null);
    if (this.workspaceResolver) this.resolveWorkspaceChange(this.awaiting?.changeId, 'stop');
    return true;
  }

  // The person's answer to the lead's question (null: none, the run is ending). The lead gets it with its next message.
  answer(text) {
    if (!this.answerResolver) return false;
    const value = text === null ? null : String(text || '').trim().slice(0, 4000);
    if (value !== null) {
      const evidence = this.archiveEvidence(value, { sourceEvent: 'person_answered', role: 'user', kind: 'answer', logicalId: `${this.runId}:answer:${crypto.randomUUID()}` });
      if (!evidence) this.assertPersistence();
      this.answerEvidence = evidence;
      this.answerMessageId = this.personMessage('answer', value);
    }
    const r = this.answerResolver;
    this.answerResolver = null;
    r(value);
    return true;
  }

  roundLimit() { return this.maxRounds + (roundBudget.batchMode(this) ? 0 : this.st.bonusRounds || 0); }

  // The person's answer to a task waiting for approval. Not approving WITH feedback sends the task back to the lead with it; not
  // approving without any ends the run.
  respond(approve, feedback = '') {
    if (!this.confirmResolver) return false;
    const r = this.confirmResolver;
    this.confirmResolver = null;
    r({ approve: Boolean(approve), feedback: approve ? '' : String(feedback || '').trim().slice(0, 4000) });
    return true;
  }

  resolveWorkspaceChange(changeId, choice) {
    if (!this.workspaceResolver || this.awaiting?.kind !== 'workspace_change' || this.awaiting.changeId !== changeId || !['keep', 'stop'].includes(choice)) return false;
    const resolve = this.workspaceResolver; this.workspaceResolver = null; resolve(choice); return true;
  }

  requestManualControl(role) {
    return inputOwnership.request(this, role);
  }

  async waitForAutomation() {
    return inputOwnership.wait(this);
  }

  async releaseManualControl(requestId) {
    return inputOwnership.release(this, requestId);
  }

  // ---- the run -------------------------------------------------------------------------------
  async run() {
    fs.mkdirSync(this.runDir, { recursive: true });
    this.attachAudit();
    if (!this.resumeState) for (const role of this.sessionResets) this.emitEvent('notice', { level: 'warn', code: 'native_session_reset', role, message: role + ' 的原生会话已不存在，已明确创建新会话；保留历史并提供交接摘要，不会重发旧任务。' });
    let outcome;
    try {
      const leadLaunch = this.sessions.lead?.launch;
      if (leadLaunch?.scratch && leadLaunch.guardConfig) {
        try {
          const cfg = JSON.parse(fs.readFileSync(leadLaunch.guardConfig, 'utf8'));
          cfg.runDir = this.runDir;
          cfg.runId = this.runId;
          cfg.leadScratchRoot = path.join(this.runDir, 'lead-scratch');
          fs.mkdirSync(cfg.leadScratchRoot, { recursive: true });
          fs.writeFileSync(leadLaunch.guardConfig, JSON.stringify(cfg), 'utf8');
        } catch (e) { throw Object.assign(e, { storage: true }); }
      }
      if (this.resumeState) await this.prepareResume(); else await this.prepareNew();
      outcome = await this.loop();
    } catch (e) {
      if (e.modelMismatch) outcome = { status: 'model_mismatch', text: e.message };
      else if (e.boundary) outcome = { status: 'boundary_violation', text: e.message };
      else if (e.sandbox) outcome = { status: 'sandbox_error', text: e.message };
      else if (e.budget) outcome = { status: 'budget', text: e.message };
      else if (e.quota) outcome = { status: 'quota', text: e.message, holdable: { kind: 'quota', role: e.role || null } };
      else if (e.account) outcome = { status: 'account_error', text: e.message, holdable: { kind: 'account', role: e.role || null } };
      else if (e.storage) outcome = { status: 'storage_error', text: e.message, ...(this.resumeState && !this.resumePrepared ? { resumeRefused: true } : {}) };
      else if (e.cancelled || this.stopRequested) outcome = stopped();        // the step was cut short on purpose
      else if (e.infrastructure) outcome = { status: 'transport_error', text: e.message };
      else outcome = { status: 'error', text: `error: ${e.message}`, resumeRefused: Boolean(e.resumeRefused) };
    } finally {
      this.detachAll();
    }
    if (outcome.resumeRefused) {
      // nothing happened: the run stays interrupted (and can be resumed once the reason is gone, or discarded)
      this.emitEvent('resume_refused', { message: outcome.text.replace(/^error: /, '') });
      return outcome;
    }
    // an account out of quota / credits, or signed out: the run is held where it is and can be continued (run-hold.js)
    if (outcome.holdable && await require('./run-hold').holdRun(this, outcome)) return outcome;
    delete outcome.holdable;
    await this.finish(outcome);
    return outcome;
  }

  async loop() {
    const st = this.st;
    for (;;) {
      await this.waitForAutomation();
      if (this.stopRequested) return stopped();
      if (st.phase === 'lead') {
        if (!(await this.checkWorkspaceStable('before_lead'))) return stopped();
        const limit = roundBudget.leadLimit(this);
        if (limit) return limit;
        // fast mode: round 1 is written by the App, and after it the App may end the run without the Lead (see fast-mode.js)
        let fastDecision = null;
        if (this.mode === 'fast' && !st.fastEscalated) {
          const fast = await fastMode.step(this);
          if (fast?.outcome) return fast.outcome;
          fastDecision = fast?.decision || null;
        }
        st.roundsStarted++;
        this.moveTo('LEAD_DECIDING', `round ${st.round}`);
        this.emitEvent('round_started', {
          round: st.round, max_rounds: this.roundLimit(),
          ...(roundBudget.batchMode(this) ? { worker_round: roundBudget.workerRounds(this) } : {}),
        });
        const d = fastDecision || await this.leadStep();
        if (!d) return this.leadReadOutcome || { status: 'error', text: `error: the lead did not produce a usable decision after ${MAX_REASKS + 1} tries` };
        this.applyDecision(d);
        if (d.decision !== 'delegate') this.gateway.record(d.decisionId, { kind: d.kind || d.decision, round: st.round });
        st.lastDecision = d;
        st.history.push({ round: st.round, decision: d.decision, summary: d.summary, task: d.task, title: d.title, approved: d.approved, decisionId: d.decisionId });
        this.emitEvent('leader_decision', { round: st.round, decision: d.decision, decision_id: d.decisionId, summary: d.summary, task: d.task, title: d.title, approved: d.approved, checklist: d.checklist, question: d.question, options: d.options,
          round_accounting: st.roundAccounting || 'legacy_turns',
          ...(d.plan ? { plan: d.plan } : {}), ...(d.explore ? { explore: d.explore } : {}), ...(d.checks ? { checks: d.checks } : {}),
          ...(d.protocolVersion === 2 ? { protocol: 2, kind: d.kind, ...(d.review ? { review: d.review } : {}), ...(d.conclusion ? { conclusion: d.conclusion } : {}), ...(d.assignments ? { requirement_ids: d.assignments[0].requirementIds } : {}) } : {}) });
        this.chooseChecks(d);
        const laneReview = await reviewLanes(this, d);
        if (laneReview?.outcome) return laneReview.outcome;
        if (laneReview?.feedback) {
          this.gateway.record(d.decisionId, { kind: 'lane_review', round: st.round, actionDeferred: true });
          st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: laneReview.feedback });
          await this.rememberWorkspace(); this.saveState(); continue;
        }
        // an update for the person: shown to them, never waited for
        if (d.decision === 'strategy') {
          const end = await strategyStep(this, d);
          if (end) return end;
          continue;
        }
        if (d.brief) this.emitEvent('lead_brief', { round: st.round, text: d.brief });
        if (d.decision === 'ask') {
          const end = await this.askStep(d);
          if (end) return end;
          continue;
        }
        if (d.decision === 'checks') {
          await this.requestChecksStep(d);
          continue;
        }
        if (d.decision === 'done' && d.conclusion && d.conclusion !== 'succeeded') {
          // the lead says honestly that the goal is not (fully) reached: the run ends here, with the report of what is and is not done
          st.finalChecklist = this.reviewChecklist();
          return { status: d.conclusion === 'partial' ? 'partial' : 'failed', text: `the lead concluded ${d.conclusion}: ${String(d.summary || '').slice(0, 300)}` };
        }
        if (d.decision === 'done') {
          this.moveTo('CHECKING', 'the lead said done');
          const back = await this.checkDone(d);
          // explore: the last experiment's result comes with the done (its `learned`, else the answer itself), not with a next round
          const last = st.ledger[st.ledger.length - 1];
          if (back === null && this.mode === 'explore' && last && !last.result) last.result = String((d.explore && d.explore.learned) || d.summary || '').trim();
          // the evidence gate could not verify a second "succeeded": the run ends UNVERIFIED (or PARTIAL), never green
          if (back === null && this.gateOutcome) return this.gateOutcome;
          if (back === null && d.protocolVersion === 2) return { status: 'done', text: 'done' + (st.lastVerify && st.lastVerify.status === 'pass' ? ' (evidence gate passed, verify passed)' : ' (evidence gate passed)') };
          if (back === null) return { status: 'done', text: 'done' + (st.lastVerify && st.lastVerify.status === 'pass' ? ' (verify passed, diff approved)' : ' (diff approved, no verify configured)') };
          st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: back });
          st.round++;
          this.saveState();
          continue;
        }
        if (!d.task.trim()) {
          this.emitEvent('notice', { level: 'warn', code: 'empty_task', message: 'lead delegated an empty task -> asking again' });
          st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.emptyTask() });
          st.round++;
          this.saveState();
          continue;
        }
        if (this.mode === 'explore') {
          const end = this.exploreStep(d);
          if (end === 'again') continue;
          if (end) return end;
        }
        if (this.budgetExceeded()) return this.budgetOutcome();
        if (await orchestrationPause.beforeDispatch(this, d)) continue;
        const batchLimit = roundBudget.dispatchLimit(this);
        if (batchLimit) return batchLimit;
        // the task becomes a sealed batch with one assignment for worker-1 (M1), written down before anything is sent
        const spec = (d.assignments && d.assignments[0]) || {};
        const multiple = this.gateway.phase === 'M2' && d.assignments && (d.assignments.length > 1 || spec.workerId !== 'worker-1' || spec.workspaceMode === 'read_only');
        let assignments;
        try {
          assignments = multiple ? await prepareAssignments(this, d.assignments, d.reason) : [{ workerId: 'worker-1', objective: d.task, title: d.title, decisionId: d.decisionId,
            requirementIds: spec.requirementIds || [], expectedArtifacts: spec.expectedArtifacts || [], inputEvidenceIds: spec.inputEvidenceIds || [], workspaceMode: spec.workspaceMode || 'primary_write' }];
        } catch (e) {
          if (!multiple) throw e;
          const refused = dispatchRefused(this, e, d);
          if (refused.fatal) throw refused.fatal;
          if (refused.outcome) return refused.outcome;
          continue;
        }
        if (st.dispatchRefusals) st.dispatchRefusals = 0;
        const batch = this.model.sealBatch({ roundIndex: st.round, baseSnapshot: st.checkpointHead, assignments: assignments.map(a => ({ ...a, decisionId: d.decisionId })), reason: d.reason, parallelBenefit: d.parallelBenefit, integrationPlan: d.integrationPlan });
        this.gateway.record(d.decisionId, { kind: 'delegate_batch', round: st.round, batchId: batch.batchId, assignmentId: batch.assignmentIds[0] });
        st.phase = 'worker';
        st.pendingTask = { task: d.task, title: d.title, batchId: batch.batchId, assignmentId: batch.assignmentIds[0], multiple: Boolean(multiple) };
        this.moveTo('DISPATCHING', batch.batchId);
        this.saveState();
      }
      if (st.phase === 'worker') {
        // a sealed batch that ends up not sent gives back its lanes and extra seats (see dropUnsent)
        const unsent = async () => { await dropUnsent(this, 'the run stopped before the batch was sent'); return stopped(); };
        if (this.stopRequested) return unsent();
        if (this.confirm) {
          let answer;
          this.pauseFor('waiting_approval');
          try {
            answer = await new Promise((resolve) => {
              this.confirmResolver = resolve;
              // a batch is approved as a whole: the person sees every Worker's assignment, not only the first one
              const task = confirmationText(this);
              this.awaiting = { kind: 'task', round: st.round, task, ...(st.pendingTask.multiple ? { batchId: st.pendingTask.batchId } : {}) };
              this.emitEvent('awaiting_confirmation', { round: st.round, task, ...(st.pendingTask.multiple ? { batch_id: st.pendingTask.batchId } : {}) });
            });
          } finally { this.confirmResolver = null; this.awaiting = null; }
          this.unpause();
          if (!answer.approve && answer.feedback && !this.stopRequested) {
            // sent back with the person's feedback: the lead decides again, the worker does nothing this round
            st.personSpoke = (st.personSpoke || 0) + 1;
            const messageId = this.personMessage('feedback', answer.feedback);
            this.emitEvent('task_rejected', { round: st.round, feedback: answer.feedback, message_id: messageId });
            st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.taskRejected(answer.feedback, messageId) });
            if (st.pendingTask.batchId) this.model.settleBatch(st.pendingTask.batchId, 'rejected');
            await dropUnsent(this, 'the person sent the task back');
            if (this.mode === 'explore') forgetUnsent(st.ledger, st.round);
            st.phase = 'lead';
            st.pendingTask = null;
            st.round++;
            this.saveState();
            continue;
          }
          if (!answer.approve) return unsent();
        }
        if (this.stopRequested) return unsent();
        if (!(await this.checkWorkspaceStable('before_worker'))) return unsent();
        roundBudget.publishBatch(this);
        let end;
        if (st.pendingTask.multiple) { this.batchInFlight = true; try { end = await runBatch(this); } finally { this.batchInFlight = false; } }
        else end = await this.workerStep();
        if (end) return end;
      }
    }
  }

  // Exploration mode, before a task goes to the worker: the charter is kept, the hypothesis goes into the ledger, and the app judges
  // (explore.js) whether the lead is going in circles. A repeated hypothesis is sent back without costing a worker turn; a result
  // that taught nothing counts as a round without progress. Returns 'again' (back to the lead), an outcome (the run ends) or null.
  exploreStep(d) {
    const st = this.st;
    const x = d.explore || {};
    if (x.charter && !st.charter) {
      st.charter = x.charter;
      this.emitEvent('explore_charter', { round: st.round, ...x.charter });
    }
    const { repeatOf, retryOf, learnedNothing } = recordRound(st.ledger, x, st.round);
    this.exploreNote = '';
    if (!st.charter && !st.charterNudged) { st.charterNudged = true; this.exploreNote += '\n\n' + protocol.FEEDBACK.noCharter(); }
    const stuck = (why, code, message) => {
      st.stagnation++;
      if (this.maxStagnation > 0 && st.stagnation >= this.maxStagnation) {
        this.emitEvent('notice', { level: 'warn', code: 'stagnation', message: `${st.stagnation} exploration rounds in a row without anything new` });
        return { status: 'stagnation', text: `${st.stagnation} rounds in a row brought nothing new (${why})` };
      }
      this.emitEvent('notice', { level: 'warn', code, message });
      return null;
    };
    if (repeatOf) {
      const end = stuck('a hypothesis already tested', 'explore_repeat', `the lead's hypothesis repeats the one of round ${repeatOf.round}; sent back without a worker turn`);
      if (end) return end;
      st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.repeatHypothesis(x.hypothesis, repeatOf) + this.exploreNote });
      st.round++;
      this.saveState();
      return 'again';
    }
    if (retryOf) {
      // the experiment of an earlier round did not run: sent again, once, and the round it cost still counts
      const end = stuck('an experiment that had to be run again', 'explore_retry', `the lead sends the experiment of round ${retryOf.round} again (it did not run); allowed once`);
      if (end) return end;
    } else if (learnedNothing) {
      const end = stuck('the last experiment taught nothing', 'explore_no_info', 'the lead reported nothing new learned from the last experiment');
      if (end) return end;
      this.exploreNote += '\n\n' + protocol.FEEDBACK.learnedNothing();
    } else if (x.learned) st.stagnation = 0;
    if (x.hypothesis || x.learned) this.emitEvent('explore_step', { round: st.round, hypothesis: x.hypothesis || '', learned: x.learned || '' });
    return null;
  }
}

// What the person approves: the task, or for a batch of several Workers each one's assignment, how it writes and what it makes.
function confirmationText(c) {
  const pending = c.st.pendingTask, batch = pending.multiple && c.model.openBatch();
  if (!batch || batch.batchId !== pending.batchId) return pending.task;
  const mode = { read_only: '只读分析', primary_write: '在原目录修改', isolated_write: '在独立副本修改' };
  return batch.assignmentIds.map(id => c.model.assignment(id)).map(a => `${a.workerId === 'worker-1' ? 'W1' : 'W' + a.workerId.slice(7)}（${mode[a.workspaceMode] || a.workspaceMode}）：${a.objective}` +
    (a.expectedArtifacts?.length ? `\n  产物：${a.expectedArtifacts.join('、')}` : '')).join('\n\n');
}

// Whether an interrupted run can continue in this workspace now. Returns a reason (Chinese, shown to the person) or null.
async function resumeProblem(ws, st) {
  if (!st || st.status !== 'running') return '这次运行不是“中断”状态，不能继续';
  if (!fs.existsSync(ws)) return `工作目录已经不存在：${ws}`;
  if (!st.checkpointHead) return '这次运行在开始阶段就中断了，没有可以继续的进度，请重新发送目标';
  let head;
  try { head = (await gitops.snapshot(ws)).head; } catch (e) { return `无法读取工作目录的快照状态，为安全起见不能继续（${e.message}）`; }
  // a lane plan in a stage that cannot be checked is refused; one never sent, or one waiting for its final review, is resumed (lane-resume.js)
  const lanes = await require('./lane-resume').laneResumeProblem(ws, st, head);
  if (lanes) return lanes;
  if (head !== st.checkpointHead) {
    // Allowed: exactly the ONE commit the run had announced it was about to make (it was interrupted between committing and saving
    // its state). It must sit directly on the checkpoint and carry this run's id; a subject line like "round 2:" proves nothing,
    // since every run writes those.
    if (!(await gitops.isAncestor(ws, st.checkpointHead, head))) return '工作目录在中断之后被改写过（当前提交不在这次运行的历史上），为安全起见不能继续';
    let extra;
    try { extra = await gitops.commitDetails(ws, st.checkpointHead, head); } catch (e) { return `无法读取中断之后的提交，为安全起见不能继续（${e.message}）`; }
    const own = st.pendingCommit && extra.length === 1 && extra[0].parents.length === 1 && extra[0].parents[0] === st.checkpointHead &&
      extra[0].body.split(/\r?\n/).some((l) => l.trim() === gitops.runTrailer(st.runId));
    if (!own) return '工作目录在中断之后有了别人的新提交，为安全起见不能继续';
  }
  return null;
}

// One mismatch, in words.
function describe(c) {
  if (c.name === 'model') return `running model "${c.observed}", requested "${c.expected}"`;
  if (c.name === 'effort') return `effort "${c.observed}", requested "${c.expected}"`;
  return `${c.name.replace('_', ' ')} is "${c.observed}", expected "${c.expected}"`;
}

// A requested alias ("opus") or full id must be what the agent reports it ran on.
// Which native conversation and turn answered (PRD AT10): the terminal the person sees must be the session the app drives.
// Codex: the app-server thread the turn ran in, its turn id, and the thread the terminal was attached to. Claude: the session id
// the Stop hook reported against the one the terminal was started with.
function nativeTurn(s, res) {
  const p = (res && res.payload) || {};
  if (s.rpc && s.rpc.threadId) return { engine: 'codex', transport: 'app-server', thread: s.rpc.threadId, turn: p.id || null, terminal_thread: s.terminalThread || null, same_session: s.terminalThread === s.rpc.threadId };
  if (s.engine === 'claude' && s.launch && p.session_id) return { engine: 'claude', transport: 'terminal', thread: p.session_id, turn: null, terminal_thread: s.launch.sessionId, same_session: p.session_id === s.launch.sessionId };
  // agy: the conversation its Stop hook named against the one the terminal is bound to (AgyWatcher)
  if (s.engine === 'agy' && p.conversation_id) { const held = s.watcher && s.watcher.conversationId || null; return { engine: 'agy', transport: 'terminal', thread: p.conversation_id, turn: null, terminal_thread: held, same_session: p.conversation_id === held }; }
  return null;
}
// One rule for the check after a turn and for agy's hook, which refuses tools on another model (the hook is copied into the
// session's hook snapshot, so the rule lives there).
const { modelMatches } = require('./hooks/agy-hook');
const normalizeTask = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
// Timings in test output ("Ran 5 tests in 0.153s") differ on every run; they must not look like progress.
const normalizeOutput = (s) => String(s || '').replace(/\d+(\.\d+)?\s*(ms|s|sec|seconds)\b/gi, '').replace(/\s+/g, ' ').trim().slice(0, 400);
const status = (ok) => (ok === null ? 'na' : ok ? 'pass' : 'fail');
const wrap = (role, e) => Object.assign(new Error(`${role}: ${e.message}`), { why: e.why, code: e.code, infrastructure: e.infrastructure, account: e.account, storage: e.storage, ...(e.modelMismatch ? { modelMismatch: true } : {}) });
const strip1 = (r) => (r ? { engine: r.engine, model: r.model || '', effort: r.effort || '', speed: r.speed || 'standard', ...(r.network !== undefined ? { network: Boolean(r.network) } : {}), ...(r.permission ? { permission: r.permission } : {}) } : null);
const strip = (roles) => ({ lead: strip1(roles && roles.lead), worker: strip1(roles && roles.worker) });

// Compose the same non-enumerable class methods after all lexical helpers exist.
const conductorDependencies = {
  crypto, roundBudget, buildReviewChecklist, orchestrationPause, publicEvidenceFacts,
  publicEvidenceSources, fs, path, performance, gitops, captureBaseline, protocol, buildReport,
  unpersistedReport, reportUsage, emptyUsage, asUsage, addUsage, subUsage, reduceProgress, fingerprint,
  PublicEventJournal, publicContent, ContentRedactor, normalizeChecks, describeChecks, runChecks, MODES,
  controlText, ledgerText, inScope, SCOPE_FILE, suggestChecks, stateForOutcome, gate, bound, captureTree,
  artifactManifest, contentHash, progressSignature, toolProgress, beginWorkerTurn, endWorkerTurn,
  rejectCancelledReply, collectWorkerCancellations, retireCollectedWorkers, unresolvedRequiredWorkers,
  verifyLeadReads, verifiedSteps, beginReadRepair, recordVerification, leadReadRepairMessage, holdUnprovenVerdicts, heldVerdictNote,
  encodingObservation, MAX_REASKS, MAX_CHECK_REQUESTS, WRAP_UP_MS, TRAIL_MAX, pause, isoWithOffset,
  stopped, cancelledError, QUOTA, AUTH, OVERLOADED, resumeProblem, describe, nativeTurn, modelMatches, normalizeTask,
  status, wrap, strip1,
};
const conductorMethods = Object.assign({},
  require('./conductor-native')(conductorDependencies),
  require('./conductor-usage')(conductorDependencies),
  require('./conductor-verification')(conductorDependencies),
  require('./conductor-workspace')(conductorDependencies),
  require('./conductor-prompts')(conductorDependencies),
  require('./conductor-lead')(conductorDependencies),
  require('./conductor-worker')(conductorDependencies),
  require('./conductor-reports')(conductorDependencies),
);
Object.defineProperties(Conductor.prototype, Object.fromEntries(Object.entries(conductorMethods).map(([name, value]) =>
  [name, { value, writable: true, configurable: true, enumerable: false }])));

module.exports = { Conductor, isoWithOffset, resumeProblem, reserveRunId, confirmationText, STATE_FILE };
