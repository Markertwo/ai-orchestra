'use strict';
// Fast mode (快速模式). Measured 2026-10-29 on five tasks with hidden acceptance tests: the Lead's planning, file re-reads and
// item-by-item review cost 3.3x the time and 5.8x the money of Claude Code alone, for the same 87/87 result. The Worker's model
// is what does the work either way; the extra cost was the Lead.
//
// So in fast mode the person's goal goes to the Worker as written (the App writes round 1's decision itself, through the same
// gateway as a Lead reply). The App then runs the checks and looks at the change. The run is done without the Lead when all
// of these hold; otherwise the Lead takes over with its full rules and the first pass as the batch it reviews:
//   - the checks really ran and passed (no checks at all: fast mode is not used, the run starts with the Lead);
//   - the Worker's turn ended normally and its report does not name a step for the person;
//   - nothing outside the scope had to be put back, and the person sent no note (a note waits for the Lead);
//   - at most FAST_MAX_FILES files changed.
// Everything else stays as in every mode: the App runs the checks itself, scope and guard, one commit per round, undo.
const gitops = require('./gitops');

const FAST_MAX_FILES = 10;

const available = (c) => c.mode === 'fast' && c.checkIds().length > 0;

// Round 1's decision, written by the App: the goal as the one requirement and as the Worker's task, every offered check.
function decision(c) {
  const ctx = c.gatewayContext(), goal = String(c.goal || '').trim();
  const raw = {
    protocolVersion: 2, type: 'lead_turn', decisionId: `fast-${ctx.round}`, runId: c.runId, runEpoch: ctx.epoch, roundIndex: ctx.round,
    summary: 'Fast mode: the App handed the goal to the Worker as written; the Lead joins only if the App checks or the change need it.',
    title: '快速模式：执行者直接完成目标',
    ...(ctx.firstTurn ? { requirements: [{ ref: 'r1', text: goal.slice(0, 500), kind: 'required', sourceMessageIds: [ctx.messageIds[0]] }] } : {}),
    action: { kind: 'delegate_batch', reason: 'fast mode', checks: ctx.checkIds,
      assignments: [{ worker: { kind: 'existing', workerId: 'worker-1' }, objective: goal, requirementIds: ctx.firstTurn ? ['r1'] : ctx.requirementIds }] },
  };
  return c.gateway.read('```orchestra\n' + JSON.stringify(raw) + '\n```', ctx);
}

// After the Worker's turn: may the run end without the Lead? Returns { accept, reasons, files }.
async function judge(c) {
  const st = c.st, last = st.fastRound || {}, reasons = [];
  const v = st.lastVerify;
  if (!v || v.status !== 'pass') reasons.push(v && v.status === 'fail' ? 'the App checks failed' : 'no App check result');
  if (!last.ok) reasons.push('the Worker turn did not end normally');
  if (last.needsPerson) reasons.push('the Worker report names a step for the person');
  if (last.reverted) reasons.push(`${last.reverted} change(s) outside the scope were put back`);
  if (st.notes && st.notes.length) reasons.push('the person sent a note during the run');   // handed to the Lead with its next message
  let files = [];
  try { files = (await gitops.git(c.workspace, ['diff', '--name-only', st.fastBase, st.checkpointHead, '--'])).out.split(/\r?\n/).filter(Boolean); } catch { reasons.push('the change could not be measured'); }
  if (files.length > FAST_MAX_FILES) reasons.push(`${files.length} files changed (more than ${FAST_MAX_FILES})`);
  return { accept: reasons.length === 0, reasons, files };
}

// The Worker's report names a step for the person (see protocol: "NEEDS THE PERSON:"), unless it says there is none.
function needsPerson(report) {
  const m = /NEEDS THE PERSON:\s*([^\n]*)/i.exec(String(report || ''));
  return Boolean(m && m[1].trim() && !/^(none|nothing|n\/a|无|没有|-|—)[\s.。]*$/i.test(m[1].trim()));
}

// The Lead takes over: its first message (the rules it never saw) followed by the result of the first pass.
function escalation(c, reasons) {
  return `${c.st.fastLeadFirst}\n\nFAST MODE: the App handed the goal above to the Worker as written, without a plan, and it has done a first ` +
    `pass. You were called because ${reasons.join('; ')}. Review that pass like any batch result, then decide: rework, ask, or done.\n\n` +
    String(c.st.prompt || '').replace(/^\{\{MARKER\}\}\n/, '');   // one marker: only the first {{MARKER}} is filled in at sending
}

// Called at the start of each Lead phase while fast mode is still App-driven. Returns { outcome } (the run ends),
// { decision } (round 1, written by the App) or null (the Lead decides from now on; its prompt is ready).
async function step(c) {
  const st = c.st;
  if (st.fastBase === undefined) {
    if (!available(c)) return handOver(c, 'fast_unavailable', 'no check is available to accept the work by, so the Lead plans and reviews as usual', null);
    const r = decision(c);
    if (!r.ok) return handOver(c, 'fast_unavailable', `the App could not write round 1 (${r.error.code}: ${r.error.message}): the Lead plans as usual`, null);
    st.fastLeadFirst = st.prompt;
    st.fastBase = st.checkpointHead;
    c.emitEvent('notice', { level: 'info', code: 'fast_mode', message: 'fast mode: the goal goes to the Worker as written; the Lead joins only if the App checks or the change need it' });
    return { decision: r.decision };
  }
  const j = await judge(c);
  if (j.accept) {
    c.emitEvent('fast_accepted', { round: st.round, files: j.files.length });
    return { outcome: { status: 'done', text: `done (fast mode: the App checks passed, ${j.files.length} file(s) changed, no Lead review)` } };
  }
  return handOver(c, 'fast_escalated', `the Lead reviews the first pass: ${j.reasons.join('; ')}`, j.reasons);
}

function handOver(c, code, message, reasons) {
  c.st.fastEscalated = true;
  if (reasons) c.st.prompt = escalation(c, reasons);
  c.emitEvent('notice', { level: code === 'fast_escalated' ? 'warn' : 'info', code, ...(reasons ? { reasons } : {}), message });
  c.saveState();
  return null;
}

module.exports = { FAST_MAX_FILES, available, decision, judge, needsPerson, escalation, step };
