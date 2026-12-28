'use strict';
// "done" right after a passing check ran the same checks again on the same files: a whole test suite paid twice for a read-only
// review, and a suite that rewrites a declared output could undo the Lead's read proof of it. The final check reuses the last one
// only when nothing it measured can have changed since:
// - it passed, on a clean tree, changed no file and was not stopped by its time limit, and it is the run's own (not requested);
// - the files (HEAD and the fingerprint of the tracked files and declared outputs) are those it started on;
// - no Worker ran and the Lead chose no other checks since, and no check since changed a file or ran on an unclean tree;
// - it ended at most REUSE_MS ago (checks that read the clock, the network or other outside state are run again after that).
// Otherwise, and whenever no check is configured, the on_done check runs as before.
const { captureTree } = require('./delivery-evidence');
const REUSE_MS = 30 * 60 * 1000;

async function reusable(c) {
  const last = c.st.lastVerify;
  if (!c.verify || !last || last.status !== 'pass' || last.treeClean !== true || last.touched?.length || last.timedOut || !last.evidenceId || !last.snapshotFingerprint) return null;
  const { eventsOf } = require('./lead-read-verification');
  const measured = eventsOf(c, ['verify_result']).findLast(e => e.evidence_id === last.evidenceId);
  if (!measured || !(Date.now() - Date.parse(measured.ts) <= REUSE_MS)) return null;
  if (eventsOf(c, ['executor_started', 'executor_finished', 'checks_chosen', 'verify_result'], { after: measured.seq })
    .some(e => e.type !== 'verify_result' || e.tree_clean !== true || e.touched?.length)) return null;
  const now = await captureTree(c.workspace, c.declaredArtifacts());
  return now.head === last.head && now.fingerprint === last.snapshotFingerprint ? { last, measured } : null;
}

async function finalVerify(c) {
  await c.waitForAutomation();
  const found = await reusable(c);
  if (!found) return c.verifyStep('on_done', c.st.round);
  const { last, measured } = found, round = c.st.round;
  const reusedFrom = { phase: last.phase, round: last.round, evidenceId: last.evidenceId, seq: measured.seq };
  const rec = { ...last, phase: 'on_done', round, durationMs: 0, reusedFrom };
  c.st.verifyRuns.push(rec); c.st.lastVerify = rec;
  c.emitEvent('verify_result', { phase: 'on_done', round, status: rec.status, output: measured.output || '', attachment: rec.attachment, output_evidence: rec.outputEvidence,
    bundle_evidence: rec.bundleEvidence, timed_out: false, tree_clean: true, touched: [], checks: rec.checks, duration_ms: 0, evidence_id: rec.evidenceId,
    reused_from: { phase: reusedFrom.phase, round: reusedFrom.round, evidence_id: reusedFrom.evidenceId, seq: reusedFrom.seq } });
  c.saveState();
  return { ok: true, output: measured.output || '', evidenceId: rec.evidenceId, outputEvidence: rec.outputEvidence, reused: true };
}

module.exports = { finalVerify, reusable, REUSE_MS };
