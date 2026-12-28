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
const { reviewRevisionBatch } = require('./review-batches');
const { controlText } = require('./control-text');
const { recordRound, ledgerText } = require('./explore');
const { normalizeScope, inScope, SCOPE_FILE } = require('./scope');
const { suggestChecks } = require('./workspace-files');
const { RunModel, createModel, migrateModel, stateForOutcome } = require('./run-model');
const { ControlGateway } = require('./control-gateway');
const { RequirementLedger, createLedger } = require('./requirements');
const { EvidenceIndex, createIndex, gate, bound } = require('./evidence-gate');
const { captureTree, artifactManifest, contentHash, progressSignature } = require('./delivery-evidence');
const { toolProgress } = require('./watchers');
const { prepareAssignments, runBatch } = require('./batch-dispatch');
const { beginWorkerTurn, endWorkerTurn, activeWorkerTurns, rejectCancelledReply } = require('./worker-control');
const { collectWorkerCancellations, retireCollectedWorkers } = require('./worker-cancellation');
const { unresolvedRequiredWorkers } = require('./worker-collection');
const { reviewLanes } = require('./workspace-coordinator');
const { verifyLeadReads, verifiedSteps, beginReadRepair, recordVerification, repairMessage: leadReadRepairMessage } = require('./lead-read-verification');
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
const STAGE_OF = { leader_started: 'lead', awaiting_confirmation: 'confirm', awaiting_answer: 'confirm', executor_started: 'worker', commit: 'verify', verify_started: 'verify', run_finished: null, resume_refused: null };
STAGE_OF.strategy_proposals = 'confirm';
STAGE_OF.strategy_selected = 'lead';

