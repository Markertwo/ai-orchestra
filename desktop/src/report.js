'use strict';
// The delivery report of a run: what was asked, whether it is done and on what evidence, what changed, what was checked,
// and what is still open. Written as report.md (for people) and report.json (for the window) next to the run's log.
//
// "Done" is never one word here. The verdict separates:
//   accepted  - the lead approved AND the verify command passed at the end
//   reviewed  - the lead approved, but no verify command was set: nothing was checked automatically
//   not_done  - any other ending, with the reason
const path = require('node:path');
const crypto = require('node:crypto');
const { explain, conclusionOf } = require('./shared/conclusion');
const { formatUsd, CHECKED } = require('./pricing');
const { atomicWrite } = require('./run-store');
const { publicContent } = require('./public-content');
const { deliveryProgress } = require('./delivery-progress');

const ENGINE = { claude: 'Claude Code', codex: 'Codex CLI' };
const MODE_WORD = { quick: '日常', standard: '标准', explore: '探索' };

// "输入 12.3k token $0.05 · 缓存命中 1.20M $0.12（命中率 91%） · 输出 3.4k（推理 1.1k）$0.07" (see usage.js)
function splitText(u) {
  const part = (label, n, usd) => `${label} ${fmtTokens(n)} ${usd == null ? '未计量' : formatUsd(usd)}`;
  const prompt = u.input + u.cacheRead + u.cacheWrite;
  const out = [part('输入', u.input, u.usd.input), part('缓存命中', u.cacheRead, u.usd.cacheRead) + (prompt ? `（命中率 ${Math.round((100 * u.cacheRead) / prompt)}%）` : '')];
  if (u.cacheWrite) out.push(part('缓存写入', u.cacheWrite, u.usd.cacheWrite));
  out.push(`输出 ${fmtTokens(u.output)}${u.reasoning ? `（其中推理 ${fmtTokens(u.reasoning)}）` : ''} ${formatUsd(u.usd.output)}`);
  return out.join(' · ');
}
const STATUS_REASON = {
  blocked: '领导受阻，需要人工介入', max_rounds: '轮数用完，目标还没有完成', stagnation: '连续多轮没有进展，已自动停止',
  budget: '达到 token 上限', executor_failures: '执行者连续失败', stopped: '按你的要求停止', error: '运行出错', sandbox_error: 'Windows 沙箱无法启动',
  quota: '智能体的账户额度用完了',
  transport_error: '终端连接或消息投递失败，任务未自动重发',
  account_error: '智能体账户登录或认证异常',
  storage_error: '运行记录无法可靠保存，已停止派发任务',
  boundary_violation: '有角色越界，已停止', done: '完成',
  model_mismatch: '智能体实际运行的模型不是你选的，已停止（不接受替换）',
  unverified: '领导宣布完成，但 app 无法核验（证据门未通过）', partial: '只完成了一部分（领导的判定，或有必需需求没有满足）', failed: '领导判定这个目标无法完成',
};
const RESULT_WORD = { met: '✅ 已满足', not_met: '❌ 未满足', blocked: '⛔ 受阻', waived: '➖ 你说不用做' };
const VERIFY_WORD = { pass: '通过', fail: '未通过', na: '未设置' };
const PHASE_WORD = { initial: '开始时', after_executor: '执行之后', after_integration: '合并之后', on_done: '领导宣布完成时' };
const LEVEL_WORD = { ok: '已核实，与要求一致', warn: '与要求不完全一致', unverified: '未能核实', violation: '不符（越界）' };

