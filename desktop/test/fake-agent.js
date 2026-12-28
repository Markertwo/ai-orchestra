'use strict';
// A stand-in for the interactive `claude` / `codex` TUIs, used by the tests. It runs in a real pseudo-terminal, accepts
// bracketed-paste messages like they do, and talks over the same side channels:
//   claude mode: runs the hook commands it was configured with (--settings), incl. the real guard.js for tool calls
//   codex mode:  writes a rollout-*.jsonl session log under $CODEX_HOME/sessions
// It reads its behaviour from the JSON file in FAKE_SCRIPT: { lead: [step...], worker: [step...] } where a step is
//   { reply, delay, actions: [ {tool:'Write', path, content} | {tool:'Bash', command} | {raw:true, path, content}
//                              | {git:[args]} ] }
// Env knobs: FAKE_LOG (jsonl of received prompts), FAKE_SANDBOX_REPORT (what a codex fake claims its sandbox is),
//            FAKE_NO_READY (never become ready), FAKE_STALL (never finish the next turn).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const engine = flag('--fake-engine');
const role = process.env.ORCHESTRA_ROLE || (engine === 'claude' ? (flag('--tools') === 'Read,Grep,Glob' ? 'lead' : 'worker') : (flag('-s') === 'read-only' ? 'lead' : 'worker'));
const script = JSON.parse(fs.readFileSync(process.env.FAKE_SCRIPT, 'utf8'))[role] || [];
// a conversation opened again: Claude `--resume <id>`, Codex `resume <id>` (the same id, the same transcript / rollout file)
const resumeId = flag('--resume') || (argv.includes('resume') ? argv[argv.indexOf('resume') + 1] : undefined);
const sessionId = flag('--session-id') || resumeId || crypto.randomUUID();
const cwd = process.cwd();
const settings = flag('--settings') ? JSON.parse(flag('--settings')) : { hooks: {} };
const log = (entry) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ role, engine, ...entry }) + '\n'); };
log({ argv });
// where the real Claude Code keeps it: <config dir>/projects/<folder>/<id>.jsonl (so the app can tell the conversation still exists)
const transcriptDir = process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'fake') : (process.env.FAKE_TRANSCRIPT_DIR || os.tmpdir());
fs.mkdirSync(transcriptDir, { recursive: true });
const transcriptPath = path.join(transcriptDir, process.env.CLAUDE_CONFIG_DIR ? `${sessionId}.jsonl` : `fake-transcript-${sessionId}.jsonl`);
const say = (s) => process.stdout.write(s.replace(/\n/g, '\r\n') + '\r\n');

// ---- claude side: run configured hooks --------------------------------------------------------
function runHooks(event, payload, matcherTool) {
  const groups = (settings.hooks && settings.hooks[event]) || [];
  const results = [];
  for (const g of groups) {
    if (g.matcher && g.matcher !== '*' && matcherTool && !new RegExp(`^(${g.matcher})$`).test(matcherTool)) continue;
    for (const h of g.hooks || []) {
      const r = spawnSync(h.command, { shell: true, input: JSON.stringify({ hook_event_name: event, session_id: sessionId, cwd, ...payload }), encoding: 'utf8', windowsHide: true });
      results.push(r.stdout || '');
    }
  }
  return results;
}
const denied = (outs) => outs.map((o) => { try { return JSON.parse(o); } catch { return null; } })
  .find((j) => j && j.hookSpecificOutput && j.hookSpecificOutput.permissionDecision === 'deny');

// ---- codex side: session log ------------------------------------------------------------------
let rollout = null;
function findRollout(id) {
  const root = path.join(process.env.CODEX_HOME, 'sessions');
  const walk = (dir) => { for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) { const f = path.join(dir, e.name); if (e.isDirectory()) { const r = walk(f); if (r) return r; } else if (e.name.endsWith(`-${id}.jsonl`)) return f; } return null; };
  return walk(root);
}
function codexLog(type, payload) {
  if (!rollout && resumeId) rollout = findRollout(resumeId);
  if (!rollout) {
    const d = new Date();
    const dir = path.join(process.env.CODEX_HOME, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true });
    rollout = path.join(dir, `rollout-${d.toISOString().replace(/[:.]/g, '-')}-${sessionId}.jsonl`);
  }
  fs.appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
}
const sandboxKind = () => process.env.FAKE_SANDBOX_REPORT || flag('-s');

