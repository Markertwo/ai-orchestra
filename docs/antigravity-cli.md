# Antigravity CLI (`agy`) as a third engine: measured facts and adaptation plan

Measured 2026-11-07 on Windows 11 with `agy` 1.5.2 (`%LOCALAPPDATA%\agy\bin\agy.exe`), model `gemini-3.8-flash-low`.
Probes live outside the repository; every statement below comes from a real run unless marked *docs*.

## Interfaces

| Need | What agy offers | Measured |
|---|---|---|
| Visible terminal | `agy` TUI; `-i/--prompt-interactive` | yes, in ConPTY (see below) |
| Structured side channel | `-p --output-format stream-json`; `acp` (Agent Client Protocol stdio server); hooks + transcript | hooks + transcript used; ACP: not yet |
| Resume | `--conversation <id>`, `-c/--continue` | `--conversation` used; not yet run end to end |
| Model / effort | `--model <id>` (`agy models`), `--effort low..max` | `--model` yes |
| Per-session settings | `--settings <json or file>` (never saved) | file path works; inline JSON is mangled by PowerShell quoting |
| Hooks | `<workspace>/.agents/hooks.json` or `~/.gemini/config/hooks.json` (*docs*) | yes, workspace file |
| Permissions | `permissions.allow/ask/deny` with `command(prefix)`, `read_file(..)`, `write_file(..)`, `read_url(..)`, `execute_url(..)`, `mcp(server/tool)` (*docs*) | allow rule via `--settings` file: yes |
| Sandbox | `--sandbox` / `enableTerminalSandbox`; Windows behaviour undocumented | not yet |
| Modes | `--mode accept-edits|auto|plan` | `auto`: "not available for this account" |

### stream-json events
- `init`: `conversation_id`, `init.model`, `init.cwd`, `init.tools` (the full tool list).
- `step_update`: `step_index`, `state` (`ACTIVE|DONE|ERROR`), `step_type` (`user_input|agent_response|tool|subagent`),
  `tool_name`, `tool_info.parameters`, `tool_info.output|error`, per-response `usage` {`input_tokens`, `output_tokens`,
  `thinking_tokens`, `cache_read_tokens`, `total_tokens`}, `text_delta`.
- `result`: `status` (`SUCCESS`...), `response`, `num_turns`, `duration_seconds`, total `usage`.

### Native transcript
`~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`; the path is also handed to
every hook as `transcriptPath`. One line per step: `step_index`, `source` (`USER_EXPLICIT|MODEL`), `type` (`USER_INPUT|
PLANNER_RESPONSE|GENERIC`...), `status`, `error`, `created_at`, token counts, `tool_calls[{name,args}]`, `content`.

### Hooks (Windows specifics)
- Run through `cmd /c` with the working directory set to the folder holding `hooks.json`.
- **Double quotes in `command` reach the program literally** (`node "C:\x\hook.js"` -> module `C:\...\.agents\"C:\x\hook.js"`).
  Use quote-free paths (relative to the hooks folder, or paths without spaces).
- **A failing hook blocks the tool** (fail closed): useful for a guard, fatal for a broken one.
- `PreToolUse` gets `toolCall{name,args}`, `stepIdx`, `conversationId`, `transcriptPath`, `workspacePaths`, `modelName`;
  `{"decision":"deny","reason":...}` blocks the call and the reason is shown to the model.
- Sub-agent conversations fire their own `SessionStart` and their tool calls pass through the same hooks.

## Delegation
- Tools that start or steer other agents: `invoke_subagent`, `define_subagent`, `manage_subagents`, `browser_subagent`,
  `run_workflow`, `schedule` (also review `send_message`, `manage_task`, `manage_inbox`).
- **Sub-agents run inside the same `agy.exe` process.** No new process appears, so the process-tree monitor cannot see them;
  the PreToolUse hook is the only enforcement point. A deny hook stopped `invoke_subagent` and `define_subagent`
  (no sub-agent conversation started).
- Built-in skills include `native_swarm`, `swarm_monitor`, `swarm_narrator`, `run-workflow`, `automation`.

### TUI in a ConPTY (`@lydell/node-pty`, 110x32)
- New folder: "Do you trust the contents of this project?" with `> Yes, I trust this folder` / `No, exit`
  (`↑/↓ Navigate · enter Confirm`). Text typed while it shows is lost; Enter on the default trusts the folder and
  **writes it into `~/.gemini/antigravity-cli/settings.json` `trustedWorkspaces`** (print mode does not ask).
- Ready: input box `>` between two rules, footer `? for shortcuts`, model on the right (`Gemini 3.8 Flash · low`).
- Typing shows in the box; `\r` submits. Busy: `⡿  Generating...` above the box, footer `esc to cancel`.
- Reply appears above the box, footer returns to `? for shortcuts`. Ctrl+D twice exits with code 0.
- The banner shows the signed-in account and plan.

## How the app drives agy (implemented 2026-11-07)

