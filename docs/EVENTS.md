# Event stream (v1)

`orchestra/orchestrate.py --events` writes **one JSON object per line** to stdout and nothing
else. The same events are always appended to `<run_dir>/log.jsonl`, so a GUI can replay a past run
by reading that file. Without `--events` the same events are rendered as readable text.

Every event has:

| field | meaning |
|---|---|
| `v` | schema version, currently `1` |
| `seq` | 1, 2, 3, ... strictly increasing within a run |
| `ts` | ISO-8601 timestamp with UTC offset, millisecond precision |
| `type` | one of the types below |

Unknown fields may be added in later versions; a reader should ignore what it does not know.
Errors that happen before the run starts (e.g. missing goal file) go to stderr with exit code 1.

Desktop-only engineering extensions retain event schema v1. Checkpoints use state schema v2; migration and recovery rules are
in [ENGINEERING.md](ENGINEERING.md). A desktop acceptance suite emits `verify_check_started` (`phase`, `round`, `id`, `name`)
and `verify_check_result` (the same identity plus `status`, `code`, `timeoutMs`, `timedOut`, `durationMs`, `output`). Commands are
not copied into these records. The existing `verify_result` also includes `checks` and `duration_ms`; its aggregate status is
`pass` only when every configured check passed. An old single `verify` command keeps its existing event sequence.

Desktop persistence failures end with `storage_error`, distinct from task and transport failures. Notices include
`state_save_failed`, `state_save_recovered`, `log_save_failed`, `log_save_recovered`, `state_recovered` (backup checkpoint used)
and `verify_output_failed` (attachment write failed). Earlier missing journal events are not invented after recovery.

## Lifecycle of a run

```
run_started
verify_result (phase=initial)
  repeat per round:
    round_started
    leader_started
    leader_decision
      decision=delegate:
        [awaiting_confirmation]          only with --confirm
        executor_started
        executor_activity *              streamed while Codex works
        executor_finished
        commit
        verify_result (phase=after_executor)
      decision=done:
        verify_result (phase=on_done)    then either run_finished or a notice and another round
      decision=blocked:  -> run_finished
    [notice]                             when the orchestrator overrules or re-asks the leader
run_finished
```

## Events

**`run_started`** `workspace`, `run_dir`, `stop_file`, `goal` (text),
`verify` `{configured, hidden, command|null}` (command is `null` when hidden),
`limits` `{max_rounds, max_cost, max_failures, executor_timeout, leader_timeout}`,
`executor` `{sandbox, effort, network, model|null}`, `leader` `{model|null}`, `confirm`.

