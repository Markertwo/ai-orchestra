'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const { runBoundedProcess } = require('./integration-process');

test('real main-process lifecycle smoke hides and restores the same manager without redispatch', { timeout: 190000 }, async () => {
  const result = await runBoundedProcess('runtime-lifecycle', ['scripts/smoke.js', '--runtime-lifecycle'], { timeoutMs: 170000 });
  assert.ifError(result.error, `Electron launch failed; log: ${result.logFile}\n${result.stderr}`);
  assert.equal(result.timedOut, false, `Electron lifecycle smoke timed out; process tree was terminated; log: ${result.logFile}`);
  assert.equal(result.code, 0, `Electron lifecycle smoke failed (${result.signal || result.code}); log: ${result.logFile}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /SMOKE \[direct\] OK/, `smoke runner did not report a validated lifecycle result; log: ${result.logFile}`);
});

test('experience UI run selection exercises exactly the new validate, activate and revoke scenario', { timeout: 210000 }, async () => {
  const env = {
    ...process.env,
    ORCH_UI_ONLY: 'experience validation binds the selected run id and refreshes each lifecycle state',
  };
  const result = await runBoundedProcess('experience-ui-lifecycle', ['scripts/ui-test.js'], { timeoutMs: 190000, env });
  assert.ifError(result.error, `Electron UI launch failed; log: ${result.logFile}\n${result.stderr}`);
  assert.equal(result.timedOut, false, `experience UI scenario timed out; process tree was terminated; log: ${result.logFile}`);
  assert.equal(result.code, 0, `experience UI scenario failed (${result.signal || result.code}); log: ${result.logFile}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /experience validation binds the selected run id and refreshes each lifecycle state/);
  assert.match(result.stdout, /ui scenarios 1 of \d+, failed 0/, `ORCH_UI_ONLY must match exactly one nonzero scenario; log: ${result.logFile}`);
});

test('persistent job queue UI exposes durable queued, paused, cancelled and reconciling states', { timeout: 210000 }, async () => {
  const env = { ...process.env, ORCH_UI_ONLY: 'persistent job queue saves intent and exposes pause, cancel and reconciling states' };
  const result = await runBoundedProcess('jobs-ui-lifecycle', ['scripts/ui-test.js'], { timeoutMs: 190000, env });
  assert.ifError(result.error, `Electron UI launch failed; log: ${result.logFile}\n${result.stderr}`);
  assert.equal(result.timedOut, false, `job queue UI scenario timed out; process tree was terminated; log: ${result.logFile}`);
  assert.equal(result.code, 0, `job queue UI scenario failed (${result.signal || result.code}); log: ${result.logFile}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /persistent job queue saves intent and exposes pause, cancel and reconciling states/);
  assert.match(result.stdout, /ui scenarios 1 of \d+, failed 0/, `ORCH_UI_ONLY must match exactly one nonzero scenario; log: ${result.logFile}`);
});

test('job queue UI identifies and opens its dedicated session, distinct from the manual session', { timeout: 210000 }, async () => {
  const env = { ...process.env, ORCH_UI_ONLY: 'persistent job queue exposes its dedicated session separately from the manual session' };
  const result = await runBoundedProcess('jobs-session-ui', ['scripts/ui-test.js'], { timeoutMs: 190000, env });
  assert.ifError(result.error, `Electron UI launch failed; log: ${result.logFile}\n${result.stderr}`);
  assert.equal(result.timedOut, false, `queue session UI timed out; process tree was terminated; log: ${result.logFile}`);
  assert.equal(result.code, 0, `queue session UI failed (${result.signal || result.code}); log: ${result.logFile}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /persistent job queue exposes its dedicated session separately from the manual session/);
  assert.match(result.stdout, /ui scenarios 1 of \d+, failed 0/, `ORCH_UI_ONLY must select exactly one scenario; log: ${result.logFile}`);
});

test('run-analysis capability UI cites the finding and enqueues it through the durable queue', { timeout: 210000 }, async () => {
  const env = { ...process.env, ORCH_UI_ONLY: 'run-analysis capability shows a cited deterministic finding and adds it to the durable queue once' };
  const result = await runBoundedProcess('capability-pilot-ui', ['scripts/ui-test.js'], { timeoutMs: 190000, env });
  assert.ifError(result.error, `Electron UI launch failed; log: ${result.logFile}\n${result.stderr}`);
  assert.equal(result.timedOut, false, `capability UI scenario timed out; process tree was terminated; log: ${result.logFile}`);
  assert.equal(result.code, 0, `capability UI scenario failed (${result.signal || result.code}); log: ${result.logFile}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /run-analysis capability shows a cited deterministic finding and adds it to the durable queue once/);
  assert.match(result.stdout, /ui scenarios 1 of \d+, failed 0/, `ORCH_UI_ONLY must match exactly one nonzero scenario; log: ${result.logFile}`);
});
