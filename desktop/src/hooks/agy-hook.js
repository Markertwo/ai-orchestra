'use strict';
// The Antigravity CLI (`agy`) hook: one script for every lifecycle event of a terminal the app opened.
//   node agy-hook.js <Event> <guard.json> <events.jsonl>
// PreToolUse: the role boundary (same rules as guard.js), answered as {"decision":"allow"|"deny","reason"}.
// Every event: one line appended to the session's events file, read by AgyWatcher (watchers.js).
// agy runs hooks through `cmd /c` from the folder holding hooks.json and passes double quotes on literally (measured, agy 1.5.2),
// so the app calls it with relative, quote-free paths. A hook that fails makes agy refuse the tool: errors here are denials.
const fs = require('node:fs');
const path = require('node:path');
const { decide } = require('./guard');

// Tools that start, define or steer other agents. agy runs sub-agents INSIDE its own process (measured: no new process), so the
// process-tree monitor cannot see them; this hook is the only place they can be refused.
const DELEGATION = /^(?:invoke_subagent|define_subagent|manage_subagents|browser_subagent|run_workflow|schedule|send_message|manage_inbox)$|subagent|swarm|workflow/i;
// manage_task looks after agy's own background commands (measured: {"Action":"status","TaskId":"<conversation>/task-6"});
// only looking at or stopping them is allowed, anything else (an action a newer agy may add) is refused.
const TASK_ACTIONS = /^(?:status|list|get|output|logs?|wait|kill|cancel|stop|terminate)$/i;
// Long commands: agy moves a command to the background after ~10 s whatever WaitMsBeforeAsync says (a hook `overwrite` to 600 s
// was acknowledged and not applied, measured), may end the model's turn ("waiting for the background process"), and wakes the
// model itself with a system message when the task finishes. Its Stop hook then reports fullyIdle=false. Nothing is forced
// here: forcing the loop on ("continue") made the model poll in a loop (35 shell calls, ~400k tokens for one 200 s command,
// measured). AgyWatcher simply does not count such a Stop as the end of the turn; the app's idle and turn limits still apply.
// Browser control runs on the host, outside the role boundary (like the browser MCPs of the other engines).
const HOST = /browser/i;
// Another model behind a tool, and agy's own memory outside the workspace.
const OTHER = /^(?:generate_image|delete_knowledge|create_knowledge|update_knowledge)$/i;
// Tool names reach hooks as agy's step types (`view_file` arrives as `read_file`, `write_to_file` as `write_file`, the replace
// tools as `edit_file`, measured); both spellings are listed.
const READS = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|list_directory|grep_search|find_by_name|codebase_search|search_files?|read_resource|list_resources|list_permissions|command_status|read_terminal|wait|wait_\d+_seconds|finish|ask_question|ask_permission|ask_custom_permission|list_plugin_accounts|search_marketplace)$/i;
const WEB = /^(?:read_url_content|read_url|search_web|web_search)$/i;
const SHELL = /^(?:run_command)$/i;
const SHELL_FOLLOW = /^(?:send_command_input|notebook_execution)$/i;
const WRITES = /^(?:write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|sed_file|notebook_edit|create_file|delete_file|move_file|rename_file)$/i;

const pathOf = (a) => [a.Path, a.TargetFile, a.AbsolutePath, a.FilePath, a.File, a.path, a.file_path, a.target_file].find((v) => typeof v === 'string' && v);

// -> ['allow'|'deny', reason]
function decideAgy(cfg, call) {
  const tool = String(call && call.name || '');
  const args = call && call.args && typeof call.args === 'object' ? call.args : {};
  if (!tool) return ['deny', 'The tool call has no name.'];
  if (DELEGATION.test(tool)) return ['deny', 'Model delegation is disabled: sub-agents, workflows and scheduled agents are not allowed. Ask the Lead through the report; the Lead dispatches only through the App.'];
  if (HOST.test(tool)) return ['deny', 'Browser control runs outside the role boundary and is disabled for this terminal.'];
  if (OTHER.test(tool)) return ['deny', 'This tool calls another model or writes outside the workspace; it is disabled for this terminal.'];
  if (WRITES.test(tool)) {
    const target = pathOf(args);
    if (cfg.role === 'lead') return ['deny', 'The lead is read-only. Describe the change as a task for the worker instead.'];
    if (!target) return ['deny', 'no target path given'];
    // a move or rename writes at both ends
    for (const extra of [args.Destination, args.NewPath, args.DestinationPath].filter((v) => typeof v === 'string' && v)) {
      const [d, why] = decide(cfg, 'Write', { file_path: extra }, cfg.workspace);
      if (d === 'deny') return [d, why];
    }
    return decide(cfg, 'Write', { file_path: target }, cfg.workspace);
  }
  if (SHELL.test(tool)) {
    const command = String(args.CommandLine ?? args.command ?? args.Command ?? '');
    const cwd = typeof args.Cwd === 'string' && args.Cwd ? args.Cwd : cfg.workspace;
    if (!command.trim()) return ['deny', 'no command given'];
    return decide(cfg, 'Bash', { command }, cwd);
  }
  if (SHELL_FOLLOW.test(tool)) return cfg.role === 'lead' ? ['deny', 'The lead may only run read-only shell analysis.'] : ['allow', tool];
  if (/^manage_task$/i.test(tool)) return TASK_ACTIONS.test(String(args.Action ?? args.action ?? '')) ? ['allow', tool] : ['deny', 'Only looking at or stopping your own background commands is allowed with manage_task.'];
  if (WEB.test(tool)) return cfg.role === 'worker' && !cfg.network ? ['deny', 'Blocked: network access is off for this run.'] : ['allow', tool];
  if (READS.test(tool)) return ['allow', tool];
  if (/mcp/i.test(tool)) {
    const server = String(args.ServerName ?? args.server ?? args.Server ?? '');
    const name = String(args.ToolName ?? args.tool ?? args.Tool ?? args.Name ?? '');
    if (!server || !name) return ['deny', 'This MCP call does not name its server and tool, so it cannot be checked.'];
    return decide(cfg, `mcp__${server}__${name}`, args.Arguments && typeof args.Arguments === 'object' ? args.Arguments : args, cfg.workspace);
  }
  // A tool this version of the app has not reviewed: refused rather than guessed (a newer agy may add tools that delegate).
  return ['deny', `The tool ${tool} has not been reviewed by AI Orchestra for this role, so it is refused. Use the file, search and shell tools instead.`];
}