const fmtTokens = (n) => (n == null ? '未计量' : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
const fmtTime = (s) => `${Math.floor((s || 0) / 60)}:${String(Math.floor((s || 0) % 60)).padStart(2, '0')}`;
const cell = (t) => String(t == null ? '' : t).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const who = (r) => (r ? `${ENGINE[r.engine] || r.engine}${r.model ? ` · ${r.model}` : ''}${r.effort ? ` · 思考 ${r.effort}` : ''}${r.speed === 'fast' ? ' · 快速' : ''}` : '—');

// Internal counters start at zero for arithmetic; published unknown usage is explicitly null.
function reportUsage(usage = {}) {
  const measured = usage.measured || Object.fromEntries(['lead', 'worker'].map(role => [role, Number.isFinite(usage.tokens?.[role])]));
  const out = { ...usage, measured, tokens: { ...usage.tokens }, cost: { ...usage.cost }, knownCost: { ...(usage.knownCost || usage.cost) }, detail: { ...usage.detail } };
  for (const role of ['lead', 'worker']) if (!measured[role]) {
    out.tokens[role] = null; out.cost[role] = null; out.detail[role] = null;
    out.knownCost[role] = null;
  }
  for (const role of ['lead', 'worker']) {
    if (usage.unpriced?.[role]) out.cost[role] = null;
    const fields = usage.fields?.[role];
    if (Array.isArray(fields) && out.detail[role]) {
      out.detail[role] = { ...out.detail[role], usd: { ...out.detail[role].usd } };
      for (const name of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']) if (!fields.includes(name)) { out.detail[role][name] = null; if (name !== 'reasoning') out.detail[role].usd[name] = null; }
    }
  }
  return out;
}

function verdictOf(d) {
  // protocol 2: the evidence gate passed (every required requirement shown with app evidence on the delivered tree)
  if (d.status === 'done' && d.gate && d.gate.pass && !d.gate.legacy && !(d.verify.configured && d.verify.last && d.verify.last.status === 'pass')) {
    return { code: 'verified', title: '已核验：每条必需需求都有 app 测得的证据，领导已逐条核对', icon: '✅' };
  }
  if (d.status === 'done') {
    if (d.verify.configured && d.verify.last && d.verify.last.status === 'pass') {
      // the command passed on a tree whose tracked files were not exactly the delivered commit: what passed is not what is delivered
      if (d.verify.last.treeClean === false) return { code: 'accepted_unclean', title: '验收通过，但验收时的工作区与交付的提交不一致', icon: '⚠️' };
      return { code: 'accepted', title: d.verify.chosenByLead ? '验收通过（领导选的项目自带检查），领导审查批准' : '验收通过，领导审查批准', icon: '✅' };
    }
    if (!d.verify.configured) return { code: 'reviewed', title: '领导审查批准（没有设置验收命令，没有自动验收）', icon: '☑️' };
  }
  return { code: 'not_done', title: `未完成：${STATUS_REASON[d.status] || d.status}`, icon: ['boundary_violation', 'model_mismatch', 'error', 'sandbox_error'].includes(d.status) ? '⛔' : '⚠️' };
}

// d: everything the conductor collected (see Conductor.collectReport)
function buildReport(d) {
  d = publicContent(d);
  d.reviewResults = require('./delivery-progress').conflictReviews(d);
  d = { rounds: 0, roles: {}, notices: [], evidenceGaps: [], artifacts: [], batches: [], ...d,
    usage: { tokens: {}, cost: {}, detail: {}, seconds: { lead: 0, worker: 0 }, measured: { lead: false, worker: false }, ...d.usage },
    changes: { base: null, final: null, commits: [], files: [], uncommitted: null, ...d.changes },
    verify: { configured: false, last: null, runs: [], dropped: [], ...d.verify },
    boundary: { checks: {}, violations: [], blocked: [], cli: {}, ...d.boundary } };
  d.usage = reportUsage(d.usage);
  const verdict = verdictOf(d);
  const conclusion = conclusionOf({ status: d.status, verdict, outcome: d.outcomeText, gate: d.gate });
  const degraded = d.leadFinalReview === false || !['done', 'partial', 'failed'].includes(d.status);
  const files = d.changes.files || [];
  const added = files.reduce((n, f) => n + (f.added || 0), 0);
  const deleted = files.reduce((n, f) => n + (f.deleted || 0), 0);
  const unmet = (d.checklist || []).filter((c) => !c.met && !c.waived);
  const open = [];
  if (verdict.code === 'not_done') open.push(`运行没有完成：${STATUS_REASON[d.status] || d.status}${d.outcomeText ? `（${explain(d.outcomeText)}）` : ''}`);
  if (verdict.code === 'reviewed') open.push(d.verify.offered ? '没有自动验收：项目自带的检查领导一项都没有选（或又都撤下了），结果只经过了领导审查。' : '没有设置验收命令：结果只经过了领导审查，没有经过自动验收。');
  for (const x of d.verify.dropped || []) open.push(`领导在第 ${x.round} 轮撤下了验收「${x.name}」（\`${x.command}\`）${x.last ? `，它最后一次${VERIFY_WORD[x.last] || x.last}` : ''}。`);
  if (d.verify.configured && d.verify.last && d.verify.last.status !== 'pass') open.push(`最后一次验收${VERIFY_WORD[d.verify.last.status] || d.verify.last.status}。`);
  if (verdict.code === 'accepted_unclean') open.push('最后一次验收开始时，工作区里已有未提交的改动（多半是之前的验收命令写出的），所以通过验收的版本不完全等于交付的提交。');
  const dirty = d.changes.uncommitted;
  if (dirty === null) open.push('无法读取运行结束时的工作区状态。');
  else if (dirty && dirty.length) open.push(`运行结束时工作区有 ${dirty.length} 个未提交的改动，不在交付的提交里：${dirty.slice(0, 10).map((f) => f.path).join('、')}${dirty.length > 10 ? ' 等' : ''}`);
  for (const u of unmet) open.push(`核对未通过：${u.item}`);
  for (const w of (d.checklist || []).filter((c) => c.waived)) open.push(`按你的意思没有做：${w.item}${w.evidence ? `（${w.evidence}）` : ''}`);
  if (d.status === 'done' && !d.checklist) open.push('领导没有给出逐项核对清单。');
  for (const role of ['lead', 'worker']) {
    const c = d.boundary.checks[role];
    if (c && c.level !== 'ok') open.push(`${role === 'lead' ? '领导' : '执行者'}的边界${LEVEL_WORD[c.level] || c.level}${c.problems && c.problems.length ? `：${c.problems.join('；')}` : ''}`);
  }
  for (const n of d.notices) if (['boundary_degraded', 'commit_hooks_skipped', 'worker_committed'].includes(n.code)) open.push(n.message);
  for (const n of d.notices) if (n.code === 'notes_undelivered') open.push('你在运行中写给领导的话没有送到（运行先结束了），已放回输入框，可以作为下一条发送。');
  if (d.gate && !d.gate.pass) for (const g of d.gate.gaps || []) open.push(`证据门：${g.requirementId ? `${g.requirementId} ` : ''}${g.problem}`);
  for (const gap of d.evidenceGaps || []) open.push(`Evidence gap: ${gap.role || 'agent'} turn ${gap.marker || gap.logicalId || ''} returned, but its public reply was not archived. Resume by inspecting current state; do not replay the same turn automatically.`);

  const json = {
    deliveryProgress: deliveryProgress(d), evidenceFacts: d.evidenceFacts || [], evidenceSources: d.evidenceSources || [],
    leadReadVerifications: d.leadReadVerifications || [], leadReadRepairAttempts: d.leadReadRepairAttempts || 0, leadReadRepairPoints: d.leadReadRepairPoints || {},
    v: 1, reportVersion: 2, runId: d.runId, goal: d.goal, status: d.status, outcome: d.outcomeText, verdict, conclusion, degraded, rounds: d.rounds, resumed: d.resumed || 0,
    roles: d.roles, usage: d.usage, verify: d.verify, checklist: d.checklist, leadSummary: d.leadSummary,
    changes: { base: d.changes.base, final: d.changes.final, commits: d.changes.commits, files, added, deleted, uncommitted: dirty === undefined ? [] : dirty },
    boundary: d.boundary, open, evidenceGaps: d.evidenceGaps || [], mode: d.mode || 'standard', runState: d.runState || null,
    ...(d.requirements ? { requirements: d.requirements, reviewResults: d.reviewResults || {}, gate: d.gate || null } : {}), ...(d.decisions ? { decisions: d.decisions } : {}),
    ...(d.parallelNotes && d.parallelNotes.length ? { parallelNotes: d.parallelNotes } : {}), ...(d.exploration ? { exploration: d.exploration } : {}), generatedAt: new Date().toISOString(),
    artifacts: d.artifacts, batches: d.batches, assignments: d.assignments || [], attempts: d.attempts || [], actualModels: d.actualModels || {}, workers: d.workers || null, workerUsage: d.workerUsage || null, batchResults: d.batchResults || [], lanePlans: d.lanePlans || {}, workspaceStorage: d.workspaceStorage || null, baseline: d.baseline || null, externalBaselines: d.externalBaselines || [], recoverySnapshot: Boolean(d.recoverySnapshot),
    launcherSnapshot: d.launcherSnapshot || null,
    ...(d.strategySelection ? { strategySelection: d.strategySelection } : {}),
    ...(d.roundAccounting ? {
      roundAccounting: d.roundAccounting, decisionTurns: d.decisionTurns, roundLimitHistory: d.roundLimitHistory || [],
    } : {}),
  };

  const md = [];
  const firstLine = String(d.goal || '').trim().split('\n')[0].slice(0, 80);
  md.push(`# 交付报告 · ${firstLine}`, '');
  md.push(`**结论：${verdict.icon} ${verdict.title}**`, '');
  md.push(`统一结论：${conclusion.label}`, '');
  if (d.leadReadVerifications?.length) md.push('Lead native read verification: ' + d.leadReadVerifications.map(v => `seq ${v.seq}: ${v.ok ? 'PASS' : 'FAIL'}, sourceId ${v.sourceId || 'missing'}, itemIds ${(v.matches || []).map(m => m.itemId).concat((v.failedCalls || []).map(c => c.itemId)).filter(Boolean).join(', ') || 'none'}`).join('; '), `Lead read repairAttempts: ${d.leadReadRepairAttempts || 0}`, `Repair points: ${Object.entries(d.leadReadRepairPoints || {}).map(([id,p]) => `${id}=${p.repairAttempts}`).join(', ') || 'none'}`, '');
  if (degraded) md.push('**降级报告：未经 Lead 最终审核。以下仅整理 App 已有事实，不代表目标已完成。**', '');
  if (d.recoverySnapshot) md.push('这是中断后从已保存记录生成的事实快照；未恢复执行、未重复派发，也未重新读取或核验工作区。', '');
  md.push(`- 运行：\`${d.runId}\` · ${d.rounds} 轮${d.resumed ? `（中途恢复过 ${d.resumed} 次）` : ''} · 用时 领导 ${fmtTime(d.usage.seconds.lead)} / 执行者 ${fmtTime(d.usage.seconds.worker)} · ` +
    `用量 ${fmtTokens(['lead', 'worker'].every(role => d.usage.measured[role]) ? d.usage.tokens.lead + d.usage.tokens.worker : null)} token（领导 ${fmtTokens(d.usage.tokens.lead)} / 执行者 ${fmtTokens(d.usage.tokens.worker)}）`);
  if (d.usage.cost && ['lead', 'worker'].every(role => typeof d.usage.cost[role] === 'number')) {
    const c = d.usage.cost;
    const gap = d.usage.unpriced && (d.usage.unpriced.lead || d.usage.unpriced.worker) ? '；有模型不在价目表里，这部分没算进去' : '';
    md.push(`- 成本（按 API 公开价格折算，价格核对于 ${CHECKED}；只做监测${gap}）：${formatUsd(c.lead + c.worker)}（领导 ${formatUsd(c.lead)} / 执行者 ${formatUsd(c.worker)}）`);
    const det = d.usage.detail;
    if (det) for (const [role, name] of [['lead', '领导'], ['worker', '执行者']]) if (det[role]) md.push(`  - ${name}：${splitText(det[role])}`);
  }
  if (['lead', 'worker'].some(role => !d.usage.measured[role])) md.push('- 未计量的角色没有原生用量记录；未计量不表示 0。');
  if (d.usage.unpriced?.lead || d.usage.unpriced?.worker) md.push('- 部分模型价格未知，完整成本未计量；已知部分另存 knownCost，不按 0 报告。');
  md.push(`- 领导：${who(d.roles.lead)}`, `- 执行者：${who(d.roles.worker)}`);
  if (d.strategySelection) {
    const choice = d.strategySelection;
    md.push(`- 组织方案：${cell(choice.strategyId)} 第 ${choice.version} 版，用户选择 ${cell(choice.proposalIds.join(' + '))}`,
      `- 调整：${cell(choice.adjustment || '无')}；用户消息 ${cell(choice.messageId)}`, '');
  }
  md.push(`- 原生实际模型：Lead ${d.actualModels?.lead || '未核实'}；Worker ${d.actualModels?.worker || '未核实'}。`);
  if (d.mode && d.mode !== 'standard') md.push(`- 自动化程度：${MODE_WORD[d.mode] || d.mode}`);
  md.push('');
  md.push('## 目标', '', String(d.goal || '').trim(), '');
  if (d.batches.length) {
    md.push('## 各批工作', '');
    for (const b of d.batches) {
      md.push(`- ${b.batchId} · ${b.status}`);
      for (const a of (d.assignments || []).filter(a => b.assignmentIds?.includes(a.assignmentId))) md.push(`  - ${a.workerId} · ${a.assignmentId}：${cell(a.objective)}${a.result ? ` — ${a.result.status}；${a.result.error ? cell(a.result.error) : '原生结果已归档'}` : ''}`);
    }
    md.push('');
  }

  md.push('## 验收', '');
  md.push(`- 验收命令：${d.verify.hidden ? '（隐藏，智能体看不到）' : d.verify.configured ? `\`${d.verify.command}\`` : '未设置'}${d.verify.chosenByLead ? '（领导从项目自带的检查里选的，由 app 运行）' : ''}`);
  if (d.verify.last) md.push(`- 最后一次：**${VERIFY_WORD[d.verify.last.status] || d.verify.last.status}**（${PHASE_WORD[d.verify.last.phase] || d.verify.last.phase}${d.verify.last.round ? `，第 ${d.verify.last.round} 轮` : ''}）${d.verify.last.reusedFrom ? `：沿用${PHASE_WORD[d.verify.last.reusedFrom.phase] || d.verify.last.reusedFrom.phase}（第 ${d.verify.last.reusedFrom.round} 轮）那次的结果，之后文件没有变化，没有重跑` : ''}`);
  if (d.verify.last?.checks?.length) {
    md.push('', '| 验收项 | 结果 | 用时 |', '|---|---|---:|');
    for (const check of d.verify.last.checks) md.push(`| ${cell(check.name)} | ${VERIFY_WORD[check.status] || check.status}${check.timedOut ? '（超时）' : ''} | ${(check.durationMs / 1000).toFixed(1)} 秒 |`);
  }
  const attachments = (d.verify.runs || []).filter((r) => r.attachment && !r.reusedFrom);
  if (attachments.length) md.push(`- 完整输出（附件，在本报告同一文件夹）：${attachments.map((r) => `\`${r.attachment}\` ${VERIFY_WORD[r.status] || r.status}`).join('，')}`);
  md.push('');

  // protocol 2: the requirement ledger, the lead's latest judgement of each, and what the evidence gate found
  const reqs = d.requirements && d.requirements.items && d.requirements.items.length ? d.requirements.items : null;
  if (reqs) {
    md.push('## 需求与核验', '');
    md.push(`需求台账第 ${d.requirements.revision} 版。${d.gate ? (d.gate.pass ? '证据门：**通过**。' : `证据门：**未通过**（${d.gate.settle === 'PARTIAL' ? '有必需需求未满足' : '有需求缺少可核验的证据'}）。`) : ''}`, '');
    md.push('| 需求 | 类型 | 状态 | 领导的判定 | 证据 |', '|---|---|---|---|---|');
    for (const r of reqs) {
      const x = (d.reviewResults || {})[r.requirementId];
      md.push(`| ${r.requirementId} ${cell(r.text)} | ${r.kind === 'required' ? '必需' : '可选'} | ${r.status === 'withdrawn' ? '已撤回' : '有效'} | ${x ? RESULT_WORD[x.status] || x.status : '（未判定）'} | ${cell(x ? `${(x.evidenceRefs || []).join(', ')}${x.basis ? `：${x.basis}` : ''}` : '')} |`);
    }
    md.push('');
  }
  if (d.decisions && d.decisions.turns) md.push(`领导的决定块：${d.decisions.turns} 个回合，首次即合格 ${d.decisions.firstTry}，修复后合格 ${d.decisions.repaired}，失败 ${d.decisions.failed}${d.decisions.legacy ? `（其中旧格式 ${d.decisions.legacy}）` : ''}。`, '');

  md.push('## 逐项核对（领导给出）', '');
  if (d.checklist && d.checklist.length) {
    md.push('| 要求 | 结果 | 证据 |', '|---|---|---|');
    for (const c of d.checklist) md.push(`| ${cell(c.item)} | ${c.met ? '✅ 已满足' : c.waived ? '➖ 你说不用做' : '❌ 未满足'} | ${cell(c.evidence)} |`);
  } else md.push(d.status === 'done' ? '领导没有给出逐项核对清单。' : '（运行没有走到“完成”，没有逐项核对。）');
  md.push('');
  if (d.leadSummary) md.push('**领导最后的评估：**', '', String(d.leadSummary).trim(), '');

  // explore mode: what was asked of the search, and each experiment with its result (as the lead reported them)
  const x = d.exploration;
  if (x && (x.charter || (x.ledger && x.ledger.length))) {
    md.push('## 探索记录', '');
    if (x.charter) {
      if (x.charter.question) md.push(`- 问题：${x.charter.question}`);
      if (x.charter.success) md.push(`- 算作回答的标准：${x.charter.success}`);
      if (x.charter.stop) md.push(`- 止损条件：${x.charter.stop}`);
      md.push('');
    }
    if (x.ledger && x.ledger.length) {
      md.push('| 轮 | 假设 | 结果 |', '|---:|---|---|');
      for (const e of x.ledger) md.push(`| ${e.round} | ${cell(e.hypothesis)} | ${cell(e.result || '（未报告）')} |`);
      md.push('');
    }
  }

  md.push('## 改动', '');
  if (!files.length) md.push(d.artifacts.length ? '没有 Git 版本差异；声明的非代码产物列在下方。' : '没有记录到 Git 文件差异。');
  else {
    md.push(`共 ${files.length} 个文件，+${added} / −${deleted} 行。`, '');
    md.push('| 文件 | + | − |', '|---|---:|---:|');
    for (const f of files.slice(0, 200)) md.push(`| ${cell(f.path)} | ${f.added == null ? '二进制' : f.added} | ${f.deleted == null ? '' : f.deleted} |`);
    if (files.length > 200) md.push(`| …还有 ${files.length - 200} 个文件 | | |`);
    md.push('');
    if (d.changes.commits.length) { md.push(d.workspaceStorage?.kind === 'filesystem_snapshot' ? '文件内容快照（未初始化Git）：' : '提交：', ''); for (const c of d.changes.commits) md.push(`- \`${c.sha}\` ${c.subject}`); md.push(''); }
    md.push(`撤销：在 app 里点“撤销本次运行”（运行前的提交是 \`${String(d.changes.base).slice(0, 12)}\`）。撤销前 app 会确认不会覆盖运行之后的任何提交、未提交改动或被忽略的文件，并把本次运行的提交留在 \`refs/orchestra/undone/${d.runId}\` 下，需要时还能找回。`);
  }
  md.push('');
  if (d.artifacts.length) {
    md.push('## 声明产物（App 实测）', '', '| 产物 | SHA-256 | 来源 |', '|---|---|---|');
    for (const a of d.artifacts) {
      for (const [file, hash] of Object.entries(a.files || {})) md.push(`| ${cell(file)} | ${hash} | ${cell(a.id || a.evidenceId)} |`);
      for (const file of a.missing || []) md.push(`| ${cell(file)} | 缺失 | ${cell(a.id || a.evidenceId)} |`);
    }
    md.push('', '哈希只证明产物身份；研究数据的适用范围、负结果和不确定性仍以 Lead 的实际审核为准。', '');
  }
  if (d.baseline) md.push('## 原有工作区基线', '', `原始提交：${d.baseline.head || '无'}；原有改动 ${Object.keys(d.baseline.changed || {}).length} 项。基线不算 Worker 产物；内容指纹 ${d.baseline.fingerprint || '未记录'}。`, '');
  for (const b of d.externalBaselines || []) md.push('## 用户保留的外来改动基线', '', `来源：external_or_unknown；checkpoint：${b.checkpointHead}；这些改动不算 Worker 产物。`, '', ...b.paths.map(p => `- ${p}`), '');
  if (dirty && dirty.length) {
    md.push('**未提交的改动**（运行结束时在工作区里，但不属于交付的提交）：', '');
    for (const f of dirty.slice(0, 50)) md.push(`- \`${f.code.trim() || f.code}\` ${f.path}`);
    if (dirty.length > 50) md.push(`- …还有 ${dirty.length - 50} 个`);
    md.push('');
  }

  md.push('## 边界核验', '');
  for (const role of ['lead', 'worker']) {
    const c = d.boundary.checks[role];
    md.push(`- ${role === 'lead' ? '领导' : '执行者'}：${c ? LEVEL_WORD[c.level] || c.level : '未核验（没有执行过回合）'}${c && c.problems && c.problems.length ? `（${c.problems.join('；')}）` : ''}`);
  }
  for (const role of ['lead', 'worker']) {
    const cli = d.boundary.cli && d.boundary.cli[role];
    if (cli) md.push(`- ${role === 'lead' ? '领导' : '执行者'}的 CLI：${cli.label} ${cli.version || '版本未知'}${cli.tested ? '（已测试的版本）' : '（未测试的版本）'}；委派限制：${(cli.delegation || []).join('、') || '只有角色说明'}`);
  }
  md.push(`- 护栏拦截：${d.boundary.blocked.length ? `${d.boundary.blocked.length} 次` : '无'}`);
  for (const b of d.boundary.blocked.slice(0, 20)) md.push(`  - ${b.role === 'lead' ? '领导' : '执行者'} · ${b.tool}：${b.detail}`);
  md.push(`- 越界：${d.boundary.violations.length ? d.boundary.violations.map((v) => `${v.role === 'lead' ? '领导' : '执行者'} ${v.kind}：${v.detail}`).join('；') : '无'}`, '');

  md.push('## 尚未解决', '');
  if (open.length) for (const o of open) md.push(`- ${o}`);
  else md.push('无。');
  md.push('');
  if (d.selfDevelopment) json.selfDevelopment = d.selfDevelopment;
  const observation = buildObservationReport({ ...d, degraded, conclusion });
  json.observationReport = observation.json;
  return { verdict, json, markdown: md.join('\n'), observation };
}

