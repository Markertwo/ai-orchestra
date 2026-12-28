'use strict';
require('./test-sandbox').root();
// Starts the UI regression tests (test/ui/harness.cjs) in Electron and passes on their result. No agents, no repositories.
// ORCH_UI_ONLY=<part of a name> runs only the matching scenarios.
const path = require('node:path');
const { runChild } = require('./run-child');

// 全部场景的总时限。本机约需 4 分钟，GitHub 的 Windows 机器更慢，所以留出余量。
const TIMEOUT_MS = 600000;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;                // the harness must run as Electron, not as plain node
runChild(require('electron'), [path.join(__dirname, '..', 'test', 'ui', 'harness.cjs')], { env, timeoutMs: TIMEOUT_MS }).then((r) => {
  process.stdout.write(r.stdout || '');
  process.stderr.write((r.stderr || '').split('\n').filter((l) => !/DevTools|GPU|gpu_|Autofill/.test(l)).join('\n'));
  if (r.error) console.error(r.error.message);
  if (r.timedOut) console.error(`UI tests stopped: exceeded the total limit of ${TIMEOUT_MS / 1000} s`);
  process.exitCode = r.timedOut ? 1 : r.status;
}).catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
