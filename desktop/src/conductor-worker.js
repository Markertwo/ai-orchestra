'use strict';
const { needsPerson } = require('./fast-mode');
// Extracted Conductor worker responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ gitops, protocol, artifactManifest, contentHash, progressSignature, beginWorkerTurn, endWorkerTurn, collectWorkerCancellations, WRAP_UP_MS, pause, stopped, normalizeTask, status, wrap }) => ({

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
        // a provider at capacity ends the turn, not the round: wait, then send the same task again in the same session. The
        // tree measured before the first send stays the round's baseline (what the stopped turn changed is part of the round).
        let result;
        for (let busy = 0; ; busy++) {
          try {
            result = await this.turn('worker', (busy ? protocol.FEEDBACK.providerBusy() : '') + msg, this.workerTimeoutMs, 0, { workerControl: control, beforeSubmit: busy ? null : async () => {
              pre = await gitops.snapshot(ws); artifactBefore = artifactManifest(ws, declared);
            } });
            break;
          } catch (e) {
            const free = !this.stopRequested && !control?.cancelRequested && !(this.redirect && this.redirect.round === rnd);
            if (e.quotaWaited && free) continue;   // the usage limit was waited out (Conductor.waitQuota): the same task again
            if (e.overloaded && free && busy < this.providerBusyWaitsMs.length && await this.waitProviderBusy('worker', e, busy, AbortSignal.any([this.workerAc?.signal, control?.signal].filter(Boolean)))) continue;
            throw e;
          }
        }
        report = result.text.trim(); reportEvidence = result.evidence;
      } finally { this.workerRound = null; }
      if (!report) problems.push('the worker finished without a report; the app supplies measured facts');
    } catch (e) {
      // modelMismatch: the session ended the turn because the CLI runs another model than the chosen one (pty-session.js
      // failAgyModel). It is a transport error as well, and must not end the run as "terminal connection failure".
      if (e.modelMismatch && !e.boundary) throw wrap('worker', e);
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
    // what fast mode judges after this turn (fast-mode.js): how the turn ended, as measured here
    if (this.mode === 'fast') st.fastRound = { round: rnd, ok: ok && !late && !redirected, reverted: reverted.length, needsPerson: needsPerson(report) };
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
  },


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
  },
});
