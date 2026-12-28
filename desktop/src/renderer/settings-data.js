(() => {
  'use strict';
  // The read-only tables and tools of the settings sheet and the environment bar: what this computer has, what the work has cost,
  // what ended multi-Worker runs left on disk, and the run-analysis capability. Each talks to the main process and draws its own nodes.
  const { $, el } = window.OrchDom;
  const { ask, toast } = window.OrchDialogs;
  window.createSettingsData = ({ fmtUsd, ago, readForm, refreshJobs }) => {
  // ---- environment check ------------------------------------------------------------------------
  // What the app finds on this computer (programs, versions, the boundary features they support). Problems also show as a bar.
  async function runEnvCheck() {
    const listBox = $('env-list');
    listBox.replaceChildren(el('span', 'hint', '检查中…'));
    $('env-recheck').disabled = true;
    let r;
    try { r = await window.orch.envCheck(); } finally { $('env-recheck').disabled = false; }
    listBox.replaceChildren();
    if (!r || !r.ok) { listBox.append(el('span', 'hint', '环境检查失败：' + ((r && r.error) || '未知错误'))); return; }
    const v = r.value;
    $('env-when').textContent = v.checkedAt ? '检查于 ' + new Date(v.checkedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    if (!v.items.length) listBox.append(el('span', 'hint', '没有需要检查的项目'));
    for (const i of v.items) {
      const cls = i.ok ? 'ok' : i.warn ? 'warn' : 'bad';
      const detail = el('span', 'detail', i.detail || '');
      if (i.hint) detail.append(el('em', '', i.hint));
      listBox.append(el('span', cls, i.ok ? '✓' : i.warn ? '⚠' : '✗'), el('span', '', i.label), detail);
    }
    const bad = v.items.filter((i) => !i.ok && !i.warn);
    const warn = v.items.filter((i) => !i.ok && i.warn);
    if (bad.length || warn.length) {
      $('env-text').textContent = bad.length
        ? `环境检查发现 ${bad.length} 个问题：${bad.map((i) => i.label).join('、')}。相关的终端可能无法启动。`
        : `提醒：${warn.map((i) => `${i.label}（${i.detail}）`).join('；')}`;
      $('env-bar').className = 'bar warn';
      $('env-bar').hidden = envDismissed;
    } else $('env-bar').hidden = true;
  }
  let envDismissed = false;
  const dismissEnv = () => { envDismissed = true; $('env-bar').hidden = true; };

  // ---- what the work has cost, per project folder and per conversation (in the settings) ----------
  let costView = 'folder';
  let costData = null;
  async function loadCosts() {
    $('cost-table').replaceChildren(el('span', 'hint', '读取中…'));
    let r;
    try { r = await window.orch.costSummary(); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r || !r.ok) { $('cost-table').replaceChildren(el('div', 'empty', '读取失败：' + ((r && r.error) || '未知错误'))); return; }
    costData = r.value;
    renderCosts();
  }
  // ---- what ended multi-Worker runs left on disk: copies, worktrees, orchestra/ branches (removed only on the person's click) ----
  const mb = (n) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n ? `${Math.max(0.1, n / 1024 ** 2).toFixed(1)} MB` : '0 MB';
  let laneData = null;
  async function loadLaneData() {
    let r;
    try { r = await window.orch.laneData(); } catch (e) { r = { ok: false, error: e.message }; }
    laneData = r && r.ok ? r.value : null;
    const kept = laneData && laneData.kept ? `；${laneData.kept} 次运行还在进行或可以继续，不会动` : '';
    $('lanes-summary').textContent = !laneData ? '读取失败：' + ((r && r.error) || '未知错误')
      : laneData.runs ? `${laneData.runs} 次已结束的运行留下 ${mb(laneData.bytes)}（${laneData.files} 个文件）、${laneData.branches} 个 orchestra/ 分支${kept}`
      : `没有可清理的数据${kept}`;
    $('lanes-clean').disabled = !laneData || !laneData.runs;
  }
  async function cleanLaneData() {
    await loadLaneData();
    if (!laneData || !laneData.runs) return;
    const ok = await ask({ title: '清理多 Worker 副本数据？', danger: true, ok: '清理',
      body: `删除 ${laneData.runs} 次已结束运行的分析副本、worktree 和候选副本（${mb(laneData.bytes)}），以及项目里的 ${laneData.branches} 个 orchestra/ 分支。删除后不能找回。存档的补丁、报告和运行记录都保留；正在进行或可以继续的运行不受影响。` });
    if (!ok) return;
    $('lanes-clean').disabled = true;
    let r;
    try { r = await window.orch.cleanLaneData(); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r || !r.ok) toast('清理失败：' + ((r && r.error) || '未知错误'), 'bad');
    else {
      const v = r.value, problems = v.failed.flatMap((f) => f.problems);
      toast(`已清理 ${v.cleaned.length + v.failed.length} 次运行：释放 ${mb(v.bytes)}，删除 ${v.branches} 个分支` + (problems.length ? `；未完成：${problems.slice(0, 3).join('；')}` : ''), problems.length ? 'bad' : '');
    }
    await loadLaneData();
  }
  let capabilityRequest = '', capabilityResult = null;
  const capabilityRequestsByRun = new Map();
  const capabilityRequestFor = (runId) => `analysis-${runId}`;
  async function loadCapabilities() {
    const [info, runs] = await Promise.all([window.orch.capabilityList(), window.orch.capabilityRuns()]);
    if (!info || !info.ok || !runs || !runs.ok) { $('capability-results').replaceChildren(el('div', 'empty', (info && info.error) || (runs && runs.error) || '能力服务不可用')); return; }
    const manifest = info.value.manifests.find((x) => x.id === 'orchestra.run-analysis' && x.version === 1);
    $('capability-version').textContent = manifest ? `${manifest.name} · v${manifest.version} · 只读确定性${info.value.autoAnalysis ? '' : ' · 已暂停'}` : '未注册';
    $('capability-analyse').disabled = !info.value.autoAnalysis;
    $('capability-reanalyse').disabled = !info.value.autoAnalysis;
    $('capability-auto').textContent = info.value.autoAnalysis ? '暂停分析能力' : '恢复分析能力';
    const select = $('capability-run'), previous = select.value;
    select.replaceChildren(...runs.value.map((runId) => { const o = el('option', '', runId); o.value = runId; return o; }));
    if (runs.value.includes(previous)) select.value = previous;
    if (!runs.value.length) { $('capability-results').replaceChildren(el('span', 'hint', '没有已结束且已持久化的 Run。')); return; }
    if (!select.value) select.value = runs.value[0];
    await loadCapabilityResult();
  }
  async function loadCapabilityResult() {
    const runId = $('capability-run').value; if (!runId) return;
    capabilityRequest = capabilityRequestsByRun.get(runId) || capabilityRequestFor(runId);
    const r = await window.orch.capabilityGet(capabilityRequest);
    if (r && r.ok && r.value && r.value.result) { capabilityResult = r.value; renderCapabilityResult(); }
    else if (r && r.ok && r.value && r.value.receipt) { capabilityResult = null; $('capability-results').replaceChildren(el('div', 'empty', `分析调用 ${r.value.receipt.status}：${r.value.receipt.error || '尚无完整产物；可在源 Run 未变化时重试。'}`)); }
    else { capabilityResult = null; $('capability-results').replaceChildren(el('span', 'hint', '尚无分析结果。点击“运行分析”开始本地只读分析。')); }
  }
  function renderCapabilityResult() {
    const host = $('capability-results'), value = capabilityResult, findings = value.result.analysis.findings || [];
    host.replaceChildren(el('div', 'hint', `调用 ${value.receipt.status} · ${value.receipt.capabilityId}@${value.receipt.capabilityVersion} · 源 Run ${value.receipt.sourceRunId} · SHA-256 ${value.receipt.sourceHash}`));
    if (!findings.length) host.append(el('div', 'empty', '没有可复现的确定性发现。'));
    for (let i = 0; i < findings.length; i++) {
      const finding = findings[i], row = el('div', 'lesson-card');
      row.append(el('strong', '', `${finding.level} · ${finding.text}`));
      row.append(el('div', 'hint', `来源：${finding.source.events.map((x) => `Run ${finding.source.runId} #${x.seq} ${x.type}`).join('，') || '没有可引用事件'}`));
      const add = el('button', 'ghost small', '作为改进任务加入队列'); add.type = 'button'; add.disabled = !finding.source.events.length;
      add.addEventListener('click', async () => {
        add.disabled = true;
        try {
          const config = readForm();
          const requestId = `finding-${value.receipt.findingIds[i]}`;
          const result = await window.orch.capabilityEnqueueFinding({ requestId, capabilityRequestId: value.receipt.requestId, runId: value.receipt.sourceRunId, findingId: value.receipt.findingIds[i], config });
          if (!result || !result.ok) throw new Error((result && result.error) || '加入队列失败');
          await refreshJobs(); toast('改进任务已保存到持久队列；队列列表会显示实际派发状态。');
        } catch (e) { toast(`加入改进任务失败：${e.message || e}`, 'bad'); }
        finally { add.disabled = false; }
      });
      row.append(add); host.append(row);
    }
    const report = el('details'); report.append(el('summary', '', '查看只读分析报告'), el('pre', 'mono', value.result.report)); host.append(report);
  }
  async function runCapabilityAnalysis() {
    const runId = $('capability-run').value; if (!runId) return;
    const button = $('capability-analyse'); button.disabled = true;
    try {
      const requestId = capabilityRequestsByRun.get(runId) || capabilityRequestFor(runId);
      capabilityRequest = requestId;
      const r = await window.orch.capabilityAnalyse(runId, requestId);
      if (!r || !r.ok) throw new Error((r && r.error) || '分析失败');
      capabilityResult = r.value; renderCapabilityResult();
    } catch (e) { toast(`运行分析失败：${e.message || e}`, 'bad'); }
    finally { button.disabled = false; }
  }
  async function runFreshCapabilityAnalysis() {
    const runId = $('capability-run').value; if (!runId) return;
    const button = $('capability-reanalyse'); if (button.disabled) return;
    button.disabled = true;
    const requestId = `analysis-${runId}-${crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
    capabilityRequestsByRun.set(runId, requestId);
    try { await runCapabilityAnalysis(); }
    finally { button.disabled = false; }
  }
  // how far the source has been read: the app's own position (nextOffset), which counts characters as the app stores them
  function renderCosts() {
    for (const [id, v] of [['cost-by-folder', 'folder'], ['cost-by-thread', 'thread']]) $(id).setAttribute('aria-pressed', String(costView === v));
    const d = costData;
    if (!d) return;
    $('cost-total').textContent = `已计量合计 ${fmtUsd(d.total)}${d.unmeasured ? ` · 另有 ${d.unmeasured} 次运行未计量，没有计入` : ''}`;
    const rows = costView === 'folder' ? d.folders : d.threads;
    if (!rows.length) { $('cost-table').replaceChildren(el('div', 'empty', '还没有运行记录。')); return; }
    const th = (text, cls = '') => el('th', cls, text);
    const td = (text, cls = '') => el('td', cls, text);
    const table = el('table');
    const head = el('tr');
    if (costView === 'folder') head.append(th('项目文件夹'), th('对话', 'num'), th('请求', 'num'), th('成本', 'num'));
    else head.append(th('对话'), th('请求', 'num'), th('最近', 'num'), th('成本', 'num'));
    table.append(head);
    for (const x of rows) {
      const tr = el('tr');
      const unmeasured = costView === 'folder' ? x.unmeasured : x.runCount - (x.measuredRuns || 0);
      const cost = typeof x.cost === 'number' ? fmtUsd(x.cost) + (unmeasured ? ` +${unmeasured} 次未计量` : '') : '未计量';
      if (costView === 'folder') {
        tr.append(el('td', 'name', '', el('span', '', x.folder || '（未知文件夹）'), el('span', 'sub', x.workspace || '')), td(String(x.threads), 'num'), td(String(x.runs), 'num'), td(cost, 'num'));
      } else {
        tr.append(el('td', 'name', '', el('span', '', x.title || '（没有目标）'), el('span', 'sub', x.folder || '')), td(String(x.runCount), 'num'), td(ago(x.mtimeMs), 'num'), td(cost, 'num'));
      }
      table.append(tr);
    }
    $('cost-table').replaceChildren(table);
  }
  const setCostView = (view) => { costView = view; renderCosts(); };
  return { runEnvCheck, dismissEnv, loadCosts, setCostView, loadLaneData, cleanLaneData, loadCapabilities, loadCapabilityResult, runCapabilityAnalysis, runFreshCapabilityAnalysis };
  };
})();
