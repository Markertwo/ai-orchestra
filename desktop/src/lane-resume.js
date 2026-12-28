'use strict';
// An interrupted run with a write-lane plan used to be refused outright, even when nothing about the plan was unknown. Two stages are
// now resumed after checking the repository:
// - unsent: the plan was prepared (or being prepared) and no Worker attempt of it exists: the batch never ran. HEAD must still be
//   the plan's base; W1 goes back to the branch it was on and the plan is abandoned, as for a batch sent back before dispatch.
// - final review: the accepted results were published to the delivery tree (HEAD is the integration commit, the tree is clean)
//   and the Lead's final-tree review was pending; the resumed Lead is told to review that batch again.
// Integrating, publishing, or a plan whose Workers ran without a collected result stays refused: replaying it could lose or
// double work, and the branches and files are kept for a look by hand.
const git = require('./gitops');
const SETTLED = ['reviewed', 'rejected', 'conflict', 'resolved_by_rework'];
const REFUSED = '存在未对账的工作区lane/集成事务，已保留分支与文件；先核对实际HEAD、产物和报告，不能自动重放合流';

function stage(st, plan) {
  if (SETTLED.includes(plan.status) || (plan.status === 'abandoned' && !plan.restoreFailure)) return 'settled';
  const ids = new Set((st.model?.assignments || []).filter(a => a.lane?.planId === plan.id).map(a => a.assignmentId));
  const ran = (st.model?.attempts || []).some(a => ids.has(a.assignmentId));
  if (['preparing', 'ready'].includes(plan.status) && !ran) return 'unsent';
  if (plan.status === 'awaiting_final_review' && plan.integrationHead) return 'final_review';
  return 'unknown';
}

// null when every plan is settled or in a stage resumed safely at this HEAD
async function laneResumeProblem(ws, st, head) {
  for (const plan of Object.values(st.lanePlans || {})) {
    const kind = stage(st, plan);
    if (kind === 'unknown') return REFUSED;
    if (kind === 'unsent' && head !== plan.baseHead) return '中断时有一批尚未派发的lane任务，但工作目录已离开它的基线提交；已保留分支与文件，请先核对';
    if (kind === 'final_review' && (head !== plan.integrationHead || !(await git.isClean(ws)))) return '中断时合流结果正等待最终审查，但工作目录已不是合流后的状态；已保留分支与文件，请先核对';
  }
  return null;
}

// Settles the resumable plans before the resumed Lead's first turn; says what the Lead needs to know.
async function settleLanesOnResume(c) {
  const st = c.st, unsent = [], finalReview = [];
  const { abandonPlan } = require('./workspace-coordinator');
  for (const plan of Object.values(st.lanePlans || {})) {
    const kind = stage(st, plan);
    const batchIds = [...new Set((st.model?.assignments || []).filter(a => a.lane?.planId === plan.id).map(a => a.batchId))];
    if (kind === 'unsent') {
      await abandonPlan(c, plan, new Error('the run was interrupted before this batch was sent'));
      const branch = await git.git(c.workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const on = branch.code === 0 ? branch.out.trim() : null;
      if (plan.restoreFailure || (plan.originalBranch && on !== plan.originalBranch)) {
        throw Object.assign(new Error(`中断前准备的lane没能退回原分支${plan.originalBranch ? ` ${plan.originalBranch}` : ''}（${plan.restoreFailure || `当前在 ${on || '游离HEAD'}`}）；已保留分支与文件，请先核对`), { resumeRefused: true });
      }
      unsent.push(...batchIds);
    } else if (kind === 'final_review') {
      for (const id of batchIds) { const batch = st.model.batches.find(b => b.batchId === id); if (batch && batch.status !== 'collected') batch.status = 'collected'; }
      finalReview.push({ batchIds, head: plan.integrationHead, files: Object.keys(plan.integratedFiles || {}) });
    }
  }
  if (unsent.length && Array.isArray(st.ledger)) require('./explore').forgetUnsent(st.ledger, st.round);
  return { unsent, finalReview };
}

function laneResumeNote({ unsent, finalReview }) {
  const parts = [];
  if (unsent.length) parts.push(`Batch ${unsent.join(', ')} had been prepared but was never sent to any Worker when the interruption happened: nothing of it ran. ` +
    'The App gave it back (W1 is on its original branch again, the extra seats are closed). Propose it again if it is still the right next step.');
  for (const f of finalReview) parts.push(`The accepted results of batch ${f.batchIds.join(', ')} had been integrated into the delivery tree (commit ${f.head}) and awaited your ` +
    `final-tree review when the interruption happened. Read the actual final files${f.files.length ? ` (${f.files.join(', ')})` : ''} with native tools and review batch ${f.batchIds.join(', ')} again.`);
  return parts.length ? '\n\n' + parts.join('\n\n') : '';
}

module.exports = { stage, laneResumeProblem, settleLanesOnResume, laneResumeNote };