function buildObservationReport(d) {
  d = { ...d, reviewResults: require('./delivery-progress').conflictReviews(d) };
  const records = [];
  for (const n of d.notices || []) {
    if (!n.code || !['warn', 'error'].includes(n.level)) continue;
    records.push({ fingerprint: crypto.createHash('sha256').update('notice:' + n.code).digest('hex'), status: 'observed',
      observation: n.message, sources: [n.source || { file: 'log.jsonl', eventType: 'notice', code: n.code }],
      impact: '本次运行触发了该告警；影响范围限于记录所示事实。', attribution: n.code === 'native_output_encoding_loss' ? { hypothesis: 'native tool text already lossy before App archival', confidence: 'observed boundary; upstream decoder may vary' } : { hypothesis: 'unknown', confidence: 'unknown' },
      reproduction: n.code === 'native_output_encoding_loss' ? 'Capture raw PowerShell stderr bytes and compare cp936/UTF-8 decoding, the native CLI-owned output and the App source. Direct command/exec may be unaffected.' : '查看来源事件及对应公开证据；尚未确认跨运行可复现。', suggestion: '核对原始证据后由用户决定是否发起优化任务。' });
  }
  if (d.reviewNotes) records.push({ fingerprint: crypto.createHash('sha256').update('lead-note:' + d.reviewNotes).digest('hex'), status: 'observed',
    observation: d.reviewNotes, sources: [{ file: 'log.jsonl', eventType: 'leader_decision', field: 'review.notes' }],
    impact: 'Lead 的回合观察，尚未独立验证归因。', attribution: { hypothesis: 'unknown', confidence: 'unknown' },
    reproduction: '按该回合的公开记录核对。', suggestion: '先验证观察，再比较流程、提示、Skill 或代码方案。' });
  const unique = [...new Map(records.map(r => [r.fingerprint, r])).values()];
  const json = publicContent({ v: 1, runId: d.runId, degraded: Boolean(d.degraded), leadFinalReview: !d.degraded,
    conclusion: d.conclusion, generatedAt: new Date().toISOString(), records: unique, extraModelCalls: 0,
    leadReadVerifications: d.leadReadVerifications || [], leadReadRepairAttempts: d.leadReadRepairAttempts || 0, leadReadRepairPoints: d.leadReadRepairPoints || {},
    statement: unique.length ? '仅记录有来源的观察；归因未确认，未自动修改 App。' : '本次未发现有证据支持的 App 问题。',
    reviewResults: d.reviewResults, deliveryProgress: deliveryProgress(d),
    coverage: d.recoverySnapshot ? '已保存状态与日志尾部；不是完整重放' : '本次运行的确定性告警与 Lead 已有回合观察' });
  const md = ['# App 观察报告', '', `运行：${d.runId}`, '', ...(d.degraded ? ['**未经 Lead 最终审核；由已保存事实生成。**', ''] : []), json.statement, '', `来源范围：${json.coverage}。没有额外模型调用。`, ''];
  for (const [id, r] of Object.entries(d.reviewResults)) if (r.integrationStatus === 'conflict_unpublished') md.push(`${id}: ${r.basis}`, '');
  if (d.leadReadVerifications?.length) md.push('Lead native read verification: ' + d.leadReadVerifications.map(v => `seq ${v.seq}: ${v.ok ? 'PASS' : 'FAIL'}, sourceId ${v.sourceId || 'missing'}, itemIds ${(v.matches || []).map(m => m.itemId).concat((v.failedCalls || []).map(c => c.itemId)).filter(Boolean).join(', ') || 'none'}`).join('; '), `Lead read repairAttempts: ${d.leadReadRepairAttempts || 0}`, `Repair points: ${Object.entries(d.leadReadRepairPoints || {}).map(([id,p]) => `${id}=${p.repairAttempts}`).join(', ') || 'none'}`, '');
  for (const r of unique) md.push(`## ${r.observation}`, '', `- 来源：${JSON.stringify(r.sources)}`, `- 影响：${r.impact}`, `- 归因假设：${r.attribution.hypothesis}；置信度：${r.attribution.confidence}`, `- 复现条件：${r.reproduction}`, `- 建议：${r.suggestion}`, `- fingerprint：${r.fingerprint}`, '');
  return { json, markdown: md.join('\n') };
}