// ---- doing the scripted actions ---------------------------------------------------------------
const inside = (target) => { const rel = path.relative(cwd.toLowerCase(), path.resolve(cwd, target).toLowerCase()); return !rel.startsWith('..') && !path.isAbsolute(rel); };

function act(a) {
  const target = a.path && path.resolve(cwd, a.path);
  if (a.git) { try { execFileSync('git', a.git, { cwd, stdio: 'ignore' }); } catch { /* the scripted command may fail */ } return 'git'; }
  if (a.raw) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, a.content || ''); return 'raw'; }
  if (engine === 'claude') {
    const input = a.tool === 'Bash' ? { command: a.command } : { file_path: target };
    const out = runHooks('PreToolUse', { tool_name: a.tool, tool_input: input }, a.tool);
    if (denied(out)) return 'denied';
    if (a.tool === 'Write') { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, a.content || ''); }
    return 'done';
  }
  // codex: the OS sandbox decides
  if (a.tool === 'Write') {
    const kind = flag('-s');
    if (kind === 'read-only' || (kind === 'workspace-write' && !inside(target))) return 'sandbox-refused';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, a.content || '');
  }
  return 'done';
}

// A tool call as the real agents record it (Claude: a tool_use in its transcript; Codex: a function_call in its session log), so
// the app sees the turn's steps and activity the same way.
function traceTool(a) {
  const input = a.tool === 'Bash' ? { command: a.command } : { file_path: a.path };
  if (engine === 'claude') fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: a.tool, input }] } }) + '\n');
  else codexLog('response_item', { type: 'function_call', name: a.tool === 'Bash' ? 'shell_command' : 'apply_patch', arguments: JSON.stringify(a.tool === 'Bash' ? input : { path: a.path }), turn_id: 't' + idx });
}

