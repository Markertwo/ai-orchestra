'use strict';
// One bound native turn, with no control interpretation of any Worker text.
const protocol = require('./protocol');
const { PublicEventJournal } = require('./public-events');
const tree = require('./tree-worker');
const { finalizeLane } = require('./workspace-coordinator');
const { beginWorkerTurn, endWorkerTurn, rejectCancelledReply } = require('./worker-control');
const { classifyProviderError } = require('./provider-errors');
async function runAssignment(c, assignment, attempt) {
  const st = c.st, workerId = assignment.workerId, ref = { runId: c.runId, expectedRunId: c.runId, epoch: c.model.epoch, attemptId: attempt.attemptId };
  const ids = c.model.refsFor(attempt.attemptId), marker = protocol.markerFor(c.runId, workerId, ++st.turns.worker), listeners = [];
  let session, journal, result, error, control;
  let requestEvidence, replyEvidence, rejectedReplyEvidence, streamEvidence, sent = false, laneResult = {}, resent = 0;
  const started = Date.now(), trail = [], metric = st.metrics.turns.worker; metric.calls++;
  const on = (event, fn) => { session.on(event, fn); listeners.push(() => session.off(event, fn)); };
  const readOnly = assignment.workspaceMode === 'read_only';
  const body = protocol.workerMessage({ marker, task: assignment.objective + '\n\nASSIGNMENT ' + assignment.assignmentId + ' / ' + workerId + (readOnly ? ': read-only analysis. Preserve every input file; return your measured observations in your reply.' : ': write only in your current lane, never another Worker directory or branch; App preserves your candidate and integrates after Lead acceptance. Baseline ' + assignment.lane?.baseHead + '. Lane resources: ' + JSON.stringify(assignment.lane?.policy)) + ' Never write a control decision.', first: true, mode: c.mode, scope: c.scope, environment: c.environment });
  try {
    await c.waitForAutomation(); if (c.stopRequested || c.ac.signal.aborted) throw Object.assign(new Error('batch stopped before dispatch'), { cancelled: true, notSent: true });
    if (c.batchHalt) throw Object.assign(new Error('another Worker of this batch failed: ' + c.batchHalt.message), { cancelled: true, notSent: true });
    session = c.workerRegistry.acquire(workerId, assignment.assignmentId); c.registerWorkerUsage(workerId, session);
    const before = await tree.manifest(c, assignment.workspace); assignment.inputFingerprint = before.fingerprint;
    if (assignment.lane?.baseline && before.fingerprint !== assignment.lane.baseline.fingerprint) throw Object.assign(new Error('人工接管/等待之后lane输入已改变，未派发'), { notSent: true });
    c.model.setAttempt(attempt, 'STARTING'); attempt.marker = marker; c.saveState(); c.assertPersistence();
    control = beginWorkerTurn(c, assignment, attempt, session);
    const metadata = { role: 'worker', marker, logicalId: `${c.runId}:assignment:${assignment.assignmentId}:${attempt.attemptId}` };
    requestEvidence = c.archiveEvidence(body, { ...metadata, sourceEvent: 'message_sent', kind: 'submitted_message', logicalId: metadata.logicalId + ':request' }); c.assertPersistence();
    c.emitEvent('message_sent', { role: 'worker', marker, ...ids, evidence: requestEvidence, text: body.slice(0, 20000) });
    journal = new PublicEventJournal(c.evidence, { ...metadata, sourceEvent: 'public_events', logicalId: metadata.logicalId + ':public' }, {
      onMismatch: observation => c.emitEvent('native_output_mismatch', { ...observation, role: 'worker', marker, ...ids }),
    });
    on('public_event', e => { try { journal.append(e); } catch (e) { c.recordStorageFailure(e, { sourceEvent: 'public_events', ...ids }); } });
    on('turn_policy', policy => { try { c.recordNativePolicyReceipt('worker', policy, ids); } catch (e) { c.recordStorageFailure(e, { sourceEvent: 'native_turn_policy', ...ids }); } });
    on('progress', p => { try { journal.record({ kind: 'progress', ...p }); } catch (e) { c.recordStorageFailure(e, { sourceEvent: 'public_events', ...ids }); } if (p.step) { trail.push(p.step); if (trail.length > 40) trail.shift(); } c.emitEvent('agent_progress', { role: 'worker', text: p.text, ...ids, evidence_source_id: journal.sourceId, public_event_id: journal.lastEventId }); });
    on('receipt', r => { if (r.marker === marker && resent && attempt.launchReceipt) { c.emitEvent('dispatch_receipt', { role: 'worker', marker, ...ids, sent: r.sent, resend: resent, accepted: false, code: 'provider_busy_resend', native_session_id: r.nativeSessionId || null, native_turn_id: r.nativeTurnId || null }); return; }
      if (r.marker !== marker || attempt.launchReceipt) return; try { const receipt = c.model.receipt(ref, r); if (receipt.accepted) { sent = r.sent; attempt.nativeSessionId = r.nativeSessionId || null; } c.emitEvent('dispatch_receipt', { role: 'worker', marker, ...ids, sent: r.sent, accepted: receipt.accepted, code: receipt.code || null, native_session_id: r.nativeSessionId || null, native_turn_id: r.nativeTurnId || null }); c.saveState(); } catch (e) { c.recordStorageFailure(e, { sourceEvent: 'dispatch_receipt', ...ids }); } });
    on('usage', () => { c.watchBudget('worker'); c.reportLive(); });
    const wait = (kind, on) => c.batchNativeWait(marker + ':' + kind, Boolean(on), workerId);
    on('dialog_wait', w => wait('send', w.on)); on('attention', value => wait('attention', value));
    on('not_typed', w => { if (w.marker !== marker) return; const evidence = c.archiveEvidence(w.screen || '', { ...metadata, sourceEvent: 'terminal_input_missing', kind: 'terminal_screen', logicalId: `${metadata.logicalId}:not-typed:${w.retrying ? 1 : 2}` });
      c.emitEvent('terminal_input_missing', { role: 'worker', marker, ...ids, retrying: Boolean(w.retrying), evidence, screen_tail: String(w.screen || '').split('\n').filter(l => l.trim()).slice(-12).join('\n') }); });
    on('audit', a => c.recordGuardBlock(a, 'worker', { worker_id: workerId, ...ids }));
    on('policy_violation', v => c.emitEvent('boundary_violation', { role: 'worker', kind: 'native_delegation', ...v, ...ids }));
    if (session.attention) wait('attention', true);
    c.emitEvent('executor_started', { round: st.round, task: assignment.objective, marker, workspace: assignment.workspace, ...ids });
    // a provider at capacity ends the turn, not the assignment: wait, then send the same task again in the same session
    for (let busy = 0; ; busy++) {
      const message = (busy ? protocol.FEEDBACK.providerBusy() : '') + body;
      // a resend is its own submitted message: archived and shown, while the attempt keeps its first launch receipt
      if (busy) { const resend = c.archiveEvidence(message, { ...metadata, sourceEvent: 'message_sent', kind: 'submitted_message', logicalId: metadata.logicalId + ':request:resend-' + busy }); c.assertPersistence(); c.emitEvent('message_sent', { role: 'worker', marker, ...ids, resend: busy, evidence: resend, text: message.slice(0, 20000) }); }
      st.workerUsage[workerId].submitted = true; // from here on the seat may have used tokens
      try { result = await session.submit(message, { marker, timeoutMs: c.workerTimeoutMs, signal: control.signal, readOnly }); break; } catch (e) {
        classifyProviderError(e);
        const free = !c.stopRequested && !control.cancelRequested && !control.signal.aborted;
        if (e.overloaded && free && busy < c.providerBusyWaitsMs.length && await c.waitProviderBusy(workerId, e, busy, control.signal)) { resent = busy + 1; continue; }
        throw e;
      }
    }
    rejectCancelledReply(c, control, result);
    if (!attempt.launchReceipt) { const receipt = c.model.receipt(ref, { sent: true, detail: 'native completion confirms submission', nativeTurnId: result.payload?.id || null }); sent = receipt.accepted; }
    const native = session.agentRef?.(), payload = result.payload || {};
    // Claude's Stop names its session, agy's Stop its conversation (see AgyWatcher); Codex: the app-server thread the terminal shows
    const same = session.engine === 'claude' ? payload.session_id === native?.id : session.engine === 'agy' ? Boolean(native?.id) && payload.conversation_id === native.id : session.terminalThread === native?.id;
    if (!same) {
      rejectedReplyEvidence = c.archiveEvidence(result.text || '', { ...metadata, role: 'unbound', sourceEvent: 'reply_rejected', kind: 'rejected_public_reply', logicalId: metadata.logicalId + ':rejected-reply' });
      result = null; c.assertPersistence(); throw Object.assign(new Error('Worker reply is not bound to its native session'), { boundary: true });
    }
    const callback = c.model.checkCallback(ref); if (!callback.ok) { c.model.late(ref, callback, { kind: 'native_completion' }); throw Object.assign(new Error('stale native result refused: ' + callback.code), { infrastructure: true }); }
    replyEvidence = c.archiveEvidence(result.text || '', { ...metadata, sourceEvent: 'agent_reply', kind: 'public_reply', logicalId: metadata.logicalId + ':reply' }); c.assertPersistence();
    c.emitEvent('native_turn', { role: 'worker', ...ids, engine: session.engine, thread: native.id, terminal_thread: session.engine === 'claude' ? session.launch.sessionId : session.engine === 'agy' ? native.id : session.terminalThread, turn: payload.id || null, transport: session.engine === 'codex' ? 'app-server' : 'terminal', same_session: same });
    c.verifyObserved('worker', session, workerId, { readOnly: assignment.workspaceMode === 'read_only' });
    if (assignment.workspaceMode === 'read_only' && (await tree.manifest(c, assignment.workspace)).fingerprint !== before.fingerprint) throw Object.assign(new Error('read-only assignment changed its input tree; result is not accepted'), { boundary: true });
    if (!readOnly) laneResult = await finalizeLane(c, assignment, attempt);
  } catch (e) {
    if (!session) e.notSent = true;
    if (control?.cancelRequested || control?.batchHalted) e.cancelled = true;
    error = e;
  }
  finally {
    endWorkerTurn(c, control);
    for (const detach of listeners) detach();
    if (journal) try { streamEvidence = journal.end(); c.emitEvent('public_events', { role: 'worker', marker, count: journal.count, evidence: streamEvidence, ...ids }); } catch (e) { journal.abort(); c.recordStorageFailure(e, { sourceEvent: 'public_events', ...ids }); error ||= e; }
    c.batchNativeWait(marker + ':send', false, workerId); c.batchNativeWait(marker + ':attention', false, workerId);
    if (session) { c.workerRegistry.release(workerId, assignment.assignmentId); try { await c.account('worker', { session, usageKey: workerId === 'worker-1' ? 'worker' : workerId, workerId }); } catch (e) { error ||= e; } }
    const elapsed = Date.now() - started; metric.durationMs += elapsed; st.seconds.worker += elapsed / 1000;
    if (error) { if (error.cancelled || c.stopRequested) metric.cancelled++; else metric.failed++; } else metric.completed++;
  }
  const status = control?.cancelRequested ? 'CANCELLED' : !error ? 'COMPLETED' :
    attempt.launchReceipt?.sent === false || error.notSent ? 'FAILED' :
      c.stopRequested || c.budgetHit || error.cancelled ? 'CANCELLED' :
        error.boundary || error.code === 'failure' ? 'FAILED' : 'UNKNOWN';
  if (!attempt.launchReceipt && error?.notSent) {
    const receipt = c.model.receipt(ref, { sent: false, detail: error.message });
    c.emitEvent('dispatch_receipt', { role: 'worker', marker, ...ids, sent: false, accepted: receipt.accepted, code: 'not_dispatched_before_native_submit', detail: error.message });
  }
  if (!['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(attempt.status)) c.model.finish(ref, status, error?.message || 'native turn completed');
  const fullReport = result?.text?.trim() || 'App-generated factual report: no bound Worker report. ' + JSON.stringify({ status, sent, error: error?.message || null, nativeSession: session?.agentRef?.() || null });
  if (!replyEvidence) replyEvidence = c.archiveEvidence(fullReport, { sourceEvent: 'executor_finished', role: 'app', kind: 'app_factual_report', logicalId: `${c.runId}:assignment:${assignment.assignmentId}:${attempt.attemptId}:fallback` });
  const report = fullReport.length > 20000 ? fullReport.slice(0, 20000) + '\n[预览截断；完整报告见 ' + replyEvidence?.ref + ']' : fullReport;
  const value = { ...ids, ...laneResult, round: st.round, status, ok: status === 'COMPLETED', report, reportProducer: result?.text?.trim() ? 'worker' : 'app', reportEvidence: replyEvidence, rejectedReplyEvidence: rejectedReplyEvidence || null, publicEvidence: streamEvidence, requestEvidence, trail, seconds: (Date.now() - started) / 1000, error: error?.message || null, workspace: assignment.workspace, inputFingerprint: assignment.inputFingerprint || null };
  assignment.result = value; c.emitEvent('executor_finished', { ...value, report_producer: value.reportProducer, report_evidence: replyEvidence, attempt_status: status }); c.saveState();
  // the same errors that end a single-Worker run end the batch, once every sibling's result is collected
  if (c.storageFailure || ['storage', 'boundary', 'modelMismatch', 'quota', 'account', 'sandbox'].some(flag => error?.[flag])) value.fatalError = error || Object.assign(new Error('batch evidence storage failed'), { storage: true });
  return value;
}
module.exports = { runAssignment };
