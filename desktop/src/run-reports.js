'use strict';
// Recovery uses saved facts only: no model calls, workspace writes, terminal launches or dispatch transitions.
const fs = require('node:fs');
const path = require('node:path');
const { inspectState, ID_PATTERN, atomicWrite } = require('./run-store');
const { writeReport, buildObservationReport } = require('./report');
const { roundsFromState } = require('./round-budget');
const { publicEvidenceFacts, publicEvidenceSources } = require('./run-evidence');

function reportDataFromState(st, { events = [], status, reason, recoverySnapshot = true, runDir } = {}) {
  const c = st.config || {}, last = events.findLast(e => e.type === 'run_finished');
  const outcome = status || last?.status || st.outcome?.status || 'interrupted';
  const facts = Object.values(st.facts?.items || {});
  const measured = { ...(st.usageMeasured || { lead: false, worker: false }) };
  if (Object.values(st.workerUsage || {}).some(seat => !seat.measured)) measured.worker = false;
  return { runId: st.runId, goal: c.goal || '', roles: c.roles || {}, status: outcome,
    selfDevelopment: c.selfDevelopment || null,
    evidenceFacts: publicEvidenceFacts(st.facts?.items), evidenceSources: publicEvidenceSources(runDir),
    leadReadVerifications: st.leadReadVerifications || [], leadReadRepairAttempts: st.leadReadRepairAttempts || 0, leadReadRepairPoints: st.leadReadRepairPoints || {},
    outcomeText: reason || last?.outcome || st.outcome?.text || 'App 中断；派发状态保持原样，恢复前需对账。',
    rounds: roundsFromState(st), resumed: st.resumed || 0, mode: c.mode || 'standard', recoverySnapshot,
    roundAccounting: st.roundAccounting, decisionTurns: st.roundsStarted, roundLimitHistory: st.roundLimitHistory || [],
    leadFinalReview: !recoverySnapshot && ['done', 'partial', 'failed'].includes(outcome),
    usage: { tokens: st.tokens || {}, cost: st.cost || {}, seconds: st.seconds || { lead: 0, worker: 0 }, detail: st.detail || {}, measured, fields: st.usageFields || {}, sources: st.usageSources || {}, unpriced: st.usageUnpriced || {} },
    verify: { configured: Boolean(c.verify || c.verifyChecks?.length), hidden: Boolean(c.hideVerify), command: c.hideVerify ? null : c.verify || null, last: st.lastVerify || null, runs: st.verifyRuns || [], dropped: st.droppedChecks || [] },
    checklist: st.finalChecklist || st.lastDecision?.checklist || null, leadSummary: st.lastDecision?.summary || '',
    strategySelection: st.strategySelection || null,
    reviewNotes: st.lastDecision?.review?.notes || '',
    changes: { base: st.baseHead || null, final: st.checkpointHead || null, files: [], commits: (st.history || []).filter(h => h.sha).map(h => ({ sha: h.sha, subject: h.title || `round ${h.round}` })), uncommitted: null },
    boundary: { checks: {}, violations: events.filter(e => e.type === 'boundary_violation'), blocked: [], cli: {} },
    notices: events.filter(e => e.type === 'notice').map(e => ({ ...e, source: { file: 'log.jsonl', seq: e.seq, eventType: e.type } })),
    artifacts: facts.filter(f => f.kind === 'artifact'), batches: st.model?.batches || [], assignments: st.model?.assignments || [], attempts: st.model?.attempts || [], workers: st.workerRegistry || null, workerUsage: st.workerUsage || null, batchResults: st.batchResults || [], lanePlans: st.lanePlans || {}, workspaceStorage: st.workspaceStorage || null, baseline: st.baseline || null, externalBaselines: st.externalBaselines || [],
    evidenceGaps: st.evidenceGaps || [], requirements: st.requirements || null, reviewResults: st.reviewResults || {}, gate: recoverySnapshot ? null : st.gate || null,
    launcherSnapshot: st.launcherSnapshot || null, runState: recoverySnapshot ? 'UNKNOWN' : st.model?.state || null };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function reconcileReports(runsDir, { isLive = () => false, onReport = () => {} } = {}) {
  let names; try { names = fs.readdirSync(runsDir); } catch { return []; }
  const results = [];
  for (const id of names) {
    if (!ID_PATTERN.test(id) || isLive(id)) continue;
    const dir = path.join(runsDir, id);
    try {
      if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) continue;
      const inspected = inspectState(dir, { tail: true }), st = inspected.state;
      if (!st?.config) continue; // includes future schemas: do not replace them from an older backup.
      if (st.status === 'running' && (!Number.isInteger(st.ownerPid) || st.ownerPid < 1 || alive(st.ownerPid))) continue;
      const events = inspected.tail || [], finished = events.findLast(e => e.type === 'run_finished');
      if (!finished && Number.isInteger(st.ownerPid) && st.ownerPid > 0 && alive(st.ownerPid)) continue;
      const has = name => fs.existsSync(path.join(dir, name));
      let previous = null;
      try { previous = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch { /* regenerate from saved state */ }
      const recoverySnapshot = st.status === 'running' || (!finished && (Number.isInteger(st.ownerPid) || Boolean(previous?.reportSet)));
      const loaded = require('./history').readReport(runsDir, id);
      const expectedStatus = finished?.status || st.outcome?.status;
      if (['report.json', 'report.md', 'delivery_report.json', 'delivery_report.md', 'app_observation_report.json', 'app_observation_report.md'].every(has) && loaded &&
          (recoverySnapshot ? loaded.json.recoverySnapshot === true && loaded.json.status === 'interrupted' : !expectedStatus || loaded.json.status === expectedStatus)) continue;
      let data = reportDataFromState(st, { runDir: dir, events, recoverySnapshot,
        ...(recoverySnapshot ? { status: 'interrupted', reason: '最终运行回执缺失；仅整理已保存事实，执行结果保持 UNKNOWN，不自动重复任务。' } : {}) });
      let r;
      if (previous && !previous.reportSet && has('report.md') && !recoverySnapshot) {
        // Add the second report to legacy history without rewriting its original report or journal.
        const json = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
        const markdown = fs.readFileSync(path.join(dir, 'report.md'), 'utf8');
        const observation = buildObservationReport({ ...data, degraded: json.degraded ?? !['done', 'partial', 'failed'].includes(json.status), conclusion: json.conclusion });
        atomicWrite(path.join(dir, 'delivery_report.json'), JSON.stringify(json, null, 2));
        atomicWrite(path.join(dir, 'delivery_report.md'), markdown);
        atomicWrite(path.join(dir, 'app_observation_report.json'), JSON.stringify(observation.json, null, 2));
        atomicWrite(path.join(dir, 'app_observation_report.md'), observation.markdown);
        r = { json, markdown, observation };
      } else {
        if (previous && !recoverySnapshot) data = { ...data, ...previous, status: data.status, outcomeText: data.outcomeText, runState: data.runState,
          gate: data.gate, notices: data.notices, recoverySnapshot: false, leadFinalReview: data.leadFinalReview };
        r = writeReport(dir, data);
      }
      onReport(id, r); results.push({ runId: id, status: r.persistError ? 'unsaved' : 'generated', interrupted: recoverySnapshot });
    } catch (e) { results.push({ runId: id, status: 'failed', error: e.message }); }
  }
  return results;
}

module.exports = { reportDataFromState, reconcileReports };
