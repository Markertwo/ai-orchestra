(() => {
  'use strict';
  // The conversations of this window: switching between them and what each keeps.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $ } = window.OrchDom;
  const { toast } = window.OrchDialogs;
  const { ROLES } = window.OrchWording;
  Object.assign(O, { switchSession, newSessionView, drawTerminals, attach });
  let switchSeq;
  // ---- the conversations of this window ------------------------------------------------------------
  // Showing another conversation of the window (one going in the background, or a new one next to the one going) is what a reload
  // does: the page forgets what it showed and takes the conversation's state from the app (attach).
  function resetView() {
    O.roundPanel.restore(null);
    O.pausePanel.restore(null);
    O.strategyPanel.clear();
    O.openSeq++;
    O.saveDraft();
    O.goalBox.value = '';
    O.autoGrow();
    O.stopClock();
    if (O.running) O.setRunning(false);
    O.clearLog();
    O.viewingId = null;
    O.currentThread = null;
    O.replyTo = null;
    $('reply-chip').hidden = true;
    O.workerTabs?.reset();
    O.clearSideAnswers();
    for (const role of ROLES) { O.termState[role] = { state: 'closed' }; O.onTermState({ role, state: 'closed' }); }
    O.appliedSig = '';
    O.setSaveWarn(null);
    O.setStatus('空闲', 'idle');
    O.renderThreadChip();
  }
  async function switchSession(sid) {
    const seq = ++switchSeq;
    let r;
    try { r = await window.orch.switchSession(sid); } catch (e) { r = { ok: false, error: e.message }; }
    if (seq !== switchSeq) return false;
    if (!r || !r.ok) { toast('没能切换过去：' + ((r && r.error) || '未知错误'), 'bad'); O.refreshHistory(); return false; }
    O.currentSid = r.value.session || O.currentSid;
    resetView();
    await attach(r.value);
    O.refreshHistory();
    O.goalBox.focus();
    return true;
  }

  // A new conversation next to the one(s) going: they continue in the background.
  async function newSessionView() {
    const seq = ++switchSeq;
    const info = await window.orch.newSession();
    if (seq !== switchSeq || !info) return;
    O.currentSid = info.session || O.currentSid;
    resetView();
    await attach(info);
    O.refreshHistory();
    O.goalBox.focus();
  }

  // Shows what the app says this conversation is now: its terminals (with what they show), its run, its settings, its conversation.
  // The terminals as the app has them now; false when another conversation was opened meanwhile.
  async function drawTerminals(i) {
    const attachedSid = O.currentSid;
    const attachedSeq = switchSeq;
    for (const role of Object.keys(i.terminals || {})) {
      const t = i.terminals && i.terminals[role];
      if (!t) continue;
      O.onTermState({ role, ...t });
      // a switch brings the terminals' output taken at the same moment; a reload asks for it
      const snapshot = i.snapshots ? i.snapshots[role] : await window.orch.termSnapshot(role);
      if (attachedSid !== O.currentSid || attachedSeq !== switchSeq) return false;
      O.redraw(role, snapshot);
    }
    return true;
  }
  async function attach(i) {
    if (!i) { if (!O.goalBox.value) O.loadDraft(); return; }
    if (i.window) O.windowId = String(i.window);
    if (i.owner) O.draftOwner = String(i.owner);
    if (i.session) O.currentSid = String(i.session);
    O.workerTabs?.registry(i.workerSlots, { live: true });
    if (!(await drawTerminals(i))) return;
    // the team and folder the open terminals were started with
    if (i.workerSlots) $('f-multi-worker').checked = i.workerSlots.enabled === true;
    if (i.workerSlots?.maxWorkers > 1) $('f-max-workers').value = i.workerSlots.maxWorkers;
    if (i.config && i.config.lead && !i.running) {
      O.applySettings({ workspace: i.config.workspace, roles: { lead: i.config.lead, worker: i.config.worker }, verify: $('f-verify').value, verifyChecks: O.verifyEditor.read(), verifyTimeoutMs: Number($('f-verify-timeout').value) * 1000, hideVerify: $('f-hide').checked, confirm: $('f-confirm').checked });
    }
    O.appliedSig = JSON.stringify(O.terminalsConfig());
    if (i.launching && !i.running) { O.setRunning(true); O.setStatus('启动中…', 'running'); }
    if (i.running) {
      O.setRunning(true);
      O.setStatus('运行中', 'running');
      // what already happened in this run is in its log file: replay it, then carry on with the live events
      if (i.runId) {
        try {
          const events = await window.orch.loadHistory(i.runId);
          O.clearLog();
          for (const ev of events) O.onEvent(ev, true);
          O.viewRunId = i.runId;
          O.renderRunPicker();
          O.showPanel('log');
        } catch { /* the log is not readable yet: live events will fill the view */ }
      }
      O.liveRunId = i.runId || null;
      O.applyRunSnapshot(i.run);
      if (!i.run) O.startClock();
    } else if (O.running && !i.launching) {
      // the page still shows a run the app has finished (its end never reached this page): the run's log has how it ended
      await catchUpEndedRun(O.liveRunId || i.lastRunId);
    } else if (i.currentThread && !O.currentThread) {
      // the terminals still hold a conversation (the page was reloaded between two requests, or a conversation that went on in the
      // background is shown again): the next message carries on there, and the log shows what it did
      const known = O.threads.find((t) => t.id === i.currentThread);
      O.currentThread = { id: i.currentThread, workspace: i.workspace || '', title: (known && known.title) || '', runIds: known && known.runIds };
      O.renderThreadChip();
      O.renderHistory();
      const seq = O.openSeq;
      try {
        if (known) await O.replayThread(known, () => seq === O.openSeq && !O.running);
        else if (i.lastRunId) await O.replayRuns([i.lastRunId], { isCurrent: () => seq === O.openSeq && !O.running });
      } catch { /* the log is not readable: the terminals still show the conversation */ }
    }
    if (!O.goalBox.value) O.loadDraft();
    // the form now shows the team the open terminals run with (a run's snapshot may have put it back just above)
    if (O.terminalsOpen()) O.appliedSig = JSON.stringify(O.terminalsConfig());
    O.refreshTerminalButtons();
    if (!i.running && !i.launching) O.refreshInterrupted();
  }
  async function catchUpEndedRun(runId) {
    let ended = false;
    if (runId) {
      try {
        const events = await window.orch.loadHistory(runId);
        if (!O.running) return;                                   // a live end arrived meanwhile
        O.clearLog();
        for (const ev of events) O.onEvent(ev, true);
        ended = events.some((ev) => ev.type === 'run_finished' || ev.type === 'run_aborted');
        O.viewRunId = runId;
        O.renderRunPicker();
      } catch { /* the log is not readable: still stop showing a run that is over */ }
    }
    O.hideApproval();
    O.closeOpenCards();
    O.setPhase(null);
    if (!ended) O.setStatus('已结束', 'idle');
    O.stopClock();
    O.setRunning(false);
    O.refreshInterrupted();
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initWindowSessions = () => {

  switchSeq = 0;
  // Terminals and a run may already be going if the window was reloaded.
  window.orch.info().then(attach);
  };
})();
