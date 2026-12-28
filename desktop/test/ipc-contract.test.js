'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { inspect, inspectSources } = require('../scripts/ipc-contract');

const main = "handle('run:start', f);\nhandle('run:stop', f);\nsend(ctx, 'run:event', {});\nbroadcast('app:changed', {});\n";
const preload = "contextBridge.exposeInMainWorld('orch', {\n  startRun: (c) => ipcRenderer.invoke('run:start', c),\n  stop: () => ipcRenderer.invoke('run:stop'),\n  onEvent: listen('run:event'),\n  onChanged: listen('app:changed'),\n});\n";
const page = (text) => [{ file: 'src/renderer/app.js', text }];

test('the real main, preload and renderer agree on every channel and bridge method', () => {
  const result = inspect(path.resolve(__dirname, '..'));
  assert.deepEqual(result.errors, []);
  assert.ok(result.handlers > 50 && result.events >= 8 && result.exposed > result.handlers);
});

test('a matching bridge passes; localStorage keys that look like orch.x are not calls', () => {
  assert.deepEqual(inspectSources({ main, preload, renderer: page("window.orch.startRun(cfg); localStorage.getItem('orch.layout');") }).errors, []);
});

test('a misspelt channel is reported from both sides', () => {
  const { errors } = inspectSources({ main, preload: preload.replace("invoke('run:stop')", "invoke('run:stpo')") });
  assert.deepEqual(errors, ["preload invokes 'run:stpo' but main has no handler", "main handles 'run:stop' but preload never invokes it"]);
});

test('an event nobody sends, an event nobody hears and a handler registered twice are reported', () => {
  assert.deepEqual(inspectSources({ main: main.replace("send(ctx, 'run:event', {});", ''), preload }).errors, ["preload listens for 'run:event' but nothing sends it"]);
  assert.deepEqual(inspectSources({ main, preload, senders: ["send(ctx, 'term:data', {});"] }).errors, ["'term:data' is sent but preload has no listener"]);
  assert.deepEqual(inspectSources({ main: main + "handle('run:stop', g);\n", preload }).errors, ["main registers 'run:stop' more than once"]);
});

test('a renderer call to a method the preload does not expose is reported with its file', () => {
  assert.deepEqual(inspectSources({ main, preload, renderer: page('await orch.stopRun();') }).errors, ['src/renderer/app.js calls orch.stopRun() which preload does not expose']);
});
