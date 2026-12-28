'use strict';
// Extracted Conductor reports responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ roundBudget, buildReviewChecklist, publicEvidenceFacts, publicEvidenceSources, fs, path, gitops, buildReport, unpersistedReport, fingerprint, SCOPE_FILE, stateForOutcome, gate, captureTree, collectWorkerCancellations, retireCollectedWorkers, stopped, status, strip1 }) => ({

  reportLessonDegraded(error) {
    if (this.lessonDegradedReported) return;
    this.lessonDegradedReported = true;
    try { this.emitEvent('notice', { level: 'warn', code: 'lessons_degraded', message: `经验功能暂不可用；主运行继续：${error && error.message || error}` }); }
    catch { /* auxiliary feature reporting must never replace the main run outcome */ }
  },


  // The review results as the report's checklist: one entry per requirement of the ledger.
  reviewChecklist() {
    return buildReviewChecklist(this.ledger.state.items, this.st.reviewResults);
  },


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
  },
});