const stopped = () => ({ status: 'stopped', text: 'stopped by user' });
const cancelledError = () => Object.assign(new Error('the run was stopped'), { cancelled: true });
// what an agent says when its account cannot go on (Codex: usage_limit_exceeded / "out of credits"; Claude: rate_limit, billing)
const QUOTA = /usage_limit|usage limit|rate_limit|rate limit|out of credits|credit|quota|billing/i;
const AUTH = /authentication|unauthorized|oauth_org_not_allowed|account_on_hold|not_logged_in|login.required|token.*expired/i;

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
    strategyEnabled = false, selfDevelopment = null }) {
    super();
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

  // The check ids the lead may name: the person's verify suite ("verify") and the project's own checks the app offered (c1, c2…).
  checkIds() { return [...(this.personVerify ? ['verify'] : []), ...this.st.offeredChecks.map((c) => c.id)]; }

  declaredArtifacts() { return [...new Set(this.model.m.assignments.flatMap(a => a.expectedArtifacts || []))]; }

  // The batch whose result the lead was shown and has not judged yet.
  reviewBatch() { return this.st.model.batches.find((b) => b.status === 'collected') || null; }

  gatewayContext() {
    return {
      epoch: this.model.epoch, round: this.st.round, checkIds: this.checkIds(), requirementIds: this.ledger.ids(),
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
        st.reviewResults[x.requirementId] = { ...x, evidenceRefs, decisionId: d.decisionId, round: st.round, batchId: d.review.batchId };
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

  // The review results as the report's checklist: one entry per requirement of the ledger.
  reviewChecklist() {
    return buildReviewChecklist(this.ledger.state.items, this.st.reviewResults);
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
      for (const role of ['lead', 'worker']) if (this.sessions[role].attention) this.emitEvent('terminal_attention', { role, on: true });
    }
    return ev;
  }

  reportLessonDegraded(error) {
    if (this.lessonDegradedReported) return;
    this.lessonDegradedReported = true;
    try { this.emitEvent('notice', { level: 'warn', code: 'lessons_degraded', message: `经验功能暂不可用；主运行继续：${error && error.message || error}` }); }
    catch { /* auxiliary feature reporting must never replace the main run outcome */ }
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

  async rememberWorkspace() {
    const artifactPaths = this.declaredArtifacts();
    this.st.workspaceGuard = { ...(await captureTree(this.workspace, artifactPaths)), artifactPaths };
  }

  async checkWorkspaceStable(at, { force = false } = {}) {
    let previous = this.st.workspaceGuard;
    if (!previous && !force) { await this.rememberWorkspace(); return true; }
    const current = await captureTree(this.workspace, previous?.artifactPaths || []);
    previous ||= current;
    if (!force && current.fingerprint === previous.fingerprint) return true;
    const paths = new Set([...Object.keys(previous.changed), ...Object.keys(current.changed), ...Object.keys(previous.artifacts?.files || {}), ...Object.keys(current.artifacts.files)]);
    const recorded = (snapshot, name) => Object.hasOwn(snapshot.changed, name) ? ['changed', snapshot.changed[name]] : Object.hasOwn(snapshot.artifacts?.files || {}, name) ? ['artifact', snapshot.artifacts.files[name]] : ['absent'];
    let changed = [...paths].filter(p => JSON.stringify(recorded(previous, p)) !== JSON.stringify(recorded(current, p)));
    if (previous.head !== current.head) changed = [...new Set([...changed, ...(await gitops.changedFiles(this.workspace, previous.head, current.head)).map(f => f.path)])];
    if (force) changed = [...new Set([...changed, ...(this.st.pendingWorkspaceChange?.paths || [])])];
    const changeId = crypto.randomUUID();
    const evidence = this.archiveEvidence(JSON.stringify({ at, before: previous, observed: current, paths: changed, ...(force ? { requiresFreshConfirmation: true, previousPending: this.st.pendingWorkspaceChange } : {}) }, null, 2), { sourceEvent: 'workspace_change', role: 'app', producer: 'app', kind: 'external_workspace_snapshot', logicalId: `${this.runId}:workspace-change:${changeId}` });
    if (!evidence) this.assertPersistence();
    this.pauseFor('workspace_changed');
    this.st.pendingWorkspaceChange = { changeId, at, paths: changed, evidence, observed: current };
    let choice;
    try {
      choice = await new Promise(resolve => {
        this.workspaceResolver = resolve;
        this.awaiting = { kind: 'workspace_change', runId: this.runId, changeId, paths: changed, evidence };
        this.saveState();
        this.emitEvent('workspace_change', { run_id: this.runId, change_id: changeId, at, paths: changed, evidence, message: '安全点检测到未归属本次动作的工作区变化；已暂停并保留原文件。' });
      });
    } finally { this.workspaceResolver = null; this.awaiting = null; }
    this.unpause();
    if (choice !== 'keep' || this.stopRequested) { this.st.pendingWorkspaceChange = null; return false; }
    // Check the exact saved snapshot again: approving an old dialog cannot accept new unseen bytes.
    const accepted = await captureTree(this.workspace, previous.artifactPaths || []);
    if (accepted.fingerprint !== current.fingerprint) { this.st.pendingWorkspaceChange = null; return this.checkWorkspaceStable(at); }
    const count = await gitops.checkpointDirty(this.workspace, { message: `orchestra: user-kept external baseline for ${this.runId}` });
    const checkpointHead = (await gitops.snapshot(this.workspace)).head;
    (this.st.externalBaselines ||= []).push({ changeId, paths: changed, evidence, originalHead: previous.head, observedHead: current.head, checkpointHead, checkpointedChanges: count || 0, producer: 'external_or_unknown', decision: 'person_kept' });
    this.st.checkpointHead = checkpointHead;
    this.st.pendingWorkspaceChange = null;
    this.st.leadNote += '\n\nThe person kept external workspace changes as a separate baseline. Prior verification may be stale. Inspect current content before reviewing; these changes are not Worker-produced artifacts.\n' + protocol.untrusted('external-baseline', JSON.stringify(this.st.externalBaselines.at(-1)));
    await this.rememberWorkspace();
    this.emitEvent('workspace_change_resolved', { run_id: this.runId, change_id: changeId, choice, paths: changed, checkpoint_head: checkpointHead, evidence });
    this.saveState();
    return true;
  }

  // Something the person wants the lead to know, written while the run goes on. It is handed over with the lead's next message:
  // right away when the lead is the one up next, and while the worker works the lead reads it at once in a short turn of its own
  // (see consult). Returns when it will be delivered.
  addNote(text) {
    const t = String(text || '').trim();
    if (!t) throw new Error('留言是空的');
    if (t.length > 4000) throw new Error('留言太长了（最多 4000 字）');
    if (this.stopRequested) throw new Error('这次运行正在停止，留言不会再送到');
    // while the lead waits for an answer, what the person writes IS the answer
    if (this.answerResolver) { this.answer(t); return { pending: 0, stage: this.stage, answered: true }; }
    const note = { text: t, at: new Date().toISOString(), logicalId: `${this.runId}:user_note:${crypto.randomUUID()}`, messageId: this.personMessage('note', t) };
    this.st.notes.push(note);
    const evidence = this.archiveEvidence(t, { sourceEvent: 'user_note', role: 'user', kind: 'user_note', logicalId: note.logicalId });
    if (evidence) this.st.notes[this.st.notes.length - 1].evidence = evidence;
    if (!evidence) { this.saveState(); this.assertPersistence(); }
    this.saveState();
    const consult = this.maybeConsult();
    this.emitEvent('user_note', { text: t, evidence, pending: this.st.notes.length, stage: this.stage, consult });
    return { pending: this.st.notes.length, stage: this.stage, consult };
  }

  // While the worker works, the lead's terminal is idle: the person's note goes to the lead now, not when the worker's turn ends
  // (which may be an hour). The lead answers "continue" (shown to the person) or "redirect" (the worker's turn is stopped, it
  // reports, and the lead decides again). One consult at a time; notes written during one start the next.
  maybeConsult() {
    const lead = this.sessions.lead;
    if (this.consulting || this.workerRound === null || this.stopRequested || !this.st.notes.length) return false;
    if (!lead || lead.state === 'exited' || lead.pending || lead.submitting) return false;
    this.consulting = this.consult().finally(() => { this.consulting = null; this.maybeConsult(); });
    return true;
  }

  async consult() {
    const rnd = this.workerRound;
    try {
      const minutes = Math.max(0, Math.round((Date.now() - this.workerStartedAt) / 60000));
      const prompt = protocol.leadConsult({ marker: '{{MARKER}}', round: rnd, task: (this.st.pendingTask && this.st.pendingTask.task) || '', minutes, trail: this.trail || [] });
      const res = await this.turn('lead', prompt, this.leadTimeoutMs, 0, { side: true });
      const c = protocol.parseConsult(res.text);
      const applied = c.decision === 'redirect' && this.workerRound === rnd && Boolean(this.workerAc);
      this.emitEvent('lead_consult', { round: rnd, decision: c.decision, summary: c.summary, readable: c.ok, applied, reply_evidence: res.evidence });
      if (applied) {
        this.redirect = { round: rnd, why: c.summary || "the person's message" };
        this.workerAc.abort();
      }
    } catch (e) {
      // the notes went back into the queue when they were not sent: the lead's next message carries them, as before
      if (this.stopRequested) return;
      this.emitEvent('notice', { level: 'warn', code: 'consult_failed', message: `the lead could not read the message right away (${e.message}); it gets it with its next message` });
    }
  }

  // ---- one agent turn ------------------------------------------------------------------------
  // timeoutMs: the turn's limit without activity; hardMs: its limit in all (default: the session's, a multiple of timeoutMs)
  // side: a consult (the lead's extra turn while the worker works); every other lead turn waits until one going on has ended
  async turn(role, text, timeoutMs, hardMs = 0, { side = false, beforeSubmit = null, workerControl = null } = {}) {
    if (role === 'lead' && !side) while (this.consulting) await this.consulting;
    // Snapshot the actual dispatch baseline only after manual ownership has been reconciled. A request
    // can arrive while an asynchronous snapshot is being prepared: wait and refresh it before submitting.
    for (;;) {
      await this.waitForAutomation();
      if (beforeSubmit) await beforeSubmit();
      if (!this.st.manualControl) break;
    }
    if (role === 'lead' && !side && this.st.leadNote) {
      text += this.st.leadNote; this.st.leadNote = ''; this.saveState();
    }
    this.assertPersistence();
    const n = ++this.st.turns[role];
    const marker = protocol.markerFor(this.runId, role, n);
    if (workerControl) workerControl.marker = marker;
    // the person's notes go with the lead's next message (they count as delivered once it was sent)
    const notes = role === 'lead' ? this.st.notes.splice(0) : [];
    for (const note of notes) {
      if (note.evidence) continue;
      const source = this.archiveEvidence(note.text, { sourceEvent: 'user_note', role: 'user', kind: 'user_note', logicalId: note.logicalId });
      if (!source) { this.st.notes.unshift(...notes); this.saveState(); this.assertPersistence(); }
      note.evidence = source;
    }
    let lessonContext = '';
    if (role === 'lead' && this.lessonInitError) this.reportLessonDegraded(this.lessonInitError);
    if (role === 'lead' && this.contextBuilder) {
      try { lessonContext = this.contextBuilder.build({ workspace: this.workspace, prompt: text }); }
      catch (e) { this.reportLessonDegraded(e); }
    }
    const scratch = this.sessions.lead?.launch?.scratch;
    const scratchContext = role === 'lead' && scratch ? `\n\nLEAD SCRATCH (D07): MCP ${scratch.server}.write_note / read_note saves your notes or analysis scripts under this run's lead-scratch/. Pass runId="${this.runId}" and a relative path. These are native MCP tools: if they are not in your initial tool list, use native tool discovery for this exact server before deciding they are unavailable. Report an actual discovery/call error rather than assuming a missing method. This data-only tool cannot execute, dispatch or write the delivery tree; its notes are producer=lead, never delivery artifacts.\n` : '';
    const body = protocol.withPersonNotes(`${text}${lessonContext}${scratchContext}`, notes).replace('{{MARKER}}', marker);
    // the notes were not delivered if the message could not be recorded: put them back before failing
    let requestEvidence;
    try {
      const logicalId = `${this.runId}:turn:${role}:${marker}:request`;
      requestEvidence = this.archiveEvidence(body, { sourceEvent: 'message_sent', role, marker, kind: 'submitted_message', logicalId, relatedRefs: notes.map((n) => n.evidence).filter(Boolean).map((ref) => ({ sourceId: ref.sourceId, ref: ref.ref })) });
      if (!requestEvidence) this.assertPersistence();
      this.emitEvent('message_sent', { role, n, marker, evidence: requestEvidence, text: body.length > 20000 ? body.slice(0, 20000) + '\n...[truncated in the log]' : body });
      this.assertPersistence();
    } catch (e) { this.st.notes.unshift(...notes); this.saveState(); throw e; }
    const s = this.sessions[role];
    if (role === 'lead') this.lastLeadPublicEvidence = null;
    let journal;
    try {
      journal = new PublicEventJournal(this.evidence, { sourceEvent: 'public_events', role, marker, logicalId: this.runId + ':turn:' + role + ':' + marker + ':public' }, {
        onMismatch: observation => { this.emitEvent('native_output_mismatch', { ...observation, role, marker }); this.reportLive(); },
      });
      this.publicJournals ||= {}; this.publicJournals[role] = journal;
    } catch (err) { this.recordStorageFailure(err, { sourceEvent: 'public_events', role, marker }); this.assertPersistence(); }
    const onUsage = () => { this.st.usageMeasured[role] = true; this.watchBudget(role); this.reportLive(); };
    if (s.on) s.on('usage', onUsage);
    // a dialog in the terminal holds the message back (AT39): the run is paused for the person and goes on by itself afterwards
    this.nativeWaits ||= new Set();
    const setWait = (source, on) => {
      const key = `${marker}:${source}`;
      if (on === this.nativeWaits.has(key)) return;
      if (on) {
        if (!this.nativeWaits.size && this.model.state !== 'PAUSED') {
          this.pauseFor('waiting_person');
          this.nativePauseOwned = this.model.state === 'PAUSED';
          this.emitEvent('notice', { level: 'warn', code: 'dialog_waiting', role, marker, message: `the ${role}'s terminal needs your answer; automatic input waits and the app does not answer for you` });
        }
        this.nativeWaits.add(key);
      } else {
        this.nativeWaits.delete(key);
        if (!this.nativeWaits.size && this.nativePauseOwned) {
          if (this.model.state === 'PAUSED' && this.model.m.pauseReason === 'waiting_person') this.unpause();
          this.nativePauseOwned = false;
          this.emitEvent('notice', { level: 'info', code: 'dialog_cleared', role, marker, message: `the ${role}'s terminal is free again; continuing the same session and turn` });
        }
      }
      if (this.attemptRef) this.attemptRef.expectedStateRevision = this.model.m.stateRevision;
      this.saveState();
    };
    const onDialog = (w) => setWait('send', Boolean(w.on));
    const onAttention = (on) => setWait('attention', Boolean(on));
    if (s.on) s.on('dialog_wait', onDialog);
    if (s.on) s.on('attention', onAttention);
    if (s.attention) onAttention(true);
    const dispatchRef = role === 'worker' && this.workerRound != null && this.attemptRef ? this.attemptRef : null;
    if (dispatchRef) {
      dispatchRef.expectedStateRevision = this.model.m.stateRevision;
      this.model.attempt(dispatchRef.attemptId).marker = marker;
      this.saveState();
    }
    const onReceipt = (r) => {
      if (!dispatchRef || r.marker !== marker) return;
      try {
        const receipt = this.model.receipt(dispatchRef, { sent: r.sent, detail: r.detail || 'native adapter acknowledged submission', nativeTurnId: r.nativeTurnId || null });
        if (receipt.accepted) {
          Object.assign(receipt.attempt, { nativeSessionId: r.nativeSessionId || null, pid: Number.isSafeInteger(r.pid) ? r.pid : null });
        }
        this.emitEvent('dispatch_receipt', { role, marker, ...this.model.refsFor(dispatchRef.attemptId), sent: r.sent, accepted: receipt.accepted, code: receipt.code || null, native_turn_id: r.nativeTurnId || null, native_session_id: r.nativeSessionId || null });
        this.saveState();
      } catch (err) { this.recordStorageFailure(err, { sourceEvent: 'dispatch_receipt', role, marker }); }
    };
    if (s.on) s.on('receipt', onReceipt);
    let res, stopped = false;
    const started = performance.now();
    const metric = this.st.metrics.turns[role];
    metric.calls++;
    // the worker's turn can be stopped alone (a redirect); stopping the run stops it too
    const ac = new AbortController();
    const relay = () => ac.abort();
    const parentSignal = workerControl?.signal || this.ac.signal;
    if (parentSignal.aborted) ac.abort();
    else parentSignal.addEventListener('abort', relay, { once: true });
    if (role === 'worker') this.workerAc = ac;
    try {
      res = await s.submit(body, { marker, timeoutMs, ...(hardMs ? { hardTimeoutMs: hardMs } : {}), signal: ac.signal,
        ...(role === 'worker' && this.model.assignment(this.st.pendingTask?.assignmentId)?.workspaceMode === 'read_only' ? { readOnly: true } : {}) });
      if (workerControl?.cancelRequested) {
        const rejected = res;
        res = null;
        stopped = true;
        rejectCancelledReply(this, workerControl, rejected);
      }
      if (dispatchRef && !this.model.attempt(dispatchRef.attemptId).launchReceipt) {
        onReceipt({ marker, sent: true, detail: 'native completion confirms submission', nativeTurnId: res.payload?.id || null, nativeSessionId: s.rpc?.threadId || s.launch?.sessionId || null });
      }
      const replyEvidence = this.archiveEvidence(typeof res?.text === 'string' ? res.text : '', { sourceEvent: 'agent_reply', role, marker, kind: 'public_reply', logicalId: `${this.runId}:turn:${role}:${marker}:reply` });
      if (!replyEvidence) this.assertPersistence();
      res = { ...res, evidence: replyEvidence, requestEvidence, marker };
      const native = nativeTurn(s, res);
      if (native) this.emitEvent('native_turn', { role, marker, ...native });
      this.assertPersistence();
    } catch (e) {
      if (dispatchRef && e.notSent && !this.model.attempt(dispatchRef.attemptId).launchReceipt) onReceipt({ marker, sent: false, detail: e.message });
      if (this.storageFailure || this.evidenceError) throw Object.assign(new Error(`运行证据保存失败，已停止当前调度：${this.evidenceError || e.message}`), { storage: true });
      // a message that was never typed (a dialog in the way, the terminal not ready, cancelled before sending) did not deliver them
      if (notes.length && (e.notSent || ['dialog', 'not_ready', 'not_typed'].includes(e.code) || /cancelled before the message was sent/.test(e.message))) {
        this.st.notes.unshift(...notes);
        notes.length = 0;
      }
      stopped = !this.budgetHit && Boolean(this.stopRequested || e.cancelled || (role === 'worker' && this.redirect));   // the person stopped it (a budget stop stays a failure)
      if (this.budgetHit) throw Object.assign(new Error(`token budget reached (${this.liveTokens()} of ${this.maxTokens})`), { budget: true });
      if (this.stopRequested) throw cancelledError();
      if (e.sandbox) throw Object.assign(wrap(role, e), { sandbox: true });
      if (e.boundary) throw Object.assign(wrap(role, e), { boundary: true });
      // the agent's account is out of quota / credits: no retry can succeed, so the run ends now and says so
      if (e.code === 'failure' && QUOTA.test(`${e.error || ''} ${e.message}`)) throw Object.assign(new Error(`${role}: ${e.message}`), { quota: true, role });
      if (e.code === 'failure' && AUTH.test(`${e.error || ''} ${e.message}`)) throw Object.assign(new Error(`${role}: ${e.message}`), { account: true, role });
      throw e;
    } finally {
      const spent = Math.round(performance.now() - started);
      metric.durationMs += spent;
      if (res) metric.completed++; else if (stopped) metric.cancelled++; else metric.failed++;
      if (!res) this.st.seconds[role] += spent / 1000;     // a turn that failed or timed out still took that time
      if (s.off) { s.off('usage', onUsage); s.off('dialog_wait', onDialog); s.off('attention', onAttention); s.off('receipt', onReceipt); }
      if (this.publicJournals?.[role] === journal) delete this.publicJournals[role];
      try {
        const evidence = journal.end();
        const publicSeq = this.seq + 1;
        this.emitEvent('public_events', { role, marker, count: journal.count, evidence });
        if (role === 'lead') this.lastLeadPublicEvidence = { seq: publicSeq, marker, count: journal.count, evidence };
      } catch (err) { journal.abort(); this.recordStorageFailure(err, { sourceEvent: 'public_events', role, marker }); }
      setWait('send', false);
      setWait('attention', false);
      parentSignal.removeEventListener('abort', relay);
      if (this.workerAc === ac) this.workerAc = null;
    }
    this.assertPersistence();
    if (notes.length) { this.st.personSpoke = (this.st.personSpoke || 0) + 1; this.emitEvent('user_note_delivered', { count: notes.length }); this.saveState(); }
    this.st.seconds[role] += res.seconds || 0;
    await this.account(role);
    this.verifyObserved(role, s, null, { readOnly: role === 'worker' && this.model.assignment(this.st.pendingTask?.assignmentId)?.workspaceMode === 'read_only' });
    return res;
  }

  // ---- token use and budget ------------------------------------------------------------------
  registerWorkerUsage(workerId, session) {
    const key = workerId === 'worker-1' ? 'worker' : workerId;
    if (!this.usageSeen[key]) { const u = session.usage || {}; this.usageSeen[key] = { last: u.fresh || 0, lastCost: u.cost || 0, lastDetail: asUsage(u.detail), initialSequence: u.sequence || 0 }; }
    this.accountingSessions.set(key, session);
    (this.st.workerUsage ||= {})[workerId] ||= { tokens: 0, cost: 0, measured: false, detail: emptyUsage(), source: null };
  }
  batchNativeWait(key, on, workerId) {
    if (on === this.batchWaits.has(key)) return;
    if (on) {
      if (!this.batchWaits.size && this.model.state !== 'PAUSED') { this.pauseFor('waiting_person'); this.batchPauseOwned = true; }
      this.batchWaits.add(key);
    } else {
      this.batchWaits.delete(key);
      if (!this.batchWaits.size && this.batchPauseOwned) { if (this.model.state === 'PAUSED' && this.model.m.pauseReason === 'waiting_person') this.unpause(); this.batchPauseOwned = false; }
    }
    this.emitEvent('terminal_attention', { role: 'worker', worker_id: workerId, on, automaticInputHeld: this.batchWaits.size > 0 }); this.saveState();
  }
  // Each agent reports its own cumulative usage (Claude: transcript, Codex: session log); this run's share is what it grew by
  // since the run (or the resumed run) began. Codex's figure can land a moment after the turn ends, so wait briefly for it.
  // The cost is the same usage at the API's public prices (pricing.js): watched, never limited.
  initUsage() {
    this.st.usageMeasured ||= { lead: this.st.tokens.lead > 0, worker: this.st.tokens.worker > 0 };
    for (const role of ['lead', 'worker']) {
      const u = this.sessions[role].usage || {};
      this.usageSeen[role] = { last: u.fresh || 0, lastCost: u.cost || 0, lastDetail: asUsage(u.detail), initialSequence: u.sequence || 0 };
    }
  }

  async account(role, { final = false, session = null, usageKey = role, workerId = null } = {}) {
    const s = session || this.sessions[role];
    if (role === 'worker' && s === this.sessions.worker && this.st.workerUsage?.['worker-1']) workerId ||= 'worker-1';
    const seen = this.usageSeen[usageKey];
    // (only an agent that has reported usage before is waited for: a stand-in or an old version never will)
    for (let i = 0; i < 6 && s.usage && s.usage.fresh > 0 && s.usage.fresh === seen.last; i++) await new Promise((r) => setTimeout(r, 100));
    if (this.nativeUsageMeasured(role, s, usageKey)) {
      this.st.usageMeasured[role] = true;
      (this.st.usageFields ||= {})[role] = s.usage.availableFields;
      (this.st.usageSources ||= {})[role] = { kind: s.usage.source || 'native-usage', cliVersion: s.usage.cliVersion || s.launch?.cli?.version || null, sequence: s.usage.sequence ?? null, capturedAt: new Date().toISOString() };
    }
    const now = (s.usage && s.usage.fresh) || 0;
    const delta = Math.max(0, now - seen.last);
    seen.last = now;
    this.st.tokens[role] += delta;
    const nowCost = (s.usage && s.usage.cost) || 0;
    const costDelta = Math.max(0, nowCost - (seen.lastCost || 0));
    seen.lastCost = nowCost;
    this.st.cost[role] += costDelta;
    const nowDetail = asUsage(s.usage && s.usage.detail);
    this.st.detail[role] = addUsage(this.st.detail[role], subUsage(nowDetail, seen.lastDetail));
    if (workerId && this.st.workerUsage?.[workerId]) {
      const seat = this.st.workerUsage[workerId]; seat.tokens += delta; seat.cost += costDelta;
      seat.measured ||= this.nativeUsageMeasured(role, s, usageKey); seat.detail = addUsage(seat.detail, subUsage(nowDetail, seen.lastDetail)); seat.source = s.usage?.source || null;
    }
    seen.lastDetail = nowDetail;
    if (s.usage && s.usage.unpriced) this.unpriced[role] = true;
    this.st.usageUnpriced = { ...this.unpriced };
    const total = this.st.tokens.lead + this.st.tokens.worker;
    const published = this.publishedUsage();
    if (!final || delta > 0) {
      this.emitEvent('usage', {
        role, ...(workerId ? { worker_id: workerId } : {}), turn_tokens: published.measured[role] ? delta : null, total_tokens: published.tokens[role], run_tokens: Object.values(published.tokens).every(Number.isFinite) ? total : null, quota: s.quota || null,
        turn_cost: published.cost[role] === null ? null : costDelta, total_cost: published.cost[role], run_cost: Object.values(published.cost).every(Number.isFinite) ? this.st.cost.lead + this.st.cost.worker : null,
        costs: published.cost, unpriced: this.unpriced[role], details: published.detail, usage_measured: published.measured, usage_sources: published.sources,
      });
    }
    this.softWarning(total);
  }

  // Each role's cost in this run including what the turn in progress has used so far (USD), and the two together.
  nativeUsageMeasured(role, session = null, usageKey = role) {
    const u = (session || this.sessions[role])?.usage, seen = this.usageSeen[usageKey];
    return u?.measured !== false && Number.isFinite(u?.fresh) && (!Number.isFinite(u.sequence) || u.sequence > (seen?.initialSequence || 0));
  }
  publishedUsage(live = false) {
    const measured = {}, tokens = {}, fields = {}, sources = {};
    for (const role of ['lead', 'worker']) {
      const u = this.sessions[role]?.usage || {}, seen = this.usageSeen[role];
      measured[role] = Boolean(this.st.usageMeasured?.[role] || (live && this.nativeUsageMeasured(role)));
      tokens[role] = this.st.tokens[role] + (live ? Math.max(0, (u.fresh || 0) - (seen?.last || 0)) : 0);
      fields[role] = live ? (u.availableFields || this.st.usageFields?.[role]) : this.st.usageFields?.[role];
      sources[role] = this.st.usageSources?.[role] || null;
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker') {
      tokens.worker += live ? Math.max(0, (s.usage?.fresh || 0) - (this.usageSeen[key]?.last || 0)) : 0;
    }
    const seats = Object.entries(this.st.workerUsage || {});
    if (seats.length) measured.worker &&= seats.every(([id, u]) => u.measured || (live && this.nativeUsageMeasured('worker', this.accountingSessions.get(id === 'worker-1' ? 'worker' : id), id === 'worker-1' ? 'worker' : id)));
    return reportUsage({ tokens, measured, cost: live ? this.liveCosts() : this.st.cost, detail: live ? this.liveDetails() : this.details(), fields, sources, unpriced: { ...this.unpriced } });
  }

  liveCosts() {
    const out = {};
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      const seen = this.usageSeen[role];
      out[role] = this.st.cost[role] + (seen ? Math.max(0, ((s && s.usage && s.usage.cost) || 0) - (seen.lastCost || 0)) : 0);
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker') out.worker += Math.max(0, (s.usage?.cost || 0) - (this.usageSeen[key]?.lastCost || 0));
    return out;
  }

  liveCost() { const c = this.liveCosts(); return c.lead + c.worker; }

  // Each role's tokens and cost in this run split into billed parts (usage.js), with or without the turn in progress.
  // `partial`: the run began under a version that did not record the split, so its earlier part is only in the totals.
  details() { return { lead: this.st.detail.lead, worker: this.st.detail.worker, partial: Boolean(this.st.detail.partial) }; }
  liveDetails() {
    const out = this.details();
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      const seen = this.usageSeen[role];
      if (seen && s && s.usage) out[role] = addUsage(out[role], subUsage(s.usage.detail, seen.lastDetail));
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker' && s.usage) out.worker = addUsage(out.worker, subUsage(s.usage.detail, this.usageSeen[key]?.lastDetail));
    return out;
  }

  // While a turn runs, the window's figures move with it (at most every 2 s). Not written to the log: the turn's `usage` event is.
  reportLive() {
    const now = Date.now();
    if (now - this.liveAt < 2000) return;
    this.liveAt = now;
    const usage = this.publishedUsage(true);
    this.emit('event', { v: 1, type: 'usage_live', ts: isoWithOffset(), live: true, run_tokens: Object.values(usage.tokens).every(Number.isFinite) ? this.liveTokens() : null, run_cost: Object.values(usage.cost).every(Number.isFinite) ? usage.cost.lead + usage.cost.worker : null, costs: usage.cost, details: usage.detail, usage_measured: usage.measured, unpriced: this.unpriced.lead || this.unpriced.worker });
  }

  // Tokens of the run including what the turn in progress has used so far.
  liveTokens() {
    let t = 0;
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      t += this.st.tokens[role] + Math.max(0, ((s.usage && s.usage.fresh) || 0) - ((this.usageSeen[role] && this.usageSeen[role].last) || 0));
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker') t += Math.max(0, (s.usage?.fresh || 0) - (this.usageSeen[key]?.last || 0));
    return t;
  }

  softWarning(total) {
    if (this.maxTokens > 0 && !this.softWarned && total >= this.maxTokens * 0.8 && total < this.maxTokens) {
      this.softWarned = true;
      this.emitEvent('notice', { level: 'warn', code: 'budget_soft', message: `${total} of ${this.maxTokens} tokens used (80%)` });
    }
  }

  // Called whenever an agent reports usage DURING its turn: the budget is enforced while the turn runs, not only after it.
  watchBudget(role) {
    if (!this.maxTokens || this.budgetHit) return;
    const live = this.liveTokens();
    this.softWarning(live);
    if (live >= this.maxTokens) {
      this.budgetHit = true;
      this.emitEvent('notice', { level: 'warn', code: 'budget_hard', message: `${live} of ${this.maxTokens} tokens used: the ${role}'s turn is interrupted` });
      for (const s of new Set([...Object.values(this.sessions), ...this.accountingSessions.values()])) if (s.pending) s.abortTurn();
      if (this.batchInFlight) this.ac.abort();
    }
  }

  budgetExceeded() { return this.maxTokens > 0 && this.st.tokens.lead + this.st.tokens.worker >= this.maxTokens; }
  budgetOutcome() { return { status: 'budget', text: `token budget reached (${this.st.tokens.lead + this.st.tokens.worker} of ${this.maxTokens})` }; }

  // ---- does what the agent runs match what this role must have? ------------------------------
  // Each expected setting is checked against what the agent REPORTS it runs. A setting it did not report is "unknown", never
  // assumed fine: if a setting that matters for the boundary is unknown, the role is "unverified".
  verifyObserved(role, session = null, workerId = null, { readOnly = false } = {}) {
    const s = session || this.sessions[role];
    const expect = { ...(this.roles[role].expect || {}), ...(readOnly ? { writes: 'none' } : {}) };
    const want = this.roles[role];
    const o = s.observed || {};
    const checks = [];
    // severity: what a MISMATCH means. critical: whether NOT KNOWING it leaves the boundary unverified.
    const add = (name, expected, observed, { critical = false, severity = () => 'warn', same = (a, b) => a === b } = {}) => {
      const known = observed !== undefined && observed !== null;
      const status = !known ? 'unknown' : same(expected, observed) ? 'match' : 'mismatch';
      checks.push({ name, expected, observed: known ? observed : null, status, critical, severity: status === 'mismatch' ? severity(observed) : null });
    };
    if (expect.sandbox) {
      add('sandbox', expect.sandbox, o.sandbox, {
        critical: true,
        // a lead that can write, or a worker with full access, has lost its boundary; a stricter sandbox only limits it
        severity: (got) => (role === 'lead' || got === 'danger-full-access' ? 'violation' : 'warn'),
      });
    }
    if (expect.sandbox === 'workspace-write' && typeof expect.network === 'boolean') {
      add('network', expect.network, o.network, { critical: true, severity: (got) => (got === true && expect.network === false ? 'violation' : 'warn') });
    }
    if (expect.approval) add('approval', expect.approval, o.approval);
    if (expect.permissionMode) add('permission_mode', expect.permissionMode, o.permissionMode, { critical: true });
    if (want.model) add('model', want.model, o.model, { same: modelMatches });
    if (want.effort) add('effort', want.effort, o.effort);

    const problems = checks.filter((c) => c.status === 'mismatch').map(describe);
    const unknown = checks.filter((c) => c.status === 'unknown' && c.critical).map((c) => c.name);
    let level = 'ok';
    if (checks.some((c) => c.severity === 'violation')) level = 'violation';
    else if (problems.length) level = 'warn';
    else if (unknown.length || !checks.length) level = 'unverified';
    if (level === 'unverified') problems.push(unknown.length ? `not reported by the agent: ${unknown.join(', ')}` : 'nothing could be checked');
    const result = { role, ...(workerId ? { worker_id: workerId } : {}), ...(readOnly ? { assignment_policy: 'read_only' } : {}), level, checks, observed: o, expected: expect, problems,
      observation_scope: s.engine === 'codex' ? 'thread_bootstrap' : 'native_turn_stop', ...(s.rpc?.lastPolicyReceipt ? { native_policy_receipt: s.rpc.lastPolicyReceipt } : {}) };
    this.lastCheck[workerId || role] = { level, problems };
    const key = `${workerId || role}:${level}:${problems.join('|')}`;
    if (!this.checked.has(key)) {
      this.checked.add(key);
      this.emitEvent('boundary_check', result);
    }
    if (level === 'violation') throw this.violation(role, 'settings_mismatch', checks.filter((c) => c.severity === 'violation').map(describe).join('; '));
    // The model is pinned (PRD AT08): the CLI running another one than chosen (a fallback, a switch near the usage limit) is not
    // accepted as a substitute. The run stops and says which model ran instead; it is not continued on a model nobody chose.
    const swapped = checks.find((c) => c.name === 'model' && c.status === 'mismatch');
    if (swapped) {
      this.emitEvent('notice', { level: 'error', code: 'model_mismatch', role, requested: swapped.expected, observed: swapped.observed, message: `${role}: ${describe(swapped)}; the app does not continue on a model you did not choose` });
      throw Object.assign(new Error(`${role} ${describe(swapped)}`), { boundary: true, modelMismatch: true, role });
    }
    return level;
  }

  // The CLI versions and delegation controls found before the terminals opened (engines.probe), for the run record.
  cliInfo() {
    const out = {};
    for (const role of ['lead', 'worker']) {
      const c = this.sessions[role] && this.sessions[role].launch && this.sessions[role].launch.cli;
      out[role] = c ? { label: c.label, version: c.version, tested: c.tested, delegation: c.delegation.controls, observation: c.observation, warnings: c.warnings } : null;
    }
    return out;
  }

  violation(role, kind, detail, paths = []) {
    this.violations.push({ role, kind, detail, paths });
    this.emitEvent('boundary_violation', { role, kind, detail, paths });
    return Object.assign(new Error(`${role} crossed its boundary: ${detail}`), { boundary: true });
  }

  // The guard's refusals are reported while THIS run is going; the listeners go when it ends (terminals can be reused).
  attachAudit() {
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      if (!s.on) continue;
      const onAudit = (a) => {
        try {
          if (a.decision !== 'deny') return;
          this.blocked.push({ role: a.role || role, tool: a.tool, detail: a.detail });
          const fields = { role: a.role || role, tool: a.tool, detail: a.detail, subject: a.subject };
          const metadata = { sourceEvent: 'guard_blocked', role: fields.role, kind: 'visible_guard_observation', logicalId: `${this.runId}:guard:${++this.evidenceSequence}` };
          const evidence = this.archiveEvidence(JSON.stringify(fields), metadata);
          if (evidence) {
            this.emitEvent('guard_blocked', { ...fields, evidence });
            if (this.logError) this.recordStorageFailure(new Error(this.logError), metadata);
          }
        } catch (e) { this.recordStorageFailure(e, { sourceEvent: 'guard_blocked', role: a.role || role }); }
      };
      s.on('audit', onAudit);
      this.detachers.push(() => s.off('audit', onAudit));
      const onPublic = (event) => {
        const journal = this.publicJournals?.[role]; if (!journal || this.storageFailure) return;
        try {
          const publicEventId = journal.append(event);
          if (role === 'lead' && this.leadTrail && this.leadTrail.length < 200 && event.kind === 'tool_call') {
            const name = event.name || (event.item?.type === 'commandExecution' ? 'exec_command' : event.item?.tool);
            const input = event.input ?? event.item?.arguments ?? { command: event.item?.command };
            const step = toolProgress(name, input)?.step;
            if (step && ['read', 'search', 'command'].includes(step.kind)) this.leadTrail.push({ ...step, itemId: event.itemId, publicEventId, sourceId: journal.sourceId });
          }
          if (!this.nativeEncodingObserved) {
            const observation = encodingObservation(event, { role, sourceId: journal.sourceId, publicEventId });
            if (observation) { this.nativeEncodingObserved = true; this.emitEvent('notice', observation); }
          }
        }
        catch (err) { this.recordStorageFailure(err, { sourceEvent: 'public_events', role }); }
      };
      s.on('public_event', onPublic);
      const onTurnPolicy = policy => { if (role === 'worker' && this.batchInFlight) return; try { this.recordNativePolicyReceipt(role, policy); } catch (error) { this.recordStorageFailure(error, { sourceEvent: 'native_turn_policy', role }); } };
      s.on('turn_policy', onTurnPolicy);
      const onProgress = (p) => {
        if (this.storageFailure) return;
        const journal = this.publicJournals?.[role];
        try { if (journal) journal.record({ kind: 'progress', ...p }); }
        catch (err) { this.recordStorageFailure(err, { sourceEvent: 'public_events', role }); return; }
        // the step itself (a command, a file) goes to the lead with the round's result, not into the public progress event
        if (p.step && role === 'worker' && this.trail) { this.trail.push(p.step); if (this.trail.length > TRAIL_MAX) this.trail.shift(); }
        // the lead's own reads and read-only commands in its decision turn: what "ev-lead-current" refers to
        if (p.step && ['read', 'search', 'command', 'tool'].includes(p.step.kind) && role === 'lead' && this.leadTrail && this.leadTrail.length < 200) this.leadTrail.push(p.step);
        this.emitEvent('agent_progress', { role, text: p.text, ...(p.plan ? { plan: p.plan } : {}), ...(journal ? { evidence_source_id: journal.sourceId, public_event_id: journal.lastEventId } : {}) });
      };
      const onAttention = (on) => this.emitEvent('terminal_attention', { role, on: Boolean(on) });
      const onLimit = (limit) => {
        this.emitEvent('notice', { level: 'warn', code: 'turn_hard_limit_near', role, ...limit, message: role + ' 的本回合接近硬保护上限；剩余约 ' + Math.ceil(limit.remainingMs / 1000) + ' 秒。无活动超时为 ' + Math.ceil(limit.idleMs / 1000) + ' 秒，硬上限为 ' + Math.ceil(limit.hardMs / 1000) + ' 秒。' });
        if (role === 'worker') this.exploreNote = (this.exploreNote || '') + '\nThe worker approached its visible hard safety limit; size the next task accordingly.';
      };
      s.on('limit_warning', onLimit);
      let lastPhase = s.activity?.phase;
      const onActivity = (a) => {
        if (a?.phase === 'compacting' && lastPhase !== 'compacting') this.st.metrics.compactions[role]++;
        lastPhase = a?.phase;
      };
      s.on('progress', onProgress);
      s.on('attention', onAttention);
      s.on('activity', onActivity);
      const onPolicy = (v) => this.emitEvent('boundary_violation', { role, kind: 'native_delegation', ...v });
      const onObservation = (v) => this.emitEvent('notice', { role, level: 'warn', ...v });
      s.on('policy_violation', onPolicy);
      s.on('policy_observation', onObservation);
      if (s.policyObservation) onObservation(s.policyObservation);
      if (s.policyViolation) onPolicy(s.policyViolation);
      this.detachers.push(() => { s.off('progress', onProgress); s.off('attention', onAttention); s.off('activity', onActivity); s.off('policy_violation', onPolicy); s.off('policy_observation', onObservation); s.off('limit_warning', onLimit); s.off('public_event', onPublic); s.off('turn_policy', onTurnPolicy); });
    }
  }

  detachAll() { for (const d of this.detachers.splice(0)) { try { d(); } catch { /* gone */ } } }

  // ---- the verify command --------------------------------------------------------------------
  // Its full output is kept as an attachment of the run; the prompts and the window get the end of it.
  // What the command ran on is part of the evidence: `treeClean` says whether the tracked files were exactly the last commit when
  // it started (otherwise what passed is not what is delivered), and files the command itself changed are named.
  // requested: checks the lead asked for (request_checks) instead of the run's own; they do not replace the run's last verification.
  // Every run that measured something becomes evidence ev-check-N, bound to the HEAD it ran on (evidence-gate.js).
  async verifyStep(phase, round, { checks = this.verifyChecks, requested = false } = {}) {
    await this.waitForAutomation();
    this.emitEvent('verify_started', { phase, round });
    this.assertPersistence();
    const configured = requested ? checks.length > 0 : Boolean(this.verify);
    const before = configured ? await gitops.uncommitted(this.workspace) : [];
    const snapshot = configured ? await captureTree(this.workspace, this.declaredArtifacts()) : null;
    const head = snapshot?.head || null;
    const detailed = checks.some((c) => c.id !== 'primary');
    let outputStream = null, outputRedactor = null, streamed = false, outputEvidence = null;
    if (configured) {
      try { outputStream = this.evidence.beginStream({ logicalId: this.runId + ':verify:' + (this.st.verifyCount + 1) + ':output', sourceEvent: 'verify_result', role: 'app', kind: 'verification_output' }); outputRedactor = new ContentRedactor(); }
      catch (err) { this.recordStorageFailure(err, { sourceEvent: 'verify_result' }); this.assertPersistence(); }
    }
    const writeOutput = text => {
      if (!outputStream || this.storageFailure) return;
      try { outputStream.write(outputRedactor.write(text)); streamed = true; }
      catch (err) { this.recordStorageFailure(err, { sourceEvent: 'verify_result' }); }
    };
    const v = await runChecks(this.workspace, checks, {
      signal: this.ac.signal, timeoutMs: this.verifyTimeoutMs,
      onOutput: writeOutput,
      onStart: (check) => { if (detailed) this.emitEvent('verify_check_started', { phase, round, ...check }); this.assertPersistence(); },
      onResult: (check) => { if (detailed) this.emitEvent('verify_check_result', { phase, round, ...check }); },
    });
    try {
      if (outputStream) {
        if (!streamed) writeOutput(v.full);
        outputStream.write(outputRedactor.end()); outputEvidence = outputStream.end();
      }
    } catch (err) { outputStream?.abort(); this.recordStorageFailure(err, { sourceEvent: 'verify_result' }); }
    this.assertPersistence();
    if (v.cancelled || this.stopRequested) throw cancelledError();
    let attachment = null;
    let touched = [];
    if (configured) {
      const k = ++this.st.verifyCount;
      attachment = `verify-${String(k).padStart(2, '0')}-${phase}.txt`;
      try { if (outputEvidence) fs.copyFileSync(path.join(this.runDir, outputEvidence.ref), path.join(this.runDir, attachment)); else fs.writeFileSync(path.join(this.runDir, attachment), publicContent(v.full), 'utf8'); } catch (e) {
        attachment = null;
        this.recordStorageFailure(e, { sourceEvent: 'verify_result' });
        this.emitEvent('notice', { level: 'warn', code: 'verify_output_failed', message: `complete verification output could not be saved: ${e.message}` });
      }
      const seen = new Set(before.map((f) => `${f.code}|${f.path}`));
      touched = (await gitops.uncommitted(this.workspace)).filter((f) => !seen.has(`${f.code}|${f.path}`)).map((f) => f.path);
    }
    let bundleEvidence = null;
    if (configured) {
      const bundle = { format: 'orchestra-evidence-bundle-v1', producer: 'app', runId: this.runId, round, phase, workspace: this.workspace, snapshot, output: outputEvidence,
        checks: (v.checks || []).map(c => ({ ...c, command: checks.find(d => d.id === c.id)?.command || null })), permission: 'user-selected checks executed by App', missing: outputEvidence ? [] : ['full output source unavailable'] };
      bundleEvidence = this.archiveEvidence(JSON.stringify(bundle), { sourceEvent: 'verify_result', role: 'app', kind: 'verification_bundle', logicalId: this.runId + ':verify:' + this.st.verifyCount + ':bundle' });
      if (!bundleEvidence) this.assertPersistence();
    }
    const treeClean = !before.some((f) => f.code !== '??');
    const evidenceId = configured && v.ok !== null
      ? this.facts.check({ phase, round, status: status(v.ok), head, snapshotFingerprint: snapshot.fingerprint, treeClean, attachment, outputEvidence, bundleEvidence, checks: (v.checks || []).map((c) => ({ name: c.name, status: c.status })) }) : null;
    const rec = { phase, round, status: status(v.ok), snapshotFingerprint: snapshot?.fingerprint || null, attachment, outputEvidence, bundleEvidence, timedOut: Boolean(v.timedOut), treeClean, touched: touched.slice(0, 50), checks: v.checks, durationMs: v.durationMs, head, evidenceId };
    this.st.verifyRuns.push(rec);
    if (!requested) this.st.lastVerify = rec;
    if (configured) await this.rememberWorkspace();
    this.emitEvent('verify_result', { phase, round, status: rec.status, output: v.output, attachment, output_evidence: outputEvidence, bundle_evidence: bundleEvidence, timed_out: rec.timedOut, tree_clean: treeClean, touched: rec.touched, checks: v.checks, duration_ms: v.durationMs, ...(evidenceId ? { evidence_id: evidenceId } : {}) });
    if (touched.length) {
      this.emitEvent('notice', { level: 'warn', code: 'verify_touched', files: touched.slice(0, 20), message: `the verify command changed ${touched.length} file(s) in the workspace: ${touched.slice(0, 8).join(', ')}` });
    }
    return { ...v, evidenceId, outputEvidence };
  }

  // request_checks: the app runs the named checks now ("verify": the person's suite; c1…: the project's checks it offered) and the
  // lead gets the measured output with its evidence id. No worker turn; it does not count against the round limit, but a run may
  // ask at most MAX_CHECK_REQUESTS times.
  async requestChecksStep(d) {
    if (!(await this.checkWorkspaceStable('before_checks'))) throw Object.assign(new Error('stopped at external workspace change'), { cancelled: true });
    const st = this.st;
    st.bonusRounds = (st.bonusRounds || 0) + 1;
    if (st.checkRequests >= MAX_CHECK_REQUESTS) {
      this.emitEvent('notice', { level: 'warn', code: 'checks_request_refused', message: `the lead asked for checks again after ${MAX_CHECK_REQUESTS} requests; not run` });
      st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.checksRefused(MAX_CHECK_REQUESTS) });
      st.round++;
      this.saveState();
      return;
    }
    st.checkRequests++;
    const defs = [];
    for (const id of d.checks) {
      if (id === 'verify') defs.push(...this.verifyChecks.filter(() => this.personVerify));
      else { const c = st.offeredChecks.find((x) => x.id === id); if (c) defs.push({ name: c.name, command: c.command }); }
    }
    this.moveTo('CHECKING', 'checks the lead requested');
    const v = await this.verifyStep('requested', st.round, { checks: normalizeChecks('', defs.map((c) => ({ name: c.name, command: c.command, ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}) }))), requested: true });
    const out = `Result: ${v.ok === true ? 'PASS' : v.ok === false ? 'FAIL' : 'n/a'}${v.evidenceId ? ` (evidence id ${v.evidenceId}, on the current files)` : ''}\n${protocol.untrusted('check-output', v.output)}`;
    st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.checksRan(out) });
    st.round++;
    await this.rememberWorkspace();
    this.saveState();
  }

  // Commit the worker's changes. The intent is saved first, so a run interrupted between the commit and the next state write
  // can prove on resume that the commit on top of its checkpoint is its own (see resumeProblem).
  async commit(rnd, title, parent) {
    this.st.pendingCommit = { round: rnd, parent };
    this.saveState();
    this.assertPersistence();
    const c = await gitops.commitRound(this.workspace, rnd, title, parent, { runId: this.runId });
    if (c.fullSha) this.st.commits.push(c.fullSha);
    this.st.pendingCommit = null;
    return c;
  }

  // whether the worker may use the network in this run (null: not known, e.g. a role set up without the setting)
  workerNetwork() { const w = this.roles && this.roles.worker; return w && w.network !== undefined ? Boolean(w.network) : null; }

  shownVerify() { return this.hideVerify && this.verify ? '(hidden acceptance suite; you only see its output)' : this.verify || '(none)'; }

  // What the lead is told about the mode and the worker's time (see protocol.modeRules / workerLimits).
  leadContext() {
    const idleMin = Math.max(1, Math.round(this.workerTimeoutMs / 60000));
    return {
      multiWorkerEnabled: this.gateway.phase === 'M2',
      mode: this.mode, modeOptions: { questions: this.questionLimit(), stagnation: this.maxStagnation || 3 },
      limits: { idleMin, hardMin: idleMin * 4 },
      scope: this.scope,
      environment: this.environment,
      checks: this.st.offeredChecks.length ? { offered: this.st.offeredChecks, adopted: this.st.chosenChecks } : null,
    };
  }

  // ---- checks the lead chose ---------------------------------------------------------------------
  // With no verify command of the person's, "done" would rest on the lead's word, and leads had the worker run the tests inside its
  // turn (where a slow suite meets the time limit, and the result is only reported). So the app offers the project's own test
  // commands (workspace-files.suggestChecks) and the lead picks those that fit the goal, by id: it cannot add a command of its own.
  // The app then runs them like a verify command, after every task and on "done".
  applyChecks() {
    const chosen = this.st.offeredChecks.filter((c) => this.st.chosenChecks.includes(c.id));
    this.verifyChecks = normalizeChecks('', chosen.map((c) => ({ name: c.name, command: c.command })));
    this.verify = describeChecks(this.verifyChecks);
  }

  chooseChecks(d) {
    const st = this.st;
    if (!d.checks || this.personVerify || !st.offeredChecks.length) return;
    const ids = st.offeredChecks.map((c) => c.id);
    const unknown = d.checks.filter((id) => !ids.includes(id));
    if (unknown.length) st.leadNote += '\n\n' + protocol.FEEDBACK.checksUnknown(unknown, st.offeredChecks);
    const next = ids.filter((id) => d.checks.includes(id));
    if (next.join() === st.chosenChecks.join()) return;
    // a check dropped again is said in the report, with how it last ended: dropping a failing check is not a way to "done"
    const lastOf = (c) => ((st.lastVerify && st.lastVerify.checks) || []).find((r) => r.name === c.name)?.status || null;
    const dropped = st.offeredChecks.filter((c) => st.chosenChecks.includes(c.id) && !next.includes(c.id)).map((c) => ({ id: c.id, name: c.name, command: c.command, round: st.round, last: lastOf(c) }));
    st.droppedChecks.push(...dropped);
    st.chosenChecks = next;
    this.applyChecks();
    this.emitEvent('checks_chosen', { round: st.round, checks: st.offeredChecks.filter((c) => next.includes(c.id)).map(({ id, name, command }) => ({ id, name, command })), dropped });
  }

  // The scope for the Claude worker's guard hook, which reads it on every file edit (hooks/guard.js). Written at the start of a
  // run (the terminals outlive runs, so a run without a scope removes the file), removed at its end.
  writeScopeFile() {
    const file = path.join(this.workspace, SCOPE_FILE);
    try {
      if (this.scope.length) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ runId: this.runId, folders: this.scope })); }
      else fs.rmSync(file, { force: true });
    } catch (e) { this.emitEvent('notice', { level: 'warn', code: 'scope_file_failed', message: `the folder scope could not be handed to the guard (${e.message}); changes outside it are still put back after each round` }); }
  }

  // What the worker changed outside the scope in this round (against `base`, the commit before its turn; the worker's own
  // commits included) is put back to how it was, before the app commits. Returns the paths put back.
  async enforceScope(rnd, base, { workspace = this.workspace } = {}) {
    if (!this.scope.length) return [];
    const ws = workspace;
    if (!gitops.isRepoDir(ws)) {
      const h = new (require('./folder-history').FolderHistory)(ws), previous = h.read(base), current = h.manifest();
      const outside = [...new Set([...Object.keys(previous.files), ...Object.keys(current.files)])].filter(name => previous.files[name] !== current.files[name] && !inScope(this.scope, name));
      if (outside.length) { h.restorePaths(base, outside); this.emitEvent('notice', { level: 'warn', code: 'scope_reverted', round: rnd, files: outside, failed: [], storageKind: 'filesystem_snapshot', message: '恢复了已存证的范围外文件；原字节已保留在文件快照中。' }); }
      return outside;
    }
    const changed = new Set();
    for (const f of (await gitops.gitStrict(ws, ['diff', '--name-only', '-z', base])).split('\0')) if (f) changed.add(f);
    for (const f of (await gitops.gitStrict(ws, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')) if (f) changed.add(f);
    const outside = [...changed].filter((f) => !inScope(this.scope, f)).sort();
    const failed = [];
    for (const f of outside) {
      const known = (await gitops.git(ws, ['cat-file', '-e', `${base}:${f}`])).code === 0;
      const r = known ? await gitops.git(ws, ['checkout', base, '--', f]) : await gitops.git(ws, ['rm', '--cached', '-q', '--ignore-unmatch', '--', f]);
      if (!known) { try { fs.rmSync(path.join(ws, f), { force: true }); } catch (e) { r.code = 1; r.err = e.message; } }
      if (r.code !== 0) failed.push(f);
    }
    if (outside.length) {
      this.emitEvent('notice', { level: 'warn', code: 'scope_reverted', round: rnd, files: outside, failed,
        message: `the worker changed ${outside.length} file(s) outside the chosen folders; put back${failed.length ? ` (${failed.length} could not be)` : ''}` });
    }
    return outside.filter((f) => !failed.includes(f));
  }

  // How many of the lead's questions may reach the person in this run (Infinity: no limit beyond the push-back).
  questionLimit() { return MODES[this.mode].questions; }

  ledgerShown() { return this.mode === 'explore' && (this.st.ledger.length || this.st.charter) ? ledgerText(this.st.charter, this.st.ledger) : ''; }

  // ---- setting a run up -----------------------------------------------------------------------
  async prepareNew() {
    const ws = this.workspace;
    this.model.start();
    this.saveState();
    this.assertPersistence();
    this.st.baseline ||= await captureBaseline(ws);
    this.st.workspaceStorage = await gitops.ensureWorkspace(ws);
    // Unique turn-message names need no destructive directory cleanup; retain file history across later runs/conversions.
    const runtime = this.runtimeFingerprint('new_run');
    const goalEvidence = this.archiveEvidence(String(this.goal || ''), { sourceEvent: 'run_started', role: 'user', kind: 'goal', logicalId: `${this.runId}:goal` });
    if (!goalEvidence) this.assertPersistence();
    const dirty = await gitops.checkpointDirty(ws);
    this.st.baseHead = this.st.checkpointHead = (await gitops.snapshot(ws)).head;
    this.st.baseline.checkpointHead = this.st.baseHead;
    const baselineEvidence = this.archiveEvidence(JSON.stringify(this.st.baseline, null, 2), { sourceEvent: 'workspace_baseline', role: 'app', producer: 'app', kind: 'original_workspace_baseline', logicalId: `${this.runId}:baseline` });
    if (!baselineEvidence) this.assertPersistence();
    this.st.baseline.evidence = baselineEvidence;
    if (!this.verify && this.autoChecks) this.st.offeredChecks = suggestChecks(ws, 8).map((c, i) => ({ id: `c${i + 1}`, ...c }));
    this.initUsage();
    this.emitEvent('run_started', {
      mode: 'terminal', workspace: ws, run_dir: this.runDir, goal: this.goal, goal_evidence: goalEvidence, runtime_fingerprint: runtime, base_head: this.st.baseHead, thread_id: this.threadId, continued: Boolean(this.earlier),
      verify: { configured: Boolean(this.verify), hidden: Boolean(this.hideVerify && this.verify), command: this.hideVerify ? null : (this.verify || null) },
      limits: { max_rounds: this.maxRounds, max_failures: this.maxFailures, max_tokens: this.maxTokens, max_stagnation: this.maxStagnation, lead_timeout: this.leadTimeoutMs / 1000, worker_timeout: this.workerTimeoutMs / 1000 },
      lead: this.roles.lead, worker: this.roles.worker, confirm: this.confirm, autonomy: this.autonomy, work_mode: this.mode, scope: this.scope, prior_cost: { ...this.priorCost }, prior_usage: this.priorUsage,
      offered_checks: this.st.offeredChecks, epoch: this.model.epoch, cli: this.cliInfo(), environment: this.environment, ...(this.jobContext ? { job: this.jobContext } : {}),
      ...(this.selfDevelopment ? { selfDevelopment: this.selfDevelopment } : {}),
    });
    if (this.environment && this.environment.pipes === 'eperm') {
      this.emitEvent('notice', { level: 'warn', code: 'environment_limited', limit: 'sandbox_pipes', detail: this.environment.detail, message: 'the worker\'s sandbox cannot start programs with pipes (spawn EPERM, measured before the run); both agents were told, and such failures are reported instead of retried' });
    }
    if (this.roles.lead.engine === this.roles.worker.engine) {
      this.emitEvent('notice', { level: 'info', code: 'same_engine', message: 'lead and worker use the same engine: reviews are less independent than with two different engines' });
    }
    // Native role controls have observable limits; disclose them without claiming an absolute ban on unknown wrappers.
    for (const role of ['lead', 'worker']) {
      for (const w of (this.roles[role].expect && this.roles[role].expect.warnings) || []) this.emitEvent('notice', { level: 'warn', code: 'boundary_degraded', role, message: w });
    }
    if (dirty) this.emitEvent('notice', { level: 'info', code: 'dirty_start', message: `${dirty} uncommitted change(s) were committed as a checkpoint before the run` });
    this.saveState();
    const ver = await this.verifyStep('initial', 0);
    this.st.prompt = protocol.leadFirst({
      marker: '{{MARKER}}', goal: this.goal, verifyShown: this.shownVerify(), earlier: this.earlier, network: this.workerNetwork(), ...this.leadContext(),
      feedback: protocol.FEEDBACK.initial({ verifyConfigured: Boolean(this.verify), ok: ver.ok, vout: ver.output }) + (ver.evidenceId ? `\nEvidence id of this verification: ${ver.evidenceId}.` : ''),
    });
    this.writeScopeFile();
    await this.rememberWorkspace();
    this.saveState();
  }

  // Continue an interrupted run in NEW terminals. The workspace must be where the run left it (only the app's own commits on
  // top of the last checkpoint); half-done work of an interrupted worker turn is committed as such, and the new lead gets a
  // hand-over of what happened, measured by the app.
  async prepareResume() {
    const ws = this.workspace;
    const st = this.st;
    // the log of the run so far: what the report needs from before the interruption
    this.restoreFromLog();
    this.seq = Math.max(this.seq, this.lastSeq || 0);
    if (String(st.checkpointHead).startsWith('folder:') && gitops.isRepoDir(ws)) throw Object.assign(new Error('普通目录已变成Git仓库，需先核对，不能自动恢复'), { resumeRefused: true });
    this.st.workspaceStorage = await gitops.ensureWorkspace(ws);
    // Preserve .orchestra/file-history and existing message evidence; new markers have unique filenames.
    const problem = await resumeProblem(ws, st);
    if (problem) throw Object.assign(new Error(problem), { resumeRefused: true });
    // a new epoch: what was in flight is UNKNOWN (never "not run"), and a result of the old epoch arriving now is refused
    const unknown = this.model.resume();
    orchestrationPause.recover(this);
    st.pendingStrategy = null;
    const runtime = this.runtimeFingerprint('resume');
    if (st.manualControl) {
      this.emitEvent('notice', { level: 'warn', code: 'manual_session_reset', message: '上次窗口在人工接管时中断；新终端先对账，不继承旧输入所有权或自动重放手工命令。' });
      st.manualControl = null;
    }
    // An interrupted human choice never becomes Worker partial work. Re-archive the CURRENT bytes and require a fresh scoped
    // choice before any checkpoint, verification or model turn. Even unchanged bytes cannot reuse a response from the old window.
    const interruptedExternal = st.pendingWorkspaceChange;
    if (interruptedExternal && !(await this.checkWorkspaceStable('resume_pending_external', { force: true }))) {
      throw Object.assign(new Error('stopped while confirming recovered external workspace changes'), { cancelled: true });
    }
    // a commit of its own made just before the interruption (accepted by resumeProblem) is recorded now
    const head0 = (await gitops.snapshot(ws)).head;
    if (head0 !== st.checkpointHead && st.pendingCommit) { st.commits = [...(st.commits || []), head0]; st.pendingCommit = null; }
    st.commits = st.commits || [];
    let partial = null;
    if (!(await gitops.isClean(ws))) partial = await this.commit(st.round, 'interrupted: partial work', head0);
    st.checkpointHead = (await gitops.snapshot(ws)).head;
    st.resumed = (st.resumed || 0) + 1;
    this.initUsage();
    this.emitEvent('run_resumed', {
      round: st.round, phase: st.phase, head: st.checkpointHead, partial_commit: partial && partial.sha ? partial.sha : null, resumed: st.resumed, run_dir: this.runDir, runtime_fingerprint: runtime,
      // which conversation and folder the window is now working in (it may have shown another project before)
      workspace: ws, thread_id: this.threadId, goal: this.goal, max_rounds: this.roundLimit(), prior_cost: { ...this.priorCost }, prior_usage: this.priorUsage,
      epoch: this.model.epoch, unknown_attempts: unknown,
      round_accounting: st.roundAccounting || 'legacy_turns',
      ...(st.orchestrationPause ? { orchestration_pause: { ...st.orchestrationPause } } : {}),
    });
    this.resumePrepared = true;
    for (const role of this.sessionResets) this.emitEvent('notice', { level: 'warn', code: 'native_session_reset', role, message: role + ' 的原生会话已不存在，已明确创建新会话；保留历史并提供交接摘要，不会重发旧任务。' });
    if (unknown.length) this.emitEvent('notice', { level: 'warn', code: 'dispatch_unknown', attempts: unknown, message: '中断时的派发结果仍为 UNKNOWN；现已核对当前文件与检查，交给 Lead 评估，不会自动重发原任务。' });
    if (this.recoveredState) this.emitEvent('notice', { level: 'warn', code: 'state_recovered', message: 'the latest checkpoint was unreadable; resumed from the previous valid backup after verifying repository history' });
    const ver = await this.verifyStep('resume', st.round);
    let interrupted;
    const missingReply = (st.evidenceGaps || []).find((gap) => gap.status === 'missing_public_reply');
    if (interruptedExternal) {
      interrupted = `The interruption happened while external workspace changes awaited the person's choice at ${interruptedExternal.at}. No action was dispatched from that paused choice. The person has now kept the current bytes as a separate external baseline; they are not Worker-produced partial work. Inspect them before deciding a fresh next step.` +
        (st.pendingTask ? `\nThe previously proposed task was:\n${st.pendingTask.task}` : '');
    } else if (missingReply) {
      interrupted = `A ${missingReply.role || 'agent'} turn with marker ${missingReply.marker || '(unknown marker)'} returned, but its public reply could not be archived (${missingReply.logicalId}). Do not replay that same turn. Inspect the current workspace and the recorded evidence gap, then decide a fresh next step.`;
      st.phase = 'lead';
      st.pendingTask = null;
      st.pendingQuestion = null;
    } else if (st.phase === 'worker' && st.pendingTask) {
      interrupted = `The interruption happened while the worker was doing this task:\n${st.pendingTask.task}\n\n` +
        (partial && partial.sha ? `The files it had changed by then were committed as ${partial.sha}:\n${protocol.untrusted('diff', partial.diff)}` : 'It had not changed any file by then.');
    } else if (st.phase === 'ask' && st.pendingQuestion) {
      interrupted = `The interruption happened while your question to the person was waiting for an answer; it was not answered:\n${st.pendingQuestion.question}\n` +
        'Ask it again only if you still cannot decide it yourself.';
    } else interrupted = 'The interruption happened while you (the lead) were deciding the next step. Nothing was lost.';
    const current = (this.recoveredState ? 'The latest checkpoint was unreadable. This handover uses the previous valid backup, so recent actions may be missing. Inspect the workspace and available evidence before deciding; do not blindly repeat a non-idempotent action.\n\n' : '') + `Verification now: ${ver.ok === true ? 'PASS' : ver.ok === false ? 'FAIL' : 'n/a'}\n${protocol.untrusted('verify-output', ver.output)}`;
    st.prompt = protocol.leadResume({ marker: '{{MARKER}}', goal: this.goal, verifyShown: this.shownVerify(), history: st.history, interrupted, current, earlier: this.earlier, network: this.workerNetwork(), ...this.leadContext(), ledger: this.ledgerShown() });
    this.writeScopeFile();
    st.phase = 'lead';
    st.pendingTask = null;
    st.pendingQuestion = null;
    await this.rememberWorkspace();
    this.saveState();
  }

  restoreFromLog() {
    let lines = [];
    try { lines = fs.readFileSync(path.join(this.runDir, 'log.jsonl'), 'utf8').split('\n'); } catch { return; }
    for (const line of lines) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== 'object' || Array.isArray(e) || typeof e.type !== 'string') continue;
      this.st.progress = reduceProgress(this.st.progress, e);
      this.lastSeq = Math.max(this.lastSeq || 0, Number.isSafeInteger(e.seq) && e.seq > 0 ? e.seq : 0);
      if (e.type === 'guard_blocked') this.blocked.push({ role: e.role, tool: e.tool, detail: e.detail });
      else if (e.type === 'notice') this.notices.push({ code: e.code, level: e.level, message: e.message });
      else if (e.type === 'boundary_check') this.lastCheck[e.role] = { level: e.level, problems: e.problems || [] };
    }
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
      else if (e.quota) outcome = { status: 'quota', text: e.message };
      else if (e.account) outcome = { status: 'account_error', text: e.message };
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
        st.roundsStarted++;
        this.moveTo('LEAD_DECIDING', `round ${st.round}`);
        this.emitEvent('round_started', {
          round: st.round, max_rounds: this.roundLimit(),
          ...(roundBudget.batchMode(this) ? { worker_round: roundBudget.workerRounds(this) } : {}),
        });
        const d = await this.leadStep();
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
        const assignments = multiple ? await prepareAssignments(this, d.assignments, d.reason) : [{ workerId: 'worker-1', objective: d.task, title: d.title, decisionId: d.decisionId,
          requirementIds: spec.requirementIds || [], expectedArtifacts: spec.expectedArtifacts || [], inputEvidenceIds: spec.inputEvidenceIds || [], workspaceMode: spec.workspaceMode || 'primary_write' }];
        const batch = this.model.sealBatch({ roundIndex: st.round, baseSnapshot: st.checkpointHead, assignments: assignments.map(a => ({ ...a, decisionId: d.decisionId })), reason: d.reason, parallelBenefit: d.parallelBenefit, integrationPlan: d.integrationPlan });
        this.gateway.record(d.decisionId, { kind: 'delegate_batch', round: st.round, batchId: batch.batchId, assignmentId: batch.assignmentIds[0] });
        st.phase = 'worker';
        st.pendingTask = { task: d.task, title: d.title, batchId: batch.batchId, assignmentId: batch.assignmentIds[0], multiple: Boolean(multiple) };
        this.moveTo('DISPATCHING', batch.batchId);
        this.saveState();
      }
      if (st.phase === 'worker') {
        if (this.stopRequested) return stopped();
        if (this.confirm) {
          let answer;
          this.pauseFor('waiting_approval');
          try {
            answer = await new Promise((resolve) => {
              this.confirmResolver = resolve;
              this.awaiting = { kind: 'task', round: st.round, task: st.pendingTask.task };
              this.emitEvent('awaiting_confirmation', { round: st.round, task: st.pendingTask.task });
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
            st.phase = 'lead';
            st.pendingTask = null;
            st.round++;
            this.saveState();
            continue;
          }
          if (!answer.approve) return stopped();
        }
        if (this.stopRequested) return stopped();
        if (!(await this.checkWorkspaceStable('before_worker'))) return stopped();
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

  // The lead asked the person something. The first question of a run goes back to the lead once (with autonomy on); one that reaches
  // the person pauses the run until they answer (no timeout, like a task waiting for approval), and the run goes on with the answer:
  // same run, same terminals, its cost keeps adding up. Neither costs a round of the limit. Returns an outcome when the run ends here.
  async askStep(d) {
    const st = this.st;
    st.bonusRounds = (st.bonusRounds || 0) + 1;
    // the mode's question budget is spent: decided by the lead, whatever the question
    if (st.questions >= this.questionLimit()) {
      this.emitEvent('notice', { level: 'info', code: 'ask_over_budget', question: d.question, message: `the lead asked a question after its ${this.questionLimit()} allowed ones; sent back to decide itself` });
      st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.questionsUsed(d.question, this.questionLimit()) });
      st.round++;
      this.saveState();
      return null;
    }
    if (this.autonomy && MODES[this.mode].pushBack && !st.askNudged) {
      st.askNudged = true;
      this.emitEvent('notice', { level: 'info', code: 'ask_pushed_back', question: d.question, message: 'the lead asked a question; sent back once so it decides by itself unless only the person can answer' });
      st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.askPushedBack(d.question) });
      st.round++;
      this.saveState();
      return null;
    }
    st.phase = 'ask';
    st.questions++;
    st.pendingQuestion = { question: d.question, options: d.options || [] };
    this.pauseFor('waiting_person');
    this.saveState();
    let answer;
    try {
      answer = await new Promise((resolve) => {
        this.answerResolver = resolve;
        this.awaiting = { kind: 'question', round: st.round, question: d.question, options: d.options || [] };
        this.emitEvent('awaiting_answer', { round: st.round, question: d.question, options: d.options || [] });
      });
    } finally { this.answerResolver = null; this.awaiting = null; }
    this.unpause();
    if (answer === null || !answer || this.stopRequested) return stopped();
    st.personSpoke = (st.personSpoke || 0) + 1;                       // only what the person said lets the lead drop a requirement
    this.emitEvent('person_answered', { round: st.round, answer, evidence: this.answerEvidence, message_id: this.answerMessageId || null });
    this.answerEvidence = null;
    st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.personAnswered(d.question, answer, this.answerMessageId || '') });
    this.answerMessageId = null;
    st.phase = 'lead';
    st.pendingQuestion = null;
    st.round++;
    this.saveState();
    return null;
  }

  // The lead's turn, re-asked (up to MAX_REASKS times) when its answer cannot be used. The workspace must not change.
  async leadStep() {
    const ws = this.workspace;
    if (this.st.leadNote) { this.st.prompt += this.st.leadNote; this.st.leadNote = ''; this.saveState(); }
    let parseRepairs = 0, readRepairs = this.st.pendingLeadReadRepairs || 0;
    delete this.st.pendingLeadReadRepairs;
    this.leadReadOutcome = null;
    for (;;) {
      this.emitEvent('leader_started', { round: this.st.round });
      let before;
      let reply;
      this.leadTrail = [];
      try { reply = await this.turn('lead', this.st.prompt + this.controlText(), this.leadTimeoutMs, 0, { beforeSubmit: async () => { before = await gitops.snapshot(ws); } }); } catch (e) { this.leadTrail = null; throw e.boundary || e.budget || e.cancelled || e.quota || e.sandbox || e.storage ? e : wrap('lead', e); }
      const leadTrail = this.leadTrail;
      this.leadTrail = null;
      const after = await gitops.snapshot(ws);
      const changed = gitops.changedBetween(before, after);
      if (changed.length || before.head !== after.head) {
        throw this.violation('lead', 'lead_modified_workspace', 'the lead is read-only but the workspace changed during its turn', changed);
      }
      // only this reply of this run's lead session reaches the gateway (AT13): it checks the block against the run (§9.3)
      const r = this.gateway.read(reply.text, this.gatewayContext());
      if (r.ok && r.duplicate) {
        this.emitEvent('notice', { level: 'warn', code: 'decision_duplicate', decision_id: r.decision.decisionId, message: `decision ${r.decision.decisionId} was already applied; nothing was done again` });
        this.st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.duplicate(r.decision.decisionId, r.receipt) });
        this.saveState();
        if (parseRepairs >= MAX_REASKS) break;
        parseRepairs++;
        continue;
      }
      if (r.ok) {
        const readVerification = verifyLeadReads(this, r.decision);
        const recorded = recordVerification(this, readVerification);
        if (!readVerification.ok) {
          if (beginReadRepair(this, readVerification)) {
            readRepairs++;
            this.st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: leadReadRepairMessage(readVerification) });
            this.saveState();
            continue;
          }
          this.gateway.countTurn({ ok: false, repairs: parseRepairs + readRepairs, legacy: Boolean(r.decision.legacy) });
          const gaps = readVerification.missing.map(m => ({ requirementId: m.requirementId || null, problem: 'Lead native read unverified: ' + (m.artifact || m.reason) }));
          this.st.gate = { pass: false, settle: 'UNVERIFIED', gaps };
          this.leadReadOutcome = { status: 'unverified', text: 'Lead complete-content read verification failed after the single allowed same-session repair' };
          this.saveState(); return null;
        }
        this.gateway.countTurn({ ok: true, repairs: parseRepairs + readRepairs, legacy: Boolean(r.decision.legacy) });
        const observed = verifiedSteps(leadTrail, readVerification.successfulCalls);
        const leadSnapshot = observed.length ? await captureTree(ws, this.declaredArtifacts()) : null;
        const leadEvidence = observed.length ? this.facts.lead({ turn: this.st.turns.lead, round: this.st.round, head: after.head, snapshotFingerprint: leadSnapshot.fingerprint, steps: observed.slice(0, 200), verifiedNativeReads: true, readVerification: recorded?.evidence || null }) : null;
        return { ...r.decision, replyEvidence: reply.evidence, leadEvidence, leadReadVerification: recorded,
          turnStatistics: { repairs: parseRepairs + readRepairs, legacy: Boolean(r.decision.legacy) } };
      }
      this.emitEvent('notice', { level: 'warn', code: 'invalid_decision', error_code: r.error.code, message: r.error.message });
      this.st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.refused(r.error.code, r.error.message) });
      this.saveState();
      if (parseRepairs >= MAX_REASKS) break;
      parseRepairs++;
    }
    this.gateway.countTurn({ ok: false, repairs: parseRepairs + readRepairs });
    this.saveState();
    return null;
  }

  // "done" is accepted only with evidence: the verify command passes now, the lead approved the diff, and every item of its
  // checklist is met. Returns null when accepted, otherwise what to tell the lead.
  async checkDone(d) {
    if (!(await this.checkWorkspaceStable('before_final_check'))) throw Object.assign(new Error('stopped at external workspace change'), { cancelled: true });
    const ver = await this.verifyStep('on_done', this.st.round);
    if (ver.ok === false) {
      this.emitEvent('notice', { level: 'warn', code: 'done_verify_failed', message: 'lead said done but verify fails -> continuing' });
      return protocol.FEEDBACK.doneVerifyFailed(ver.output);
    }
    // on_done commands may themselves change declared output. Compare the same
    // archived native reads with the bytes measured AFTER that command as well.
    if (d.leadReadVerification?.declaredFinalArtifacts?.length) {
      const finalRead = verifyLeadReads(this, d, { phase: 'final_measurement' });
      recordVerification(this, { ...finalRead, phase: 'final_measurement' });
      if (!finalRead.ok) {
        const counted = d.turnStatistics || { repairs: 0, legacy: false }, stats = this.gateway.stats;
        if (beginReadRepair(this, finalRead)) {
          this.st.pendingLeadReadRepairs = counted.repairs + 1;
          stats.turns--; stats[counted.repairs ? 'repaired' : 'firstTry']--;
          stats.repairAttempts -= counted.repairs;
          if (counted.legacy) stats.legacy--;
          this.saveState(); return leadReadRepairMessage(finalRead);
        }
        stats[counted.repairs ? 'repaired' : 'firstTry']--; stats.failed++;
        this.st.gate = { pass: false, settle: 'UNVERIFIED', gaps: finalRead.missing };
        this.gateOutcome = { status: 'unverified', text: 'Final measured artifact bytes were not successfully read after the single allowed repair' };
        this.saveState(); return null;
      }
    }
    if (d.protocolVersion === 2) return this.evidenceGate();
    if (!d.approved) {
      this.emitEvent('notice', { level: 'warn', code: 'done_unapproved', message: 'lead said done without approving the diff -> continuing' });
      return protocol.FEEDBACK.doneUnapproved();
    }
    if (!d.checklist || !d.checklist.length) {
      if (!this.st.doneNudged) {
        this.st.doneNudged = true;
        this.emitEvent('notice', { level: 'warn', code: 'done_no_checklist', message: 'lead said done without a checklist -> asked for one' });
        return protocol.FEEDBACK.doneNoChecklist();
      }
      // PRD §13.3: saying "done" again is not evidence. The run ends unverified (never green) and the report says why.
      this.emitEvent('notice', { level: 'warn', code: 'done_without_checklist', message: 'the lead declared done twice without a checklist; the run ends unverified' });
      this.gateOutcome = { status: 'unverified', text: 'the lead declared done twice without a checklist' };
      return null;
    }
    // Legacy checklists also need the exact person message; a generic personSpoke count never authorizes a waiver.
    const waived = (d.checklist || []).filter((c) => c.waived);
    const unprovenWaivers = waived.filter(c => !c.waiverMessageId || !this.st.messages.some(m => m.id === c.waiverMessageId && m.kind !== 'goal'));
    if (unprovenWaivers.length) {
      this.emitEvent('notice', { level: 'warn', code: 'done_waived_unheard', items: waived.map((u) => u.item), message: 'lead waived requirement(s) although the person said nothing in this run -> continuing' });
      return !this.st.personSpoke ? protocol.FEEDBACK.doneWaivedUnheard(waived.map((u) => u.item)) : 'A message or personSpoke count is not a waiver. Each waived checklist item needs waiverMessageId referencing the exact person message that withdrew it; otherwise complete it or ask the person.';
    }
    const unmet = (d.checklist || []).filter((c) => !c.met && !c.waived);
    if (unmet.length) {
      this.emitEvent('notice', { level: 'warn', code: 'done_unmet', items: unmet.map((u) => u.item), message: `lead said done but its checklist has ${unmet.length} unmet item(s) -> continuing` });
      return protocol.FEEDBACK.doneUnmet(unmet.map((u) => u.item), Boolean(this.st.personSpoke));
    }
    if (waived.length) this.emitEvent('notice', { level: 'info', code: 'done_waived', items: waived.map((u) => u.item), message: `${waived.length} requirement(s) dropped after what the person said` });
    this.st.finalChecklist = d.checklist || null;
    return this.legacyEvidenceGate(d);
  }

  async legacyEvidenceGate(d) {
    const st = this.st, snapshot = await captureTree(this.workspace, this.declaredArtifacts());
    const observed = Object.values(this.facts.state.items).filter(ev => ev.producer !== 'worker');
    const tree = { head: snapshot.head, fingerprint: snapshot.fingerprint, blob: p => contentHash(this.workspace, p) };
    const evidenceRefs = observed.filter(ev => bound(ev, tree)).map(ev => ev.id);
    const allWaived = d.checklist.length > 0 && d.checklist.every(c => c.waived && !c.met);
    const gaps = evidenceRefs.length || allWaived ? [] : [{ requirementId: null, problem: 'legacy done cites no current fact measured by the App; approval or prose alone is not verification' }];
    st.gate = { legacy: true, pass: !gaps.length, settle: gaps.length ? 'UNVERIFIED' : 'SUCCEEDED', gaps, head: snapshot.head, snapshotFingerprint: snapshot.fingerprint, evidenceRefs };
    this.emitEvent('evidence_gate', { round: st.round, ...st.gate });
    if (!gaps.length) return null;
    if (!st.gateRefused) { st.gateRefused = 1; return protocol.FEEDBACK.gateRefused(gaps); }
    this.gateOutcome = { status: 'unverified', text: gaps[0].problem }; return null;
  }

  // The evidence gate (§13.3) for a protocol-2 "finish: succeeded": every active required requirement met with app evidence that still
  // matches the delivered files, or waived by the person; the person's checks passed on this tree. The first refusal goes back to the
  // lead with the gaps; a second ends the run UNVERIFIED (all claimed, not all shown) or PARTIAL (something required not met).
  async evidenceGate() {
    const st = this.st;
    const snapshot = await captureTree(this.workspace, this.declaredArtifacts());
    const head = snapshot.head;
    const required = this.ledger.required();
    const cited = new Set();
    for (const r of required) for (const id of ((st.reviewResults[r.requirementId] || {}).evidenceRefs || [])) { const ev = this.facts.get(id); if (ev && ['diff', 'artifact'].includes(ev.kind)) for (const p of Object.keys(ev.files || {})) cited.add(p); }
    const blobs = Object.fromEntries([...cited].map(p => [p, contentHash(this.workspace, p)]));
    const tree = { head, fingerprint: snapshot.fingerprint, blob: (p) => (p in blobs ? blobs[p] : null) };
    const personChecks = this.personVerify ? { last: st.lastVerify ? { status: st.lastVerify.status, head: st.lastVerify.head, snapshotFingerprint: st.lastVerify.snapshotFingerprint } : null } : null;
    const g = gate({ ledger: this.ledger, results: st.reviewResults, index: this.facts, tree, personChecks });
    const workerGaps = unresolvedRequiredWorkers(this);
    if (workerGaps.length) {
      g.pass = false;
      g.settle = 'PARTIAL';
      g.gaps.push(...workerGaps);
    }
    const unresolved = require('./workspace-coordinator').unresolvedLanes(this, tree);
    if (unresolved.length) { g.pass = false; g.settle = 'PARTIAL'; g.gaps.push({ requirementId: null, problem: 'write-lane results remain unintegrated or unreconciled: ' + JSON.stringify(unresolved) }); }
    st.gate = {
      ...g, head, snapshotFingerprint: snapshot.fingerprint, at: new Date().toISOString(), refusals: st.gateRefused,
      boundEvidenceIds: Object.values(this.facts.state.items).filter(fact => bound(fact, tree)).map(fact => fact.id),
    };
    this.emitEvent('evidence_gate', { round: st.round, pass: g.pass, settle: g.settle, gaps: g.gaps, head });
    if (g.pass) { st.finalChecklist = this.reviewChecklist(); return null; }
    if (!st.gateRefused) {
      st.gateRefused = 1;
      return protocol.FEEDBACK.gateRefused(g.gaps);
    }
    st.finalChecklist = this.reviewChecklist();
    this.gateOutcome = { status: g.settle === 'PARTIAL' ? 'partial' : 'unverified', text: `the evidence gate could not verify the result: ${g.gaps.map((x) => `${x.requirementId ? `${x.requirementId} ` : ''}${x.problem}`).join('; ').slice(0, 600)}` };
    return null;
  }

  // The worker's turn: it receives the task text and nothing else the lead wrote. Then the app checks the boundary, commits,
  // verifies and decides whether that was progress. Returns an outcome when the run ends here.
  async workerStep() {
    await this.waitForAutomation();
    const st = this.st;
    const ws = this.workspace;
    const { task, title, assignmentId } = st.pendingTask;
    const rnd = st.round;
    let pre = await gitops.snapshot(ws);
    const declared = (this.model.assignment(assignmentId) || {}).expectedArtifacts || [];
    let artifactBefore = artifactManifest(ws, declared);
    // the attempt is written down before the task is sent (a run resumed after a crash then knows it was in flight)
    const attempt = assignmentId ? this.model.planAttempt(assignmentId) : null;
    this.attemptRef = attempt ? { runId: this.runId, expectedRunId: this.runId, attemptId: attempt.attemptId, epoch: this.model.epoch } : null;
    this.saveState();
    this.assertPersistence();
    const refs = attempt ? this.model.refsFor(attempt.attemptId) : {};
    const control = this.workerRegistry?.enabled && attempt ?
      beginWorkerTurn(this, this.model.assignment(assignmentId), attempt, this.sessions.worker) : null;
    if (attempt) { this.model.setAttempt(attempt, 'STARTING'); this.moveTo('WORKERS_RUNNING', attempt.attemptId); }
    this.emitEvent('executor_started', { round: rnd, task, ...refs });
    const t0 = Date.now();
    let ok = true;
    let report = '';
    let reportEvidence = null;
    let infrastructure = null;
    let reportProducer = 'worker';
    const problems = [];
    this.trail = [];
    let late = false;                  // the report was written after the turn hit its limit (see wrapUp)
    let redirected = '';               // the lead stopped the turn after a message from the person: its reason
    this.redirect = null;
    try {
      const msg = protocol.workerMessage({ marker: '{{MARKER}}', task, verifyShown: this.hideVerify ? '' : this.verify, first: !this.workerBriefed, mode: this.mode, scope: this.scope, environment: this.environment });
      this.workerBriefed = true;
      this.workerRound = rnd;
      this.workerStartedAt = t0;
      this.maybeConsult();             // notes written while the lead was deciding: read now, not after the worker's turn
      try {
        const result = await this.turn('worker', msg, this.workerTimeoutMs, 0, { workerControl: control, beforeSubmit: async () => {
          pre = await gitops.snapshot(ws); artifactBefore = artifactManifest(ws, declared);
        } });
        report = result.text.trim(); reportEvidence = result.evidence;
      } finally { this.workerRound = null; }
      if (!report) problems.push('the worker finished without a report; the app supplies measured facts');
    } catch (e) {
      if (e.boundary || e.quota || e.sandbox || e.account || e.storage) throw e;
      ok = false;
      if (this.redirect && this.redirect.round === rnd && !this.stopRequested) {
        // not the worker's failure: the plan changed. What it did so far is asked for, like at a time limit
        redirected = this.redirect.why;
        problems.push('stopped by the lead after a message from the person');
        if (!e.notSent) { report = await this.wrapUp(rnd, e, { redirect: true }); reportEvidence = this.lastWrapEvidence || null; }
        late = Boolean(report);
      } else {
        problems.push(e.message);
        if (e.infrastructure || ['not_ready', 'dialog'].includes(e.code)) infrastructure = e;
        else if (e.why === 'exited') throw wrap('worker', e);
        else if (e.code === 'timeout') {
          report = await this.wrapUp(rnd, e);
          reportEvidence = this.lastWrapEvidence || null;
          late = Boolean(report);
          if (late) problems.push('it wrote the report below after being stopped');
        }
      }
    } finally {
      endWorkerTurn(this, control);
    }
    const trail = this.trail;
    this.trail = null;
    const seconds = (Date.now() - t0) / 1000;

    // -- did the worker stay inside its role? --
    const post = await gitops.snapshot(ws);
    if (this.model.assignment(assignmentId)?.workspaceMode === 'read_only' && (pre.head !== post.head || JSON.stringify(pre.sig) !== JSON.stringify(post.sig))) throw this.violation('worker', 'read_only_assignment_modified', 'the read-only assignment changed the delivery tree');
    if (pre.head !== post.head) {
      if (!(await gitops.isAncestor(ws, pre.head, post.head))) {
        throw this.violation('worker', 'worker_rewrote_history', 'the worker moved HEAD to a commit that does not contain the previous history');
      }
      this.emitEvent('notice', { level: 'warn', code: 'worker_committed', message: 'the worker made its own commit (the app commits for it); its changes are still reviewed' });
    }
    this.redirect = null;
    if (!report) {
      reportProducer = 'app';
      const files = [...new Set([...gitops.changedBetween(pre, post), ...(pre.head !== post.head ? await gitops.touchedPaths(ws, pre.head, post.head) : [])])];
      const diff = await gitops.git(ws, ['diff', '--submodule=diff', pre.head, '--']);
      const facts = { producer: 'app', workerProvidedReport: false, assignmentId: refs.assignment_id || null, attemptId: refs.attempt_id || null, nativeStatus: ok ? 'completed' : infrastructure ? 'unknown' : 'failed_or_interrupted', exit: this.sessions.worker.exitInfo || null, files, baseHead: pre.head, observedHead: post.head, problems, publicEvents: trail, diff: diff.code === 0 ? diff.out : null };
      report = 'Worker 未提供报告 / Worker did not provide a report. App-generated factual report; no claim of correctness or completed checks.\n' + JSON.stringify(facts, null, 2);
      reportEvidence = this.archiveEvidence(report, { sourceEvent: 'executor_finished', role: 'app', producer: 'app', kind: 'app_factual_report', logicalId: this.runId + ':round:' + rnd + ':app-report' });
      if (!reportEvidence) this.assertPersistence();
    }
    const observationsEvidence = trail.length ? this.archiveEvidence(JSON.stringify(trail), { sourceEvent: 'executor_finished', role: 'worker', kind: 'visible_tool_observations', logicalId: `${this.runId}:round:${rnd}:worker:observations` }) : null;
    if (trail.length && !observationsEvidence) this.assertPersistence();
    // the attempt's end: a cut that was not the worker's doing is CANCELLED; a transport failure leaves it UNKNOWN (it may have acted)
    let attemptStatus = null;
    if (this.attemptRef) {
      attemptStatus = control?.cancelRequested ? 'CANCELLED' : attempt?.launchReceipt?.sent === false ? 'FAILED' :
        ok ? 'COMPLETED' : (redirected || this.stopRequested || this.budgetHit) ? 'CANCELLED' : infrastructure ? 'UNKNOWN' : 'FAILED';
      if (!['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(attempt.status)) this.model.finish(this.attemptRef, attemptStatus, problems.join('; '));
      this.attemptRef = null;
      this.moveTo('COLLECTING', 'worker turn ended');
    }
    this.emitEvent('executor_finished', { round: rnd, ok, problems, seconds, tokens: 0, report, report_producer: reportProducer, report_missing: reportProducer === 'app', report_evidence: reportEvidence, observations_evidence: observationsEvidence, late, steps: trail.length, ...(redirected ? { redirected: true } : {}), ...refs, ...(attemptStatus ? { attempt_status: attemptStatus } : {}) });
    // a step cut short by the person, by the lead after the person's message, or by the budget is not the worker's failure
    await collectWorkerCancellations(this, assignmentId ? [this.model.assignment(assignmentId)] : []);
    st.fails = ok ? 0 : (infrastructure || redirected || this.stopRequested || this.budgetHit || control?.cancelRequested ?
      st.fails : st.fails + 1);

    // what the worker changed is committed even when the run ends now: it is part of the result (and of the undo)
    const reverted = await this.enforceScope(rnd, pre.head);
    const c = await this.commit(rnd, title, pre.head);
    // the round's facts the lead can cite: the commit with the content hash of every file it touched (app), the report (worker, an index)
    const ids = { report: report ? this.facts.add('report', reportProducer, { round: rnd, attemptId: refs.attempt_id || null }) : null, diff: null, check: null, artifact: null };
    const artifacts = artifactManifest(ws, declared);
    if (declared.length) {
      const evidence = this.archiveEvidence(JSON.stringify(artifacts), { sourceEvent: 'artifact_manifest', role: 'app', kind: 'artifact_manifest', logicalId: this.runId + ':round:' + rnd + ':artifacts' });
      if (!evidence) this.assertPersistence();
      ids.artifact = this.facts.artifact({ round: rnd, attemptId: refs.attempt_id || null, ...artifacts, evidence });
      this.emitEvent('artifact_manifest', { round: rnd, ...artifacts, evidence, evidence_id: ids.artifact });
    }
    if (c.sha) {
      const files = await gitops.touchedPaths(ws, pre.head, c.head);
      ids.diff = this.facts.diff({ round: rnd, sha: c.sha, head: c.head, hashAlgorithm: 'sha256',
        attemptId: refs.attempt_id || null, assignmentId: refs.assignment_id || null, workerId: refs.worker_id || null,
        files: Object.fromEntries(files.map(p => [p, contentHash(ws, p)])) });
    }
    this.emitEvent('commit', { round: rnd, sha: c.sha, changed: Boolean(c.sha), stat: c.stat, diff: c.diff, ...(ids.diff ? { evidence_id: ids.diff } : {}) });
    if (c.bypassedHooks && !this.hooksNoted) { this.hooksNoted = true; this.emitEvent('notice', { level: 'info', code: 'commit_hooks_skipped', message: 'git hooks or signing set up for this repository made the normal commit fail, so the app committed without them' }); }
    const entry = st.history[st.history.length - 1];
    if (entry && entry.round === rnd) Object.assign(entry, { ok, sha: c.sha || '', report: report.slice(0, 2000) });
    st.checkpointHead = c.head;
    if (st.pendingTask.batchId) this.model.settleBatch(st.pendingTask.batchId, 'collected');
    st.phase = 'lead';
    st.pendingTask = null;
    this.saveState();
    if (this.budgetHit) return this.budgetOutcome();
    if (this.stopRequested) return stopped();
    if (infrastructure) return { status: 'transport_error', text: `worker: ${infrastructure.message}` };

    this.moveTo('CHECKING', 'after the worker');
    const ver = await this.verifyStep('after_executor', rnd);
    if (entry && entry.round === rnd) entry.verify = status(ver.ok);
    if (st.fails >= this.maxFailures) return { status: 'executor_failures', text: `${st.fails} consecutive worker failures` };
    if (this.budgetExceeded()) return this.budgetOutcome();

    // -- circuit breaker: a round that changed nothing and left the verify result as it was is not progress --
    const sameTask = normalizeTask(task) === st.lastTask;
    st.lastTask = normalizeTask(task);
    const progressKey = progressSignature(ver);
    const artifactChanged = JSON.stringify(artifactBefore) !== JSON.stringify(artifacts);
    const progressed = Boolean(c.sha) || artifactChanged || progressKey !== st.prevProgressKey || Boolean(redirected);   // a change of plan is not circling
    st.prevProgressKey = progressKey;
    this.emitEvent('progress_evidence', { round: rnd, progressed, commit: Boolean(c.sha), artifactChanged, artifactEvidence: ids.artifact, checkEvidence: ver.evidenceId, outputSignature: progressKey });
    // explore: an experiment may rightly change no file; what it taught is judged when the lead reports it (exploreStep). Only the
    // same task repeated without any effect counts here.
    const explore = this.mode === 'explore';
    if (explore) { if (sameTask && !progressed) st.stagnation++; } else st.stagnation = progressed ? 0 : st.stagnation + 1;
    let extra = this.exploreNote || '';
    this.exploreNote = '';
    if ((st.stagnation > 0 && !explore) || (sameTask && !progressed)) {
      if (this.maxStagnation > 0 && st.stagnation >= this.maxStagnation) {
        this.emitEvent('notice', { level: 'warn', code: 'stagnation', message: `${st.stagnation} rounds in a row without progress` });
        return { status: 'stagnation', text: `${st.stagnation} rounds in a row changed no file and left the verify result unchanged` };
      }
      this.emitEvent('notice', { level: 'warn', code: 'no_progress', message: 'no file changed and the verify result is unchanged' });
      extra += '\n\n' + protocol.FEEDBACK.noProgress(sameTask);
    }
    if (this.mode === 'explore') {
      if (!st.midpointSaid && rnd + 1 > this.roundLimit() / 2) { st.midpointSaid = true; extra += '\n\n' + protocol.FEEDBACK.midpoint(rnd + 1, this.roundLimit()); }
      const ledger = this.ledgerShown();
      if (ledger) extra += `\n\nEXPLORATION LEDGER (kept by the app; add the result of round ${rnd} as \`explore.learned\`):\n${ledger}`;
    }
    st.prompt = protocol.leadNext({
      marker: '{{MARKER}}',
      text: protocol.roundResult({ round: rnd, ok, problems, report, stat: c.stat, diff: c.diff, verify: ver.ok, vout: ver.output, trail, late, redirected, reverted, ids: { ...ids, check: ver.evidenceId } }) + extra,
    });
    st.round++;
    await this.rememberWorkspace();
    this.saveState();
    return null;
  }

  // A worker turn that hit its limit is not thrown away: while its terminal is still there (Claude: interrupted with Esc; a Codex
  // backend that timed out is stopped, so it cannot be asked), the worker is asked for a short report of what it did, what passed
  // and what is left. Returns that report, or '' when there is none.
  // redirect: the lead stopped the turn after the person's message (see consult), not a limit
  async wrapUp(rnd, e, { redirect = false } = {}) {
    const s = this.sessions.worker;
    if (this.stopRequested || this.budgetHit || s.state === 'exited' || s.transportFailure) return '';
    const message = redirect ? "the lead stopped the worker after the person's message; it is asked for a short report of what it did"
      : `the worker hit its limit (${e.message}); it is asked for a short report of what it did`;
    this.emitEvent('notice', { level: 'info', code: 'worker_wrap_up', round: rnd, limit: redirect ? null : e.limit || null, ...(redirect ? { reason: 'redirect' } : {}), message });
    await pause(3000);                 // let the interruption land before the next message is typed
    // the facts go with the request; the wrap-up turn's own steps (reading the message file) stay out of the trail the lead gets
    const trail = this.trail || [];
    this.trail = null;
    let files = [];
    try { files = await gitops.uncommitted(this.workspace); } catch { /* the report is still asked for */ }
    try {
      const limit = Math.min(WRAP_UP_MS, this.workerTimeoutMs);
      const result = await this.turn('worker', protocol.workerWrapUp({ marker: '{{MARKER}}', reason: e.message, trail, files, redirect }), limit, limit);
      this.lastWrapEvidence = result.evidence;
      return result.text.trim();
    } catch (err) {
      if (err.boundary || err.quota || err.sandbox || err.account || err.storage) throw err;
      return '';
    } finally {
      this.trail = trail;
    }
  }

  // ---- the end of a run ----------------------------------------------------------------------
  async finish(outcome) {
    await collectWorkerCancellations(this, this.model.m.assignments);
    const retirements = await retireCollectedWorkers(this);
    if (retirements.length && outcome.status === 'done') {
      outcome.status = 'partial';
      outcome.text = '已知交付保留，但额外 Worker 尚未成功收束；请查看原始错误。';
    }
    if (outcome.status === 'done' && this.st.batchNeedsReconciliation) { outcome.status = 'partial'; outcome.text = '存在结果未知的Worker任务，尚未对账，保留已知成果。'; }
    const st = this.st;
    const ws = this.workspace;
    while (this.consulting) await this.consulting;
    const reviewedFingerprint = st.gate?.snapshotFingerprint || st.lastVerify?.snapshotFingerprint;
    if (outcome.status === 'done' && reviewedFingerprint) {
      let current = null;
      try { current = await captureTree(ws, this.declaredArtifacts()); } catch { /* an unreadable final tree is unverified */ }
      if (!current || current.fingerprint !== reviewedFingerprint) {
        const gap = { requirementId: null, problem: 'delivery content changed or became unreadable after the final check/review' };
        st.gate = { ...(st.gate || {}), pass: false, settle: 'UNVERIFIED', gaps: [...(st.gate?.gaps || []), gap] };
        outcome.status = 'unverified'; outcome.text = gap.problem;
        this.emitEvent('evidence_gate', { round: st.round, pass: false, settle: 'UNVERIFIED', gaps: [gap], finalCollection: true });
      }
    }
    // what was still open is closed: a stop cancels it; anything else leaves it UNKNOWN (it may have acted), never "not run"
    if (this.attemptRef) {
      const cut = outcome.status === 'stopped' || outcome.status === 'budget';
      this.model.finish(this.attemptRef, cut ? 'CANCELLED' : 'UNKNOWN', outcome.text);
      this.attemptRef = null;
    }
    for (const attempt of this.model.m.attempts) if (!['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(attempt.status)) {
      this.model.finish({ runId: this.runId, expectedRunId: this.runId, epoch: this.model.epoch, attemptId: attempt.attemptId }, ['stopped', 'budget'].includes(outcome.status) ? 'CANCELLED' : 'UNKNOWN', outcome.text);
    }
    const open = this.model.openBatch();
    if (open) this.model.settleBatch(open.batchId, 'abandoned');
    let runState = stateForOutcome(outcome.status);
    this.moveTo(runState, outcome.status);
    this.moveTo('REPORTING', runState);
    try { if (this.scope.length) fs.rmSync(path.join(ws, SCOPE_FILE), { force: true }); } catch { /* the next run writes or removes it */ }
    // numbers that arrived after the last turn
    for (const role of ['lead', 'worker']) { try { if (this.usageSeen[role]) await this.account(role, { final: true, ...(role === 'worker' && this.st.workerUsage?.['worker-1'] ? { workerId: 'worker-1' } : {}) }); } catch { /* a closed terminal has nothing more to say */ } }
    for (const [key, session] of this.accountingSessions) if (key !== 'worker') try { await this.account('worker', { final: true, session, usageKey: key, workerId: key }); } catch { /* retained last measured native value */ }
    // what the person wrote to the lead that it never got (the run ended first) is said, and handed back to the window
    const retainNotes = Boolean(st.evidenceError || this.evidenceError || this.storageFailure || this.logError || this.saveError);
    const undelivered = (retainNotes ? (st.notes || []) : (st.notes || []).splice(0)).map((n) => n.text);
    if (undelivered.length) {
      this.emitEvent('notice', { level: 'warn', code: 'notes_undelivered', notes: undelivered, message: `${undelivered.length} message(s) from the person never reached the lead: the run ended before its next turn` });
    }
    let finalHead = '';
    let changedFiles = [];
    let commits = [];
    let files = [];
    let dirty = null;                 // what is in the working tree but not in the delivered commits (null: could not be read)
    if (st.baseHead) {
      try {
        finalHead = (await gitops.snapshot(ws)).head;
        if (finalHead !== st.baseHead) {
          changedFiles = (await gitops.changedFiles(ws, st.baseHead, finalHead)).map((f) => f.path);
          commits = await gitops.commitsBetween(ws, st.baseHead, finalHead);
          files = await gitops.numstat(ws, st.baseHead, finalHead);
        }
        dirty = await gitops.uncommitted(ws);
      } catch { /* the workspace may be gone */ }
    }
    let report = null;
    const externalPaths = new Set((st.externalBaselines || []).flatMap(b => b.paths));
    const workerPaths = new Set(Object.values(this.facts.state.items).filter(f => f.kind === 'diff').flatMap(f => Object.keys(f.files || {})));
    files = files.map(f => ({ ...f, source: externalPaths.has(f.path) ? (workerPaths.has(f.path) ? 'mixed_external_and_worker' : 'external_baseline') : 'app_observed_run_change' }));
      try {
        report = this.reportWriter(this.runDir, {
          runId: this.runId, goal: this.goal, status: outcome.status, outcomeText: outcome.text,
          evidenceFacts: publicEvidenceFacts(this.facts.state.items), evidenceSources: publicEvidenceSources(this.runDir),
          leadReadVerifications: st.leadReadVerifications || [], leadReadRepairAttempts: st.leadReadRepairAttempts || 0, leadReadRepairPoints: st.leadReadRepairPoints || {},
          selfDevelopment: this.selfDevelopment,
          rounds: roundBudget.reportedRounds(this), resumed: st.resumed,
          verify: { configured: Boolean(this.verify), hidden: Boolean(this.hideVerify && this.verify), command: this.hideVerify ? null : (this.verify || null), last: st.lastVerify, runs: st.verifyRuns,
            chosenByLead: !this.personVerify && st.chosenChecks.length > 0, offered: st.offeredChecks.length, dropped: st.droppedChecks },
          checklist: outcome.status === 'done' ? st.finalChecklist : (st.lastDecision && st.lastDecision.checklist) || null,
          leadSummary: st.lastDecision ? st.lastDecision.summary : '',
          changes: { base: st.baseHead, final: finalHead, files, commits, uncommitted: dirty },
          boundary: { checks: this.lastCheck, violations: this.violations, blocked: this.blocked, cli: this.cliInfo() },
          notices: this.notices, usage: { ...this.publishedUsage(), seconds: st.seconds }, roles: { lead: strip1(this.roles.lead), worker: strip1(this.roles.worker) },
          evidenceGaps: st.evidenceGaps || [],
          mode: this.mode, exploration: this.mode === 'explore' ? { charter: st.charter || null, ledger: st.ledger } : null,
          requirements: this.ledger.view(), reviewResults: st.reviewResults, gate: st.gate || null, decisions: this.gateway.stats, runState,
          parallelNotes: st.parallelNotes || [],
          strategySelection: st.strategySelection || null,
          roundAccounting: st.roundAccounting, decisionTurns: st.roundsStarted, roundLimitHistory: st.roundLimitHistory || [],
          workers: st.workerRegistry || null, workerUsage: st.workerUsage || null, batchResults: st.batchResults || [], lanePlans: st.lanePlans || {}, workspaceStorage: st.workspaceStorage || null,
          artifacts: Object.values(this.facts.state.items).filter(f => f.kind === 'artifact'), batches: this.model.m.batches, assignments: this.model.m.assignments, attempts: this.model.m.attempts,
          actualModels: Object.fromEntries(['lead', 'worker'].map(role => [role, this.sessions[role]?.observed?.model || null])),
          baseline: st.baseline || null, externalBaselines: st.externalBaselines || [], reviewNotes: st.lastDecision?.review?.notes || '', leadFinalReview: ['done', 'partial', 'failed'].includes(outcome.status),
        });
        if (report.persistError) {
          const error = report.persistError, written = report.json.persistence.written;
          outcome.status = 'storage_error'; outcome.text = `双报告未完整保存；请导出内存事实并检查磁盘空间与权限：${error}`;
          runState = 'FAILED'; this.moveTo('FAILED', 'report persistence failed'); this.moveTo('REPORTING', 'storage_error');
          report = unpersistedReport(buildReport({ ...report.json, status: outcome.status, outcomeText: outcome.text, runState, leadFinalReview: false }), error, written);
        }
      } catch (e) {
        outcome.status = 'storage_error'; outcome.text = `双报告生成失败，可导出已有事实：${e.message}`; runState = 'FAILED';
        this.moveTo('FAILED', 'report generation failed'); this.moveTo('REPORTING', 'storage_error');
        report = unpersistedReport(buildReport({ runId: this.runId, goal: this.goal, status: outcome.status, outcomeText: outcome.text, runState, leadFinalReview: false,
          usage: { ...this.publishedUsage(), seconds: st.seconds }, artifacts: Object.values(this.facts.state.items).filter(f => f.kind === 'artifact') }), e.message);
      }
    this.lastReports = report;
    this.emitEvent('delivery_report', { run_id: this.runId, report: report.json, observation: report.observation.json, file: report.persistError ? null : 'report.md' });
    if (report.persistError) this.emitEvent('notice', { level: 'error', code: 'report_failed', message: `双报告未完整保存，可从界面导出内存事实；请检查磁盘空间与权限：${report.persistError}` });
    st.status = 'finished';
    st.outcome = outcome;
    this.saveState();
    this.emitEvent('run_finished', {
      status: outcome.status, outcome: outcome.text, rounds: roundBudget.reportedRounds(this), leader_cost: 0, executor_tokens: 0,
      lead_seconds: st.seconds.lead, worker_seconds: st.seconds.worker, blocked_attempts: this.blocked.length, run_dir: this.runDir,
      base_head: st.baseHead, final_head: finalHead, changed_files: changedFiles.slice(0, 200), changed_count: changedFiles.length,
      usage_measured: this.publishedUsage().measured, tokens: this.publishedUsage().tokens, cost: this.publishedUsage().cost, cost_unpriced: this.unpriced.lead || this.unpriced.worker,
      prior_cost: { ...this.priorCost }, prior_usage: this.priorUsage, usage_detail: this.publishedUsage().detail,
      verdict: report ? report.verdict : null, conclusion: report?.json.conclusion || null, report: report && !report.persistError ? 'report.md' : null,
      verified_assignments: (report?.json.deliveryProgress || []).filter(item => item.phase === 'verified').map(item => item.assignmentId),
      resumed: st.resumed, uncommitted_count: dirty ? dirty.length : null, undelivered_notes: undelivered,
      evidence_gaps: st.evidenceGaps || [], run_state: runState, epoch: this.model.epoch, decision_stats: this.gateway.stats,
      ...(this.ledger.state.items.length ? { requirements: this.ledger.view() } : {}), ...(st.gate ? { gate: { pass: st.gate.pass, settle: st.gate.settle, gaps: st.gate.gaps } } : {}),
    });
    this.moveTo('ARCHIVED', 'report written');
    this.saveState();
    // Lesson storage is auxiliary: a failure is visible in the journal but cannot change this run's outcome or replay a turn.
    if (this.lessonStore) {
      try { this.lessonStore.discover(this.runId); }
      catch (e) { this.reportLessonDegraded(e); }
    } else if (this.lessonInitError) this.reportLessonDegraded(this.lessonInitError);
  }
}

// Whether an interrupted run can continue in this workspace now. Returns a reason (Chinese, shown to the person) or null.
async function resumeProblem(ws, st) {
  if (!st || st.status !== 'running') return '这次运行不是“中断”状态，不能继续';
  if (!fs.existsSync(ws)) return `工作目录已经不存在：${ws}`;
  if (!st.checkpointHead) return '这次运行在开始阶段就中断了，没有可以继续的进度，请重新发送目标';
  if (Object.values(st.lanePlans || {}).some(p => !['reviewed', 'rejected', 'conflict', 'resolved_by_rework'].includes(p.status))) return '存在未对账的工作区lane/集成事务，已保留分支与文件；先核对实际HEAD、产物和报告，不能自动重放合流';
  let head;
  try { head = (await gitops.snapshot(ws)).head; } catch (e) { return `无法读取工作目录的快照状态，为安全起见不能继续（${e.message}）`; }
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
  return null;
}
const modelMatches = (want, got) => got === want || String(got).includes(want) || String(want).includes(got);
const normalizeTask = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
// Timings in test output ("Ran 5 tests in 0.153s") differ on every run; they must not look like progress.
const normalizeOutput = (s) => String(s || '').replace(/\d+(\.\d+)?\s*(ms|s|sec|seconds)\b/gi, '').replace(/\s+/g, ' ').trim().slice(0, 400);
const status = (ok) => (ok === null ? 'na' : ok ? 'pass' : 'fail');
const wrap = (role, e) => Object.assign(new Error(`${role}: ${e.message}`), { why: e.why, code: e.code, infrastructure: e.infrastructure, account: e.account, storage: e.storage });
const strip1 = (r) => (r ? { engine: r.engine, model: r.model || '', effort: r.effort || '', speed: r.speed || 'standard', ...(r.network !== undefined ? { network: Boolean(r.network) } : {}), ...(r.permission ? { permission: r.permission } : {}) } : null);
const strip = (roles) => ({ lead: strip1(roles && roles.lead), worker: strip1(roles && roles.worker) });

module.exports = { Conductor, isoWithOffset, resumeProblem, reserveRunId, STATE_FILE };
