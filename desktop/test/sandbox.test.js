'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildLaunch } = require('../src/engines');
const { sandboxFailure } = require('../src/sandbox-errors');
const { CodexWatcher } = require('../src/watchers');
const { conclusionOf } = require('../src/shared/conclusion');
const { setup, delegate } = require('./helpers');

const ERROR = 'exec_command failed: CreateProcess { message: "UnsupportedOperation(\\"windows unelevated restricted-token sandbox cannot enforce split writable root sets directly; refusing to run unsandboxed\\")" }';
const OUTPUT = [{ type: 'input_text', text: 'Script failed\nWall time 0.2 seconds\nOutput:\n' }, { type: 'input_text', text: 'Script error:\n' + ERROR }];
const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('Windows worker confines temporary writes without disabling its sandbox; daemon isolation is capability-gated', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-launch-sandbox-'));
  // buildLaunch uses the folder's real spelling; TEMP itself may be spelled in another case (a lower-cased workspace)
  const real = process.platform === 'win32' ? fs.realpathSync.native(ws) : ws;
  try {
    for (const network of [false, true]) {
      const l = buildLaunch({ engine: 'codex', role: 'worker', workspace: ws, paths: {}, network, override: { file: process.execPath, prefix: [], noDaemon: true } });
      assert.ok(l.args.includes('--no-daemon'));
      assert.equal(l.args[l.args.indexOf('-s') + 1], 'workspace-write');
      assert.equal(l.args[l.args.indexOf('-a') + 1], 'never');
      assert.equal(l.env.TEMP, path.join(real, '.tmp'));
      assert.equal(l.env.TMP, path.join(real, '.tmp'));
      if (process.platform === 'win32') {
        assert.ok(l.args.includes('sandbox_workspace_write.exclude_tmpdir_env_var=true'));
        assert.ok(l.args.includes('sandbox_workspace_write.exclude_slash_tmp=true'));
      }
      assert.ok(l.args.includes(`sandbox_workspace_write.network_access=${network}`));
      assert.doesNotMatch(l.args.join(' '), /danger-full-access|bypass-approvals|windows\.sandbox/);
    }
    const old = buildLaunch({ engine: 'codex', role: 'lead', workspace: ws, paths: {}, override: { file: process.execPath, prefix: [] } });
    assert.ok(!old.args.includes('--no-daemon'));
    assert.equal(old.expect.sandbox, 'read-only');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('sandbox failure uses the native runtime error, with bounded output; ordinary prose and successful output do not qualify', () => {
  assert.equal(sandboxFailure(OUTPUT).kind, 'split_writable_roots');
  assert.equal(sandboxFailure(ERROR).error, 'windows_sandbox');
  assert.ok(sandboxFailure(ERROR + 'x'.repeat(4000)).message.length <= 2000);
  assert.equal(sandboxFailure([{ text: 'Script completed\nOutput:' }, { text: 'Script error:\n' + ERROR }]), null, 'successful code reading an error message is not a runtime failure');
  for (const s of ['The previous error was: ' + ERROR, 'Chunk ID: abc\nExit code: 0\nOutput:\n' + ERROR, 'Script error: permission denied', '', null, [{}]]) {
    assert.equal(sandboxFailure(s), null);
  }
});

test('Windows uses one real path spelling for sandbox roots, temp and resumed terminals, even when the selected folder has different casing', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orch-Sandbox-Case-'));
  const ws = path.join(root, 'APP开发');
  fs.mkdirSync(ws);
  const selected = path.join(root, 'app开发');
  const actual = fs.realpathSync.native(ws);
  try {
    assert.notEqual(selected, actual, 'the fixture must reproduce the original APP/app mismatch');
    for (const resume of [null, { sessionId: '01a157fe-dcd8-7fe3-8eff-ba2e71e8c6ec', file: path.join(root, 'rollout.jsonl') }]) {
      for (const role of ['lead', 'worker']) {
        const l = buildLaunch({ engine: 'codex', role, workspace: selected, paths: {}, resume, override: { file: process.execPath, prefix: [], noDaemon: true } });
        assert.equal(l.cwd, actual);
        assert.equal(l.args[l.args.indexOf('-C') + 1], actual);
        if (role === 'worker') {
          assert.equal(l.env.TEMP, path.join(actual, '.tmp'));
          assert.equal(l.env.TMP, path.join(actual, '.tmp'));
        }
        assert.equal(l.resumed, Boolean(resume));
      }
    }
    assert.ok(fs.existsSync(ws));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only this turn root runtime output can fail the run; quotes, read tools, child and old turns are ignored', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-watch-sandbox-'));
  const d = new Date();
  const dir = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-sandbox.jsonl');
  const w = new CodexWatcher({ sessionsRoot: root });
  const failures = [], turns = [];
  w.on('failure', (e) => failures.push(e));
  w.on('turn', (e) => turns.push(e));
  try {
    const marker = '[orchestra:sandbox:worker:1]';
    w.expect(marker);
    fs.writeFileSync(file, line('response_item', { type: 'message', role: 'user', content: marker }) +
      line('event_msg', { type: 'task_started', turn_id: 'current' }) +
      line('response_item', { type: 'message', role: 'assistant', content: ERROR }) +
      line('response_item', { type: 'function_call', name: 'read_file', call_id: 'read' }) +
      line('response_item', { type: 'function_call_output', call_id: 'read', output: ERROR }) +
      line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'old', turn_id: 'old' }) +
      line('response_item', { type: 'custom_tool_call_output', call_id: 'old', turn_id: 'old', output: OUTPUT }) +
      line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'child', turn_id: 'child', root_turn_id: 'current', parent_turn_id: 'current' }) +
      line('response_item', { type: 'custom_tool_call_output', call_id: 'child', turn_id: 'child', root_turn_id: 'current', parent_turn_id: 'current', output: OUTPUT }));
    w.tick();
    assert.equal(failures.length, 0);
    fs.appendFileSync(file, line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'ours' }) +
      line('response_item', { type: 'custom_tool_call_output', call_id: 'ours', output: OUTPUT }) +
      line('event_msg', { type: 'task_complete', turn_id: 'current', last_agent_message: 'I could not run commands' }));
    w.tick(); w.tick();
    assert.equal(failures.length, 1);
    assert.equal(failures[0].error, 'windows_sandbox');
    assert.equal(turns.length, 0, 'a sandbox failure must never also complete successfully');
  } finally { w.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

for (const role of ['worker', 'lead']) test(`a native ${role} sandbox startup failure ends immediately, interrupts the agent and never asks the person to disable it`, { timeout: 60000 }, async () => {
  const h = await setup({
    script: role === 'worker' ? { lead: [delegate('Create ok.txt')], worker: [{ sandboxError: true }] } : { lead: [{ sandboxError: true }], worker: [] },
    lead: { engine: role === 'lead' ? 'codex' : 'claude' }, worker: { engine: 'codex' }, verify: '',
  });
  try {
    const result = await h.conductor.run();
    assert.equal(result.status, 'sandbox_error');
    assert.match(result.text, /cannot enforce split writable root sets directly/);
    assert.equal(h.of('leader_started').length, 1);
    assert.equal(h.of('executor_started').length, role === 'worker' ? 1 : 0);
    assert.equal(h.of('executor_finished').length, 0, 'it was not reported as a successful worker turn');
    assert.equal(h.of('awaiting_answer').length, 0);
    assert.match(h.of('delivery_report')[0].report.verdict.title, /Windows 沙箱无法启动/);
    const conclusion = conclusionOf(h.of('run_finished')[0]);
    assert.equal(conclusion.tone, 'bad');
    assert.match(conclusion.label, /沙箱/);
    const deadline = Date.now() + 2500;
    while (!h.prompts().some((p) => p.sandboxInterrupted) && Date.now() < deadline) await wait(50);
    assert.ok(h.prompts().some((p) => p.sandboxInterrupted), 'the app interrupts the still-running turn instead of wasting another model request');
    assert.equal(h.sessions[role].pending, null);
  } finally { h.cleanup(); }
});

test('a measured elevated Windows sandbox is passed to the Codex worker only; the probe uses the worker temp settings', { skip: process.platform !== 'win32' }, () => {
  const { pipeProbeArgs } = require('../src/engines');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-launch-elevated-'));
  try {
    const override = { file: process.execPath, prefix: [], noDaemon: true };
    const worker = buildLaunch({ engine: 'codex', role: 'worker', workspace: ws, paths: {}, override, windowsSandbox: 'elevated' });
    assert.ok(worker.args.includes('windows.sandbox="elevated"'));
    assert.equal(worker.args[worker.args.indexOf('-s') + 1], 'workspace-write');
    assert.ok(worker.args.includes('sandbox_workspace_write.exclude_tmpdir_env_var=true'));
    const plain = buildLaunch({ engine: 'codex', role: 'worker', workspace: ws, paths: {}, override });
    assert.ok(!plain.args.some((a) => /windows\.sandbox/.test(a)));
    const lead = buildLaunch({ engine: 'codex', role: 'lead', workspace: ws, paths: {}, override, windowsSandbox: 'elevated' });
    assert.ok(!lead.args.some((a) => /windows\.sandbox/.test(a)));
    const probe = pipeProbeArgs('node', true);
    assert.ok(probe.includes('windows.sandbox="elevated"') && probe.includes('sandbox_workspace_write.exclude_tmpdir_env_var=true'));
    assert.ok(!pipeProbeArgs('node', false).includes('windows.sandbox="elevated"'));
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});