| Piece | Where | Why (measured) |
|---|---|---|
| Hooks in `<workspace>/.orchestra/agy-<role>/.agents/hooks.json`, passed with `--add-dir` | `engines.js` | agy lists added folders next to the workspace **sorted by path** and the model treats the first as its working folder: a hooks folder in the run directory sorted first and the model wrote task files there. A sub-folder of the workspace always sorts after it. `.orchestra` is already the app's and out of git. |
| Hook commands: plain `node`, quote-free paths (absolute, relative, or 8.3 short) | `engines.js` `hookArg` | quotes reach the program literally; the node folder is put first on the terminal's PATH |
| Session-only `--settings` file: `trustedWorkspaces: [workspace]`, `toolPermission` | `engines.js` | no trust question and nothing written to the person's settings; `always-proceed` runs tools without agy's prompts (the hook decides). A hook `allow` does **not** skip a prompt. Lead: also `permissions.deny: ["write_file(*)"]`. |
| One hook script for every event | `hooks/agy-hook.js` (in the hook snapshot) | PreToolUse must answer `{"decision":"allow"}` explicitly: an empty answer counts as a failed hook and refuses the tool |
| Message receipt | `SessionStart` / `PreInvocation` carry `lastUserInput` (the marker) | agy has no prompt-submit hook; its first hook comes with the first message |
| Turn end | `Stop` with `NO_TOOL_CALL` and `fullyIdle: true` | see "Long commands" below |
| Ready | screen: `? for shortcuts` and the `>` input box, stable 800 ms | no start-up hook |
| Usage, reply, tool steps | `transcript_full.jsonl` (`AgyTranscriptStats`) | per PLANNER_RESPONSE: `input_tokens` (cached part included), `cache_read_tokens`, `output_tokens`, `thinking_tokens` |
| Boundary check | `observed.guardHook = 'active'` from any hook line | agy reports no sandbox/approval; the app's own hook reporting from inside the conversation is the evidence |
| Resume | `--conversation <id>`; the id comes from `SessionStart` | the launch's own id is not agy's |
| Model pin | guard config `model` + `modelName` of every hook event (`agy-hook.js modelRefusal`, `pty-session.js checkAgyModel`) | agy replaces an unknown `--model` without a warning; the hooks name the real model before the first tool call (see 2026-11-16 below) |

### Long commands and interruption
- agy moves a command to the background after ~10 s whatever `WaitMsBeforeAsync` the model or a hook `overwrite` asks for
  (the overwrite was acknowledged to the model and not applied). It may end the model's turn ("waiting for the background
  process") and later wakes the model itself with a system message when the task ends; that `Stop` has `fullyIdle: false`.
- Forcing the loop on from the Stop hook (`{"decision":"continue"}`) made the model poll: 35 shell calls and ~470k tokens to
  wait for one 200 s command. The app does not; it just does not count a non-idle Stop as the turn's end (~49k tokens).
- **Esc stops the model, not its background commands, and writes no Stop.** A 120 s command kept running after Esc. When the app
  interrupts an agy turn (time limit, stop), it also ends the processes that turn started (identity-checked, never agy itself,
  its console host, or anything older than the turn) — like a foreground command of the other engines.
- `manage_task` (`status`, `list`, `kill` ...) looks after agy's own background tasks and is allowed; `schedule` (a timer that
  wakes the model later) is refused.

### Terminal queries at start-up
agy asks the terminal `ESC[?2026$p`, `ESC[?2027$p` (DECRQM), `ESC[?u` (kitty keyboard flags), `ESC]11;?`, `ESC]7501;?` and turns
on focus reports (`ESC[?1004h`). In the window, xterm.js answers; those answers (`ESC[?2026;2$y`, `ESC[?0u`) were taken for the
person typing and requested a takeover of the worker terminal, so the run never sent it its task (real-ui, fixed in
`terminal-access.js isTerminalReply`). Script tests drive a headless terminal that answers nothing, so only the real window shows this.

### Lead read proof
The App accepts a Lead's met/done only with a native read of the files' whole current bytes (`lead-read-verification.js`). In
agy's transcript a tool's result is a `GENERIC` step of its own after the model's step, in the order of its `tool_calls`;
`AgyTranscriptStats` publishes each result under its call's id (a `RUNNING` background result never counts). `read_file` output is
a header (`Created At` / `Completed At` / `Showing lines a-b of n`) and numbered lines `N: <line>`; the segmented-read rule reads
those numbers. Before this, every agy-lead decision in the real window ended "Lead complete-content read verification failed".

### Background updater
At every start agy runs `agy --bg-updater --app --gemini` as its own child. It is a known helper for the process monitor
(`process-tree.js AGY_HELPER`); without that, an updater started after the first message would have stopped the run as a delegation.