**`verify_result`** `phase` (`initial` | `after_executor` | `on_done`), `status` (`pass` | `fail` | `na`),
`output` (tail of the command's output), and `round` for `after_executor`.

**`round_started`** `round`, `max_rounds`, `cost` (leader spend so far, USD at list price).

**`leader_started`** `round`. The leader call is blocking and can take tens of seconds.

**`leader_decision`** `round`, `decision` (`delegate` | `done` | `blocked`), `summary`, `task`,
`title`, `approved` (leader's verdict on the latest diff), `call_cost` (this call), `cost` (total).

**`notice`** `level` (`info` | `warn`), `code`, `message` (English, for logs). Codes:
`done_verify_failed` (leader said done but verification fails), `done_unapproved` (done without approving
the diff), `empty_task`, `stdin_closed` (stdin closed during confirmation). A front-end should localise
by `code` and fall back to `message` for codes it does not know.

**`awaiting_confirmation`** `round`, `task`. The run is blocked until a line arrives on stdin (see below).

**`executor_started`** `round`, `task`.

**`executor_activity`** `round`, `kind`:
- `message`: `text`, an agent message;
- `command`: `status` (`in_progress` | `completed` | `failed`), `command`, `exit_code`, `output` (tail, only when finished);
- `file_change`: `status`, `changes` `[{path (relative to the workspace), kind}]`.

**`executor_finished`** `round`, `ok`, `problems` (list of strings; empty when ok), `seconds`,
`tokens` (fresh input + output; cached input is not counted), `report`.
`ok` requires exit code 0, a `turn.completed` event and the last-message file.

**`commit`** `round`, `changed`, `sha` (empty if nothing changed), `stat`, `diff` (truncated to 6000 chars).

**`run_finished`** `status`, `outcome` (human text), `rounds`, `leader_cost`, `executor_tokens`, `run_dir`.

| `status` | meaning |
|---|---|
| `done` | verification passed and the leader approved the diff |
| `max_rounds` | round limit reached |
| `blocked` | the leader needs a human |
| `executor_failures` | N consecutive executor failures (`limits.max_failures`) |
| `cost_limit` | leader spend reached `limits.max_cost` |
| `error` | leader crashed, timed out, or returned unusable output |
| `stopped` | stop file, rejected confirmation, or stdin closed during confirmation |

## Controlling a run

- **Graceful stop**: create the file named in `run_started.stop_file`. It is checked at the start of
  every round and just before an executor is dispatched. A step already in progress finishes first.
  The run then ends with `status: "stopped"`.
- **Hard stop**: terminate the process. No `run_finished` is emitted; the log ends where it was.
- **Confirmation** (`--confirm`): after `awaiting_confirmation`, write one line to stdin:
  `{"cmd": "approve"}` or `y` / empty line to approve; `{"cmd": "reject"}`, `n`, `no`, `reject`, `stop`
  to reject. A closed stdin counts as reject. If the stop file exists when approval arrives, stop wins.

## Example

```json
{"v":1,"seq":7,"ts":"2026-10-16T01:02:03.456+08:00","type":"leader_decision","round":1,"decision":"delegate","summary":"No code yet.","task":"Create greet.py ...","title":"Create greeter","approved":false,"call_cost":0.0626,"cost":0.0626}
{"v":1,"seq":9,"ts":"2026-10-16T01:02:20.001+08:00","type":"executor_activity","round":1,"kind":"file_change","status":"completed","changes":[{"path":"greet.py","kind":"add"}]}
```

## Additions in the desktop app's terminal mode

The desktop app writes the same kind of `log.jsonl` (same envelope, same lifecycle) for runs driven through two real
terminals. Differences: there is no `executor_activity` (the terminal itself shows that), no costs
(`leader_cost`/`executor_tokens` are 0), `run_started` has `mode: "terminal"` plus `lead` / `worker`
`{engine, model, effort, speed, expect}` instead of `leader` / `executor`, and these events exist:

- **`message_sent`** `role` (`lead` | `worker`), `n`, `marker`, `text`: the exact message the app sent a role
  (the terminal only received a one-line pointer to a file holding it).
- **`agent_progress`** `role`, `text` (public activity only), optional `plan` (the worker's native steps). Private reasoning,
  tool arguments and command contents are not included. Codex events are matched to the current app-submitted turn.
- **`terminal_attention`** `role`, `on`: pauses/resumes the remaining-time estimate while a live terminal awaits the person.
- **`verify_started`** `phase`, `round`: the app has begun verification (including the initial check).
- `leader_decision` optionally includes `plan`: `[{step, status, estimated_minutes}]`, where `status` is `pending`,
  `in_progress` or `completed`, and the estimate is the ACTIVE time still needed for an unfinished step (`null` if unknown).
  Plans are bounded to 40 steps / 240 characters per description. Missing plans remain compatible with older logs.
  The main-process run snapshot and `state.json` include `progress`, derived from recorded events. The renderer uses the
  same reducer for history replay. Estimates freeze during overlapping waits, reset on resume until the lead revises them,
  and never infer completion from elapsed time or the maximum round count.
- **`boundary_check`** `role`, `level` (`ok` | `warn` | `unverified` | `violation`), `checks`, `observed`, `expected`, `problems`: what the agent reports
  it is really running (sandbox / permission mode / model / effort) compared with what was requested.
- **`boundary_violation`** `role`, `kind` (`lead_modified_workspace` | `worker_rewrote_history` | `settings_mismatch`),
  `detail`, `paths`: the run ends right after with `run_finished.status = "boundary_violation"`.
- **`guard_blocked`** `role`, `tool`, `detail`: an action the Claude guard hook refused.
- `notice` gains the codes `invalid_decision` (the lead's answer had no usable decision block; it is asked again, up to 2 times),
  `worker_committed`, `dirty_start`.
- `run_finished` gains `lead_seconds`, `worker_seconds`, `blocked_attempts`; `status` gains `boundary_violation`, `budget`, `stagnation`.
- `run_finished.status = "transport_error"` means the terminal connection or message delivery failed. Partial changes are
  checkpointed, but this does not increment task-failure counters or send another task to the lead. An uncertain submission
  is never automatically resent. Terminal-state IPC includes `transport` (`app-server` or `terminal`) and
  `activity.phase` (`starting`, `running`, `compacting`, `idle`, `disconnected`); compaction labels also appear in `agent_progress`.
- `run_finished.status = "sandbox_error"` means a current root Codex runtime call failed with Windows' split-writable-roots
  sandbox startup error. The app interrupts that turn and ends the run immediately, without retries or an `awaiting_answer`.
  Agent prose, file reads and other turns quoting the error do not trigger it. The detailed native error stays in `outcome`.
- **`usage`** `role`, `turn_tokens`, `total_tokens` (this role, this run), `run_tokens` (both roles), `quota` (Codex: `{primary, secondary}`
  = % of the 5-hour / weekly allowance used, else `null`). Tokens are *fresh* work: re-read (cached) context is not counted.
  It also carries `run_cost`, `costs` `{lead, worker}` (USD at API prices) and `details` `{lead, worker, partial}`: each role's
  tokens in this run split the way they are billed, `{input, cacheRead, cacheWrite, output, reasoning, usd: {input, cacheRead,
  cacheWrite, output}}` (`input` = prompt tokens that missed the cache; `reasoning` is part of `output`, Codex only; `partial`:
  the run began under a version that did not record the split). `usage_live` (not logged) carries the same while a turn runs.
  `run_started` / `run_resumed` / `run_finished` carry `prior_usage` (the earlier runs of the conversation, same shape per role,
  plus `missing`: how many of them have no split), and `run_finished` carries `usage_detail` (= `details` at the end).
- `notice` gains `budget_soft`, `no_progress`, `stagnation`, `same_engine`, `boundary_degraded` (a role's boundary is weaker than intended,
  e.g. a Claude Code without restricted mode; carries `role`), `commit_hooks_skipped` (the repository's git hooks or signing made the
  normal commit fail, so the app committed without them).
- `run_started` gains `thread_id` (the conversation the run belongs to: the first run of a conversation names it with its own id) and `continued` (true when the lead was told what earlier runs of the conversation did).
- `run_started` gains `base_head` (git HEAD before any agent touched the workspace) and `limits.max_tokens` / `limits.max_stagnation`;
  `run_finished` gains `base_head`, `final_head`, `changed_files`, `changed_count` and `tokens {lead, worker}`. The whole-run diff
  and the undo are computed from `base_head` and `final_head`.
- `verify_result` gains `tree_clean` (the tracked files were exactly the last commit when the command started) and `touched`
  (files the command itself changed); `notice` gains `verify_touched` (with `files`) and `done_unmet` carries `items`.
- **`delivery_report`** `report` (the content of `report.json`), `file`. Its `verdict.code` is `accepted` | `accepted_unclean` |
  `reviewed` | `not_done`; `changes.uncommitted` lists `{code, path}` left in the working tree (`null`: git could not be read).
  `run_finished` gains `verdict`, `report`, `uncommitted_count`.
- **`run_resumed`** `round`, `phase`, `head`, `partial_commit`, `resumed`; **`resume_refused`** `message` (the run stays interrupted).
- Every commit the app makes for a run carries the trailer `Orchestra-Run: <run id>`; `state.json` keeps `commits` (full shas)
  and `pendingCommit` (set just before a commit, cleared after), which is what a resume checks.
- `run_resumed` gains `workspace`, `thread_id`, `goal`, `max_rounds`: a window that showed another project before follows the
  resumed run (its folder, its conversation).
- **`run_held`** `kind` (`quota` | `account`), `role`, `engine`, `model`, `message` (the provider's words), `resets_at` (ISO, or
  `null` when the provider gave no time), `round`, `phase`, `partial_commit` (the worker's half-done files, committed as
  `round N: quota: partial work`, or `null`). An account out of quota/credits or signed out no longer ends the run: no
  `run_finished` follows, `state.json` stays `running` with `hold`, and the run is listed as interrupted (`interruptedRuns()[].hold`)
  until it is continued or discarded (run-hold.js). Not held, ended as before: a queued job, open extra Worker seats, a workspace
  the resume check refuses. `run_resumed` then gains `held` `{kind, role, engine, partial_commit}` and, when the person switched the
  stopped role's engine/model on resume (`resumeRun(id, { roles })`), `role_changes` `{ role: {engine, model, from} }`; `state.json`
  keeps them in `roleChanges` and `config.roles` names the new role.
- `notice` `dialog_waiting` (a dialog in the terminal holds the run for the person) carries `source` (`send`: it stands in front of
  the next message; `attention`: it came up during the turn), `seen_by` (`screen` | `agent`, the agent said it waits for someone),
  `dialog` `{question, options[]}` as parsed (or `null`), `screen_tail` (the last 12 screen lines) and `evidence` (the whole screen,
  archived); `dialog_cleared` carries `waited_ms`. Logs before 2026-11-22 have none of these (run 20261122-043408 stood 54 min on
  a dialog nobody could name afterwards); run-forensics reports any wait over a minute.
- `notice` gains `quota_wait_held` (the person chose not to wait for a usage limit: the run is held instead) and `hold_failed`
  (holding failed; the run ended as before). The Antigravity CLI's `Resets in 4h21m44s` is now read as a reset time (quota.js).
- `notice` gains `state_save_failed` (level `warn`, with `detail`: the run's `state.json` could not be written, so it could not be
  continued from this point after a crash; said once, not on every step) and `state_save_recovered` (level `info`).
- How a finished run is worded (status, banner, conversation list, desktop notification) comes from one function,
  `desktop/src/shared/conclusion.js`, applied to `run_finished` (`status`, `verdict`, `outcome`).
- Run ids keep their shape but are reserved by creating the run folder, so two windows starting a run in the same millisecond get
  different ids (the last three digits count up).

### Turn limits, wrap-up reports, modes (2026-10-20)

- A turn's configured timeout is an **idle** limit: every sign of work (a tool call, usage, a phase change) starts it again.
  A turn also has a **hard** limit of 4x that, however busy it is. Both pause while a terminal waits for the person. The
  failure text says which: `no activity for <n>s (the terminal may be waiting for you)` or `still working after <n>s, the limit
  for one turn` (older logs: `no reply within <n>s ...`). A Codex app-server turn at its limit is interrupted with `turn/interrupt`;
  only when the backend confirms (the turn completes as `interrupted`) is it an ordinary timeout with the session kept. Without a
  confirmation the backend is stopped and the run ends as `transport_error`, as before.
- A worker turn that hits a limit while its terminal is still there is asked for a short report (`notice` code
  `worker_wrap_up`, with `round` and `limit`: `idle` | `hard`). `executor_finished` gains `late` (the report was written after the
  stop) and `steps` (how many tool calls the app recorded in the turn). The lead's round result lists those steps (commands run,
  files edited) as an untrusted block next to the worker's report; they are not added to `agent_progress`.
  The request for the report carries the same steps and the workspace's `git status`, and the wrap-up turn's own steps are
  left out of the lead's list.
- `run_finished` gains `undelivered_notes`: what the person wrote to the lead that it never received because the run ended
  first, also said as `notice` code `notes_undelivered` (with `notes`). The window puts them back into the input box.
- A note written while the worker works (or queued when its turn starts) is read by the lead at once, in a turn of its own
  (a "consult"; `user_note` gains `consult`: whether one started). Its answer is `lead_consult` {`round`, `decision`:
  `continue` | `redirect`, `summary`, `readable` (false: no usable block, treated as `continue`), `applied` (the worker's turn
  was stopped)}. A redirect stops the worker's turn alone; the worker is asked for its report (`notice` `worker_wrap_up` with
  `reason: "redirect"`), `executor_finished` carries `redirected: true`, and that round counts neither as a failure nor as a
  round without progress. `notice` `consult_failed`: the consult did not work; the note goes with the lead's next message.
- `run_started` gains `work_mode` (`quick` | `standard` | `explore`, see `desktop/src/shared/modes.js`); `mode` stays the run
  type (`terminal`). `state.json` `config.mode` and the run snapshot's `settings.mode` carry the same.
- `run_started` gains `scope`: the workspace folders the person allows changes in (forward slashes, no trailing slash; `[]`:
  the whole workspace; see `desktop/src/scope.js`). `config.scope` and `settings.scope` carry the same. Changes the worker made
  outside them are put back before the round's commit: `notice` code `scope_reverted` with `round`, `files` (put back) and
  `failed` (could not be). `scope_file_failed`: the guard's copy (`.orchestra/scope.json`) could not be written; the put-back
  still applies.
- A done `checklist` entry may carry `waived: true` (with `met: false`): a requirement the person said in this run they no longer
  want. Accepted only after the person said something in the run (an answer, a note, feedback on a task): `notice` `done_waived`
  `items`; otherwise the done goes back (`done_waived_unheard` `items`). `report.json` `open` lists each waived item.
- Checks the lead chooses: with no verify command of the person's (and the setting `autoChecks`, default on), `run_started`
  gains `offered_checks` `[{id, name, command, why}]`: the project's own test commands the app found (`workspace-files.js`
  `suggestChecks`; ids `c1`, `c2`, ...). The lead names the ones to run in `checks` of a decision (ids only, never a command);
  `leader_decision` carries it, and a change of the choice is **`checks_chosen`** `round`, `checks` `[{id, name, command}]`,
  `dropped` `[{id, name, command, round, last}]` (`last`: how the check last ended, `pass` | `fail` | null). From then on the
  chosen checks are the run's verify command: `verify_check_*` and `verify_result` as usual. `config.autoChecks` and
  `settings.autoChecks` carry the setting; `state.json` keeps `offeredChecks`, `chosenChecks` and `droppedChecks`, so a resumed
  run goes on with the same choice. `report.json` `verify` gains `chosenByLead`, `offered` (how many) and `dropped`.
- `leader_decision` may carry `explore` `{charter?: {question, success, stop}, hypothesis, learned}` and the lead's update
  for the person as **`lead_brief`** `round`, `text` (shown, never waited for).
- Explore mode: **`explore_charter`** `round`, `question`, `success`, `stop` (once) and **`explore_step`** `round`, `hypothesis`,
  `learned`. `notice` gains `explore_repeat` (a hypothesis already tested was sent back without a worker turn) and
  `explore_no_info` (the lead reported nothing new learned); both count as rounds without progress. `explore.retry: true` sends a
  hypothesis again whose experiment never ran, once per hypothesis (`notice` `explore_retry`, also a round without progress; the
  ledger entry carries `retryOf`). `ask_over_budget`: a question
  after the mode's question budget was sent back. `report.json` gains `mode` and, in explore mode, `exploration`
  `{charter, ledger: [{round, hypothesis, result}]}`.
