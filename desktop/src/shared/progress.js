// Shared by the main process and the renderer: progress is derived from recorded events, so reloads and chat switches agree.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./conclusion'));
  else root.OrchProgress = factory(root.OrchConclusion);
})(typeof window === 'object' ? window : globalThis, function (conclusions) {
  'use strict';
  const { conclusionOf } = conclusions;
  const STATES = ['pending', 'in_progress', 'completed'];
  const clean = (s, max = 240) => typeof s === 'string' ? s.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, max) : '';
  function normalizePlan(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 40).flatMap((p) => {
      if (!p || typeof p !== 'object') return [];
      const step = clean(p.step || p.content);
      if (!step || !STATES.includes(p.status)) return [];
      const m = p.estimated_minutes;
      return [{ step, status: p.status, estimated_minutes: typeof m === 'number' && Number.isFinite(m) && m > 0 && m <= 10080 ? m : null }];
    });
  }
  function createProgress() {
    return { plan: [], taskPlan: [], activity: null, stage: null, round: 0, status: 'idle', updatedAt: null,
      estimateSeconds: null, estimateAt: null, pausedAt: null, pausedMs: 0, waits: {}, task: '', conclusion: null, seq: 0 };
  }
  const timeOf = (e, now) => Number.isFinite(Date.parse(e.ts)) ? Date.parse(e.ts) : now;
  function wait(p, key, on, at) {
    if (on) p.waits[key] = true; else delete p.waits[key];
    const paused = Object.keys(p.waits).length > 0;
    if (paused && p.pausedAt === null) p.pausedAt = at;
    if (!paused && p.pausedAt !== null) { p.pausedMs += Math.max(0, at - p.pausedAt); p.pausedAt = null; }
  }
  function reduceProgress(p, e, now = Date.now()) {
    if (!p) p = createProgress();
    if (!e) return p;
    const at = timeOf(e, now);
    switch (e.type) {
      case 'run_started': p = createProgress(); p.status = 'running'; p.updatedAt = at; break;
      case 'run_resumed':
        p.status = 'running'; p.stage = 'lead'; p.taskPlan = []; p.activity = null; p.conclusion = null;
        // Time spent with the app closed is unknown. The next lead decision supplies a fresh estimate.
        p.estimateSeconds = null; p.estimateAt = null; p.pausedMs = 0; p.pausedAt = null; p.waits = {}; break;
      case 'round_started': p.round = e.round; break;
      case 'leader_started': p.stage = 'lead'; p.activity = { role: 'lead', text: p.plan.length ? '正在审查结果、更新计划' : '正在读取项目、制定计划', at }; break;
      case 'leader_decision': {
        if (e.plan && normalizePlan(e.plan).length) {
          p.plan = normalizePlan(e.plan);
          const remaining = p.plan.filter((s) => s.status !== 'completed');
          p.estimateSeconds = remaining.length && remaining.every((s) => s.estimated_minutes !== null)
            ? remaining.reduce((sum, s) => sum + s.estimated_minutes * 60, 0) : null;
          p.estimateAt = at; p.pausedMs = 0;
          if (p.pausedAt !== null) p.pausedAt = at;
        }
        if (e.decision === 'delegate') p.task = clean(e.title || e.task, 500);
        if (e.decision === 'done') p.stage = 'verify';
        break;
      }
      case 'executor_started':
        p.stage = 'worker'; p.taskPlan = []; p.activity = { role: 'worker', text: '正在执行领导交办的任务', at };
        p.task = p.task || clean(e.task, 500); wait(p, 'person', false, at); break;
      case 'executor_finished': p.activity = { role: 'worker', text: e.ok ? '本轮执行结束，等待提交和验收' : '本轮执行遇到问题，等待领导处理', at }; break;
      case 'commit': p.stage = 'verify'; break;
      case 'verify_started': p.stage = 'verify'; p.activity = { role: 'app', text: '正在运行验收', at }; break;
      case 'verify_result': p.activity = { role: 'app', text: e.status === 'pass' ? '验收通过' : e.status === 'fail' ? '验收未通过，等待领导安排修复' : '未设置验收命令，交由领导审查', at }; break;
      case 'strategy_proposals': case 'awaiting_confirmation': case 'awaiting_answer':
        p.stage = 'confirm'; wait(p, 'person', true, at); break;
      case 'strategy_selected': case 'person_answered': case 'task_rejected':
        wait(p, 'person', false, at); p.stage = 'lead'; break;
      case 'terminal_attention': if (p.status === 'running') wait(p, e.role, Boolean(e.on), at); break;
      case 'agent_progress':
        if (!['lead', 'worker'].includes(e.role)) break;
        if (e.role === 'worker' && Array.isArray(e.plan)) p.taskPlan = normalizePlan(e.plan);
        if (clean(e.text)) p.activity = { role: e.role, text: clean(e.text, 500), at };
        break;
      case 'run_finished': case 'run_aborted': case 'resume_refused': case 'run_held':
        p.status = e.type === 'run_finished' ? e.status : e.type === 'run_held' ? 'held' : 'stopped'; p.stage = null;
        p.conclusion = conclusionOf({ status: p.status, verdict: e.verdict, outcome: e.outcome });
        p.waits = {}; p.pausedAt = null;
        p.estimateSeconds = null; p.estimateAt = null;
        // Only the app's accepted completion ends the plan; a failed run retains unfinished steps.
        if (e.status === 'done' && p.conclusion.code !== 'not_done') {
          p.plan = p.plan.map((s) => ({ ...s, status: 'completed' }));
          p.taskPlan = p.taskPlan.map((s) => ({ ...s, status: 'completed' }));
        }
        break;
      default: return p;
    }
    p.updatedAt = at;
    if (Number.isSafeInteger(e.seq)) p.seq = Math.max(p.seq || 0, e.seq);
    return p;
  }
  function formatRemaining(seconds) {
    if (!(seconds > 0)) return '估算中';
    if (seconds < 60) return '<1m';
    const m = Math.ceil(seconds / 60);
    return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`;
  }
  function remaining(p, now = Date.now()) {
    if (p.status === 'done') return { text: p.conclusion && p.conclusion.code !== 'accepted' ? '已结束' : '已完成', paused: false };
    if (p.status !== 'running') return { text: p.status === 'idle' ? '—' : p.status === 'held' ? '已暂停' : '已结束', paused: false };
    const paused = p.pausedAt !== null;
    if (p.estimateSeconds === null || p.estimateAt === null) return { text: '估算中', paused };
    const elapsed = Math.max(0, ((paused ? p.pausedAt : now) - p.estimateAt - p.pausedMs) / 1000);
    const seconds = p.estimateSeconds - elapsed;
    return { text: seconds > 0 ? formatRemaining(seconds) : '重新估算中', paused };
  }
  return { normalizePlan, createProgress, reduceProgress, remaining, formatRemaining };
});