### Verified with the real CLI (`node scripts/real-terminals.js ...`)
- `agy`: lead cannot write (2 attempts refused); worker writes inside only; outside write, `git commit` and `invoke_subagent` refused.
- `loop claude agy`, `loop agy claude`, `loop agy agy`: done in 40–46 s, verification passed, reply bound to agy's conversation.
- `wrapup agy`: silent turn stopped at its 45 s idle limit, the 200 s command ended with it, and the late report was truthful.
- `agyesc`: a person's Esc ends the app's turn at once ("interrupted by user"); the turn's background command is ended.
- Real window (`real-ui.js`): agy worker with a Claude lead, 2 new + 1 continue, all done; agy lead with a Codex worker, 1 new +
  1 continue, all done with the evidence gate passed; no terminal ended on its own, the App quit in under 1 s.

### Re-verified 2026-11-16 with agy 1.5.9 on Electron 44.11.3
agy had updated itself from 1.5.2 to 1.5.9 (its background updater); `agy models` still lists `gemini-3.8-flash-low` and now also
the Gemini 4 families. Real window (`real-ui.js`, plan `new,continue`): agy worker with a Claude lead, and agy lead with a Codex
worker: 4/4 done, no terminal ended on its own, the App quit in under 1 s.
- A first attempt the same day failed 4/4. With the Claude lead the cause was the App's own answer to Claude Code's folder-trust
  question while the window resized the terminal (fixed in `pty-session.js settledDialog`; not an agy matter). With the agy lead,
  agy showed `Eligibility check failed: Post ...loadCodeAssist: EOF` and then `model gemini-3.8-flash-low is not recognized as a
  known model ... Ignoring the flag`: when agy cannot reach its service at start-up it drops `--model` with a warning and stays at
  its prompt. The App now reads that warning from the screen (`pty-session.js agyStartProblem`) and ends the turn as a model
  mismatch naming the reason, instead of waiting out "the terminal did not take the message". The same runs' Codex worker ended
  before it was ready (exit code -1, empty screen): that is the Codex backend failing to start, a path that left no evidence at
  all; it now writes `exit.json`, a `terminal_exited` event with `cause: codex_backend` and the backend's error, and an app.log line.
- **Online, an unknown `--model` is replaced silently.** Started with `gemini-bogus-9-low`, agy 1.5.9 printed no warning and
  answered with Gemini 3.8 Flash (High). The screen check above does not see this. Every hook event carries the model that
  really runs (`modelName`), from the first one on: `SessionStart` came 4.2 s after the message, the first tool call at 11.4 s,
  the first write at 48 s. Until the same day's fix the App compared the model only after the turn, so the real-window run ended
  `model_mismatch` with the worker's file already written. Now two layers stop it (both measured with real agy 1.5.9):
  - the session ends the turn and the terminal at the first hook line naming another model (`pty-session.js checkAgyModel`):
    worker stopped 5.1 s after the message, lead 4.5 s, no tool call, no file;
  - the PreToolUse hook refuses every tool while `modelName` is not the chosen model (`agy-hook.js modelRefusal`; the chosen
    model is in the guard config). With the session's check switched off, the first `read_file` was refused, the model stopped
    and reported the refusal, no file was written.
  A real model (`gemini-3.8-flash-low`) ran as before. Both use the rule of the check after a turn (`modelMatches`: an id that
  contains the other matches, because the tier may be in the id or given with `--effort`). A model agy does not report stays
  unknown, never a mismatch. Pick models from `agy models`; the picker lists those.
- **The session's model error must reach the run's status.** `failAgyModel` raises a transport error flagged `modelMismatch`.
  Until the same fix the worker path ended such a run as `transport_error` ("terminal connection failure") and the lead path
  dropped the flag when it prefixed the role; both now end `model_mismatch` (`conductor-recovery.test.js`).

### Known limits
- No OS sandbox: the worker's writes are held by the hook (same as Claude Code). A shell write into `.orchestra/agy-*` named by a
  relative path is not recognised by the shell scanner (the hook scripts and guard config live outside the workspace).
- `/btw` side questions are not offered for an agy lead. ACP and `--remote-control` are not used.
- A model that ends its turn with a long-running background server keeps the turn open until the idle limit.

## Open questions before agy can hold a role
1. ~~Driving the TUI in a pty~~ — answered above; agy's numbered permission menu is recognised by the dialog parser.
2. Whether ACP or `--remote-control` gives a structured channel next to the visible terminal (like Codex app-server).
3. What `--sandbox` restricts on Windows; without it the Worker relies on hooks + permissions only (like Claude).
4. ~~Read-only Lead~~ — answered: hook-side names (`write_file`, `edit_file`) and transcript names are both refused; probe passed.
5. ~~Placing hooks without editing the user's project~~ — answered: `--settings` rejects `hooks` ("unknown setting"); hooks
   come from an app-owned folder passed with `--add-dir`, placed inside `.orchestra` (see the table above).
6. ~~Pricing per model~~ — answered: Gemini models are priced from Google's Gemini API page (aistudio.google.com/docs/pricing,
   checked 2026-11-07, including the increases announced there), Claude models from the Claude table; GPT-OSS stays unpriced.
