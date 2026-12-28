'use strict';
const { PublicEventJournal } = require('./public-events');
function watchCancelledPublicEvents(conductor, entry) {
  const listener = event => {
    if (!entry.cancelRequested || !entry.finished) return;
    try {
      entry.lateJournal ||= new PublicEventJournal(conductor.evidence, { role: 'unbound',
        sourceEvent: 'post_cancel_public_events', logicalId: `${entry.runId}:${entry.attemptId}:post-cancel-public` });
      entry.lateJournal.append(event);
    } catch (error) {
      conductor.recordStorageFailure(error, { sourceEvent: 'post_cancel_public_events' });
    }
  };
  entry.session.on('public_event', listener);
  entry.detachLate = () => entry.session.off('public_event', listener);
}
function finishWorkerCapture(conductor, entry) {
  if (!entry) return;
  if (!entry.cancelRequested) {
    entry.detachLate?.();
    return;
  }
  entry.finished = true;
  (conductor.cancelledWorkerTurns ||= new Map()).set(entry.attemptId, entry);
}
async function collectWorkerCancellations(conductor, assignments) {
  const ids = new Set(assignments.map(assignment => assignment.assignmentId));
  for (const [key, entry] of conductor.cancelledWorkerTurns || []) {
    if (!ids.has(entry.assignmentId)) continue;
    let retired = false;
    try {
      if (entry.workerId !== 'worker-1') retired = await conductor.workerRegistry.retire(entry.workerId);
    } catch (error) {
      conductor.st.batchNeedsReconciliation = true;
      conductor.emitEvent('notice', { level: 'error', code: 'worker_retirement_failed', workerId: entry.workerId,
        message: error.message });
    } finally {
      entry.detachLate?.();
      const evidence = entry.lateJournal ? entry.lateJournal.end() : null;
      conductor.assertPersistence();
      conductor.emitEvent('worker_cancel_collected', { runId: entry.runId, epoch: entry.epoch,
        workerId: entry.workerId, assignmentId: entry.assignmentId, attemptId: entry.attemptId,
        retired, primarySessionRetained: true, targetIsPrimary: entry.workerId === 'worker-1',
        latePublicEvents: entry.lateJournal?.count || 0, evidence, attribution: 'unbound_after_cancel' });
      conductor.cancelledWorkerTurns.delete(key);
    }
  }
}
// `keep`: extra seats a batch being prepared names explicitly; they stay open. A seat that failed to start has no process to
// close and keeps its 'failed' state (and its startup diagnosis).
async function retireCollectedWorkers(conductor, { keep = [] } = {}) {
  if (!conductor.workerRegistry?.enabled || conductor.workerRegistry.stopped) return [];
  const failures = [];
  for (const slot of conductor.workerRegistry.snapshot().slots) {
    if (slot.workerId === 'worker-1' || keep.includes(slot.workerId) || slot.currentAssignment || !['idle', 'exited'].includes(slot.lifecycle)) continue;
    try {
      const retired = await conductor.workerRegistry.retire(slot.workerId);
      if (retired) conductor.emitEvent('worker_retired', { workerId: slot.workerId, afterCollection: true,
        primarySessionRetained: true, candidateDataRetained: true });
    } catch (error) {
      failures.push({ workerId: slot.workerId, error: error.message });
      conductor.emitEvent('notice', { level: 'error', code: 'worker_retirement_failed', message: error.message,
        workerId: slot.workerId });
    }
  }
  return failures;
}
module.exports = { watchCancelledPublicEvents, finishWorkerCapture, collectWorkerCancellations, retireCollectedWorkers };

