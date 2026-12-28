'use strict';
const crypto = require('node:crypto');
const { watchCancelledPublicEvents, finishWorkerCapture } = require('./worker-cancellation');
const failure = message => Object.assign(new Error(message), { code: 'worker_control_stale' });
function beginWorkerTurn(conductor, assignment, attempt, session) {
  conductor.workerTurnControls ||= new Map();
  if (conductor.workerTurnControls.has(assignment.workerId)) throw failure('该 Worker 已有活动任务');
  const abort = new AbortController();
  const entry = { runId: conductor.runId, epoch: conductor.model.epoch, workerId: assignment.workerId,
    assignmentId: assignment.assignmentId, attemptId: attempt.attemptId, abort, cancelRequested: false,
    signal: AbortSignal.any([conductor.ac.signal, abort.signal]), session,
    nativeSessionId: session.agentRef?.()?.id || null, marker: attempt.marker };
  conductor.workerTurnControls.set(assignment.workerId, entry);
  watchCancelledPublicEvents(conductor, entry);
  return entry;
}
function endWorkerTurn(conductor, entry) {
  finishWorkerCapture(conductor, entry);
  if (entry && conductor.workerTurnControls?.get(entry.workerId) === entry) conductor.workerTurnControls.delete(entry.workerId);
}
function activeWorkerTurns(conductor) {
  return [...(conductor.workerTurnControls?.values() || [])].map(entry => ({
    runId: entry.runId, epoch: entry.epoch, workerId: entry.workerId,
    assignmentId: entry.assignmentId, attemptId: entry.attemptId, cancelRequested: entry.cancelRequested,
  }));
}
function stopWorker(conductor, input) {
  if (!conductor.workerRegistry?.enabled || conductor.ac.signal.aborted || input?.runId !== conductor.runId ||
      input?.epoch !== conductor.model.epoch) {
    throw failure('当前没有可单独停止的多 Worker 任务');
  }
  if (!/^[a-zA-Z0-9._:-]{1,64}$/.test(input.requestId || '')) throw failure('缺少操作身份');
  const fields = ['runId', 'epoch', 'workerId', 'assignmentId', 'attemptId'];
  const identity = JSON.stringify(fields.map(key => input[key]));
  const key = 'stop:' + input.requestId;
  const previous = conductor.st.workerControlReceipts?.[key];
  if (previous) {
    if (previous.identity !== identity) throw failure('停止操作不能用于其他任务');
    return previous;
  }
  const entry = conductor.workerTurnControls?.get(input.workerId);
  if (!entry || fields.some(field => entry[field] !== input[field])) throw failure('Worker 任务已变化，请重新查看');
  if (entry.cancelRequested) return entry.receipt;
  if (!entry.nativeSessionId || entry.session.agentRef?.()?.id !== entry.nativeSessionId ||
      (entry.session.pending && entry.session.pending.marker !== entry.marker)) throw failure('原生任务身份已变化，未发送中断');
  const receipt = { v: 1, action: 'stop_worker', ...Object.fromEntries(fields.map(field => [field, input[field]])),
    requestId: input.requestId, identity, requestedAt: new Date().toISOString(), preservesRequirements: true,
    primarySessionRetained: true, targetIsPrimary: input.workerId === 'worker-1' };
  receipt.messageId = conductor.personMessage('worker_stop', JSON.stringify(receipt));
  (conductor.st.workerControlReceipts ||= {})[key] = receipt;
  conductor.saveState();
  conductor.assertPersistence();
  entry.cancelRequested = true;
  entry.receipt = receipt;
  entry.abort.abort(failure('用户停止了这个 Worker 的当前任务'));
  conductor.emitEvent('worker_stop_requested', receipt);
  return receipt;
}
function rejectCancelledReply(conductor, entry, result) {
  if (!entry?.cancelRequested) return;
  const evidence = conductor.archiveEvidence(result?.text || '', { role: 'unbound', sourceEvent: 'late_worker_result',
    kind: 'cancelled_worker_reply', logicalId: `${entry.runId}:${entry.attemptId}:cancelled:${crypto.randomUUID()}` });
  conductor.assertPersistence();
  conductor.emitEvent('late_worker_result', { ...activeWorkerTurns(conductor).find(turn => turn.attemptId === entry.attemptId),
    reason: 'person_cancelled_current_attempt', evidence });
  throw Object.assign(new Error('用户停止之后的 Worker 回复保留为证据，不接受为完成'), { cancelled: true });
}
module.exports = { beginWorkerTurn, endWorkerTurn, activeWorkerTurns, stopWorker, rejectCancelledReply };

