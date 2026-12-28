(() => {
  'use strict';
  // The delivery report of the run on screen: verdict, checklist, changed files, checks and evidence.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { ask, toast } = window.OrchDialogs;
  const { conclusionOf, explain } = window.OrchConclusion;
  const { ROLE_LABEL, roleName, ENGINE_LABEL, RESULT, PILL_TONE, BANNER_TONE, DECISION, VERIFY, PHASE, LEVEL, NOTICE, NOTICE_DETAIL, VERDICT_CLASS, fmtTokens, fmtUsd, outcomeText, secondsText } = window.OrchWording;
  const { reduceProgress } = window.OrchProgress;
  Object.assign(O, { resetReport, setViewRun, renderRunPicker, openRunFile, closeOpenCards, onEvent, showTokens });
  let reportSeq, deliveryView, handlers;

  // ---- the delivery report ----------------------------------------------------------------------
  function resetReport(text) {
    $('report').replaceChildren(el('div', 'report-empty', text || '运行结束后，这里会给出交付报告：结论、逐项核对、改动、验收和边界核验。'));
  }
  async function loadReportFor(id) {
    const seq = ++reportSeq;
    if (!id) { resetReport(); return; }
    let rep = null;
    try { rep = await window.orch.getReport(id); } catch { /* shown as "no report" */ }
    if (seq !== reportSeq) return;
    if (rep && rep.ok && rep.value && rep.value.json) renderReport(rep.value.json, id);
    else resetReport(O.running && id === O.liveRunId ? '这条请求还在进行，结束后这里会给出交付报告。' : '这条请求没有交付报告（被中断了，或是旧版本留下的记录）。');
  }

  // Which run of the conversation the drawer's report / diff / verify panels show.
  function setViewRun(id, { scroll = false } = {}) {
    O.viewRunId = id || null;
    if ($('run-select').value !== (O.viewRunId || '')) $('run-select').value = O.viewRunId || '';
    const d = O.runData(O.viewRunId);
    drawVerify(d.verify || null);
    if (O.diffScope === 'all') O.loadRunDiff(); else O.drawDiff(d.lastDiff || '');
    O.refreshDiffButtons();
    loadReportFor(O.viewRunId);
    if (scroll && O.viewRunId) {
      const mark = [...O.feed.querySelectorAll('.divider[data-run]')].find((n) => n.dataset.run === O.viewRunId);
      if (mark) mark.scrollIntoView({ block: 'start' });
    }
  }

  // The requests of the conversation in the drawer's picker (shown once there is more than one).
  function renderRunPicker() {
    const sel = $('run-select');
    sel.replaceChildren();
    O.threadRuns.forEach((r, i) => sel.append(new Option(`第 ${i + 1} 条 · ${r.goal || '（没有目标）'}`, r.id)));
    $('run-pick-wrap').hidden = O.threadRuns.length < 2;
    sel.value = O.viewRunId || (O.threadRuns.length ? O.threadRuns[O.threadRuns.length - 1].id : '');
  }

  function drawVerify(v) {
    $('verify-head').textContent = v ? v.head : '还没有验收结果';
    $('verify-out').textContent = v ? v.out : '';
    const open = $('verify-open');
    open.hidden = !(v && v.file && v.run);
    open.dataset.run = (v && v.run) || '';
    open.dataset.file = (v && v.file) || '';
  }

  function linkButton(text, onClick) {
    const b = el('button', 'linklike', text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  async function openRunFile(runId, what) {
    const r = await window.orch.openReport(runId, what);
    if (!r.ok) toast('打不开：' + r.error, 'bad');
  }

  function section(title, ...kids) { return el('div', 'rsec', '', el('h4', '', title), ...kids); }
  function list(items, cls) { const ul = el('ul', cls || ''); for (const i of items) ul.append(typeof i === 'string' ? el('li', '', i) : i); return ul; }
  function renderReport(r, runId) {
    O.selfDevPanel.observe(r?.selfDevelopment);
    deliveryView ||= window.createDeliveryView({
      root: $('report'), fmtTokens, costText, outcomeText, verdictClass: VERDICT_CLASS,
      verifyLabels: VERIFY, phaseLabels: PHASE, levelLabels: LEVEL, roleLabels: ROLE_LABEL,
      openFile: openRunFile, showDiff: showRunDiff,
      source: (id, sourceId, hash) => O.sourceReader.open(id, sourceId, hash),
    });
    deliveryView.render(r, runId);
  }
  // " · 成本 $1.20（领导 $0.80 / 执行者 $0.40）", or nothing for a run from before the cost was measured
  function costText(cost, unpriced, prior) {
    if (!cost) return '';
    if (typeof cost.lead !== 'number' || typeof cost.worker !== 'number') return ' · 成本未计量';
    const gap = unpriced && (unpriced === true || unpriced.lead || unpriced.worker) ? '，有模型不在价目表里' : '';
    const before = prior ? (Number(prior.lead) || 0) + (Number(prior.worker) || 0) : 0;
    const total = prior && ['lead', 'worker'].some(role => prior[role] === null) ? '，这个对话累计未计量' : before > 0 ? `，这个对话累计 ${fmtUsd(before + cost.lead + cost.worker)}` : '';
    return ` · 成本 ${fmtUsd(cost.lead + cost.worker)}（领导 ${fmtUsd(cost.lead)} / 执行者 ${fmtUsd(cost.worker)}，按 API 价格${gap}${total}）`;
  }

  function showRunDiff(runId) { if (runId !== O.viewRunId) setViewRun(runId); O.showPanel('diff'); O.setDiffScope('all'); }
  function showRunReport(runId) { if (runId !== O.viewRunId) setViewRun(runId); else loadReportFor(runId); O.showPanel('report'); }

  // A card whose step never finished (the lead was asked again, the run ended) says so instead of "思考中…" forever.
  function closeCard(ui, badge, text) {
    ui.open = false;
    ui.badge.className = 'badge';
    ui.badge.textContent = badge;
    if (ui.body.isConnected) ui.body.textContent = text;
    else ui.node.append(el('div', 'card-body', text));
  }
  function closeOpenCards() {
    for (const ui of Object.values(O.state.cards)) if (ui.open) closeCard(ui, '未完成', '运行在这一步结束了');
  }

  function onEvent(ev, replay = false) {
    O.pausePanel.event(ev, replay);
    O.roundPanel.event(ev, replay);
    O.strategyPanel.event(ev, replay);
    if (!replay && ev.type === 'strategy_proposals') { O.setPhase('confirm'); O.setStatus('选择组织方案', 'warn'); }
    if (!replay && ev.type === 'strategy_selected') { O.setPhase('lead'); O.setStatus('运行中', 'running'); }
    O.workerTabs?.event(ev);
    O.progress = reduceProgress(O.progress, ev);
    const fn = handlers[ev && ev.type];
    if (fn) fn(ev, replay);
    O.renderProgress();
  }

  async function undoRun(runId, count, button) {
    if (O.running) return O.showError('有一次运行正在进行，先停止它');
    const yes = await ask({
      title: '撤销这次运行？', ok: '撤销', danger: true,
      body: `工作目录会退回到这次运行开始之前，本次运行提交的改动（${count} 个文件）会从工作目录里消失。\n\n` +
        '只有在这次运行之后没有新的提交、没有未提交的改动、也没有被忽略的文件挡在要恢复的位置时才会执行，否则会拒绝。本次运行的提交会保留在一个 git 引用下，需要时还能找回。',
    });
    if (!yes) return;
    button.disabled = true;
    const r = await window.orch.undoRun(runId);
    if (!r.ok) { button.disabled = false; return O.refusal(r, '没有撤销：'); }
    $('form-error').hidden = true;
    O.add(el('div', 'notice', `↩ 已撤销本次运行：工作目录回到了运行之前（撤掉了 ${r.value.undoneCommits} 个提交，仍可从 ${r.value.keptAs} 找回）`));
    toast('已撤销本次运行');
    button.textContent = '已撤销';
    if (O.diffScope === 'all') O.loadRunDiff();
  }

  // Run usage, against the limit when one is set ("已用 / 上限"), amber from 80% on.
  function showTokens(n) {
    const b = $('stat-tokens');
    b.textContent = n == null ? '未计量' : O.state.maxTokens ? `${fmtTokens(n)} / ${fmtTokens(O.state.maxTokens)}` : fmtTokens(n);
    b.classList.toggle('near', Boolean(O.state.maxTokens) && n >= O.state.maxTokens * 0.8);
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initDeliveryReport = () => {

  // the report of one run of the conversation (each run's banner and the picker in the drawer ask for it)
  reportSeq = 0;

  // r: report.json of a run (see report.js). Everything in it that an agent wrote is text, set via textContent.
  deliveryView = null;

  handlers = {
    manual_control(ev, replay) {
      if (!replay || O.running) O.showManualControl(ev);
      if (ev.state === 'released' && O.running) O.setStatus('运行中', 'running');
    },
    run_started(ev, replay) {
      O.resetState();
      O.state.startedAt = Date.parse(ev.ts || '') || null;
      O.setPrior(ev.prior_cost, ev.prior_usage);
      O.state.runId = String(ev.run_dir || '').split(/[\\/]/).filter(Boolean).pop() || '';
      O.selfDevPanel.observe(ev.selfDevelopment);
      const goalLine = String(ev.goal || '').trim().split('\n')[0].slice(0, 80);
      if (!O.threadRuns.some((r) => r.id === O.state.runId)) O.threadRuns.push({ id: O.state.runId, goal: goalLine });
      if (!replay) {
        O.viewingId = O.state.runId;
        O.liveRunId = O.state.runId;
        // this run is now what the next message continues: a new conversation is named after its first run
        const id = ev.thread_id || O.state.runId;
        const first = !O.currentThread || O.currentThread.id !== id;
        if (first) O.moveDraft(id);
        O.currentThread = { id, workspace: ev.workspace, title: first ? goalLine : O.currentThread.title };
        // the folder chip names the run's folder too (a run started elsewhere, or with the field still empty)
        if (ev.workspace && !O.samePath($('f-workspace').value, ev.workspace)) { $('f-workspace').value = ev.workspace; O.saveForm(); O.renderLaunchInfo(); }
        O.renderThreadChip();
        O.setSaveWarn(null);
        O.refreshHistory();                                                  // the conversation shows up (or moves) at the top of the list
      }
      O.viewRunId = replay ? O.viewRunId : O.state.runId;
      renderRunPicker();
      O.state.maxTokens = (ev.limits && ev.limits.max_tokens) || 0;
      showTokens(0);
      O.showCost();
      resetReport();
      O.setPhase(null);
      if (O.diffScope === 'all') O.setDiffScope('last');
      O.hideApproval();
      O.blocked = 0;
      $('stat-blocked').textContent = '0';
      $('stat-round').textContent = '–';
      const goal = el('div', 'card goal', '', el('div', 'card-head', '', el('span', 'role', '你')));
      const g = String(ev.goal || '');
      goal.append(g.length > 240 ? O.details(g.slice(0, 120).replace(/\s+/g, ' ') + '…（展开全文）', g) : el('div', 'card-body', g));
      const info = el('div', 'chip-row');
      info.append(O.chip('工作目录 ' + ev.workspace, 'info'));
      if (ev.lead && ev.worker) {
        const who = (r) => `${ENGINE_LABEL[r.engine] || r.engine} ${r.model || '默认模型'}${r.effort ? ' · ' + r.effort : ''}${r.speed === 'fast' ? ' · 快速' : ''}`;
        info.append(O.chip('领导：' + who(ev.lead), 'info'), O.chip('执行者：' + who(ev.worker), 'info'));
      }
      info.append(O.chip(ev.verify.hidden ? '验收：隐藏' : ev.verify.configured ? '验收：' + ev.verify.command : (ev.offered_checks || []).length ? `验收：领导从 ${ev.offered_checks.length} 项项目检查里挑` : '验收：未设置', 'info'));
      if (ev.limits) info.append(O.chip(`最多 ${ev.limits.max_rounds} 轮`, 'info'));
      const mark = el('div', 'divider', O.threadRuns.length > 1 ? `第 ${O.threadRuns.findIndex((r) => r.id === O.state.runId) + 1} 条请求` : '新任务');
      mark.dataset.run = O.state.runId;
      O.add(mark);
      O.add(goal); O.add(info);
      if (!replay) { O.setStatus('运行中', 'running'); O.startClock(); if (!O.openPanel) O.showPanel('log'); }
    },
    verify_check_started(ev, replay) {
      if (!replay && (!O.viewRunId || O.viewRunId === O.state.runId)) drawVerify({ head: `正在验收：${ev.name}`, out: '', run: O.state.runId || '', file: '' });
    },
    verify_check_result(ev) {
      O.add(el('div', 'chip-row', '', O.chip(`${ev.name}：${VERIFY[ev.status] || ev.status} · ${(ev.durationMs / 1000).toFixed(1)} 秒${ev.timedOut ? '（超时）' : ''}`, ev.status === 'pass' ? 'pass' : 'fail')));
    },
    verify_result(ev) {
      // reused_from: the final check took a passing check of the very same files instead of running the suite again
      const reused = ev.reused_from ? `（沿用第 ${ev.reused_from.round} 轮${PHASE[ev.reused_from.phase] || ev.reused_from.phase}的结果，文件未变）` : '';
      const label = `验收（${PHASE[ev.phase] || ev.phase}）：${VERIFY[ev.status] || ev.status}${reused}`;
      if (!(ev.phase === 'initial' && ev.status === 'na')) O.add(el('div', 'chip-row', '', O.chip(label, ev.status === 'pass' ? 'pass' : ev.status === 'fail' ? 'fail' : 'na')));
      const v = {
        head: `${PHASE[ev.phase] || ev.phase}${ev.round ? ` · 第 ${ev.round} 轮` : ''}：${VERIFY[ev.status] || ev.status}${reused}${ev.timed_out ? '（超时被停止）' : ''}${ev.tree_clean === false ? ' · 开始时工作区有未提交改动' : ''}`,
        out: ev.output || '', run: O.state.runId || '', file: ev.attachment || '',
      };
      O.runData(O.state.runId).verify = v;
      if (!O.viewRunId || O.viewRunId === O.state.runId) drawVerify(v);
      $('tab-verify').classList.remove('alert');                         // the dot says how the LATEST verify went
      O.markFresh('verify', ev.status === 'fail');
    },
    round_started(ev) {
      O.hideApproval();
      const round = ev.worker_round ?? ev.round;
      O.add(el('div', 'divider', `第 ${round} / ${ev.max_rounds} 轮`));
      $('stat-round').textContent = `${round}/${ev.max_rounds}`;
    },
    run_resumed(ev, replay) {
      if (!O.state.runId && ev.run_dir) O.state.runId = String(ev.run_dir).split(/[\\/]/).filter(Boolean).pop() || '';
      if (ev.prior_cost) O.setPrior(ev.prior_cost, ev.prior_usage);
      if (!replay) {
        // the window now works in this run's conversation and folder, whatever it showed before
        O.liveRunId = O.state.runId;
        O.viewRunId = O.state.runId || O.viewRunId;
        if (ev.thread_id) {
          const known = O.threads.find((t) => t.id === ev.thread_id);
          if (!O.currentThread || O.currentThread.id !== ev.thread_id) { O.saveDraft(); O.currentThread = { id: ev.thread_id, workspace: ev.workspace || '', title: (known && known.title) || String(ev.goal || '').trim().split('\n')[0].slice(0, 80) }; O.loadDraft(); }
          if (ev.workspace && !O.samePath($('f-workspace').value, ev.workspace)) { $('f-workspace').value = ev.workspace; O.saveForm(); }
          O.renderThreadChip();
          O.renderHistory();
        }
      }
      O.add(el('div', 'divider', `${ev.held ? '从暂停处继续' : '从中断处继续'} · 第 ${ev.round} 轮（第 ${ev.resumed} 次恢复）`));
      for (const [role, to] of Object.entries(ev.role_changes || {})) {
        O.add(el('div', 'notice calm', `⇄ ${ROLE_LABEL[role] || role}换成了 ${ENGINE_LABEL[to.engine] || to.engine}${to.model ? ` · ${to.model}` : ''}（原来是 ${ENGINE_LABEL[to.from?.engine] || to.from?.engine || '?'}${to.from?.model ? ` · ${to.from.model}` : ''}），用新的会话接手`));
      }
      if (ev.held) O.add(el('div', 'notice calm', ev.held.partial_commit
        ? `↻ 暂停前执行者做到一半的改动已提交为 ${ev.held.partial_commit}；新的领导会拿到暂停原因和这之前发生的一切后接着决定。`
        : '↻ 新的领导会拿到暂停原因和这之前发生的一切（由 app 测得）后接着决定。'));
      else O.add(el('div', 'notice calm', ev.partial_commit
        ? `↻ 中断时执行者做到一半的改动已单独提交为 ${ev.partial_commit}；新的领导会拿到这之前发生的一切（由 app 测得）后接着决定。`
        : '↻ 新开的两个终端接手了这次运行；新的领导会拿到这之前发生的一切（由 app 测得）后接着决定。'));
      if (!replay) { O.setStatus('运行中', 'running'); O.startClock(); }
    },
    run_held(ev, replay) {
      const who = ROLE_LABEL[ev.role] || ev.role;
      const banner = el('div', 'banner warn', `⏸ ${who}（${ENGINE_LABEL[ev.engine] || ev.engine || '?'}）的账户${ev.kind === 'account' ? '登录失效' : '额度用完'}，运行已暂停，可以继续`);
      banner.append(el('span', 'sub', [
        ev.resets_at ? `额度约在 ${new Date(ev.resets_at).toLocaleString()} 恢复。` : '',
        ev.partial_commit ? `执行者做到一半的改动已提交为 ${ev.partial_commit}。` : '',
        '点上方横条里的“继续”接着做；可以给停下的角色换一个引擎或模型。',
      ].join('')));
      if (ev.message) banner.append(el('span', 'sub', explain(ev.message)));
      O.add(banner);
      O.setPhase(null);
      if (!replay) { O.setStatus('已暂停（账户）', 'warn'); O.stopClock(); O.setRunning(false); O.refreshInterrupted(); }
    },
    resume_refused(ev, replay) {
      const banner = el('div', 'banner bad', '没有继续这次运行');
      banner.append(el('span', 'sub', ev.message || ''));
      O.add(banner);
      O.setPhase(null);
      if (!replay) { O.setStatus('没有继续', 'bad'); O.stopClock(); O.setRunning(false); O.refreshInterrupted(); }
    },
    run_preflight_failed(ev, replay) {
      O.state.runId = ev.run_id;
      if (!replay) { O.liveRunId = ev.run_id; O.viewRunId = ev.run_id; O.setRunning(false); O.stopClock(); }
      O.add(el('div', ev.cancelled ? 'notice warn' : 'notice bad', (ev.cancelled ? '启动已取消，未提交任务：' : '启动失败，未提交任务：') + (ev.message || '')));
    },
    workspace_change(ev, replay) {
      O.add(el('div', 'notice warn', ev.message || '检测到外来改动，已暂停'));
      if (!replay) O.showWorkspaceChange({ runId: ev.run_id, changeId: ev.change_id, paths: ev.paths });
    },
    workspace_change_resolved(ev) { O.add(el('div', 'notice calm', '外来改动已单独保留为基线：' + (ev.paths || []).join('、'))); },
    delivery_report(ev, replay) {
      if (!ev.report) return;
      if (!O.viewRunId || O.viewRunId === O.state.runId) renderReport(ev.report, O.state.runId);
      // a run that just ended shows its delivery summary at once: the verdict, what changed, what is still open
      if (!replay) { setViewRun(O.state.runId); O.showPanel('report'); } else O.markFresh('report', ev.report.verdict && ev.report.verdict.code === 'not_done');
    },
    public_events(ev) {
      if (!ev.count || !ev.evidence?.sourceId) return;
      const runId = O.state.runId || O.viewRunId;
      const row = el('div', 'notice calm', (ROLE_LABEL[ev.role] || ev.role) + '：' + ev.count + ' 条公开记录已保存 ');
      const button = el('button', 'ghost small', '查看原文');
      button.addEventListener('click', () => O.showEvidenceSource(runId, ev.evidence.sourceId));
      row.append(button); O.add(row);
    },
    message_sent(ev) {
      const d = O.details(`→ 发给${ROLE_LABEL[ev.role] || ev.role}的第 ${ev.n} 条消息（${String(ev.text).length} 字符，原文可展开）`, ev.text);
      d.classList.add('sent');
      O.add(d);
    },
    leader_started(ev, replay) {
      if (!replay) O.setPhase('lead');
      const before = O.state.cards['L' + ev.round];
      if (before && before.open) closeCard(before, '回复不可用', '这次回复里没有可用的决定，已让领导重新回答（见下方提示）');
      const ui = O.card('leader', '领导', ev.round);
      ui.badge.textContent = '思考中…';
      ui.body.textContent = '正在读代码、制定下一步…';
      ui.open = true;
      O.state.cards['L' + ev.round] = ui;
      O.add(ui.node);
    },
    leader_decision(ev, replay) {
      let ui = O.state.cards['L' + ev.round];
      if (!ui) { handlers.leader_started(ev, true); ui = O.state.cards['L' + ev.round]; }
      ui.open = false;
      ui.badge.className = 'badge ' + ev.decision;
      ui.badge.textContent = DECISION[ev.decision] || ev.decision;
      ui.body.textContent = ev.summary;
      if (ev.decision === 'ask' && ev.question && ev.question !== ev.summary) {
        ui.node.append(el('div', 'card-body', '', el('b', '', '问你：'), ev.question));
      }
      if (ev.approved) ui.badge.after(el('span', 'badge ok', '已批准改动'));
      if (ev.checklist && ev.checklist.length) {
        ui.node.append(list(ev.checklist.map((c) => el('li', '', '', el('span', 'mk ' + (c.met ? 'ok' : c.waived ? 'waived' : 'bad'), c.met ? '✓' : c.waived ? '–' : '✗'), el('span', '', c.item + (c.waived ? '（你说不用做）' : '')), c.evidence ? el('span', 'ev', ' — ' + c.evidence) : null)), 'checklist'));
      }
      // protocol 2: the lead's judgement of the batch it was shown, per requirement, with the evidence it cites
      if (ev.review && ev.review.results && ev.review.results.length) {
        const mk = { met: ['ok', '✓'], waived: ['waived', '–'], not_met: ['bad', '✗'], blocked: ['bad', '⛔'] };
        ui.node.append(list(ev.review.results.map((x) => el('li', '', '', el('span', 'mk ' + (mk[x.status] || mk.not_met)[0], (mk[x.status] || mk.not_met)[1]),
          el('span', '', `${x.requirementId} ${RESULT[x.status] || x.status}`), x.evidenceRefs && x.evidenceRefs.length ? el('span', 'ev', ' — ' + x.evidenceRefs.join(', ') + (x.basis ? `：${x.basis}` : '')) : x.basis ? el('span', 'ev', ' — ' + x.basis) : null)), 'checklist'));
        O.setReqs(null, Object.fromEntries(ev.review.results.map((x) => [x.requirementId, x])));
      }
      if (ev.conclusion && ev.conclusion !== 'succeeded') ui.badge.after(el('span', 'badge warn', ev.conclusion === 'partial' ? '部分完成' : '无法完成'));
      if (ev.task && ev.task.trim()) ui.node.append(O.details('派给执行者的任务', ev.task));
      if (!replay && ev.decision === 'done') O.setPhase('verify');            // a "done" is checked against the verify command first
    },
    requirements_changed(ev) { O.setReqs(ev.ledger); },
    evidence_gate(ev) {
      if (ev.pass) O.add(el('div', 'notice', '✓ 证据门通过：每条必需需求都有 app 测得、与交付版本一致的证据'));
      else O.add(el('div', 'notice', `⚠ 证据门没有通过${ev.settle === 'PARTIAL' ? '（有必需需求未满足）' : '（有需求缺少可核验的证据）'}：` + (ev.gaps || []).map((g) => `${g.requirementId ? g.requirementId + ' ' : ''}${g.problem}`).join('；')));
    },
    notice(ev, replay) {
      if (!replay && ['state_save_failed', 'log_save_failed'].includes(ev.code)) O.setSaveWarn(ev.detail || ev.message);
      if (!replay && ['state_save_recovered', 'log_save_recovered'].includes(ev.code)) O.setSaveWarn(null);
      const base = ev.code === 'worker_wrap_up' && ev.reason === 'redirect' ? '领导根据你的留言叫停了执行者 —— app 让它汇报做到了哪里，再交给领导重新安排'
        : ev.code === 'provider_busy' ? `模型服务暂时满载，${roleName(ev.role)}这一步被中断 —— app 不换模型，等一会儿后在同一会话里重发同一条消息`
          : NOTICE[ev.code] || ev.message;
      const detail = NOTICE_DETAIL[ev.code] ? NOTICE_DETAIL[ev.code](ev) : '';
      const row = el('div', 'notice', (ev.level === 'warn' ? '⚠ ' : '') + base + (detail || ''));
      // waiting hours for a usage limit is the person's call: they may hold the run and continue it on another engine instead
      if (ev.code === 'quota_wait' && !replay && O.running) {
        const b = el('button', 'ghost', '不等了：暂停，稍后继续或换引擎');
        b.addEventListener('click', async () => {
          b.disabled = true;
          const r = await window.orch.holdQuotaWait();
          if (!r.ok || !r.value) { b.disabled = false; toast(r.ok ? '现在没有在等额度' : (r.error || '没能暂停')); }
        });
        row.append(' ', b);
      }
      O.add(row);
    },
    terminal_input_missing(ev) {
      const who = ROLE_LABEL[ev.role] || ev.role;
      O.add(el('div', 'notice', ev.retrying
        ? `⚠ 发给${who}的消息没有出现在终端输入框里 —— 没有按回车；app 已删掉刚输入的字，正在重新输入一次`
        : `⚠ 重新输入后，消息仍没有出现在${who}终端的输入框里 —— 没有按回车；当时终端的画面已记录在运行日志里`));
    },
    guard_blocked(ev) {
      O.blocked++;
      $('stat-blocked').textContent = String(O.blocked);
      const text = `护栏拦截了${ROLE_LABEL[ev.role] || ev.role}的一次越界尝试（${ev.tool}）：${ev.detail}`;
      O.add(el('div', 'notice', '🛡 ' + text));
      O.boundsRow('warn', ROLE_LABEL[ev.role] || ev.role, text);
    },
    boundary_check(ev) {
      const who = ROLE_LABEL[ev.role] || ev.role;
      const exp = ev.expected || {};
      const want = [exp.sandbox && `沙箱 ${exp.sandbox}`, exp.permissionMode && `权限模式 ${exp.permissionMode}`, exp.writes === 'none' ? '只读' : exp.writes === 'workspace' ? '仅限工作目录' : ''].filter(Boolean).join(' · ');
      const o = ev.observed || {};
      const got = [o.model, o.sandbox, o.approval && `审批 ${o.approval}`, o.permissionMode, o.effort && `思考 ${o.effort}`].filter(Boolean).join(' · ');
      if (ev.level === 'ok') O.boundsRow('ok', who, `实际设置与要求一致（要求：${want || '—'}；实际：${got || '—'}）`);
      else {
        O.boundsRow(ev.level === 'warn' ? 'warn' : 'bad', who, '实际设置与要求不符：' + ev.problems.join('；'));
        O.add(el('div', 'notice', `⚠ ${who}的实际设置与要求不符：${ev.problems.join('；')}`));
      }
      if (O.termState[ev.role]) { O.termState[ev.role].observed = ev.observed; O.boundaryLine(ev.role); }
    },
    boundary_violation(ev) {
      const who = ROLE_LABEL[ev.role] || ev.role;
      const files = ev.paths && ev.paths.length ? `（涉及：${ev.paths.slice(0, 8).join('、')}）` : '';
      const text = `${who}越过了它的边界：${ev.detail}${files}`;
      O.add(el('div', 'notice bad', '⛔ ' + text));
      O.boundsRow('bad', who, text);
      O.setStatus('越界，已停止', 'bad');
    },
    // (a replayed request is shown from the run's snapshot instead: only the app knows whether it is still waiting, see applyRunSnapshot)
    awaiting_confirmation(ev, replay) {
      if (replay) return;
      O.showApproval(ev.task);
    },
    awaiting_answer(ev, replay) {
      if (replay) return;
      O.showQuestion(ev);
    },
    person_answered(ev) {
      O.hideQuestion();
      const ui = O.card('note', '你（回答）', '');
      ui.node.querySelector('.role').textContent = '你（回答）';
      ui.badge.textContent = '已交给领导，运行继续';
      ui.badge.className = 'badge ok';
      ui.body.textContent = ev.answer || '';
      O.add(ui.node);
    },
    // what you wrote to the lead while the run was going, and when it reached the lead (at once while the worker works: consult)
    user_note(ev) {
      const ui = O.card('note', '你（插话）', '');
      ui.node.querySelector('.role').textContent = '你（插话）';
      ui.badge.textContent = ev.consult ? '领导马上会看（执行者继续工作）' : '等领导下一次收到消息时交给领导';
      ui.body.textContent = ev.text || '';
      O.state.noteCards = (O.state.noteCards || []).concat(ui);
      O.add(ui.node);
    },
    user_note_delivered(ev) {
      for (const ui of O.state.noteCards || []) { ui.badge.textContent = '已交给领导'; ui.badge.className = 'badge ok'; }
      O.state.noteCards = [];
      O.add(el('div', 'notice calm', `↪ 你的 ${ev.count} 条留言已经交给领导`));
    },
    // the lead read your note while the worker works: it lets the task go on, or stops the worker to plan again
    lead_consult(ev, replay) {
      const redirect = ev.decision === 'redirect' && ev.applied;
      const later = ev.decision === 'redirect' && !ev.applied && ev.batch;
      const ui = O.card('brief', '领导', ev.round);
      ui.badge.textContent = redirect ? '看了你的留言：叫停执行者，重新安排' : later ? '看了你的留言：这批任务收齐后重新安排' : '看了你的留言：当前任务继续';
      ui.badge.className = redirect || later ? 'badge warn' : 'badge info';
      ui.body.textContent = ev.summary || (ev.readable ? '' : '（领导的回答无法读取，执行者继续当前任务）');
      O.add(ui.node);
      if (!replay) toast('领导：' + (ev.summary || ui.badge.textContent).slice(0, 140));
    },
    // the lead's update for you: shown, never waited for (a desktop notification when the window is in the background)
    lead_brief(ev, replay) {
      const ui = O.card('brief', '领导', ev.round);
      ui.badge.textContent = '同步给你';
      ui.badge.className = 'badge info';
      ui.body.textContent = ev.text || '';
      O.add(ui.node);
      if (!replay) toast('领导：' + String(ev.text || '').slice(0, 140));
    },
    explore_charter(ev) {
      const rows = [['问题', ev.question], ['算作回答的标准', ev.success], ['止损条件', ev.stop]].filter(([, v]) => v);
      const ui = O.card('brief', '探索目标', ev.round);
      ui.badge.textContent = '领导定下的';
      ui.body.replaceChildren(...rows.map(([k, v]) => el('div', '', '', el('b', '', k + '：'), v)));
      O.add(ui.node);
    },
    // the lead chose which of the project's own checks the app runs after every task (no verify command was set)
    checks_chosen(ev) {
      const names = (ev.checks || []).map((c) => c.name);
      const parts = [el('div', '', '', el('b', '', '验收：'), names.length ? `领导选了 ${names.join('、')}，app 每轮之后自己运行` : '领导没有选项目自带的检查，只由领导审查')];
      if ((ev.dropped || []).length) parts.push(el('div', '', '', el('b', '', '撤下：'), ev.dropped.map((d) => d.name + (d.last === 'fail' ? '（撤下时未通过）' : '')).join('、')));
      const n = el('div', 'notice calm explore-step', '', ...parts);
      n.title = (ev.checks || []).map((c) => c.command).join('\n');
      O.add(n);
    },
    explore_step(ev) {
      const parts = [];
      if (ev.learned) parts.push(el('div', '', '', el('b', '', '上一个实验得出：'), ev.learned));
      if (ev.hypothesis) parts.push(el('div', '', '', el('b', '', '这一轮验证：'), ev.hypothesis));
      O.add(el('div', 'notice calm explore-step', '', ...parts));
    },
    task_rejected(ev) {
      O.add(el('div', 'notice', `↩ 你没有批准这个任务，已把你的意见发回给领导：${ev.feedback || ''}`));
    },
    usage_live(ev, replay) {
      if (replay) return;
      showTokens(ev.run_tokens);
      O.setCost(ev.run_cost, ev.costs, ev.unpriced, ev.details);
    },
    executor_started(ev, replay) {
      O.hideApproval();
      if (!replay) { O.setPhase('worker'); if ($('status').textContent === '等待你确认') O.setStatus('运行中', 'running'); }
      const seat = O.workerSeatLabel(ev);
      const ui = O.card('executor', seat ? '执行者 ' + seat : '执行者', ev.round);
      ui.badge.textContent = '执行中…';
      ui.open = true;
      ui.body.remove();
      if (ev.task && String(ev.task).trim()) ui.node.append(O.details('收到的任务', ev.task));
      O.state.cards[O.executorKey(ev)] = ui;
      O.add(ui.node);
    },
    executor_finished(ev) {
      const ui = O.state.cards[O.executorKey(ev)];
      if (!ui) return;
      ui.open = false;
      // a step the lead stopped after your note is a change of plan, not a failure
      ui.badge.className = 'badge ' + (ev.ok ? 'ok' : ev.redirected ? 'warn' : 'failed');
      ui.badge.textContent = ev.ok ? '成功' : ev.redirected ? '被叫停' : '失败';
      ui.meta.textContent = `${Math.round(ev.seconds)} 秒`;
      const problems = (ev.problems || []).map(explain).concat(ev.error && !(ev.problems || []).length ? [explain(ev.error)] : []);
      if (!ev.ok) ui.node.append(el('div', 'card-body', '问题：' + (problems.join('；') || (ev.attempt_status ? `未完成（${ev.attempt_status}）` : '没有记录原因'))));
      if (ev.report) ui.node.append(O.details(ev.redirected ? '执行者报告（被领导叫停后补写，工作没做完）' : ev.late ? '执行者报告（到时间上限后补写，工作可能没做完）' : '执行者报告', ev.report));
    },
    batch_collected(ev) {
      const list = ev.assignments || [];
      const done = list.filter((a) => a.status === 'COMPLETED').length;
      O.add(el('div', 'notice calm', `⧉ 这一批 ${list.length} 个 Worker 任务已全部收回（完成 ${done} 个），交给领导审查`));
    },
    lane_integration_published() {
      O.add(el('div', 'notice calm', '⧉ 领导接受的 Worker 结果已依次合入工作目录，接下来领导审查合并后的结果'));
    },
    lane_integration_conflict(ev) {
      O.add(el('div', 'notice', `⚠ 合并 Worker 结果时发生冲突（${(ev.files || []).slice(0, 6).join('、') || '文件未知'}），工作目录已退回合并前；领导会重新安排`));
    },
    lane_results_rejected(ev) {
      O.add(el('div', 'notice calm', `↩ 领导没有接受 ${(ev.assignments || []).length} 个 Worker 结果；候选改动保留，没有合入工作目录`));
    },
    worker_startup_failed(ev) {
      O.add(el('div', 'notice', `⚠ ${O.workerSeatLabel(ev, true) || ev.workerId} 没能启动：${explain(String(ev.error || '原因未知')).slice(0, 300)}（右键它的标签查看启动记录）`));
    },
    worker_stop_requested(ev) {
      O.add(el('div', 'notice calm', `■ 你停止了 ${O.workerSeatLabel(ev, true) || ev.workerId} 的当前任务；它的要求仍待完成`));
    },
    commit(ev, replay) {
      O.add(el('div', 'chip-row', '', O.chip(ev.changed ? `已提交 ${ev.sha}` : '没有文件改动', ev.changed ? 'info' : 'na', ev.stat)));
      if (ev.changed) O.renderDiff(ev.diff);
      if (!replay) O.setPhase('verify');                                       // the app verifies right after committing
    },
    usage(ev) {
      showTokens(ev.run_tokens);
      if (typeof ev.run_cost === 'number' || ev.run_cost === null) O.setCost(ev.run_cost, ev.costs || { ...O.state.costs, [ev.role]: ev.total_cost }, ev.unpriced, ev.details);
      const t = O.termState[ev.role];
      if (t) { t.usage = { fresh: (t.usage && t.usage.fresh) || 0 }; if (ev.quota) t.quota = ev.quota; O.boundaryLine(ev.role); }
    },
    run_finished(ev, replay) {
      O.hideApproval();
      closeOpenCards();
      const c = conclusionOf(ev);
      const label = c.label;
      const banner = el('div', 'banner ' + (BANNER_TONE[c.tone] || 'neutral'), label);
      const times = ev.lead_seconds !== undefined ? ` · 领导用时 ${secondsText(ev.lead_seconds)} · 执行者用时 ${secondsText(ev.worker_seconds)}` : '';
      const guard = ev.blocked_attempts ? ` · 护栏拦截 ${ev.blocked_attempts} 次` : '';
      const used = ev.tokens ? ` · 用量 ${fmtTokens(['lead', 'worker'].every(role => typeof ev.tokens[role] === 'number') ? ev.tokens.lead + ev.tokens.worker : null)} token（领导 ${fmtTokens(ev.tokens.lead)} / 执行者 ${fmtTokens(ev.tokens.worker)}）` : '';
      banner.append(el('span', 'sub', `${outcomeText(ev)} · ${ev.rounds} 轮${times}${used}${costText(ev.cost, ev.cost_unpriced, ev.prior_cost)}${guard}`));
      // a replayed run's clock never ran: the top bar shows how long it took, from its start to its end
      const ended = Date.parse(ev.ts || '');
      if (replay && O.state.startedAt && ended >= O.state.startedAt) $('stat-time').textContent = secondsText((ended - O.state.startedAt) / 1000);
      if (ev.prior_cost) O.setPrior(ev.prior_cost, ev.prior_usage);
      if (ev.cost) O.setCost(['lead', 'worker'].every(role => typeof ev.cost[role] === 'number') ? ev.cost.lead + ev.cost.worker : null, ev.cost, ev.cost_unpriced, ev.usage_detail);
      // the lead needs you: answer right here, the next message carries on in this conversation with his question and your answer
      if (ev.status === 'blocked') {
        const question = String(ev.outcome || '').replace(/^blocked:\s*/, '');
        const actions = el('div', 'banner-actions');
        const reply = el('button', 'primary', '回复领导');
        reply.type = 'button';
        reply.addEventListener('click', () => O.setReply(question));
        actions.append(reply);
        banner.append(actions);
        if (!replay) setTimeout(() => O.setReply(question), 0);
      }
      if (ev.changed_count > 0 && O.state.runId) {
        // look at, or take back, everything this run did
        const actions = el('div', 'banner-actions');
        const runId = O.state.runId;
        const files = el('button', 'ghost', `查看整次运行的改动（${ev.changed_count} 个文件）`);
        files.type = 'button';
        files.addEventListener('click', () => showRunDiff(runId));
        const undo = el('button', 'danger', '撤销本次运行（回到运行前）');
        undo.type = 'button';
        undo.addEventListener('click', () => undoRun(runId, ev.changed_count, undo));
        actions.append(files, undo);
        banner.append(actions);
      }
      if (ev.verdict && ev.report) {
        const go = el('button', 'ghost', '查看交付报告');
        go.type = 'button';
        const runId = O.state.runId;
        go.addEventListener('click', () => showRunReport(runId));
        let actions = banner.querySelector('.banner-actions');
        if (!actions) { actions = el('div', 'banner-actions'); banner.append(actions); }
        actions.insertBefore(go, actions.querySelector('.danger'));
      }
      if (ev.uncommitted_count) banner.append(el('span', 'sub', `工作区里还有 ${ev.uncommitted_count} 个未提交的改动，不在交付的提交里（见交付报告）`));
      O.add(banner);
      // what you wrote to the lead that never reached the lead goes back into the input box, to be sent as the next request
      const lost = (ev.undelivered_notes || []).filter((t) => String(t).trim());
      if (!replay && lost.length) {
        const text = lost.join('\n\n');
        O.goalBox.value = O.goalBox.value.trim() ? `${O.goalBox.value.trim()}\n\n${text}` : text;
        O.autoGrow();
        O.saveDraft();
        toast(`你写给领导的 ${lost.length} 条话没有送到（运行先结束了），已放回输入框`, 'warn');
      }
      O.setStatus(label, PILL_TONE[c.tone] || 'idle');
      O.setPhase(null);
      if (!replay) { O.stopClock(); O.setRunning(false); O.refreshInterrupted(); }
    },
    run_aborted(ev, replay) {
      O.hideApproval();
      closeOpenCards();
      O.setPhase(null);
      const banner = el('div', 'banner bad', '运行异常中断');
      banner.append(el('span', 'sub', explain(ev.message || '')));
      O.add(banner);
      O.setStatus('中断', 'bad');
      if (!replay) { O.stopClock(); O.setRunning(false); }
    },
  };
  };
})();
