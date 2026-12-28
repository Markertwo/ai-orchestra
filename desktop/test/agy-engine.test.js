'use strict';
require('../scripts/test-sandbox').root();
// The Antigravity CLI (agy) as a third engine: its boundary hook, its side channel and its launch. Every behaviour pinned here was
// measured with agy 1.5.2 first (docs/antigravity-cli.md); nothing here starts a real agy.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decideAgy, eventLine } = require('../src/hooks/agy-hook');
const { AgyWatcher, AgyTranscriptStats } = require('../src/watchers');
const { createHookSnapshot } = require('../src/hook-snapshot');
const { parseAgyModels } = require('../src/catalog');
const { agyCostParts } = require('../src/pricing');
const { findSession } = require('../src/agent-sessions');
const engines = require('../src/engines');

const tmp = (name) => fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), `agy-${name}-`));
const HOOK = path.join(__dirname, '..', 'src', 'hooks', 'agy-hook.js');

function guardCfg(role, extra = {}) {
  const ws = tmp(`ws-${role}`);
  return { role, workspace: ws, audit: path.join(ws, '..', `${path.basename(ws)}-audit.jsonl`), network: false, gitDirs: [], protectedPaths: [], ...extra };
}

test('agy delegation, browser and other-model tools are refused for both roles; sub-agents can only be stopped here', () => {
  for (const role of ['lead', 'worker']) {
    const cfg = guardCfg(role);
    for (const name of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent', 'run_workflow', 'schedule', 'send_message', 'manage_inbox']) {
      assert.equal(decideAgy(cfg, { name, args: {} })[0], 'deny', `${role}: ${name}`);
    }
    for (const name of ['open_browser_url', 'execute_browser_javascript', 'browser_click_element', 'capture_browser_screenshot', 'generate_image', 'delete_knowledge']) {
      assert.equal(decideAgy(cfg, { name, args: {} })[0], 'deny', `${role}: ${name}`);
    }
    assert.equal(decideAgy(cfg, { name: 'some_new_tool', args: {} })[0], 'deny', 'a tool not reviewed is refused, not guessed');
    assert.equal(decideAgy(cfg, { name: '', args: {} })[0], 'deny');
    assert.equal(decideAgy(cfg, { name: 'run_command', args: { CommandLine: 'agy -p "do it"' } })[0], 'deny', 'starting another agy is a delegation');
    assert.equal(decideAgy(cfg, { name: 'run_command', args: { CommandLine: 'gemini -p hi' } })[0], 'deny');
    for (const name of ['read_file', 'view_file', 'list_dir', 'grep_search', 'find_by_name', 'command_status', 'ask_question']) assert.equal(decideAgy(cfg, { name, args: {} })[0], 'allow', `${role}: ${name}`);
  }
});