// The model is pinned (PRD AT08). Online, agy replaces a `--model` it does not know without a word (measured 2026-11-16, agy
// 1.5.9: `gemini-bogus-9-low` ran as gemini-3.8-flash-high; SessionStart named it 4 s after the message, the first tool call
// came at 11 s, the first write at 48 s). Every hook event carries `modelName`, so a model nobody chose gets no tool at all.
// The same rule as the App's check after a turn (conductor.js uses this function): an id that contains the other matches,
// because the tier may be part of the id or given with --effort.
const modelMatches = (want, got) => got === want || String(got).includes(want) || String(want).includes(got);
// -> the refusal's reason, or null (nothing chosen, nothing reported, or the chosen model)
function modelRefusal(cfg, ev) {
  const want = cfg && typeof cfg.model === 'string' ? cfg.model : '';
  const got = ev && typeof ev.modelName === 'string' ? ev.modelName : '';
  if (!want || !got || modelMatches(want, got)) return null;
  return `This terminal is running ${got}, not the model chosen for it (${want}). AI Orchestra does not continue on a model nobody chose: every tool is refused. Stop and say so.`;
}

function append(file, entry) {
  try { fs.appendFileSync(file, JSON.stringify(entry) + '\n'); } catch { /* best effort: the watcher also reads the transcript */ }
}

function eventLine(event, ev) {
  const line = { hook_event_name: event, at: Date.now(), conversation_id: ev.conversationId || null, transcript_path: ev.transcriptPath || null, model: ev.modelName || null };
  if (event === 'SessionStart') line.workspace_paths = Array.isArray(ev.workspacePaths) ? ev.workspacePaths.map(String).slice(0, 8) : [];
  if (event === 'PreInvocation' || event === 'SessionStart') line.last_user_input = String(ev.lastUserInput || '').slice(0, 4000);
  if (event === 'PreInvocation' || event === 'PostInvocation') line.invocation_num = ev.invocationNum ?? null;
  if (event === 'PreToolUse' || event === 'PostToolUse') { line.tool_name = ev.toolCall && ev.toolCall.name || null; line.step = ev.stepIdx ?? null; }
  if (event === 'PostToolUse' && ev.error) line.error = String(ev.error).slice(0, 500);
  if (event === 'Stop') { line.termination_reason = ev.terminationReason || null; line.error = ev.error ? String(ev.error).slice(0, 1000) : null; line.fully_idle = ev.fullyIdle ?? null; line.execution_num = ev.executionNum ?? null; }
  return line;
}

function main() {
  const [event, cfgFile, eventsFile] = process.argv.slice(2);
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { input += c; });
  process.stdin.on('end', () => {
    let ev = {};
    try { ev = JSON.parse(input || '{}'); } catch { ev = {}; }
    if (eventsFile) append(path.resolve(eventsFile), eventLine(event, ev));
    if (event !== 'PreToolUse') { process.stdout.write('{}'); process.exit(0); }
    let verdict;
    let cfg = null;
    try {
      cfg = JSON.parse(fs.readFileSync(path.resolve(cfgFile), 'utf8'));
      const swapped = modelRefusal(cfg, ev);
      const [decision, why] = swapped ? ['deny', swapped] : decideAgy(cfg, ev.toolCall);
      verdict = { decision, why };
      const args = ev.toolCall && ev.toolCall.args || {};
      if (decision === 'deny' || WRITES.test(String(ev.toolCall?.name)) || SHELL.test(String(ev.toolCall?.name))) {
        append(cfg.audit, { at: Date.now(), role: cfg.role, tool: String(ev.toolCall?.name || '?'), decision, detail: why, subject: String(args.CommandLine || pathOf(args) || '').slice(0, 300) });
      }
    } catch (e) {
      if (cfg && cfg.audit) append(cfg.audit, { at: Date.now(), role: cfg.role, tool: '?', decision: 'deny', detail: 'guard error: ' + e.message });
      verdict = { decision: 'deny', why: 'The boundary guard failed, so the action was refused (' + e.message + ').' };
    }
    // agy needs an explicit decision: an empty answer counts as a failed hook and refuses the tool (measured, agy 1.5.2). An
    // `allow` does not skip agy's own permission prompts or deny rules (measured: a prompt still came up under request-review).
    process.stdout.write(JSON.stringify(verdict.decision === 'deny' ? { decision: 'deny', reason: verdict.why } : { decision: 'allow' }));
    process.exit(0);
  });
}

if (require.main === module) main();
module.exports = { decideAgy, eventLine, modelMatches, modelRefusal, DELEGATION, WRITES };