function unpersistedReport(r, error, written = []) {
  r.persistError = error;
  r.json.persistence = { saved: false, written, error };
  r.markdown = '**报告未完整保存，请导出内存事实并检查磁盘空间与权限。**\n\n' + r.markdown;
  r.observation.json.persistence = { saved: false, error };
  r.observation.markdown = '**报告未完整保存。**\n\n' + r.observation.markdown;
  return r;
}

function writeReport(runDir, data, { persist = atomicWrite } = {}) {
  const r = buildReport(data);
  const reportSet = crypto.randomUUID();
  r.json.reportSet = reportSet;
  r.json.persistence = { saved: true, manifest: 'reports-manifest.json' };
  const contents = { 'report.json': JSON.stringify(r.json, null, 2), 'report.md': r.markdown,
    'delivery_report.json': JSON.stringify(r.json, null, 2), 'delivery_report.md': r.markdown,
    'app_observation_report.json': JSON.stringify(r.observation.json, null, 2), 'app_observation_report.md': r.observation.markdown };
  const written = [];
  try {
    for (const [name, text] of Object.entries(contents)) { persist(path.join(runDir, name), text); written.push(name); }
    persist(path.join(runDir, 'reports-manifest.json'), JSON.stringify({ v: 1, reportSet, files: Object.fromEntries(Object.entries(contents).map(([name, text]) => [name, crypto.createHash('sha256').update(text).digest('hex')])) }, null, 2));
  } catch (e) {
    return unpersistedReport(r, e.message, written);
  }
  return r;
}

// Shared machine-readable run outcome contract. Queue receipts use the same set as reports;
// adding a new Conductor outcome here makes it recognizable without duplicating a list.
module.exports = { reportUsage, buildReport, buildObservationReport, writeReport, unpersistedReport, verdictOf, RUN_OUTCOMES: Object.freeze([...new Set([...Object.keys(STATUS_REASON), 'failed'])]) };