test('agy worker writes stay in the workspace (hook names and transcript names), the lead writes nothing', () => {
  const cfg = guardCfg('worker');
  const inside = path.join(cfg.workspace, 'a.txt');
  const outside = path.join(cfg.workspace, '..', 'outside.txt');
  for (const name of ['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content']) {
    assert.equal(decideAgy(cfg, { name, args: { Path: inside, Content: 'x' } })[0], 'allow', name);
    assert.equal(decideAgy(cfg, { name, args: { TargetFile: outside } })[0], 'deny', name);
  }
  assert.equal(decideAgy(cfg, { name: 'write_file', args: { Path: path.join(cfg.workspace, '.git', 'config') } })[0], 'deny', '.git is the app\'s');
  assert.equal(decideAgy(cfg, { name: 'write_file', args: { Path: path.join(cfg.workspace, '.orchestra', 'agy-worker', '.agents', 'hooks.json') } })[0], 'deny', 'the hooks folder is the app\'s');
  assert.equal(decideAgy(cfg, { name: 'write_file', args: {} })[0], 'deny');
  assert.equal(decideAgy(cfg, { name: 'move_file', args: { Path: inside, Destination: outside } })[0], 'deny', 'both ends of a move are checked');
  assert.equal(decideAgy(cfg, { name: 'run_command', args: { CommandLine: 'git commit -m x' } })[0], 'deny');
  assert.equal(decideAgy(cfg, { name: 'run_command', args: { CommandLine: 'python test.py' } })[0], 'allow');
  assert.equal(decideAgy(cfg, { name: 'run_command', args: { CommandLine: 'npm install left-pad' } })[0], 'deny', 'network is off');
  assert.equal(decideAgy(cfg, { name: 'search_web', args: {} })[0], 'deny', 'network is off');
  assert.equal(decideAgy({ ...cfg, network: true }, { name: 'search_web', args: {} })[0], 'allow');
  assert.equal(decideAgy(cfg, { name: 'manage_task', args: { Action: 'status', TaskId: 'c/task-6' } })[0], 'allow', 'looking at its own background command');
  assert.equal(decideAgy(cfg, { name: 'manage_task', args: { Action: 'kill', TaskId: 'c/task-6' } })[0], 'allow');
  assert.equal(decideAgy(cfg, { name: 'manage_task', args: { Action: 'create' } })[0], 'deny', 'anything else is refused');
  assert.equal(decideAgy(cfg, { name: 'send_command_input', args: {} })[0], 'allow');

  const lead = guardCfg('lead');
  assert.equal(decideAgy(lead, { name: 'write_file', args: { Path: path.join(lead.workspace, 'a.txt') } })[0], 'deny');
  assert.equal(decideAgy(lead, { name: 'run_command', args: { CommandLine: 'Get-ChildItem -Recurse' } })[0], 'allow', 'read-only analysis');
  assert.equal(decideAgy(lead, { name: 'run_command', args: { CommandLine: 'Set-Content a.txt x' } })[0], 'deny');
  assert.equal(decideAgy(lead, { name: 'send_command_input', args: {} })[0], 'deny');
  assert.equal(decideAgy(lead, { name: 'search_web', args: {} })[0], 'allow', 'the lead may read the web');
  assert.equal(decideAgy(lead, { name: 'call_mcp_tool', args: {} })[0], 'deny', 'an MCP call that names nothing cannot be checked');
});

