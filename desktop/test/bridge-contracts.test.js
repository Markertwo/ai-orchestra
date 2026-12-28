'use strict';
require('../scripts/test-sandbox').root();
// Exercise the real sandbox preload boundary, which a renderer mock cannot cover.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { TerminalManager } = require('../src/terminal-manager');

test('native question text crosses the real preload and manager unchanged, bounded to the public answer contract', async () => {
  const manager = new TerminalManager();
  const answers = [];
  manager.sessions = { worker: { rpcDialog: { kind: 'input' }, answerDialog: async (c) => { answers.push(c); return true; } } };
  let api;
  const electron = { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: {
    invoke: (channel, role, choice) => { assert.equal(channel, 'term:answer'); return manager.answerDialog(role, choice); },
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8'), { require: (name) => { assert.equal(name, 'electron'); return electron; } });
  const text = '保留这个完整的原生问题回答，包含目录和选择。'.repeat(40);
  assert.equal(await api.answerDialog('worker', { text, ignored: 'not forwarded' }), true);
  assert.equal(answers[0].text, text);
  assert.deepEqual(Object.keys(answers[0]), ['text']);
  await api.answerDialog('worker', { text: '中'.repeat(5000) });
  assert.equal(answers[1].text.length, 4000);
  await assert.rejects(api.answerDialog('unknown', { text }), /终端没有打开/);
  assert.equal(answers.length, 2);
});

test('experience bridge exposes bounded ids and read-only source operations without a shell API', async () => {
  let api;
  const calls = [];
  const electron = { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: {
    invoke: async (channel, ...args) => { calls.push([channel, ...args]); return { ok: true }; },
    on() {}, removeListener() {},
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8'), { require: (name) => { assert.equal(name, 'electron'); return electron; } });
  await api.lessonsList('C:\\workspace');
  await api.lessonValidationRuns('a'.repeat(100));
  await api.lessonValidate('lesson-id', 'run-id');
  await api.lessonActivate('lesson-id');
  await api.lessonRevoke('lesson-id');
  await api.lessonReadSource('lesson-id', 'validation', 25000);
  await api.lessonReadEventSource('run-id', '12', 25000);
  assert.deepEqual(calls.map((x) => x[0]), ['lessons:list', 'lessons:validation-runs', 'lessons:validate', 'lessons:activate', 'lessons:revoke', 'lessons:source', 'lessons:event-source']);
  assert.equal(calls[1][1].length, 64, 'lesson ids are bounded at the bridge');
  assert.deepEqual(calls[5], ['lessons:source', 'lesson-id', 'validation', 25000]);
  assert.deepEqual(calls[6], ['lessons:event-source', 'run-id', 12, 25000]);
  assert.equal(api.openReport !== undefined, true, 'legacy report operation remains available');
  assert.equal(api.openLessonSource, undefined, 'there is no shell opener or generic source-path API');
});

test('job queue bridge exposes only bounded queue operations', async () => {
  let api; const calls = [];
  const electron = { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: { invoke: async (channel, ...args) => { calls.push([channel, ...args]); return { ok: true }; }, on() {}, removeListener() {} } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8'), { require: (name) => { assert.equal(name, 'electron'); return electron; } });
  await api.jobsList(); await api.jobEnqueue({ goal: 'x' }, 'q'.repeat(120)); await api.jobPause('j'); await api.jobCancel('j'); await api.jobReconcile('j'); await api.jobRetry('j');
  assert.deepEqual(calls.map((x) => x[0]), ['jobs:list', 'jobs:enqueue', 'jobs:pause', 'jobs:cancel', 'jobs:reconcile', 'jobs:retry']);
  assert.equal(calls[1][2].length, 100);
  assert.equal(api.jobReadPath, undefined, 'the renderer has no storage path or generic filesystem API');
});

test('capability bridge exposes only fixed analysis and finding-enqueue requests', async () => {
  let api; const calls = [];
  const electron = { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: { invoke: async (channel, ...args) => { calls.push([channel, ...args]); return { ok: true }; }, on() {}, removeListener() {} } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8'), { require: (name) => { assert.equal(name, 'electron'); return electron; } });
  await api.capabilityList(); await api.capabilityRuns(); await api.capabilityAnalyse('r'.repeat(90), 'q'.repeat(120)); await api.capabilityGet('q'); await api.capabilitySetAuto(false);
  await api.capabilityEnqueueFinding({ requestId: 'job', capabilityRequestId: 'analysis', runId: 'run', findingId: 'f'.repeat(80), config: { goal: 'bounded' }, artifactPath: 'C:\\outside' });
  assert.deepEqual(calls.map((x) => x[0]), ['capabilities:list', 'capabilities:runs', 'capabilities:analyse', 'capabilities:get', 'capabilities:auto', 'capabilities:enqueue-finding']);
  assert.equal(calls[2][1].length, 64); assert.equal(calls[2][2].length, 100);
  assert.equal(JSON.stringify(calls[5][1]), JSON.stringify({ requestId: 'job', capabilityRequestId: 'analysis', runId: 'run', findingId: 'f'.repeat(48), config: { goal: 'bounded' } }));
  assert.equal(api.capabilityOpenArtifact, undefined); assert.equal(api.capabilityRunHandler, undefined);
});