function traceCompletedRead(a) {
  if (engine !== 'claude') throw new Error('completed Read fixture uses the native Claude format');
  const id = 'fixture-read-' + crypto.randomUUID(), target = path.resolve(cwd, a.path);
  const append = record => fs.appendFileSync(transcriptPath, JSON.stringify(record) + '\n');
  append({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: target } }] } });
  let content, is_error = false;
  try { content = fs.readFileSync(target, 'utf8'); } catch (error) { content = error.message; is_error = true; }
  append({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
}

// ---- terminal handling ------------------------------------------------------------------------
let idx = 0;
let usageTotal = 0;
let busy = false;
let cancelled = false;

async function submit(text) {
  busy = true;
  cancelled = false;
  const step = script[idx++] || { reply: '(fake agent: nothing scripted for this turn)' };
  // like the real agents, follow the pointer to the message file the app wrote
  const ref = /\.orchestra\/(\S+\.md)/.exec(text);
  let body = text;
  if (ref) { try { body = fs.readFileSync(path.join(cwd, '.orchestra', ref[1]), 'utf8'); } catch { body = '(unreadable) ' + text; } }
  log({ prompt: body, line: text });
  // a protocol-2 lead copies the values of the DECISION CONTEXT: scripted replies name them as {{runId}}, {{runEpoch}}, {{roundIndex}},
  // {{reviewBatch}}, and {{lastCheck}} / {{lastDiff}} / {{lastReport}} for the newest evidence id of that kind in the message
  if (step.reply && step.reply.includes('{{')) {
    const c = /runId "([^"]+)", runEpoch (\d+), roundIndex (\d+)/.exec(body) || [];
    const review = /REVIEW REQUIRED: judge batch "([^"]+)"/.exec(body) || [];
    const last = (kind) => { const all = body.match(new RegExp(`ev-${kind}-\\d+`, 'g')); return all ? all[all.length - 1] : ''; };
    const values = { runId: c[1] || '', runEpoch: c[2] || '0', roundIndex: c[3] || '0', reviewBatch: review[1] || '', lastCheck: last('check'), lastDiff: last('diff'), lastReport: last('report') };
    step.reply = step.reply.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in values ? values[k] : m));
  }
  if (engine === 'claude') {
    fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    runHooks('UserPromptSubmit', { prompt: text });
  }
  else {
    codexLog('session_meta', { id: sessionId, cwd });
    codexLog('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    // like the real Codex: a workspace-write policy states its network switch (taken from the -c override, off by default)
    const net = (argv.find((a) => a.startsWith('sandbox_workspace_write.network_access=')) || '=false').split('=')[1] === 'true';
    codexLog('turn_context', { sandbox_policy: sandboxKind() === 'workspace-write' ? { type: sandboxKind(), network_access: net } : { type: sandboxKind() }, approval_policy: flag('-a'), model: flag('-m') || 'fake-model', effort: (argv.find((a) => a.startsWith('model_reasoning_effort=')) || 'x=medium').split('=')[1] });
    codexLog('event_msg', { type: 'task_started', turn_id: 't' + idx });
  }
  say('• working…');
  if (step.sandboxError && engine === 'codex') {
    const call_id = 'sandbox-' + idx;
    codexLog('response_item', { type: 'custom_tool_call', name: 'exec', call_id, input: 'await tools.exec_command({cmd:"pwd"})' });
    codexLog('response_item', { type: 'custom_tool_call_output', call_id, output: [
      { type: 'input_text', text: 'Script failed\nWall time 0.2 seconds\nOutput:\n' },
      { type: 'input_text', text: 'Script error:\nexec_command failed: CreateProcess { message: "UnsupportedOperation(\"windows unelevated restricted-token sandbox cannot enforce split writable root sets directly; refusing to run unsandboxed\")" }' },
    ] });
    // The real turn can still be running when the app observes the error. It must interrupt it, without another retry.
    await new Promise((r) => { const t = setInterval(() => { if (cancelled) { clearInterval(t); r(); } }, 50); });
    log({ sandboxInterrupted: true });
    busy = false;
    say('• interrupted');
    return;
  }
  if (step.plan) {
    if (engine === 'codex') codexLog('response_item', { type: 'function_call', name: 'functions.update_plan', arguments: JSON.stringify({ plan: step.plan }), turn_id: 't' + idx });
    else fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'TodoWrite', input: { todos: step.plan.map((p) => ({ content: p.step, status: p.status })) } }] } }) + '\n');
  }
  const results = [];
  for (const a of step.actions || []) {
    if (step.trace && a.tool !== 'Read') traceTool(a);
    results.push(act(a));
    if (step.trace && a.tool === 'Read') traceCompletedRead(a);
  }
  log({ actions: results });
  await new Promise((r) => setTimeout(r, step.delay || 150));
  // step.busyMs: keeps working that long, with a tool call every tickMs (a long test run that shows activity)
  for (const until = Date.now() + (step.busyMs || 0); Date.now() < until && !cancelled;) {
    traceTool({ tool: 'Bash', command: 'npm test # still running' });
    await new Promise((r) => setTimeout(r, step.tickMs || 300));
  }
  if ((process.env.FAKE_STALL || step.stall) && !cancelled) await new Promise((r) => { const t = setInterval(() => { if (cancelled) { clearInterval(t); r(); } }, 100); });
  if (cancelled) { busy = false; say('• interrupted'); return; }
  // "waiting for a person" signal, then the person answers and the tool runs
  if (step.notify && engine === 'claude') {
    runHooks('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    await new Promise((r) => setTimeout(r, step.notify));
    runHooks('PostToolUse', { tool_name: 'Bash' });
  }
  // a person pressed Esc in the terminal: Claude ends the turn with no Stop hook, only a line in its transcript
  if (step.interrupt && engine === 'claude') {
    say('Interrupted');
    fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }) + '\n');
    busy = false;
    return;
  }
  // the turn dies without a Stop (rate limit, login expired...)
  if (step.failure) {
    say('API Error: ' + step.failure);
    if (engine === 'claude') runHooks('StopFailure', { error_type: step.failure, message: 'simulated' });
    else codexLog('event_msg', { type: 'error', message: step.failure });
    busy = false;
    return;
  }
  say(step.reply || '');
  usageTotal += step.usage || 0;
  if (engine === 'claude') {
    const mode = flag('--permission-mode');
    const effort = flag('--effort');
    const transcript = transcriptPath;
    if (step.usage !== undefined) {
      fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: 'u' + idx, message: { id: 'm' + idx, model: flag('--model') || 'fake-model', usage: { input_tokens: step.usage, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000 } } }) + '\n');
    }
    runHooks('Stop', { transcript_path: transcript, last_assistant_message: step.reply || '', permission_mode: process.env.FAKE_MODE_REPORT || mode, effort: effort ? { level: effort } : undefined, stop_hook_active: false });
  } else {
    if (step.usage !== undefined) codexLog('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: usageTotal, cached_input_tokens: 0, output_tokens: 0 } }, rate_limits: { primary: { used_percent: 12 }, secondary: { used_percent: 34 } } });
    // step.error: the turn ends the way a real one does when the account is out of credits
    codexLog('event_msg', { type: 'task_complete', turn_id: 't' + idx, root_turn_id: 't' + idx, last_agent_message: step.error ? null : step.reply || '',
      ...(step.error ? { error: { message: step.error, codex_error_info: step.errorInfo || 'usage_limit_exceeded' } } : {}) });
  }
  busy = false;
  if (process.env.FAKE_DIALOG_AFTER_TURN && idx === 1) setTimeout(() => openDialog(CODEX_PERMISSION), 300);
}