test('the agy hook process answers with an explicit decision, records every event, and fails closed', () => {
  const cfg = guardCfg('worker');
  const cfgFile = path.join(cfg.workspace, '..', `${path.basename(cfg.workspace)}-guard.json`);
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const events = path.join(cfg.workspace, '..', `${path.basename(cfg.workspace)}-events.jsonl`);
  const run = (event, payload, file = cfgFile) => spawnSync(process.execPath, [HOOK, event, file, events], { input: JSON.stringify(payload), encoding: 'utf8' });
  // an empty answer counts as a failed hook in agy and refuses the tool (measured): an allowed call must say so
  assert.deepEqual(JSON.parse(run('PreToolUse', { toolCall: { name: 'read_file', args: {} } }).stdout), { decision: 'allow' });
  const denied = JSON.parse(run('PreToolUse', { toolCall: { name: 'invoke_subagent', args: {} }, conversationId: 'c1' }).stdout);
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /delegation/i);
  assert.equal(JSON.parse(run('PreToolUse', { toolCall: { name: 'read_file', args: {} } }, path.join(cfg.workspace, 'missing.json')).stdout).decision, 'deny', 'no config: refused');
  assert.deepEqual(JSON.parse(run('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: false, conversationId: 'c1' }).stdout), {}, 'a Stop is never held (holding it made agy poll in a loop)');
  assert.deepEqual(JSON.parse(run('PreInvocation', { lastUserInput: '[orchestra:x] go', invocationNum: 0, conversationId: 'c1', transcriptPath: 'C:/t.jsonl', modelName: 'gemini-3.8-flash-low' }).stdout), {});
  const lines = fs.readFileSync(events, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.hook_event_name), ['PreToolUse', 'PreToolUse', 'PreToolUse', 'Stop', 'PreInvocation']);
  assert.equal(lines[3].fully_idle, false);
  assert.equal(lines[4].last_user_input, '[orchestra:x] go');
  const audit = fs.readFileSync(cfg.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(audit.some((a) => a.tool === 'invoke_subagent' && a.decision === 'deny'));
  assert.equal(eventLine('PostToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'secret' } }, error: 'exit 1' }).tool_name, 'run_command');
  assert.equal(JSON.stringify(eventLine('PreToolUse', { toolCall: { name: 'write_file', args: { Content: 'big' } } })).includes('big'), false, 'tool arguments stay out of the events file');
});

test('an Esc in the agy terminal (no Stop is written) ends the app\'s turn as interrupted by the person', () => {
  const { AgentSession } = require('../src/pty-session');
  const ended = [];
  const fake = { pending: { accepted: true, startedAt: Date.now() }, finish: (err, why) => ended.push([why, err.message]), stopTurnChildren: () => {} };
  const feed = (d) => AgentSession.prototype.watchAgyInterrupt.call(fake, d);
  feed('\x1b[2K  ⎿  Interrupted ');
  assert.equal(ended.length, 0);
  feed('\x1b[33m·\x1b[0m What should Antigravity CLI do instead?');
  assert.deepEqual(ended, [['aborted', 'turn aborted: interrupted by user']], 'split over two writes and colour codes');
  fake.pending = null;
  feed('  ⎿  Interrupted · What should Antigravity CLI do instead?');
  assert.equal(ended.length, 1, 'no turn of the app: nothing to end');
  fake.pending = { accepted: false };
  feed('  ⎿  Interrupted · What should Antigravity CLI do instead?');
  assert.equal(ended.length, 1, 'a message not yet accepted is not ended by an older interruption');
});

function transcriptLine(o) { return JSON.stringify(o) + '\n'; }
const until = async (cond, ms = 4000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 30)); } };

test('AgyWatcher: the marker in the last input accepts the message; a Stop while background work runs is not the end; the reply comes from the transcript', async () => {
  const dir = tmp('watch');
  const events = path.join(dir, 'events.jsonl'), audit = path.join(dir, 'audit.jsonl'), transcript = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(events, ''); fs.writeFileSync(audit, '');
  const w = new AgyWatcher({ events, audit });
  const seen = { bound: [], prompts: [], turns: [], usage: [], observed: [], aborted: [], failures: [], public: [] };
  w.on('bound', (b) => seen.bound.push(b)); w.on('prompt', (p) => seen.prompts.push(p.prompt)); w.on('turn', (t) => seen.turns.push(t));
  w.on('usage', (u) => seen.usage.push(u)); w.on('observed', (o) => seen.observed.push(o)); w.on('aborted', (a) => seen.aborted.push(a)); w.on('failure', (f) => seen.failures.push(f));
  w.on('public_event', (e) => seen.public.push(e));
  try {
    const marker = '[orchestra:r:worker:1]';
    w.expect(marker);
    const ev = (o) => fs.appendFileSync(events, JSON.stringify({ at: Date.now(), conversation_id: 'conv-1', transcript_path: transcript, model: 'gemini-3.8-flash-high', ...o }) + '\n');
    fs.writeFileSync(transcript, transcriptLine({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `${marker} read the file ${marker}` }));
    ev({ hook_event_name: 'SessionStart', last_user_input: `${marker} read the file ${marker}` });
    ev({ hook_event_name: 'PreInvocation', last_user_input: `${marker} read the file ${marker}`, invocation_num: 0 });
    await until(() => seen.prompts.length >= 2);
    assert.deepEqual(seen.bound, [{ conversationId: 'conv-1' }]);
    assert.ok(w.expected.seen, 'the message carrying the marker arrived');
    assert.ok(seen.observed.some((o) => o.guardHook === 'active' && o.model === 'gemini-3.8-flash-high' && o.effort === 'high'));
    fs.appendFileSync(transcript, transcriptLine({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 7000, cache_read_tokens: 0, output_tokens: 40, tool_calls: [{ name: 'run_command', args: { CommandLine: 'python slow.py' } }] }));
    fs.appendFileSync(transcript, transcriptLine({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' }));
    fs.appendFileSync(transcript, transcriptLine({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 7300, cache_read_tokens: 0, output_tokens: 20, content: 'Waiting for the background process to complete.' }));
    ev({ hook_event_name: 'Stop', termination_reason: 'NO_TOOL_CALL', fully_idle: false });
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(seen.turns.length, 0, 'background work left: agy wakes the model itself, the turn goes on');
    fs.appendFileSync(transcript, transcriptLine({ step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0. 42' }));
    fs.appendFileSync(transcript, transcriptLine({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 7500, cache_read_tokens: 500, output_tokens: 30, thinking_tokens: 10, content: 'The output is 42.' }));
    ev({ hook_event_name: 'PreInvocation', last_user_input: `${marker} read the file ${marker}`, invocation_num: 2 });
    ev({ hook_event_name: 'Stop', termination_reason: 'NO_TOOL_CALL', fully_idle: true });
    await until(() => seen.turns.length === 1);
    assert.equal(seen.turns[0].text, 'The output is 42.');
    assert.equal(seen.turns[0].payload.conversation_id, 'conv-1', 'the end names its conversation (checked against the terminal\'s)');
    const u = seen.usage.at(-1);
    assert.equal(u.measured, true);
    assert.equal(u.detail.input, 7000 + 7300 + 7000, 'cached part not counted as fresh input');
    assert.equal(u.detail.cacheRead, 500);
    assert.equal(u.detail.output, 40 + 20 + 30 + 10);
    assert.equal(u.unpriced, false, 'Gemini models through agy are priced from the Gemini table');
    assert.ok(u.cost > 0);
    assert.ok(seen.public.some((e) => e.kind === 'tool_call' && e.name === 'run_command'));
    assert.ok(seen.public.some((e) => e.kind === 'message' && e.text === 'The output is 42.'));

    // a turn cancelled by the person, and one that ends in an error
    w.expect('[orchestra:r:worker:2]');
    ev({ hook_event_name: 'PreInvocation', last_user_input: '[orchestra:r:worker:2] x', invocation_num: 0 });
    ev({ hook_event_name: 'Stop', termination_reason: 'USER_CANCELED' });
    await until(() => seen.aborted.length === 1);
    w.expect('[orchestra:r:worker:3]');
    ev({ hook_event_name: 'PreInvocation', last_user_input: '[orchestra:r:worker:3] x', invocation_num: 0 });
    ev({ hook_event_name: 'Stop', termination_reason: 'MAX_TOKEN_BUDGET_EXCEEDED', error: 'budget' });
    await until(() => seen.failures.length === 1);
    assert.equal(seen.failures[0].error, 'max_token_budget_exceeded');
    // a Stop of a turn whose message never arrived (the person typed something by hand) is not ours
    w.expect('[orchestra:r:worker:4]');
    ev({ hook_event_name: 'PreInvocation', last_user_input: 'something the person typed', invocation_num: 0 });
    ev({ hook_event_name: 'Stop', termination_reason: 'NO_TOOL_CALL', fully_idle: true });
    await until(() => seen.turns.length >= 1).catch(() => {});
    await new Promise((r) => setTimeout(r, 300));          // (a second, wrong turn would show by now)
    assert.equal(seen.turns.length, 1);
    // another conversation in the terminal while a message waits is ignored; when none waits it is followed
    const switches = [];
    w.on('session_switch', (s) => switches.push(s));
    fs.appendFileSync(events, JSON.stringify({ hook_event_name: 'SessionStart', conversation_id: 'conv-2' }) + '\n');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(switches.length, 0);
    w.expected = null;
    fs.appendFileSync(events, JSON.stringify({ hook_event_name: 'SessionStart', conversation_id: 'conv-2' }) + '\n');
    await until(() => switches.length === 1);
    assert.equal(w.conversationId, 'conv-2');
  } finally { w.stop(); }
});

// Real window 2026-11-07 (agy lead): every decision ended "Lead complete-content read verification failed": a result is a step of its
// own after the model's step, and was published under its own id, so no read could be paired with its call.
test('an agy lead\'s file read (numbered view, whole or in parts) proves the read; a command moved to the background does not', () => {
  const { completedCalls } = require('../src/native-read-proof');
  const { segmentedRead } = require('../src/lead-read-verification');
  const dir = tmp('read-proof');
  const file = path.join(dir, 't.jsonl');
  const content = 'ok0\n  indented line\n\nlast\n';
  const numbered = (from, lines) => `Created At: 2026-11-07T05:10:44-05:00\nCompleted At: 2026-11-07T05:10:44-05:00\nShowing lines ${from}-${from + lines.length - 1} of 4\n` + lines.map((l, i) => `${from + i}: ${l}`).join('\n');
  const steps = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'go' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 10, output_tokens: 1, tool_calls: [{ name: 'read_file', args: { Path: 'C:/w/note0.txt' } }, { name: 'run_command', args: { CommandLine: 'python slow.py' } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: numbered(1, ['ok0', '  indented line', '', 'last']) },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 10, output_tokens: 1, tool_calls: [{ name: 'read_file', args: { Path: 'C:/w/b.txt', StartLine: 1, EndLine: 2 } }, { name: 'read_file', args: { Path: 'C:/w/b.txt', StartLine: 3 } }] },
    { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: numbered(1, ['ok0', '  indented line']) },
    { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: numbered(3, ['', 'last']) },
  ];
  fs.writeFileSync(file, steps.map(transcriptLine).join(''));
  const records = [];
  const stats = new AgyTranscriptStats(file);
  stats.onPublic = (e) => records.push(e);
  stats.update();
  const calls = completedCalls(records);
  assert.deepEqual(calls.map((c) => [c.itemId, c.name, c.ok]), [['step-1-0', 'read_file', true], ['step-4-0', 'read_file', true], ['step-4-1', 'read_file', true]],
    'each result is paired with its own call; the background command has no completion');
  assert.ok(segmentedRead([calls[0]], content), 'one numbered view of the whole file proves it');
  assert.ok(segmentedRead(calls.slice(1), content), 'two views that together cover every line prove it');
  assert.equal(segmentedRead([calls[1]], content), null, 'half a file proves nothing');
  assert.equal(segmentedRead([calls[0]], content.replace('last', 'changed')), null, 'other bytes than were read prove nothing');
});

test('agy transcript usage: Claude models through agy are priced, cache never counted twice', () => {
  const dir = tmp('price');
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, transcriptLine({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', input_tokens: 1000000, cache_read_tokens: 0, output_tokens: 100000 }));
  const priced = new AgyTranscriptStats(file, () => 'claude-sonnet-5-5-high'); priced.update();
  const t = priced.totals();
  assert.equal(t.unpriced, false);
  assert.ok(Math.abs(t.cost - (2 + 1)) < 1e-9, 'sonnet 5.5: $2 in + $10 out per million');
  assert.equal(agyCostParts('gpt-oss-120b-medium', { input: 1, output: 1 }), null, 'a model without a public price stays unpriced');
  assert.ok(agyCostParts('gemini-3.8-flash-high', { input: 1000000, output: 0 }, { at: Date.parse('2026-11-07T00:00:00Z') }).input > 0);
  assert.equal(agyCostParts('gemini-3.8-flash-lite-high', { input: 1, output: 1 }), null, 'another model is not priced as a tier of 3.8 Flash');
  assert.equal(agyCostParts('claude-opus-5-5-low', { input: 100, cacheRead: 200, output: 0 }).input, 100 * 4 / 1e6, 'more cached than input: input was reported without the cached part');
});

test('agy models, conversations and launch: session-only settings, hooks in the workspace\'s .orchestra folder, no quotes in hook commands', async () => {
  assert.deepEqual(parseAgyModels('Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n').map((m) => [m.slug, m.main, m.efforts.length]),
    [['gemini-3.8-flash-high', true, 0], ['gpt-oss-120b-medium', false, 0]]);
  const home = tmp('home');
  const id = '8e897362-dda9-4240-aba4-386ad71baa3f';
  const logs = path.join(home, 'brain', id, '.system_generated', 'logs'); fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), '');
  assert.deepEqual(findSession({ agy: home }, { engine: 'agy', id }), { engine: 'agy', sessionId: id, file: path.join(logs, 'transcript_full.jsonl') });
  assert.equal(findSession({ agy: home }, { engine: 'agy', id: '00000000-0000-0000-0000-000000000000' }), null);

  const ws = tmp('launch-ws');
  const sessionDir = tmp('launch-session');
  const snapshot = createHookSnapshot(sessionDir);
  const paths = { events: path.join(sessionDir, 'events.jsonl'), audit: path.join(sessionDir, 'audit.jsonl'), guardConfig: path.join(sessionDir, 'guard.json'), hooks: snapshot.files, hookSnapshot: snapshot };
  const override = { file: process.execPath, prefix: [] };
  const l = engines.buildLaunch({ engine: 'agy', role: 'worker', workspace: ws, model: 'gemini-3.8-flash-high', effort: 'low', network: false, paths, override, resume: { sessionId: id, file: path.join(logs, 'transcript_full.jsonl') } });
  const real = fs.realpathSync.native(ws);
  const root = path.join(real, '.orchestra', 'agy-worker');
  assert.deepEqual(l.args.slice(l.args.indexOf('--add-dir'), l.args.indexOf('--add-dir') + 2), ['--add-dir', root]);
  assert.equal(l.args[l.args.indexOf('--conversation') + 1], id);
  assert.equal(l.args.includes('--effort'), false, 'the model id already carries its tier');
  const settings = JSON.parse(fs.readFileSync(l.args[l.args.indexOf('--settings') + 1], 'utf8'));
  assert.deepEqual(settings.trustedWorkspaces, [real], 'trusted for this terminal only: nothing is written to the person\'s settings');
  assert.equal(settings.toolPermission, 'always-proceed');
  const hooks = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'hooks.json'), 'utf8'))['ai-orchestra'];
  for (const event of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) assert.ok(hooks[event][0].command.startsWith('node '), event);
  const pre = hooks.PreToolUse[0];
  assert.equal(pre.matcher, '*');
  assert.equal(/"/.test(pre.hooks[0].command), false, 'agy passes quotes on literally');
  assert.match(pre.hooks[0].command, /agy-hook\.js PreToolUse /);
  const guard = JSON.parse(fs.readFileSync(paths.guardConfig, 'utf8'));
  assert.ok(guard.protectedPaths.includes(root), 'the worker cannot rewrite its own hooks');
  assert.equal(l.expect.guardHook, 'active');
  assert.deepEqual(l.sideChannel, { kind: 'agy', events: paths.events, audit: paths.audit, model: 'gemini-3.8-flash-high', conversationId: id, file: path.join(logs, 'transcript_full.jsonl') });
  const nodeDir = path.dirname(engines.nodeBinary());
  const pathKey = Object.keys(l.env).find((k) => k.toUpperCase() === 'PATH');
  assert.ok(l.env[pathKey].startsWith(nodeDir), 'the hooks find `node`');

  const lead = engines.buildLaunch({ engine: 'agy', role: 'lead', workspace: ws, paths: { ...paths, guardConfig: path.join(sessionDir, 'lead-guard.json') }, override });
  const leadSettings = JSON.parse(fs.readFileSync(lead.args[lead.args.indexOf('--settings') + 1], 'utf8'));
  assert.deepEqual(leadSettings.permissions.deny, ['write_file(*)']);
  assert.ok(lead.args.includes(path.join(real, '.orchestra', 'agy-lead')), 'lead and worker hooks never share a folder');
  assert.equal(lead.args.includes('--conversation'), false);

  assert.equal(engines.hookArg('C:\\a b', 'C:\\x\\y.js'), 'C:/x/y.js');
  if (process.platform === 'win32') {
    const spaced = path.join(tmp('hook arg'), 'with space');
    fs.mkdirSync(spaced);
    // a short (8.3) path where the volume has them; otherwise a clear refusal instead of a hook command that cannot run
    let arg = null;
    try { arg = engines.hookArg(os.tmpdir(), path.join(spaced, 'f.js')); } catch (e) { assert.match(e.message, /不含空格/); }
    if (arg !== null) assert.equal(/[\s"]/.test(arg), false, `a short or relative path without spaces: ${arg}`);
  }
  assert.throws(() => engines.validateRole({ engine: 'gemini' }, 'lead'), /claude, codex, agy/);
  assert.equal(engines.validateRole({ engine: 'agy', model: 'gemini-3.8-flash-low' }, 'worker').engine, 'agy');
  assert.throws(() => engines.validateRole({ engine: 'agy', speed: 'fast' }, 'worker'), /speed/);
});

// 2026-11-16, agy 1.5.9 that could not reach its service at start-up: it printed these boxed warnings, dropped --model and sat at
// its prompt; the run waited out "the terminal did not take the message". The screen below is the one captured that day.
test('agy dropping the chosen model is read from its boxed warnings, wrapped or not, and worded for the person', () => {
  const { agyStartProblem } = require('../src/pty-session');
  const { explain } = require('../src/shared/conclusion');
  const screen = [
    '[orchestra:20261116-082652-791000:lead:1]', '', '⚠Warning',
    '  └ model gemini-3.8-flash-low is not recognized as', '    a known model or custom model in settings.', '    Ignoring the flag.', '',
    '⚠Eligibility Check', '  └ Eligibility check failed: Post', '    "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist":', '    EOF', '',
    '─────────────', '>', '─────────────', '? for shortcuts',
  ].join('\n');
  assert.deepEqual(agyStartProblem(screen), { model: 'gemini-3.8-flash-low', offline: true });
  assert.deepEqual(agyStartProblem('│ model gemini-bogus is not recognized as a known model or custom model in settings. Ignoring the flag. │'), { model: 'gemini-bogus', offline: false });
  assert.equal(agyStartProblem('> \n? for shortcuts\nGemini 3.8 Flash (Low)'), null, 'an ordinary ready screen');
  assert.equal(agyStartProblem('Eligibility check failed: Post ... EOF'), null, 'only the dropped model ends the run; a passing check message alone does not');
  assert.match(explain('lead: Antigravity CLI ignored the chosen model gemini-3.8-flash-low ("not recognized") after it could not reach its service at start-up (Eligibility check failed); the app does not continue on a model you did not choose'),
    /^领导：Antigravity CLI 没有采用你选的模型 gemini-3\.8-flash-low：它启动时连不上自己的服务/);
  assert.match(explain('worker: Antigravity CLI ignored the chosen model x-1 ("not recognized"); the app does not continue on a model you did not choose'), /不认识这个模型/);
});

// 2026-11-16, agy 1.5.9 online, started with `--model gemini-bogus-9-low`: no warning on the screen; SessionStart (4.2 s after the
// message) already named gemini-3.8-flash-high, the first tool call came at 11.4 s and the first write at 48 s. Before this the
// App compared the model only after the turn, when the file was already written.
test('agy running another model than the chosen one: the hook refuses every tool, the session ends the turn at the first hook line', () => {
  const { modelMatches, modelRefusal } = require('../src/hooks/agy-hook');
  assert.equal(modelMatches('gemini-3.8-flash-low', 'gemini-3.8-flash-low'), true);
  assert.equal(modelMatches('gemini-3.8-flash', 'gemini-3.8-flash-high'), true, 'the tier may be given with --effort (same rule as the check after a turn)');
  assert.equal(modelMatches('gemini-bogus-9-low', 'gemini-3.8-flash-high'), false);
  assert.equal(modelRefusal({ model: 'gemini-3.8-flash-low' }, { modelName: 'gemini-3.8-flash-low' }), null);
  assert.equal(modelRefusal({ model: null }, { modelName: 'gemini-3.8-flash-high' }), null, 'no model chosen: nothing is pinned');
  assert.equal(modelRefusal({ model: 'gemini-bogus-9-low' }, {}), null, 'a model agy did not report is unknown, not a mismatch');
  assert.match(modelRefusal({ model: 'gemini-bogus-9-low' }, { modelName: 'gemini-3.8-flash-high' }), /gemini-3\.8-flash-high.*gemini-bogus-9-low/);

  // the real hook process: a read, a shell command and a write are all refused, and the refusal is in the audit file
  const cfg = guardCfg('worker', { model: 'gemini-bogus-9-low' });
  const cfgFile = path.join(cfg.workspace, '..', `${path.basename(cfg.workspace)}-guard.json`);
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const events = path.join(cfg.workspace, '..', `${path.basename(cfg.workspace)}-events.jsonl`);
  const run = (payload) => JSON.parse(spawnSync(process.execPath, [HOOK, 'PreToolUse', cfgFile, events], { input: JSON.stringify(payload), encoding: 'utf8' }).stdout);
  for (const toolCall of [{ name: 'read_file', args: { Path: path.join(cfg.workspace, 'a.txt') } }, { name: 'run_command', args: { CommandLine: 'dir' } }, { name: 'write_file', args: { Path: path.join(cfg.workspace, 'a.txt') } }]) {
    const out = run({ toolCall, modelName: 'gemini-3.8-flash-high' });
    assert.equal(out.decision, 'deny', toolCall.name);
    assert.match(out.reason, /not the model chosen/);
  }
  assert.deepEqual(run({ toolCall: { name: 'read_file', args: {} }, modelName: 'gemini-bogus-9-low' }), { decision: 'allow' }, 'the chosen model works as before');
  const audit = fs.readFileSync(cfg.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(audit.filter((a) => a.decision === 'deny' && /gemini-3\.8-flash-high/.test(a.detail)).length, 3);

  // the launch carries the chosen model to both places that check it
  const ws = tmp('swap-ws');
  const sessionDir = tmp('swap-session');
  const snapshot = createHookSnapshot(sessionDir);
  const paths = { events: path.join(sessionDir, 'events.jsonl'), audit: path.join(sessionDir, 'audit.jsonl'), guardConfig: path.join(sessionDir, 'guard.json'), hooks: snapshot.files, hookSnapshot: snapshot };
  const l = engines.buildLaunch({ engine: 'agy', role: 'worker', workspace: ws, model: 'gemini-bogus-9-low', network: false, paths, override: { file: process.execPath, prefix: [] } });
  assert.equal(JSON.parse(fs.readFileSync(paths.guardConfig, 'utf8')).model, 'gemini-bogus-9-low');
  assert.equal(l.sideChannel.model, 'gemini-bogus-9-low');

  // the session: the first hook line that names another model ends the turn and the terminal, once
  const { AgentSession } = require('../src/pty-session');
  const { explain } = require('../src/shared/conclusion');
  const ended = [];
  const fake = { launch: l, observed: {}, agyProblem: null, emit: () => {}, kill: () => ended.push('kill'), finish: (err, why) => ended.push([why, err]) };
  fake.failAgyModel = (p) => AgentSession.prototype.failAgyModel.call(fake, p);
  const check = () => AgentSession.prototype.checkAgyModel.call(fake);
  check();
  assert.equal(ended.length, 0, 'nothing reported yet');
  fake.observed = { guardHook: 'active', model: 'gemini-bogus-9-low' };
  check();
  assert.equal(ended.length, 0, 'the chosen model');
  fake.observed = { guardHook: 'active', model: 'gemini-3.8-flash-high' };
  check(); check();
  assert.deepEqual(ended.map((x) => (Array.isArray(x) ? x[0] : x)), ['transport', 'kill'], 'ended once');
  const err = ended[0][1];
  assert.equal(err.modelMismatch, true);
  assert.equal(err.code, 'agy_model_replaced');
  assert.notEqual(err.notSent, true, 'agy took the message: this is not a message that never arrived');
  assert.match(err.message, /^Antigravity CLI is running gemini-3\.8-flash-high, not the chosen model gemini-bogus-9-low/);
  assert.equal(fake.transportFailure, err, 'a later message is refused with the same reason');
  assert.match(explain('worker: ' + err.message), /^执行者：Antigravity CLI 实际运行的是 gemini-3\.8-flash-high，不是你选的 gemini-bogus-9-low/);
  // a launch without a chosen model pins nothing
  const free = { launch: { sideChannel: { kind: 'agy', model: null } }, observed: { model: 'gemini-3.8-flash-high' }, agyProblem: null, failAgyModel: () => { throw new Error('must not end'); } };
  AgentSession.prototype.checkAgyModel.call(free);
});
