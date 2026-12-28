'use strict';
const { normalizeScope } = require('./scope');
// Extracted Conductor lead responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ crypto, gitops, protocol, fingerprint, MODES, controlText, gate, captureTree, verifyLeadReads, verifiedSteps, beginReadRepair, recordVerification, leadReadRepairMessage, holdUnprovenVerdicts, heldVerdictNote, MAX_REASKS, stopped, status, wrap }) => ({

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
  },


  // The person changes the folders the Worker may change while the run goes on (the scope chip). Measured 2026-10-29: the only way
  // was an answer, which cannot change the setting, so the Lead asked again and again while test/ edits kept being put back.
  // The new scope holds from now on (guard file, the put-back after each Worker turn) and the Lead is told as a message of the
  // person; when it is waiting for an answer, that message is the answer.
  changeScope(folders) {
    if (this.stopRequested) throw new Error('这次运行正在停止，范围不再修改');
    const next = normalizeScope(folders), before = this.scope;
    if (JSON.stringify(next) === JSON.stringify(before)) return { scope: next, changed: false };
    this.scope = next;
    this.st.config.scope = next;
    this.writeScopeFile();
    this.emitEvent('scope_changed', { from: before, to: next });
    const list = (s) => (s.length ? s.map((d) => d + '/').join('、') : '整个工作目录');
    const note = this.addNote(`（由 App 记录）我在运行中修改了可改动的文件夹：现在是 ${list(next)}（原来是 ${list(before)}）。从现在起按新范围执行。`);
    return { scope: next, changed: true, ...note };
  },


  // While the worker works, the lead's terminal is idle: the person's note goes to the lead now, not when the worker's turn ends
  // (which may be an hour). The lead answers "continue" (shown to the person) or "redirect" (the worker's turn is stopped, it
  // reports, and the lead decides again). One consult at a time; notes written during one start the next.
  maybeConsult() {
    const lead = this.sessions.lead;
    if (this.consulting || this.workerRound === null || this.stopRequested || !this.st.notes.length) return false;
    // fast mode before the Lead has taken over: the Lead knows nothing of the run yet, so the note waits for it and the run cannot
    // end without it (fast-mode.js judge). Measured 2026-10-29: a consult answered "continue" and the note's extra request was lost.
    if (this.mode === 'fast' && !this.st.fastEscalated) return false;
    if (!lead || lead.state === 'exited' || lead.pending || lead.submitting) return false;
    // notes written during a consult start the next one; after a failed consult the notes wait for the lead's next message (or a new
    // note), so a lead terminal that refuses at once (a dialog in the way) is not asked again in a tight loop
    this.consulting = this.consult().then((read) => { this.consulting = null; if (read) this.maybeConsult(); });
    return true;
  },


  async consult() {
    const rnd = this.workerRound;
    try {
      const minutes = Math.max(0, Math.round((Date.now() - this.workerStartedAt) / 60000));
      const prompt = protocol.leadConsult({ marker: '{{MARKER}}', round: rnd, task: (this.st.pendingTask && this.st.pendingTask.task) || '', minutes, trail: this.trail || [] });
      const res = await this.turn('lead', prompt, this.leadTimeoutMs, 0, { side: true });
      const c = protocol.parseConsult(res.text);
      const applied = c.decision === 'redirect' && this.workerRound === rnd && Boolean(this.workerAc);
      // in a multi-Worker batch a redirect is not applied to the running assignments: the Lead re-plans once every result is collected
      this.emitEvent('lead_consult', { round: rnd, decision: c.decision, summary: c.summary, readable: c.ok, applied, reply_evidence: res.evidence, ...(this.batchInFlight ? { batch: true } : {}) });
      if (applied) {
        this.redirect = { round: rnd, why: c.summary || "the person's message" };
        this.workerAc.abort();
      }
      return true;
    } catch (e) {
      // the notes went back into the queue when they were not sent: the lead's next message carries them, as before
      if (this.stopRequested) return false;
      this.emitEvent('notice', { level: 'warn', code: 'consult_failed', message: `the lead could not read the message right away (${e.message}); it gets it with its next message` });
      return false;
    }
  },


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
  },


  // The provider said it is at capacity: wait (stop ends the wait at once), then the caller sends the turn again with the same model.
  // `signal`: the one Worker turn's own stop/redirect, which ends the wait too. Returns false when the wait was ended.
  async waitProviderBusy(role, e, attempt, signal = null) {
    const ms = this.providerBusyWaitsMs[attempt];
    this.emitEvent('notice', { level: 'warn', code: 'provider_busy', role, attempt: attempt + 1, of: this.providerBusyWaitsMs.length, wait_ms: ms, detail: e.message, message: `the ${role}'s model is at capacity; waiting ${Math.round(ms / 1000)} s, then sending the same message again (${attempt + 1} of ${this.providerBusyWaitsMs.length})` });
    const signals = [this.ac.signal, signal].filter(Boolean), ended = () => signals.some(s => s.aborted);
    if (!ended()) await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); for (const s of signals) s.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      for (const s of signals) s.addEventListener('abort', done, { once: true });
    });
    return !ended() && !this.stopRequested;
  },


  // The role's subscription hit a usage limit that resets at `until` (see quota.js): the run waits until then (stop ends the wait
  // at once) and the caller sends the same message again in the same session, instead of ending a long run half way. At most
  // two waits per role in one run, so a limit that does not lift as said still ends the run. Returns false when it did not wait.
  async waitQuota(role, until, detail) {
    this.st.quotaWaits = this.st.quotaWaits || {};
    if ((this.st.quotaWaits[role] || 0) >= 2 || this.stopRequested) return false;
    this.st.quotaWaits[role] = (this.st.quotaWaits[role] || 0) + 1;
    const ms = Math.max(0, until - Date.now()) + (this.quotaGraceMs ?? 90 * 1000);   // a margin after the reset (tests shorten it)
    this.emitEvent('notice', { level: 'warn', code: 'quota_wait', role, until: new Date(until).toISOString(), wait_ms: ms, detail,
      message: `the ${role}'s usage limit was reached; the run waits until it resets (${new Date(until).toLocaleString()}) and then sends the same message again` });
    this.saveState();
    // the person may choose not to wait (holdQuotaWait): the run is then held, to continue later or on another engine (run-hold.js)
    const hold = this.quotaWaitAc = new AbortController();
    this.quotaHoldRequested = false;
    if (!this.ac.signal.aborted) await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.ac.signal.removeEventListener('abort', done); hold.signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      this.ac.signal.addEventListener('abort', done, { once: true });
      hold.signal.addEventListener('abort', done, { once: true });
    });
    this.quotaWaitAc = null;
    const go = !this.ac.signal.aborted && !this.stopRequested && !this.quotaHoldRequested;
    if (go) this.emitEvent('notice', { level: 'info', code: 'quota_resumed', role, message: `the ${role}'s usage limit has reset; sending the same message again` });
    else if (this.quotaHoldRequested) this.emitEvent('notice', { level: 'info', code: 'quota_wait_held', role, message: `the person chose not to wait for the ${role}'s usage limit; the run is held` });
    this.quotaHoldRequested = false;
    return go;
  },

  // The person's "do not wait" during a quota wait: true when a wait was going and is now ended.
  holdQuotaWait() {
    if (!this.quotaWaitAc || this.stopRequested) return false;
    this.quotaHoldRequested = true;
    this.quotaWaitAc.abort();
    return true;
  },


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
      // a provider that is at capacity ends the turn, not the run: wait, then send the same message again in the same session
      for (let busy = 0; ; busy++) {
        try { reply = await this.turn('lead', (busy ? protocol.FEEDBACK.providerBusy() : '') + this.st.prompt + this.controlText(), this.leadTimeoutMs, 0, { beforeSubmit: async () => { before = await gitops.snapshot(ws); } }); break; } catch (e) {
          this.leadTrail = null;
          if (e.quotaWaited && !this.stopRequested) { this.leadTrail = []; continue; }   // the usage limit was waited out (waitQuota)
          if (e.overloaded && busy < this.providerBusyWaitsMs.length && !this.stopRequested && await this.waitProviderBusy('lead', e, busy)) { this.leadTrail = []; continue; }
          throw e.boundary || e.budget || e.cancelled || e.quota || e.sandbox || e.storage ? e : wrap('lead', e);
        }
      }
      const leadTrail = this.leadTrail;
      this.leadTrail = null;
      const after = await gitops.snapshot(ws);
      const changed = gitops.changedBetween(before, after);
      if (changed.length || before.head !== after.head) {
        throw this.violation('lead', 'lead_modified_workspace', 'the lead is read-only but the workspace changed during its turn', changed);
      }
      // only this reply of this run's lead session reaches the gateway (AT13): it checks the block against the run (§9.3)
      const r = this.gateway.read(reply.text, this.gatewayContext());
      if (r.ok && r.decision.autoFixes?.length) this.emitEvent('notice', { level: 'info', code: 'decision_autofixed', decision_id: r.decision.decisionId, fixes: r.decision.autoFixes, message: `the App corrected the Lead's decision instead of sending it back: ${r.decision.autoFixes.join('; ')}` });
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
          const kept = holdUnprovenVerdicts(r.decision, readVerification);
          if (kept) {
            this.st.leadNote += heldVerdictNote(kept.held, readVerification);
            this.emitEvent('notice', { level: 'warn', code: 'lead_read_verdict_held', decision_id: r.decision.decisionId || null, held: kept.held,
              unfinished: (readVerification.unfinishedCalls || []).map(call => call.itemId),
              message: `the lead's met verdict on ${kept.held.map(h => h.requirementId).join(', ')} was not accepted (read not proved after the one repair); recorded as not_met and kept open, the run goes on` });
            this.saveState();
            const observed = verifiedSteps(leadTrail, readVerification.successfulCalls);
            const leadSnapshot = observed.length ? await captureTree(ws, this.declaredArtifacts()) : null;
            const leadEvidence = observed.length ? this.facts.lead({ turn: this.st.turns.lead, round: this.st.round, head: after.head, snapshotFingerprint: leadSnapshot.fingerprint, steps: observed.slice(0, 200), verifiedNativeReads: false, readVerification: recorded?.evidence || null }) : null;
            return { ...kept.decision, replyEvidence: reply.evidence, leadEvidence, leadReadVerification: recorded,
              turnStatistics: { repairs: parseRepairs + readRepairs, legacy: Boolean(r.decision.legacy) } };
          }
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
  },
});
