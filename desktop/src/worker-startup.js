'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./run-store');
const { publicContent } = require('./public-content');
const { stripAnsi } = require('./pty-session');
function observeStartup(session) {
  const observed = { exit: null };
  const listener = value => { observed.exit = { exitCode: value.exitCode ?? null, signal: value.signal ?? null }; };
  session.on('exit', listener);
  return { observed, close: () => session.off('exit', listener) };
}
function preserveStartupFailure(manager, workerId, session, error, observed) {
  const record = publicContent({ v: 1, workerId, engine: session.engine, error: error.message,
    capturedAt: new Date().toISOString(), exit: observed.exit, observed: session.observed || {},
    screen: stripAnsi(session.buffer || '').slice(-256 * 1024), nativeSession: session.agentRef?.() || null,
    noTaskSubmitted: true });
  const file = path.join(manager.sessionDir, workerId, 'startup-failure.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(record, null, 2);
  atomicWrite(file, text);
  const conductor = manager.conductor;
  const evidence = conductor?.archiveEvidence(text, { role: workerId, sourceEvent: 'worker_startup_failed',
    kind: 'worker_startup_failure', logicalId: `${conductor.runId}:${workerId}:startup-failure` }) || null;
  if (conductor) conductor.assertPersistence();
  const metadata = { workerId, engine: record.engine, error: record.error, exit: record.exit,
    observed: record.observed, capturedAt: record.capturedAt, evidence, runId: conductor?.runId || null,
    noTaskSubmitted: true };
  (manager.workerStartupFailures ||= new Map()).set(workerId, { metadata, buffer: publicContent(session.buffer || '') });
  if (conductor) conductor.emitEvent('worker_startup_failed', metadata);
  error.startupFailure = metadata;
  return metadata;
}
function retainRetiredWorker(manager, slot) {
  const session = manager.sessions?.[slot.workerId];
  if (!session) return false;
  manager.retiredWorkers.set(slot.workerId, { buffer: publicContent(session.buffer || ''),
    state: { state: 'exited', engine: session.engine, observed: publicContent(session.observed || {}),
      attention: false, dialog: null, retired: true } });
  return true;
}
module.exports = { observeStartup, preserveStartupFailure, retainRetiredWorker };

