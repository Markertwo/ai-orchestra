'use strict';
// An agent's account cannot go on (out of quota or credits, or signed out): the run is not ended but held as an interrupted run
// the person continues later (TerminalManager.resumeRun -> Conductor.prepareResume): with the same team once the limit resets,
// or with another engine / model for the role that stopped (resumeRun's `roles`).
//
// Why (runs 2026-11-16..22, a Python data project): six of seven runs ended at a quota of the worker's account. Each lost the turn in flight,
// and its half-done files were taken by the next run as changes from outside the run (`dirty_start`), so the next lead had to
// find out again what they were.
//
// What a hold keeps:
//   - the files the worker's turn changed so far, committed now as the worker's partial work (with the run's trailer; out-of-
//     scope changes are put back first, as after any worker turn);
//   - the worker attempt, closed as FAILED (the provider refused it; what it did is in that commit), so a resume does not call
//     it UNKNOWN;
//   - st.hold: what stopped (kind, role, engine, model), the provider's words, when the limit resets if it says, the commit.
// The run ends as before (finish) for a queued job (the queue has its own wait), while extra Worker seats are open, when the
// resume check would refuse the workspace, or when anything fails while holding.
const gitops = require('./gitops');
const { resetAt } = require('./quota');

async function holdRun(c, outcome) {
  const st = c.st;
  const { kind, role } = outcome.holdable || {};
  if (!kind || !['lead', 'worker'].includes(role) || c.jobContext || !st.checkpointHead || c.storageFailure || c.evidenceError || c.stopRequested) return false;
  if ((c.workerRegistry?.liveCount?.() || 1) > 1) return false;
  try {
    let partial = null;
    if (role === 'worker' && st.phase === 'worker' && !(await gitops.isClean(c.workspace))) {
      await c.enforceScope(st.round, st.checkpointHead);
      const head = (await gitops.snapshot(c.workspace)).head;
      if (!(await gitops.isClean(c.workspace))) partial = await c.commit(st.round, `${kind}: partial work`, head);
      st.checkpointHead = (await gitops.snapshot(c.workspace)).head;
    }
    if (c.attemptRef) {
      c.model.finish(c.attemptRef, 'FAILED', outcome.text);
      c.attemptRef = null;
    }
    // what each terminal reported until now, so the cost so far is in the saved state
    for (const r of ['lead', 'worker']) { try { if (c.usageSeen[r]) await c.account(r, { final: true, ...(r === 'worker' && st.workerUsage?.['worker-1'] ? { workerId: 'worker-1' } : {}) }); } catch { /* a closed terminal has nothing more to say */ } }
    const reset = kind === 'quota' ? resetAt(outcome.text) : null;
    const cfg = c.roles?.[role] || {};
    st.hold = {
      kind, role, engine: cfg.engine || c.sessions?.[role]?.engine || null, model: cfg.model || null,
      message: String(outcome.text || '').slice(0, 2000), resetsAt: reset ? new Date(reset).toISOString() : null,
      at: new Date().toISOString(), phase: st.phase, round: st.round,
      task: role === 'worker' && st.pendingTask ? st.pendingTask.task : null,
      partialCommit: partial && partial.sha ? { sha: partial.sha, diff: partial.diff || '' } : null,
    };
    const problem = await require('./conductor').resumeProblem(c.workspace, st);
    if (problem) { delete st.hold; c.saveState(); return false; }
    c.saveState();
    c.assertPersistence();
    c.emitEvent('run_held', {
      kind, role, engine: st.hold.engine, model: st.hold.model, message: st.hold.message, resets_at: st.hold.resetsAt,
      round: st.round, phase: st.phase, partial_commit: st.hold.partialCommit ? st.hold.partialCommit.sha : null,
    });
    return true;
  } catch (e) {
    delete st.hold;
    try { c.emitEvent('notice', { level: 'warn', code: 'hold_failed', message: `运行没能停在可继续的状态，按原方式结束：${e.message}` }); } catch { /* the run still ends with its report */ }
    return false;
  }
}

// What the resumed lead is told about the hold, and the hold is cleared. `changed`: the roles the person switched on resume.
function holdHandover(st, changed = {}) {
  const h = st.hold;
  if (!h) return '';
  delete st.hold;
  st.quotaWaits = {};
  const what = h.kind === 'quota' ? 'its account hit a usage limit (quota / credits)' : 'its account could not sign in';
  let text = `The run was held because the ${h.role}'s ${h.engine || 'agent'} stopped: ${what}. The provider said: ${h.message}\n`;
  if (h.role === 'worker' && h.task) {
    text += `It stopped during this task:\n${h.task}\n\n` + (h.partialCommit
      ? `The files it had changed by then were committed as ${h.partialCommit.sha} (partial work, not checked):\n${require('./protocol').untrusted('diff', h.partialCommit.diff)}`
      : 'It had not changed any file by then.');
    text += '\n';
  }
  for (const [role, to] of Object.entries(changed)) {
    text += `The person continued the run with another ${role}: ${to.engine}${to.model ? ` (${to.model})` : ''} instead of ${to.from.engine}${to.from.model ? ` (${to.from.model})` : ''}. ` +
      (role === 'worker' ? 'It is a new session that knows nothing of this run: give it the full context a task needs.' : '') + '\n';
  }
  return text + 'Decide the next step from the current workspace; do not assume the stopped task was done.';
}

module.exports = { holdRun, holdHandover };
