'use strict';
const { resetAt, QUOTA_WAIT_MAX_MS } = require('./quota');
// Extracted Conductor native responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ path, performance, protocol, PublicEventJournal, toolProgress, rejectCancelledReply, encodingObservation, TRAIL_MAX, stopped, cancelledError, QUOTA, AUTH, OVERLOADED, describe, nativeTurn, modelMatches, status, wrap }) => ({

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
    // What the person was asked: the dialog the terminal showed (question and options, as parsed), why the app saw it (a dialog on
    // the screen, or the agent said it waits for someone), the last screen lines, and the whole screen as evidence. Without these a
    // run that stood still for 54 minutes (20261122-043408, lead round 3) could not say what it had been waiting for.
    const dialogFacts = (source) => {
      let screen = '';
      try { screen = typeof s.screenText === 'function' ? String(s.screenText() || '') : ''; } catch { /* a closed terminal shows nothing */ }
      const d = s.dialog || null;
      this.dialogWaits = (this.dialogWaits || 0) + 1;
      const evidence = screen ? this.archiveEvidence(screen, { sourceEvent: 'dialog_waiting', role, marker, kind: 'terminal_screen', logicalId: `${this.runId}:turn:${role}:${marker}:dialog:${this.dialogWaits}` }) : null;
      return {
        source, seen_by: s.screenAttention ? 'screen' : s.hookAttention ? 'agent' : source === 'send' ? 'send' : 'unknown',
        dialog: d ? { question: String(d.question || '').slice(0, 600), options: (d.options || []).slice(0, 8).map((o) => String(o.label || '').slice(0, 120)) } : null,
        screen_tail: screen.split('\n').filter((l) => l.trim()).slice(-12).join('\n').slice(0, 2000),
        ...(evidence ? { evidence } : {}),
      };
    };
    const setWait = (source, on) => {
      const key = `${marker}:${source}`;
      if (on === this.nativeWaits.has(key)) return;
      if (on) {
        if (!this.nativeWaits.size && this.model.state !== 'PAUSED') {
          this.pauseFor('waiting_person');
          this.nativePauseOwned = this.model.state === 'PAUSED';
          this.nativeWaitStartedAt = Date.now();
          this.emitEvent('notice', { level: 'warn', code: 'dialog_waiting', role, marker, ...dialogFacts(source),
            message: `the ${role}'s terminal needs your answer; automatic input waits and the app does not answer for you` });
        }
        this.nativeWaits.add(key);
      } else {
        this.nativeWaits.delete(key);
        if (!this.nativeWaits.size && this.nativePauseOwned) {
          if (this.model.state === 'PAUSED' && this.model.m.pauseReason === 'waiting_person') this.unpause();
          this.nativePauseOwned = false;
          const waited = this.nativeWaitStartedAt ? Date.now() - this.nativeWaitStartedAt : null;
          this.nativeWaitStartedAt = null;
          this.emitEvent('notice', { level: 'info', code: 'dialog_cleared', role, marker, ...(waited !== null ? { waited_ms: waited } : {}), message: `the ${role}'s terminal is free again; continuing the same session and turn` });
        }
      }
      if (this.attemptRef) this.attemptRef.expectedStateRevision = this.model.m.stateRevision;
      this.saveState();
    };
    const onDialog = (w) => setWait('send', Boolean(w.on));
    const onAttention = (on) => setWait('attention', Boolean(on));
    // the typed line never showed up in the input box: what the screen showed instead is kept, whether or not typing again works
    const onNotTyped = (w) => {
      if (w.marker !== marker) return;
      const evidence = this.archiveEvidence(w.screen || '', { sourceEvent: 'terminal_input_missing', role, marker, kind: 'terminal_screen', logicalId: `${this.runId}:turn:${role}:${marker}:not-typed:${w.retrying ? 1 : 2}` });
      this.emitEvent('terminal_input_missing', { role, marker, retrying: Boolean(w.retrying), evidence, screen_tail: String(w.screen || '').split('\n').filter((l) => l.trim()).slice(-12).join('\n') });
    };
    if (s.on) s.on('dialog_wait', onDialog);
    if (s.on) s.on('attention', onAttention);
    if (s.on) s.on('not_typed', onNotTyped);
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
      if (e.code === 'failure' && QUOTA.test(`${e.error || ''} ${e.message}`)) {
        // a limit that resets within a few hours is waited out, and the caller sends the same message again (quota.js)
        const reset = resetAt(`${e.error || ''} ${e.message}`);
        if (reset && reset - Date.now() <= QUOTA_WAIT_MAX_MS && await this.waitQuota(role, reset, e.message)) throw Object.assign(e, { quotaWaited: true });
        throw Object.assign(new Error(`${role}: ${e.message}`), { quota: true, role });
      }
      if (e.code === 'failure' && AUTH.test(`${e.error || ''} ${e.message}`)) throw Object.assign(new Error(`${role}: ${e.message}`), { account: true, role });
      // the provider is busy: the session and the model stay usable, so the caller may wait and send the turn again
      if (e.code === 'failure' && OVERLOADED.test(`${e.error || ''} ${e.message}`)) e.overloaded = true;
      throw e;
    } finally {
      const spent = Math.round(performance.now() - started);
      metric.durationMs += spent;
      if (res) metric.completed++; else if (stopped) metric.cancelled++; else metric.failed++;
      if (!res) this.st.seconds[role] += spent / 1000;     // a turn that failed or timed out still took that time
      if (s.off) { s.off('usage', onUsage); s.off('dialog_wait', onDialog); s.off('attention', onAttention); s.off('receipt', onReceipt); s.off('not_typed', onNotTyped); }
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
  },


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
    // agy: the app's hook reported from inside this conversation, so its guard decides every tool call (see AgyWatcher)
    if (expect.guardHook) add('guard_hook', expect.guardHook, o.guardHook, { critical: true, severity: () => 'violation' });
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
  },


  // The CLI versions and delegation controls found before the terminals opened (engines.probe), for the run record.
  cliInfo() {
    const out = {};
    for (const role of ['lead', 'worker']) {
      const c = this.sessions[role] && this.sessions[role].launch && this.sessions[role].launch.cli;
      out[role] = c ? { label: c.label, version: c.version, tested: c.tested, delegation: c.delegation.controls, observation: c.observation, warnings: c.warnings } : null;
    }
    return out;
  },


  violation(role, kind, detail, paths = []) {
    this.violations.push({ role, kind, detail, paths });
    this.emitEvent('boundary_violation', { role, kind, detail, paths });
    return Object.assign(new Error(`${role} crossed its boundary: ${detail}`), { boundary: true });
  },


  // One guard refusal: counted once, archived, reported. A multi-Worker assignment adds its Worker and assignment ids.
  recordGuardBlock(a, role, refs = {}) {
    try {
      if (a.decision !== 'deny') return;
      this.blocked.push({ role: a.role || role, tool: a.tool, detail: a.detail, ...(refs.worker_id ? { workerId: refs.worker_id } : {}) });
      const fields = { role: a.role || role, tool: a.tool, detail: a.detail, subject: a.subject };
      const metadata = { sourceEvent: 'guard_blocked', role: fields.role, kind: 'visible_guard_observation', logicalId: `${this.runId}:guard:${++this.evidenceSequence}` };
      const evidence = this.archiveEvidence(JSON.stringify(fields), metadata);
      if (evidence) {
        this.emitEvent('guard_blocked', { ...fields, ...refs, evidence });
        if (this.logError) this.recordStorageFailure(new Error(this.logError), metadata);
      }
    } catch (e) { this.recordStorageFailure(e, { sourceEvent: 'guard_blocked', role: a.role || role }); }
  },


  // The guard's refusals are reported while THIS run is going; the listeners go when it ends (terminals can be reused).
  // During a multi-Worker batch W1's session is also an assignment's session: the assignment runner's own listeners report its
  // audit, progress and policy events with the assignment ids, so these run-wide ones stay quiet (each event counts once).
  attachAudit() {
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      if (!s.on) continue;
      const batchOwned = () => role === 'worker' && this.batchInFlight;
      const onAudit = (a) => { if (!batchOwned()) this.recordGuardBlock(a, role); };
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
      const onTurnPolicy = policy => { if (batchOwned()) return; try { this.recordNativePolicyReceipt(role, policy); } catch (error) { this.recordStorageFailure(error, { sourceEvent: 'native_turn_policy', role }); } };
      s.on('turn_policy', onTurnPolicy);
      const onProgress = (p) => {
        if (this.storageFailure || batchOwned()) return;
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
      const onPolicy = (v) => { if (!batchOwned()) this.emitEvent('boundary_violation', { role, kind: 'native_delegation', ...v }); };
      const onObservation = (v) => this.emitEvent('notice', { role, level: 'warn', ...v });
      const onSwitch = (w) => this.emitEvent('notice', { role, level: 'info', code: 'native_session_switched', from: w.from, to: w.to, source: w.source,
        message: `the ${role}'s terminal now holds another conversation (${w.source || 'new'}); the app follows it` });
      s.on('policy_violation', onPolicy);
      s.on('policy_observation', onObservation);
      s.on('session_switch', onSwitch);
      if (s.policyObservation) onObservation(s.policyObservation);
      if (s.policyViolation) onPolicy(s.policyViolation);
      if (s.sessionSwitch) onSwitch(s.sessionSwitch);     // chosen in the terminal before this run began
      this.detachers.push(() => { s.off('progress', onProgress); s.off('attention', onAttention); s.off('activity', onActivity); s.off('policy_violation', onPolicy); s.off('policy_observation', onObservation); s.off('session_switch', onSwitch); s.off('limit_warning', onLimit); s.off('public_event', onPublic); s.off('turn_policy', onTurnPolicy); });
    }
  },


  detachAll() { for (const d of this.detachers.splice(0)) { try { d(); } catch { /* gone */ } } },
});
