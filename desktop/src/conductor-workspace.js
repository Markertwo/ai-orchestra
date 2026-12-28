'use strict';
const { usageLevel, LOW_PERCENT } = require('./quota');
// Extracted Conductor workspace responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ crypto, orchestrationPause, fs, path, gitops, captureBaseline, protocol, reduceProgress, fingerprint, inScope, SCOPE_FILE, suggestChecks, captureTree, stopped, resumeProblem, status }) => ({

  async rememberWorkspace() {
    const artifactPaths = this.declaredArtifacts();
    this.st.workspaceGuard = { ...(await captureTree(this.workspace, artifactPaths)), artifactPaths };
  },


  async checkWorkspaceStable(at, { force = false } = {}) {
    let previous = this.st.workspaceGuard;
    if (!previous && !force) { await this.rememberWorkspace(); return true; }
    const current = await captureTree(this.workspace, previous?.artifactPaths || []);
    previous ||= current;
    if (!force && current.fingerprint === previous.fingerprint) return true;
    const paths = new Set([...Object.keys(previous.changed), ...Object.keys(current.changed), ...Object.keys(previous.artifacts?.files || {}), ...Object.keys(current.artifacts.files)]);
    const recorded = (snapshot, name) => Object.hasOwn(snapshot.changed, name) ? ['changed', snapshot.changed[name]] : Object.hasOwn(snapshot.artifacts?.files || {}, name) ? ['artifact', snapshot.artifacts.files[name]] : ['absent'];
    let changed = [...paths].filter(p => JSON.stringify(recorded(previous, p)) !== JSON.stringify(recorded(current, p)));
    if (previous.head !== current.head) changed = [...new Set([...changed, ...(await gitops.changedFiles(this.workspace, previous.head, current.head)).map(f => f.path)])];
    if (force) changed = [...new Set([...changed, ...(this.st.pendingWorkspaceChange?.paths || [])])];
    const changeId = crypto.randomUUID();
    const evidence = this.archiveEvidence(JSON.stringify({ at, before: previous, observed: current, paths: changed, ...(force ? { requiresFreshConfirmation: true, previousPending: this.st.pendingWorkspaceChange } : {}) }, null, 2), { sourceEvent: 'workspace_change', role: 'app', producer: 'app', kind: 'external_workspace_snapshot', logicalId: `${this.runId}:workspace-change:${changeId}` });
    if (!evidence) this.assertPersistence();
    this.pauseFor('workspace_changed');
    this.st.pendingWorkspaceChange = { changeId, at, paths: changed, evidence, observed: current };
    let choice;
    try {
      choice = await new Promise(resolve => {
        this.workspaceResolver = resolve;
        this.awaiting = { kind: 'workspace_change', runId: this.runId, changeId, paths: changed, evidence };
        this.saveState();
        this.emitEvent('workspace_change', { run_id: this.runId, change_id: changeId, at, paths: changed, evidence, message: '安全点检测到未归属本次动作的工作区变化；已暂停并保留原文件。' });
      });
    } finally { this.workspaceResolver = null; this.awaiting = null; }
    this.unpause();
    if (choice !== 'keep' || this.stopRequested) { this.st.pendingWorkspaceChange = null; return false; }
    // Check the exact saved snapshot again: approving an old dialog cannot accept new unseen bytes.
    const accepted = await captureTree(this.workspace, previous.artifactPaths || []);
    if (accepted.fingerprint !== current.fingerprint) { this.st.pendingWorkspaceChange = null; return this.checkWorkspaceStable(at); }
    const count = await gitops.checkpointDirty(this.workspace, { message: `orchestra: user-kept external baseline for ${this.runId}` });
    const checkpointHead = (await gitops.snapshot(this.workspace)).head;
    (this.st.externalBaselines ||= []).push({ changeId, paths: changed, evidence, originalHead: previous.head, observedHead: current.head, checkpointHead, checkpointedChanges: count || 0, producer: 'external_or_unknown', decision: 'person_kept' });
    this.st.checkpointHead = checkpointHead;
    this.st.pendingWorkspaceChange = null;
    this.st.leadNote += '\n\nThe person kept external workspace changes as a separate baseline. Prior verification may be stale. Inspect current content before reviewing; these changes are not Worker-produced artifacts.\n' + protocol.untrusted('external-baseline', JSON.stringify(this.st.externalBaselines.at(-1)));
    await this.rememberWorkspace();
    this.emitEvent('workspace_change_resolved', { run_id: this.runId, change_id: changeId, choice, paths: changed, checkpoint_head: checkpointHead, evidence });
    this.saveState();
    return true;
  },


  // Commit the worker's changes. The intent is saved first, so a run interrupted between the commit and the next state write
  // can prove on resume that the commit on top of its checkpoint is its own (see resumeProblem).
  async commit(rnd, title, parent) {
    this.st.pendingCommit = { round: rnd, parent };
    this.saveState();
    this.assertPersistence();
    const c = await gitops.commitRound(this.workspace, rnd, title, parent, { runId: this.runId });
    if (c.fullSha) this.st.commits.push(c.fullSha);
    this.st.pendingCommit = null;
    return c;
  },


  // The scope for the Claude worker's guard hook, which reads it on every file edit (hooks/guard.js). Written at the start of a
  // run (the terminals outlive runs, so a run without a scope removes the file), removed at its end.
  writeScopeFile() {
    const file = path.join(this.workspace, SCOPE_FILE);
    try {
      if (this.scope.length) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ runId: this.runId, folders: this.scope })); }
      else fs.rmSync(file, { force: true });
    } catch (e) { this.emitEvent('notice', { level: 'warn', code: 'scope_file_failed', message: `the folder scope could not be handed to the guard (${e.message}); changes outside it are still put back after each round` }); }
  },


  // What the worker changed outside the scope in this round (against `base`, the commit before its turn; the worker's own
  // commits included) is put back to how it was, before the app commits. Returns the paths put back.
  async enforceScope(rnd, base, { workspace = this.workspace } = {}) {
    if (!this.scope.length) return [];
    const ws = workspace;
    if (!gitops.isRepoDir(ws)) {
      const h = new (require('./folder-history').FolderHistory)(ws), previous = h.read(base), current = h.manifest();
      const outside = [...new Set([...Object.keys(previous.files), ...Object.keys(current.files)])].filter(name => previous.files[name] !== current.files[name] && !inScope(this.scope, name));
      if (outside.length) { h.restorePaths(base, outside); this.emitEvent('notice', { level: 'warn', code: 'scope_reverted', round: rnd, files: outside, failed: [], storageKind: 'filesystem_snapshot', message: '恢复了已存证的范围外文件；原字节已保留在文件快照中。' }); }
      return outside;
    }
    const changed = new Set();
    for (const f of (await gitops.gitStrict(ws, ['diff', '--name-only', '-z', base])).split('\0')) if (f) changed.add(f);
    for (const f of (await gitops.gitStrict(ws, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')) if (f) changed.add(f);
    const outside = [...changed].filter((f) => !inScope(this.scope, f)).sort();
    const failed = [];
    for (const f of outside) {
      const known = (await gitops.git(ws, ['cat-file', '-e', `${base}:${f}`])).code === 0;
      const r = known ? await gitops.git(ws, ['checkout', base, '--', f]) : await gitops.git(ws, ['rm', '--cached', '-q', '--ignore-unmatch', '--', f]);
      if (!known) { try { fs.rmSync(path.join(ws, f), { force: true }); } catch (e) { r.code = 1; r.err = e.message; } }
      if (r.code !== 0) failed.push(f);
    }
    if (outside.length) {
      this.emitEvent('notice', { level: 'warn', code: 'scope_reverted', round: rnd, files: outside, failed,
        message: `the worker changed ${outside.length} file(s) outside the chosen folders; put back${failed.length ? ` (${failed.length} could not be)` : ''}` });
    }
    return outside.filter((f) => !failed.includes(f));
  },


  // ---- setting a run up -----------------------------------------------------------------------
  async prepareNew() {
    const ws = this.workspace;
    this.model.start();
    this.saveState();
    this.assertPersistence();
    this.st.baseline ||= await captureBaseline(ws);
    this.st.workspaceStorage = await gitops.ensureWorkspace(ws);
    // Unique turn-message names need no destructive directory cleanup; retain file history across later runs/conversions.
    const runtime = this.runtimeFingerprint('new_run');
    const goalEvidence = this.archiveEvidence(String(this.goal || ''), { sourceEvent: 'run_started', role: 'user', kind: 'goal', logicalId: `${this.runId}:goal` });
    if (!goalEvidence) this.assertPersistence();
    const dirty = await gitops.checkpointDirty(ws);
    this.st.baseHead = this.st.checkpointHead = (await gitops.snapshot(ws)).head;
    this.st.baseline.checkpointHead = this.st.baseHead;
    const baselineEvidence = this.archiveEvidence(JSON.stringify(this.st.baseline, null, 2), { sourceEvent: 'workspace_baseline', role: 'app', producer: 'app', kind: 'original_workspace_baseline', logicalId: `${this.runId}:baseline` });
    if (!baselineEvidence) this.assertPersistence();
    this.st.baseline.evidence = baselineEvidence;
    if (!this.verify && this.autoChecks) this.st.offeredChecks = suggestChecks(ws, 8).map((c, i) => ({ id: `c${i + 1}`, ...c }));
    this.initUsage();
    this.emitEvent('run_started', {
      mode: 'terminal', workspace: ws, run_dir: this.runDir, goal: this.goal, goal_evidence: goalEvidence, runtime_fingerprint: runtime, base_head: this.st.baseHead, thread_id: this.threadId, continued: Boolean(this.earlier),
      verify: { configured: Boolean(this.verify), hidden: Boolean(this.hideVerify && this.verify), command: this.hideVerify ? null : (this.verify || null) },
      limits: { max_rounds: this.maxRounds, max_failures: this.maxFailures, max_tokens: this.maxTokens, max_stagnation: this.maxStagnation, lead_timeout: this.leadTimeoutMs / 1000, worker_timeout: this.workerTimeoutMs / 1000 },
      lead: this.roles.lead, worker: this.roles.worker, confirm: this.confirm, autonomy: this.autonomy, work_mode: this.mode, scope: this.scope, prior_cost: { ...this.priorCost }, prior_usage: this.priorUsage,
      offered_checks: this.st.offeredChecks, epoch: this.model.epoch, cli: this.cliInfo(), environment: this.environment, ...(this.jobContext ? { job: this.jobContext } : {}),
      ...(this.selfDevelopment ? { selfDevelopment: this.selfDevelopment } : {}),
    });
    if (this.environment && this.environment.pipes === 'eperm') {
      this.emitEvent('notice', { level: 'warn', code: 'environment_limited', limit: 'sandbox_pipes', detail: this.environment.detail, message: 'the worker\'s sandbox cannot start programs with pipes (spawn EPERM, measured before the run); both agents were told, and such failures are reported instead of retried' });
    } else if (this.environment && this.environment.windowsSandbox === 'elevated') {
      this.emitEvent('notice', { level: 'info', code: 'sandbox_elevated', detail: this.environment.detail, message: 'the worker runs in Codex\'s elevated Windows sandbox: its programs can use pipes (measured before the run); writes stay limited to the workspace' });
    }
    if (this.roles.lead.engine === this.roles.worker.engine) {
      this.emitEvent('notice', { level: 'info', code: 'same_engine', message: 'lead and worker use the same engine: reviews are less independent than with two different engines' });
    }
    // a usage level the CLIs report themselves, said before a long task starts (quota.js)
    for (const role of ['lead', 'worker']) {
      const level = usageLevel(this.sessions[role]);
      if (level && level.percent >= LOW_PERCENT) this.emitEvent('notice', { level: 'warn', code: 'quota_low', role, engine: this.roles[role].engine, percent: level.percent, window: level.window,
        message: `the ${role} (${this.roles[role].engine}) has used ${level.percent}% of its ${level.window} usage limit; a long run may have to wait for it to reset, or choose another model` });
    }
    // Native role controls have observable limits; disclose them without claiming an absolute ban on unknown wrappers.
    for (const role of ['lead', 'worker']) {
      for (const w of (this.roles[role].expect && this.roles[role].expect.warnings) || []) this.emitEvent('notice', { level: 'warn', code: 'boundary_degraded', role, message: w });
    }
    if (dirty) this.emitEvent('notice', { level: 'info', code: 'dirty_start', message: `${dirty} uncommitted change(s) were committed as a checkpoint before the run` });
    this.saveState();
    const ver = await this.verifyStep('initial', 0);
    this.st.prompt = protocol.leadFirst({
      marker: '{{MARKER}}', goal: this.goal, verifyShown: this.shownVerify(), earlier: this.earlier, network: this.workerNetwork(), ...this.leadContext(),
      feedback: protocol.FEEDBACK.initial({ verifyConfigured: Boolean(this.verify), ok: ver.ok, vout: ver.output }) + (ver.evidenceId ? `\nEvidence id of this verification: ${ver.evidenceId}.` : ''),
    });
    this.writeScopeFile();
    await this.rememberWorkspace();
    this.saveState();
  },


  // Continue an interrupted run in NEW terminals. The workspace must be where the run left it (only the app's own commits on
  // top of the last checkpoint); half-done work of an interrupted worker turn is committed as such, and the new lead gets a
  // hand-over of what happened, measured by the app.
  async prepareResume() {
    const ws = this.workspace;
    const st = this.st;
    // the log of the run so far: what the report needs from before the interruption
    this.restoreFromLog();
    this.seq = Math.max(this.seq, this.lastSeq || 0);
    if (String(st.checkpointHead).startsWith('folder:') && gitops.isRepoDir(ws)) throw Object.assign(new Error('普通目录已变成Git仓库，需先核对，不能自动恢复'), { resumeRefused: true });
    this.st.workspaceStorage = await gitops.ensureWorkspace(ws);
    // Preserve .orchestra/file-history and existing message evidence; new markers have unique filenames.
    const problem = await resumeProblem(ws, st);
    if (problem) throw Object.assign(new Error(problem), { resumeRefused: true });
    // a new epoch: what was in flight is UNKNOWN (never "not run"), and a result of the old epoch arriving now is refused
    const unknown = this.model.resume();
    // a lane batch never sent is given back; one waiting for its final review is handed to the Lead (lane-resume.js)
    const lanesSettled = await require('./lane-resume').settleLanesOnResume(this);
    orchestrationPause.recover(this);
    st.pendingStrategy = null;
    const runtime = this.runtimeFingerprint('resume');
    if (st.manualControl) {
      this.emitEvent('notice', { level: 'warn', code: 'manual_session_reset', message: '上次窗口在人工接管时中断；新终端先对账，不继承旧输入所有权或自动重放手工命令。' });
      st.manualControl = null;
    }
    // An interrupted human choice never becomes Worker partial work. Re-archive the CURRENT bytes and require a fresh scoped
    // choice before any checkpoint, verification or model turn. Even unchanged bytes cannot reuse a response from the old window.
    const interruptedExternal = st.pendingWorkspaceChange;
    if (interruptedExternal && !(await this.checkWorkspaceStable('resume_pending_external', { force: true }))) {
      throw Object.assign(new Error('stopped while confirming recovered external workspace changes'), { cancelled: true });
    }
    // a commit of its own made just before the interruption (accepted by resumeProblem) is recorded now
    const head0 = (await gitops.snapshot(ws)).head;
    if (head0 !== st.checkpointHead && st.pendingCommit) { st.commits = [...(st.commits || []), head0]; st.pendingCommit = null; }
    st.commits = st.commits || [];
    let partial = null;
    if (!(await gitops.isClean(ws))) partial = await this.commit(st.round, 'interrupted: partial work', head0);
    st.checkpointHead = (await gitops.snapshot(ws)).head;
    st.resumed = (st.resumed || 0) + 1;
    this.initUsage();
    // a run held at a quota / sign-in stop (run-hold.js), and the roles the person switched to continue it
    const roleChanges = st.pendingRoleChanges || {};
    delete st.pendingRoleChanges;
    for (const [role, to] of Object.entries(roleChanges)) (st.roleChanges ||= []).push({ role, from: to.from, to: { engine: to.engine, model: to.model || '' }, at: new Date().toISOString(), resumed: st.resumed });
    const held = st.hold ? { kind: st.hold.kind, role: st.hold.role, engine: st.hold.engine, partial_commit: st.hold.partialCommit?.sha || null } : null;
    const heldText = require('./run-hold').holdHandover(st, roleChanges);
    this.emitEvent('run_resumed', {
      ...(held ? { held } : {}), ...(Object.keys(roleChanges).length ? { role_changes: roleChanges } : {}),
      round: st.round, phase: st.phase, head: st.checkpointHead, partial_commit: partial && partial.sha ? partial.sha : null, resumed: st.resumed, run_dir: this.runDir, runtime_fingerprint: runtime,
      // which conversation and folder the window is now working in (it may have shown another project before)
      workspace: ws, thread_id: this.threadId, goal: this.goal, max_rounds: this.roundLimit(), prior_cost: { ...this.priorCost }, prior_usage: this.priorUsage,
      epoch: this.model.epoch, unknown_attempts: unknown,
      round_accounting: st.roundAccounting || 'legacy_turns',
      ...(st.orchestrationPause ? { orchestration_pause: { ...st.orchestrationPause } } : {}),
    });
    this.resumePrepared = true;
    for (const role of this.sessionResets) this.emitEvent('notice', { level: 'warn', code: 'native_session_reset', role, message: role + ' 的原生会话已不存在，已明确创建新会话；保留历史并提供交接摘要，不会重发旧任务。' });
    if (unknown.length) this.emitEvent('notice', { level: 'warn', code: 'dispatch_unknown', attempts: unknown, message: '中断时的派发结果仍为 UNKNOWN；现已核对当前文件与检查，交给 Lead 评估，不会自动重发原任务。' });
    if (this.recoveredState) this.emitEvent('notice', { level: 'warn', code: 'state_recovered', message: 'the latest checkpoint was unreadable; resumed from the previous valid backup after verifying repository history' });
    const ver = await this.verifyStep('resume', st.round);
    let interrupted;
    const missingReply = (st.evidenceGaps || []).find((gap) => gap.status === 'missing_public_reply');
    if (interruptedExternal) {
      interrupted = `The interruption happened while external workspace changes awaited the person's choice at ${interruptedExternal.at}. No action was dispatched from that paused choice. The person has now kept the current bytes as a separate external baseline; they are not Worker-produced partial work. Inspect them before deciding a fresh next step.` +
        (st.pendingTask ? `\nThe previously proposed task was:\n${st.pendingTask.task}` : '');
    } else if (missingReply) {
      interrupted = `A ${missingReply.role || 'agent'} turn with marker ${missingReply.marker || '(unknown marker)'} returned, but its public reply could not be archived (${missingReply.logicalId}). Do not replay that same turn. Inspect the current workspace and the recorded evidence gap, then decide a fresh next step.`;
      st.phase = 'lead';
      st.pendingTask = null;
      st.pendingQuestion = null;
    } else if (heldText) {
      interrupted = heldText;
    } else if (st.phase === 'worker' && st.pendingTask && !lanesSettled.unsent.includes(st.pendingTask.batchId)) {
      interrupted = `The interruption happened while the worker was doing this task:\n${st.pendingTask.task}\n\n` +
        (partial && partial.sha ? `The files it had changed by then were committed as ${partial.sha}:\n${protocol.untrusted('diff', partial.diff)}` : 'It had not changed any file by then.');
    } else if (st.phase === 'ask' && st.pendingQuestion) {
      interrupted = `The interruption happened while your question to the person was waiting for an answer; it was not answered:\n${st.pendingQuestion.question}\n` +
        'Ask it again only if you still cannot decide it yourself.';
    } else interrupted = 'The interruption happened while you (the lead) were deciding the next step. Nothing was lost.';
    interrupted += require('./lane-resume').laneResumeNote(lanesSettled);
    const current = (this.recoveredState ? 'The latest checkpoint was unreadable. This handover uses the previous valid backup, so recent actions may be missing. Inspect the workspace and available evidence before deciding; do not blindly repeat a non-idempotent action.\n\n' : '') + `Verification now: ${ver.ok === true ? 'PASS' : ver.ok === false ? 'FAIL' : 'n/a'}\n${protocol.untrusted('verify-output', ver.output)}`;
    st.prompt = protocol.leadResume({ marker: '{{MARKER}}', goal: this.goal, verifyShown: this.shownVerify(), history: st.history, interrupted, current, earlier: this.earlier, network: this.workerNetwork(), ...this.leadContext(), ledger: this.ledgerShown() });
    this.writeScopeFile();
    st.phase = 'lead';
    st.pendingTask = null;
    st.pendingQuestion = null;
    await this.rememberWorkspace();
    this.saveState();
  },


  restoreFromLog() {
    let lines = [];
    try { lines = fs.readFileSync(path.join(this.runDir, 'log.jsonl'), 'utf8').split('\n'); } catch { return; }
    for (const line of lines) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== 'object' || Array.isArray(e) || typeof e.type !== 'string') continue;
      this.st.progress = reduceProgress(this.st.progress, e);
      this.lastSeq = Math.max(this.lastSeq || 0, Number.isSafeInteger(e.seq) && e.seq > 0 ? e.seq : 0);
      if (e.type === 'guard_blocked') this.blocked.push({ role: e.role, tool: e.tool, detail: e.detail });
      else if (e.type === 'notice') this.notices.push({ code: e.code, level: e.level, message: e.message });
      else if (e.type === 'boundary_check') this.lastCheck[e.role] = { level: e.level, problems: e.problems || [] };
    }
  },
});
