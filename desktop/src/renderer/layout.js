(() => {
  'use strict';
  // Layout: the splitter between the terminals and the drawer's height (both remembered).
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $ } = window.OrchDom;
  const { toast } = window.OrchDialogs;
  const { ROLES } = window.OrchWording;
  const { reduceProgress } = window.OrchProgress;
  Object.assign(O, { applyRunSnapshot });
  let compactProgress, progressChosen, changedTimer;
  function setProgressPanel(on) {
    $('work-progress').hidden = !on;
    $('progress-expand').hidden = on;
    $('btn-progress').setAttribute('aria-expanded', String(on));
    $('btn-progress').title = on ? '收起计划与监控' : '展开计划与监控';
    $('btn-progress').setAttribute('aria-label', $('btn-progress').title);
    O.fitAll();
  }
  function toggleProgressPanel(on) {
    progressChosen = true;
    O.layout.progress = on;
    setProgressPanel(on);
    O.saveLayout();
    (on ? $('progress-close') : $('btn-progress')).focus();
  }
  function setSplit(frac) {
    const f = Math.min(0.8, Math.max(0.2, Number(frac) || 0.5));
    O.layout.split = f;
    $('stage').style.setProperty('--left', `${f}fr`);
    $('stage').style.setProperty('--right', `${1 - f}fr`);
    $('split').setAttribute('aria-valuenow', String(Math.round(f * 100)));
    O.fitAll();
  }
  function setDrawer(px) {
    const h = Math.round(Math.min(window.innerHeight * 0.7, Math.max(120, Number(px) || 0)));
    O.layout.drawer = h;
    document.documentElement.style.setProperty('--drawer-h', `${h}px`);
    O.fitAll();
  }
  function drag(axis, onMove) {
    return (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      document.body.classList.add('dragging', axis === 'x' ? 'dragging-x' : 'dragging-y');
      const move = (m) => onMove(m);
      const up = () => {
        document.body.classList.remove('dragging', 'dragging-x', 'dragging-y');
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        O.saveLayout();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    };
  }

  // What a reloaded page cannot learn from the run's log: whether a task is waiting for approval right now, where the loop is, which
  // conversation and settings the run has, when it started, whether its progress can be saved. The app's snapshot says it.
  function applyRunSnapshot(run) {
    O.workerTabs?.restoreTurns(run?.workerTurns);
    O.selfDevPanel.observe(run?.selfDevelopment);
    if (!run) return;
    O.pausePanel.restore(run);
    O.roundPanel.restore(run);
    // Events can arrive while the history IPC call is in flight. Never replace a newer replay/live plan with an older snapshot.
    if (run.progress && (!O.progress.seq || !run.progress.seq || run.progress.seq >= O.progress.seq)) O.progress = JSON.parse(JSON.stringify(run.progress));
    O.progress.status = 'running';
    O.progress.stage = run.stage || O.progress.stage;
    if (run.awaiting) O.progress = reduceProgress(O.progress, { type: 'awaiting_confirmation' });
    // The terminal snapshot is authoritative for live permission dialogs, including runs created by older versions.
    for (const role of ROLES) O.progress = reduceProgress(O.progress, { type: 'terminal_attention', role, on: Boolean(O.termState[role].attention) });
    O.renderProgress();
    if (run.requirements) O.setReqs(run.requirements, run.reviewResults || {});
    O.applySettings(run.settings);
    const known = O.threads.find((t) => t.id === run.threadId);
    O.currentThread = { id: run.threadId, workspace: run.workspace, title: (known && known.title) || run.goal || '' };
    O.viewingId = run.runId;
    O.liveRunId = run.runId;
    O.renderThreadChip();
    O.renderHistory();
    O.state.maxTokens = run.maxTokens || O.state.maxTokens || 0;
    O.showTokens(run.tokens);
    if (run.priorCost) O.setPrior(run.priorCost);
    if (run.priorUsage) O.state.priorUsage = run.priorUsage;
    O.setCost(run.cost, run.costs, run.unpriced, run.details);
    if (run.round) $('stat-round').textContent = `${run.workerRounds ?? run.round}/${run.maxRounds}`;
    O.startClock(run.startedAt);
    O.setPhase(run.stage || null);
    O.setSaveWarn(run.saveError || null);
    if (run.awaiting && run.awaiting.kind === 'strategy') {
      O.strategyPanel.show(run.awaiting);
      O.setPhase('confirm');
      O.setStatus('选择组织方案', 'warn');
    }
    else if (run.awaiting && run.awaiting.kind === 'workspace_change') O.showWorkspaceChange(run.awaiting);
    else if (run.awaiting && run.awaiting.kind === 'question') O.showQuestion(run.awaiting);
    else if (run.awaiting) O.showApproval(run.awaiting.task);
    else if (run.stopping) O.setStatus('正在停止…', 'warn');
    else if (['held', 'reconciling'].includes(run.orchestrationPause?.state)) {
      O.setPhase('confirm');
      O.setStatus(run.orchestrationPause.state === 'held' ? '已暂停新派发' : '暂停恢复核对中', 'warn');
    }
    else O.setStatus('运行中', 'running');
    O.showManualControl(run.manualControl || null);
    if (Object.values(O.termState).some(terminal => terminal.attention || terminal.dialog)) O.setStatus('等你处理', 'warn');
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initLayout = () => {

  // ---- layout: the splitter between the terminals, the drawer's height (both remembered) -------------
  O.layout = (() => { try { return JSON.parse(localStorage.getItem('orch.layout') || '{}') || {}; } catch { return {}; } })();
  O.saveLayout = () => { try { localStorage.setItem('orch.layout', JSON.stringify(O.layout)); } catch { /* optional */ } };
  compactProgress = window.matchMedia('(max-width: 1350px)');
  progressChosen = typeof O.layout.progress === 'boolean';
  $('btn-progress').addEventListener('click', () => toggleProgressPanel($('work-progress').hidden));
  $('progress-close').addEventListener('click', () => toggleProgressPanel(false));
  $('progress-expand').addEventListener('click', () => toggleProgressPanel(true));
  $('work-progress').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); toggleProgressPanel(false); }
  });
  $('split').addEventListener('pointerdown', drag('x', (m) => { const r = $('stage').getBoundingClientRect(); setSplit((m.clientX - r.left) / r.width); }));
  $('split').addEventListener('dblclick', () => { setSplit(0.5); O.saveLayout(); });
  $('split').addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -0.02, ArrowRight: 0.02 }[e.key];
    if (step) { e.preventDefault(); setSplit((O.layout.split || 0.5) + step); O.saveLayout(); } else if (e.key === 'Home') { setSplit(0.5); O.saveLayout(); }
  });
  $('drawer-grip').addEventListener('pointerdown', drag('y', (m) => {
    const bar = document.querySelector('.drawer-bar').getBoundingClientRect();
    setDrawer(window.innerHeight - m.clientY - (window.innerHeight - bar.bottom) - 10);
  }));
  $('drawer-grip').addEventListener('dblclick', () => { delete O.layout.drawer; document.documentElement.style.removeProperty('--drawer-h'); O.saveLayout(); O.fitAll(); });
  O.setSidebar(O.layout.sidebar !== false);
  // A narrow first window starts with the monitoring drawer folded, leaving terminal and menu input reachable.
  // An explicit choice still wins; automatic defaults follow both window size and zoom changes.
  setProgressPanel(progressChosen ? O.layout.progress : !compactProgress.matches);
  compactProgress.addEventListener('change', () => { if (!progressChosen) setProgressPanel(!compactProgress.matches); });
  if (O.layout.split) setSplit(O.layout.split);
  if (O.layout.drawer) setDrawer(O.layout.drawer);

  // Ctrl+1 / Ctrl+2: into a terminal; Ctrl+K: back to the prompt box (the terminals pass these keys on, see makeTerm)
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') { e.preventDefault(); window.orch.newWindow(); return; }
    if (!e.ctrlKey || e.altKey || e.shiftKey || !$('modal').hidden) return;
    const key = e.key.toLowerCase();
    if (key === '1' || key === '2') {
      e.preventDefault();
      const role = key === '1' ? 'lead' : O.workerTabs?.selectedRole || 'worker';
      O.terms[role]?.term.focus();
    }
    else if (key === 'k') { e.preventDefault(); O.goalBox.focus(); }
  }, true);

  for (const role of ROLES) O.makeTerm(role);
  new ResizeObserver(O.fitAll).observe($('term-lead'));
  new ResizeObserver(O.fitAll).observe($('term-worker'));
  O.workerTabs = O.terminalController.createWorkerTabs({ make: O.makeTerm, fitAll: O.fitAll, state: O.termState, dispose: O.terminalViews.dispose,
    current: () => ({ runId: O.liveRunId || O.state.runId }), changed: () => O.workerControlPanel.refresh(),
    onStop: ref => O.workerControlPanel.offer(ref),
    onFailure: failure => O.sourceReader.open(failure.runId, failure.evidence.sourceId, failure.evidence.sha256) });
  O.terminalController.bindWorkers(O.workerTabs, { mine: O.mine, onTermState: O.onTermState });
  window.orch.onEvent((ev) => { if (O.mine(ev)) O.onEvent(ev, false); });
  window.orch.onRunExit((p) => { if (!O.mine(p)) return; O.setPhase(null); if (O.running) { O.stopClock(); O.setRunning(false); } O.setSaveWarn(null); O.refreshInterrupted(); });
  if (window.orch.onCapabilityNotice) window.orch.onCapabilityNotice((notice) => toast(notice && notice.message || '运行分析未完成', 'bad'));
  // the app asks to show one of this window's conversations (a notification about it was clicked, a refusal named it)
  if (window.orch.onSessionShow) window.orch.onSessionShow(async (p) => {
    if (!p || !p.sid) return;
    if (p.sid !== O.currentSid) { await O.switchSession(p.sid); return; }
    if (p.restored) {
      try {
        const r = await window.orch.info();
        // the page heard the run all along while the window was away: only the terminals' output was held back
        if (r && r.running && O.running && r.runId && r.runId === O.liveRunId) await O.drawTerminals(r);
        else if (r && r.session) await O.attach(r);
      } catch (e) { toast(`恢复运行视图失败：${e.message || e}`, 'bad'); }
      O.refreshHistory();
    }
  });
  // another window started or ended a run, or opened a conversation: the list, the interrupted runs and this folder's status may differ
  changedTimer = null;
  if (window.orch.onAppChanged) {
    window.orch.onAppChanged(() => {
      clearTimeout(changedTimer);
      changedTimer = setTimeout(() => { if (O.running) O.refreshHistory(); else O.refreshInterrupted(); O.scheduleWorkspaceStatus(); O.refreshJobs(); if (O.openSheet === 'settings') O.loadCapabilities(); }, 300);
    });
  }

  O.restoreForm();
  O.renderProgress();
  for (const r of ROLES) O.renderRole(r);
  O.resetReport();
  O.refreshHistory();
  O.refreshTerminalButtons();
  O.renderLaunchInfo();
  O.updateTitle();
  O.scheduleWorkspaceStatus();
  O.runEnvCheck();
  O.goalBox.focus();
  O.fitAll();
  // The model lists come from the installed tools (Claude's local model catalog, `codex debug models`).
  window.orch.listCatalog().then((c) => { O.catalog = c || O.catalog; for (const r of ROLES) O.renderRole(r); }).catch(() => {});

  O.initWindowSessions();                       // window-sessions.js
  };
})();