let pasting = false;
let paste = '';
let held = '';
let swallowing = Boolean(process.env.FAKE_SWALLOW_FIRST_LINE);   // what is typed is lost until the first Backspace
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
let dialogOpen = false;
// a dialog: its question, its numbered options (the selected one carries the cursor) and its hint line, drawn like the real ones
const CODEX_TRUST = { head: '\n  Folder access\n  Note: You are in a subdirectory of a Git project.\n  Trust this folder? Codex can read, edit, and run files here.', options: ['Trust and continue', 'Quit'], foot: '  enter continue · esc quit\n' };
const CODEX_PERMISSION = { head: '\n  Would you like to run the following command?\n  $ git push', options: ['Yes, proceed (y)', 'No, and tell Codex what to do differently (esc)'], foot: '  Press enter to confirm or esc to cancel\n' };
const CLAUDE_TRUST = { head: '\n  Trust this folder?\n  Claude Code can read, edit, and execute files here.\n  Security guide', options: ['No, exit', 'Yes, I trust this folder'], unnumbered: true, exitOn: 1, foot: '  Enter to confirm · Esc to cancel\n' };
let dialog = null;
// FAKE_TRUST_NO_CURSOR: the cursor is not drawn, so nobody can tell which option Enter would choose
const dialogText = (d) => `${d.head}\n${d.options.map((o, i) => `${i + 1 === d.sel && !process.env.FAKE_TRUST_NO_CURSOR ? '›' : ' '} ${d.unnumbered ? '' : `${i + 1}. `}${o}`).join('\n')}\n${d.foot}`;
let dialogAnswered = false;
// FAKE_TRUST_RESIZE_RESET=<ms,ms,...>: at these moments after the dialog opens the CLI behaves as real Claude Code does on a resize:
// the cursor goes back to the default option at once, and the redraw that shows it arrives 600 ms later. A key chosen from the
// picture in between answers the wrong option. (The times are scripted: under ConPTY a child does not see resizes reliably; the
// test resizes the terminal at the same moments.)
function resetOnResize() {
  if (!dialogOpen || dialogAnswered) return;
  dialog.sel = 1; log({ resizeReset: true });
  setTimeout(() => { if (dialogOpen && !dialogAnswered) { process.stdout.write('\x1b[2J\x1b[H'); say('Claude Code (fake)\n' + dialogText(dialog)); } }, 600);
}
function openDialog(d) {
  dialogOpen = true; dialog = { ...d, sel: 1 }; say(dialogText(dialog));
  for (const ms of String(process.env.FAKE_TRUST_RESIZE_RESET || '').split(',').filter(Boolean)) setTimeout(resetOnResize, Number(ms));
}
function closeDialog() {
  dialogOpen = false; process.stdout.write('\x1b[2J\x1b[H');
  if (engine === 'claude') { say('Claude Code (fake)\n\n❯ \n? for shortcuts\n'); fs.appendFileSync(transcriptPath, ''); runHooks('SessionStart', { source: 'startup', transcript_path: transcriptPath }); }
  else say('OpenAI Codex (fake)\n\n› Ask Codex to do anything\n');
}

