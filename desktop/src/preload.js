'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (callback) => {
  const handler = (_e, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};
const short = (s, n) => String(s == null ? '' : s).slice(0, n);

// The page gets exactly these functions, nothing else from Node or Electron.
contextBridge.exposeInMainWorld('orch', {
  startTerminals: (cfg) => ipcRenderer.invoke('terminals:start', cfg),
  closeTerminals: () => ipcRenderer.invoke('terminals:close'),
  forceReady: (role) => ipcRenderer.invoke('terminals:ready', String(role)),
  startRun: (cfg) => ipcRenderer.invoke('run:start', cfg),
  enableElevatedSandbox: (workspace) => ipcRenderer.invoke('env:elevated-sandbox', short(workspace, 1000)),
  // Durable queue operations. Enqueue returns the saved intent immediately; queued does not mean dispatched.
  jobsList: () => ipcRenderer.invoke('jobs:list'),
  jobEnqueue: (cfg, requestId) => ipcRenderer.invoke('jobs:enqueue', cfg, short(requestId, 100)),
  jobPause: (id) => ipcRenderer.invoke('jobs:pause', short(id, 100)),
  jobCancel: (id) => ipcRenderer.invoke('jobs:cancel', short(id, 100)),
  jobReconcile: (id) => ipcRenderer.invoke('jobs:reconcile', short(id, 100)),
  jobRetry: (id) => ipcRenderer.invoke('jobs:retry', short(id, 100)),
  jobDismiss: (id) => ipcRenderer.invoke('jobs:dismiss', short(id, 100)),
  capabilityList: () => ipcRenderer.invoke('capabilities:list'),
  capabilityRuns: () => ipcRenderer.invoke('capabilities:runs'),
  capabilityAnalyse: (runId, requestId) => ipcRenderer.invoke('capabilities:analyse', short(runId, 64), short(requestId, 100)),
  capabilityGet: (requestId) => ipcRenderer.invoke('capabilities:get', short(requestId, 100)),
  capabilitySetAuto: (enabled) => ipcRenderer.invoke('capabilities:auto', enabled === true),
  capabilityEnqueueFinding: (payload) => ipcRenderer.invoke('capabilities:enqueue-finding', {
    requestId: short(payload && payload.requestId, 100), capabilityRequestId: short(payload && payload.capabilityRequestId, 100),
    runId: short(payload && payload.runId, 64), findingId: short(payload && payload.findingId, 48), config: payload && payload.config,
  }),
  onCapabilityNotice: listen('capability:notice'),
  stop: () => ipcRenderer.invoke('run:stop'),
  stopWorker: (input) => ipcRenderer.invoke('run:stop-worker', {
    runId: short(input?.runId, 64), epoch: input?.epoch, workerId: short(input?.workerId, 32),
    assignmentId: short(input?.assignmentId, 64), attemptId: short(input?.attemptId, 64),
    requestId: short(input?.requestId, 64),
  }),
  kill: () => ipcRenderer.invoke('run:kill'),
  runDiff: (id) => ipcRenderer.invoke('run:diff', String(id)),
  // the whole patch into a file chosen in a save dialog; a changed file shown in the file manager (never run or opened)
  exportDiff: (id) => ipcRenderer.invoke('run:exportDiff', String(id)),
  revealFile: (id, rel) => ipcRenderer.invoke('run:revealFile', String(id), short(rel, 1000)),
  undoRun: (id) => ipcRenderer.invoke('run:undo', String(id)),
  // approve, or not; not approving with feedback sends the task back to the lead with it
  respond: (approve, feedback) => ipcRenderer.invoke('run:respond', Boolean(approve), short(feedback, 4000)),
  resolveWorkspaceChange: (id, changeId, choice) => ipcRenderer.invoke('run:workspaceChange', String(id), short(changeId, 64), choice === 'keep' ? 'keep' : 'stop'),
  manualControl: (id, role, action, requestId) => ipcRenderer.invoke('run:manual', short(id, 64), short(role, 16), short(action, 16), short(requestId, 64)),
  selectStrategy: (input) => ipcRenderer.invoke('run:strategy', input),
  extendRounds: (id, extra) => ipcRenderer.invoke('run:extend-rounds', short(id, 64), extra),
  orchestrationControl: (id, action, pauseId, revision) =>
    ipcRenderer.invoke('run:orchestration', short(id, 64), short(action, 16), short(pauseId, 64), revision),
  // the person's answer to the lead's question; the paused run goes on with it
  answer: (text) => ipcRenderer.invoke('run:answer', short(text, 4000)),
  // a note for the lead of the run going on ("插话"), handed over with its next message
  sendNote: (text) => ipcRenderer.invoke('run:note', short(text, 4000)),
  changeScope: (folders) => ipcRenderer.invoke('run:scope', Array.isArray(folders) ? folders.slice(0, 40).map((f) => short(f, 400)) : []),
  // "/btw": a side question to the Lead's conversation; the answer comes back here and goes nowhere else
  askSide: (text) => ipcRenderer.invoke('side:ask', short(text, 4000)),
  // the person's answer to the dialog on a terminal's screen: an option number, 'esc' or 'enter'
  answerDialog: (role, choice) => ipcRenderer.invoke('term:answer', String(role), typeof choice === 'number' ? choice : choice && typeof choice === 'object' ? { text: short(choice.text, 4000) } : short(choice, 8)),
  interruptedRuns: () => ipcRenderer.invoke('run:interrupted'),
  resumeCheck: (id) => ipcRenderer.invoke('run:resumeCheck', String(id)),
  holdQuotaWait: () => ipcRenderer.invoke('run:hold-quota-wait'),
  resumeRun: (id, opts) => ipcRenderer.invoke('run:resume', String(id), { extraRounds: Number(opts && opts.extraRounds) || 0, ...(opts && opts.roles ? { roles: opts.roles } : {}) }),
  discardRun: (id) => ipcRenderer.invoke('run:discard', String(id)),
  getReport: (id) => ipcRenderer.invoke('report:get', String(id)),
  exportReportFacts: (id) => ipcRenderer.invoke('report:exportFacts', String(id)),
  // what: 'file' (report.md) | 'folder' | a verify output's name; the main process checks it is a file of that run
  openReport: (id, what) => ipcRenderer.invoke('report:open', String(id), typeof what === 'string' ? what.slice(0, 64) : 'file'),
  envCheck: () => ipcRenderer.invoke('env:check'),
  diagnostics: () => ipcRenderer.invoke('diagnostics:get'),
  observationsList: () => ipcRenderer.invoke('observations:list'),
  observationAction: (input) => ipcRenderer.invoke('observations:action', input),
  selfDevPrepare: (input) => ipcRenderer.invoke('selfdev:prepare', input),
  selfDevStart: (input) => ipcRenderer.invoke('selfdev:start', input),
  selfDevVerify: (id) => ipcRenderer.invoke('selfdev:verify', short(id, 64)),
  exportDiagnostics: () => ipcRenderer.invoke('diagnostics:export'),
  openFeedback: () => ipcRenderer.invoke('feedback:open'),
  workspaceStatus: (ws) => ipcRenderer.invoke('workspace:status', short(ws, 1000)),
  // files and folders of the workspace matching what was typed after "@" (dirsOnly: the folder list)
  workspaceEntries: (ws, query, dirsOnly) => ipcRenderer.invoke('workspace:entries', short(ws, 1000), short(query, 200), dirsOnly === true),
  termInput: (role, data, origin) => ipcRenderer.invoke('term:input', String(role), String(data), origin === 'terminal' ? 'terminal' : 'person'),
  termResize: (role, cols, rows) => ipcRenderer.invoke('term:resize', String(role), Number(cols), Number(rows)),
  termSnapshot: (role) => ipcRenderer.invoke('term:snapshot', String(role)),
  pickFolder: () => ipcRenderer.invoke('dialog:folder'),
  info: () => ipcRenderer.invoke('app:info'),
  newWindow: () => ipcRenderer.invoke('app:newWindow'),
  quit: () => ipcRenderer.invoke('app:quit'),
  // the conversations of this window: start another one next to those going, or show one of them
  newSession: () => ipcRenderer.invoke('session:new'),
  switchSession: (sid) => ipcRenderer.invoke('session:switch', short(sid, 16)),
  focusWindow: (owner) => ipcRenderer.invoke('app:focusWindow', short(owner, 32)),
  listCatalog: () => ipcRenderer.invoke('catalog:list'),
  listHistory: () => ipcRenderer.invoke('history:list'),
  costSummary: () => ipcRenderer.invoke('cost:summary'),
  laneData: () => ipcRenderer.invoke('lanes:scan'),
  cleanLaneData: () => ipcRenderer.invoke('lanes:clean'),
  lessonsList: (workspace) => ipcRenderer.invoke('lessons:list', typeof workspace === 'string' ? short(workspace, 4096) : ''),
  lessonValidationRuns: (id) => ipcRenderer.invoke('lessons:validation-runs', short(id, 64)),
  lessonValidate: (id, runId) => ipcRenderer.invoke('lessons:validate', short(id, 64), short(runId, 64)),
  lessonActivate: (id) => ipcRenderer.invoke('lessons:activate', short(id, 64)),
  lessonRevoke: (id) => ipcRenderer.invoke('lessons:revoke', short(id, 64)),
  lessonReadSource: (id, which, offset = 0) => ipcRenderer.invoke('lessons:source', short(id, 64), which === 'validation' ? 'validation' : 'source', Math.max(0, Math.min(100000000, Number(offset) || 0))),
  lessonReadEventSource: (runId, seq, offset = 0) => ipcRenderer.invoke('lessons:event-source', short(runId, 64), Number(seq), Math.max(0, Math.min(100000000, Number(offset) || 0))),
  listThreads: (opts) => ipcRenderer.invoke('threads:list', {
    limit: Number(opts && opts.limit) || 60, offset: Number(opts && opts.offset) || 0, query: short(opts && opts.query, 200),
    ...(opts && typeof opts.workspace === 'string' ? { workspace: short(opts.workspace, 4096) } : {}),
    ...(opts && typeof opts.project === 'string' ? { project: short(opts.project, 4096) } : {}),
  }),
  threadSettings: (runId) => ipcRenderer.invoke('threads:settings', String(runId)),
  // moves a conversation's runs to runs/.trash/ (refused while it runs or another window holds it)
  deleteThread: (threadId) => ipcRenderer.invoke('threads:delete', short(threadId, 200)),
  // the person changes the run's requirement ledger: { action: 'add'|'edit'|'withdraw'|'restore', id?, text?, kind? }
  editRequirement: (op) => ipcRenderer.invoke('requirements:edit', { action: short(op && op.action, 16), id: short(op && op.id, 16), text: op && op.text !== undefined ? short(op.text, 500) : undefined, kind: short(op && op.kind, 16) }),
  readEvidenceSource: (runId, sourceId, offset = 0, hash = '') =>
    ipcRenderer.invoke('history:source', short(runId, 64), short(sourceId, 64),
      Math.max(0, Math.min(100000000, Number(offset) || 0)), short(hash, 64)),
  loadHistory: (id) => ipcRenderer.invoke('history:load', String(id)),
  onTermData: listen('term:data'),
  onTermState: listen('term:state'),
  onWorkerSlots: listen('term:workers'),
  onEvent: listen('run:event'),
  onRunExit: listen('run:exit'),
  // another window started or ended a run, or opened / let go of a conversation: the lists here may have changed
  onAppChanged: listen('app:changed'),
  // the app asks the window to show one of its conversations (a notification was clicked, a refusal named it)
  onSessionShow: listen('session:show'),
});