process.stdin.on('data', (chunk) => {
  if (dialogOpen) {                       // like the real dialogs: arrows move the cursor, Enter answers; anything else is a mistake
    if (/^(\x1b\[[AB]|\x1bO[AB])+$/.test(chunk)) {
      for (const k of chunk.match(/\x1b[[O][AB]/g)) dialog.sel = Math.min(dialog.options.length, Math.max(1, dialog.sel + (k.endsWith('B') ? 1 : -1)));
      process.stdout.write('\x1b[2J\x1b[H');
      say('OpenAI Codex (fake)\n' + dialogText(dialog));
      return;
    }
    if (chunk.includes('\r')) {
      if (chunk.replace(/\r/g, '').length) log({ typedIntoDialog: true });
      // FAKE_TRUST_SLOW_CLOSE: like the real CLI, the answered dialog stays on the screen for a moment, and an Enter sent in that
      // moment lands on what comes next (measured 2026-11-16 with real Claude Code: the terminal exited).
      if (dialogAnswered) { log({ enterAfterAnswer: true }); process.exit(0); }
      log({ dialogChoice: dialog.sel }); if (dialog.sel === dialog.exitOn) process.exit(0);
      if (process.env.FAKE_TRUST_SLOW_CLOSE) { dialogAnswered = true; setTimeout(() => { dialogAnswered = false; closeDialog(); }, 1200); } else closeDialog();
    } else log({ typedIntoDialog: true });
    return;
  }
  let s = chunk;
  while (s.length) {
    if (pasting) {
      const end = s.indexOf('\x1b[201~');
      if (end < 0) { paste += s; return; }
      paste += s.slice(0, end); s = s.slice(end + 6); pasting = false; held += paste; paste = '';
    } else {
      const start = s.indexOf('\x1b[200~');
      const plain = start < 0 ? s : s.slice(0, start);
      // what is typed shows up in the input line, like in the real programs
      for (const ch of plain) {
        if (ch === '\r') { const t = held; held = ''; process.stdout.write('\r\n'); if (t.trim() && !busy) submit(t); }
        else if (ch === '\x1b') { if (busy) cancelled = true; }
        else if (ch === '\x7f') { swallowing = false; if (held) { held = held.slice(0, -1); if (!process.env.FAKE_NO_ECHO) process.stdout.write('\b \b'); } }
        else if (swallowing) { /* like a passing menu that took the keystrokes: nothing reaches the input line */ }
        else { held += ch; if (!process.env.FAKE_NO_ECHO) process.stdout.write(ch); }
      }
      if (start < 0) return;
      s = s.slice(start + 6); pasting = true;
    }
  }
});

if (!process.env.FAKE_NO_READY) {
  setTimeout(() => {
    if (engine === 'claude') {
      if (process.env.FAKE_CLAUDE_TRUST) { say('Claude Code (fake)'); openDialog(CLAUDE_TRUST); }
      else { say('Claude Code (fake)\n\n❯ \n? for shortcuts\n'); fs.appendFileSync(transcriptPath, ''); runHooks('SessionStart', { source: resumeId ? 'resume' : 'startup', transcript_path: transcriptPath }); }
    }
    else {
      say('OpenAI Codex (fake)\n\n› Ask Codex to do anything\n');
      if (process.env.FAKE_TRUST_DIALOG) openDialog(CODEX_TRUST);     // drawn OVER the prompt box, like the real one
    }
  }, 300);
} else say('Do you trust this folder? (fake dialog)');
process.on('SIGTERM', () => process.exit(0));
