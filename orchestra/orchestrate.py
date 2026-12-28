#!/usr/bin/env python3
"""Leader/executor loop: Claude Code plans and reviews, Codex implements.

    python orchestra/orchestrate.py --workspace workspaces/todo-cli \
        --verify "python -m unittest" --max-rounds 4 --max-cost 1.0

Each round: leader (read-only) -> executor (edits files) -> git commit -> verify
command -> result is fed back to the leader. Stops on done / blocked / any limit.

Everything the run does is emitted as versioned events (see docs/EVENTS.md). By default they
are rendered as text; with --events stdout carries only JSON lines, for a GUI to consume.
Graceful stop: create the file `STOP` inside the run directory (its path is in `run_started`).
"""
import argparse
import datetime
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

EVENT_VERSION = 1

LEADER_SCHEMA = {
    "type": "object",
    "properties": {
        "decision": {"type": "string", "enum": ["delegate", "done", "blocked"]},
        "summary": {"type": "string"},
        "task": {"type": "string"},
        "title": {"type": "string"},
        "approved": {"type": "boolean"},
    },
    "required": ["decision", "summary", "task", "title", "approved"],
}

LEADER_ROLE = """You are the LEADER of a two-agent coding team. You can read files in the
current workspace but you cannot modify them. An EXECUTOR (a separate coding agent) does
all the editing and command running on your behalf.

Every turn you must answer with JSON matching the given schema:
- decision "delegate": give the executor the next task. `task` must be concrete and
  self-contained (files, behaviour, constraints). One coherent increment per round.
- decision "done": the GOAL is fully met. Only say this after you have read the code and the
  latest verification output passes, and you set `approved` to true.
- decision "blocked": progress is impossible without a human; explain in `summary`.
`approved` is your code-review verdict on the executor's latest diff: read the diff
critically (spec compliance, edge cases, leftover junk files, tests that only check the
happy path). Set it true only if you would merge it as-is; use false when there is nothing
to review yet. A passing test run alone is not enough to approve.
`summary` is your assessment of the current state. `title` is a short (<60 chars)
label for the round, used as the commit message. Use "" for `task` unless delegating.
"""

EXECUTOR_ROLE = """You are the EXECUTOR on a two-agent team. A leader gives you a task.
Work only inside the current directory. Keep changes minimal and focused on the task.
Run the verification command yourself if it helps. When finished, reply with a short
report: what you changed, what you ran, and any problems you hit.
"""


# ----------------------------------------------------------------------------- helpers

def tail(text, n):
    text = (text or "").strip()
    return text if len(text) <= n else "...[truncated]...\n" + text[-n:]


def head(text, n):
    """Keep the BEGINNING of a long text (a reviewer who only saw the end would approve code it never read)."""
    text = text or ""
    return text if len(text) <= n else text[:n] + "\n...[diff truncated: %d more characters; the stat above lists every changed file]..." % (len(text) - n)


def kill_tree(proc):
    """Kill the process and everything it started (npm .cmd shims spawn a node child)."""
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True)
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        proc.kill()
    except OSError:
        pass


def run(cmd, cwd, stdin_text=None, timeout=600, shell=False, env=None, on_line=None):
    """Run a process; never raises. Returns (returncode, stdout, stderr).

    `on_line(line)` is called for every stdout line while the process runs. On timeout the whole
    process tree is killed and the return code is 124."""
    try:
        proc = subprocess.Popen(
            cmd, cwd=cwd, shell=shell, env=env, text=True, encoding="utf-8", errors="replace",
            stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=(os.name != "nt"))
    except OSError as e:
        return 127, "", str(e)
    out, err = [], []

    def pump(stream, sink, callback):
        for line in stream:
            sink.append(line)
            if callback:
                try:
                    callback(line)
                except Exception:  # noqa: BLE001 - a display problem must never kill the run
                    pass

    threads = [threading.Thread(target=pump, args=(proc.stdout, out, on_line), daemon=True),
               threading.Thread(target=pump, args=(proc.stderr, err, None), daemon=True)]
    for t in threads:
        t.start()
    if stdin_text is not None:
        try:
            proc.stdin.write(stdin_text)
            proc.stdin.close()
        except OSError:
            pass  # the process exited before reading its input
    try:
        rc = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_tree(proc)
        proc.wait()
        rc = 124
        err.append(f"timeout after {timeout}s")
    for t in threads:
        t.join(timeout=5)
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
    return rc, "".join(out), "".join(err)


def tmp_env(ws):
    """Point TEMP/TMP into the workspace: the Windows 'unelevated' Codex sandbox cannot write
    to the system temp dir, so tempfile-based tests fail there."""
    d = ws / ".tmp"
    d.mkdir(exist_ok=True)
    env = os.environ.copy()
    env["TEMP"] = env["TMP"] = str(d)
    return env


def git(cwd, *args):
    return run(["git", *args], cwd, timeout=60)


def ensure_repo(ws):
    if not (ws / ".git").exists():
        git(ws, "init", "-b", "main")
    for key, val in (("user.name", "ai-orchestra"), ("user.email", "ai-orchestra@localhost")):
        if not git(ws, "config", "--get", key)[1].strip():
            git(ws, "config", key, val)
    ignore = ws / ".gitignore"
    if not ignore.exists():
        ignore.write_text("__pycache__/\n*.pyc\ntmp*/\n.tmp/\n", encoding="utf-8")
    if git(ws, "rev-parse", "--verify", "HEAD")[0] != 0:
        git(ws, "add", "-A")
        commit_all(ws, "initial state", "--allow-empty")


def commit_all(ws, message, *extra):
    """The orchestrator's own commit. It must not depend on the repository's set-up: a failing pre-commit hook or forced
    signing would make it fail, and a failed commit must never be reported as a commit. Hooks and signing are skipped on a
    second try; if that fails too, it is an error. Returns True when the hooks had to be skipped."""
    base = ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"]
    rc, out, err = git(ws, *base, "commit", "-m", message, *extra)
    if rc == 0:
        return False
    rc, out, err = git(ws, *base, "commit", "--no-verify", "-m", message, *extra)
    if rc != 0:
        raise RuntimeError(f"git commit failed: {tail(err or out, 300)}")
    return True


def commit_round(ws, rnd, title):
    """Commit whatever the executor changed. Returns (sha, stat, diff); sha is '' if nothing changed."""
    git(ws, "add", "-A")
    if not git(ws, "status", "--porcelain")[1].strip():
        return "", "no file changes", ""
    before = git(ws, "rev-parse", "HEAD")[1].strip()
    commit_all(ws, f"round {rnd}: {title.strip()[:60] or 'executor changes'}")
    if git(ws, "rev-parse", "HEAD")[1].strip() == before:      # belt and braces: no new commit is no commit
        raise RuntimeError("git commit reported success but HEAD did not move")
    sha = git(ws, "rev-parse", "--short", "HEAD")[1].strip()
    stat = git(ws, "show", "--stat", "--format=%h %s", "HEAD")[1].strip()
    diff = git(ws, "show", "--format=", "HEAD")[1]
    return sha, stat, head(diff, 12000)


def cmd_prefix(override, program):
    """The program (plus leading args) to launch. `override` lets tests swap in a fake."""
    if override:
        return [t.strip('"') for t in shlex.split(override, posix=False)]
    return [shutil.which(program)]


# ----------------------------------------------------------------------------- events

def render(ev):
    """Human-readable lines for an event (the default, non-GUI output)."""
    t, hhmmss = ev["type"], ev["ts"][11:19]

    def line(msg):
        return [f"[{hhmmss}] {msg}"]

    if t == "run_started":
        return line(f"workspace={ev['workspace']}\n           logs={ev['run_dir']}")
    if t == "round_started":
        return line(f"--- round {ev['round']}/{ev['max_rounds']} | leader cost so far ${ev['cost']:.2f}")
    if t == "leader_decision":
        out = line(f"LEADER [{ev['decision']}] {tail(ev['summary'], 400)}")
        if ev["decision"] == "delegate" and ev["task"].strip():
            out += line(f"TASK: {tail(ev['task'], 500)}")
        return out
    if t == "notice":
        return line(ev["message"])
    if t == "executor_activity":
        if ev["kind"] == "command" and ev["status"] != "in_progress":
            return line(f"  $ {tail(ev['command'], 110)}  (exit {ev['exit_code']})")
        if ev["kind"] == "file_change" and ev["status"] != "in_progress":
            return line("  ~ " + ", ".join(f"{c['path']} ({c['kind']})" for c in ev["changes"]))
        if ev["kind"] == "message":
            return line(f"  > {tail(ev['text'], 160)}")
        return []
    if t == "executor_finished":
        status = "ok" if ev["ok"] else "FAILED: " + "; ".join(ev["problems"])
        return line(f"EXECUTOR {status} {ev['seconds']:.0f}s tokens={ev['tokens']}: {tail(ev['report'], 400)}")
    if t == "commit":
        return line(f"COMMIT {ev['stat'].splitlines()[0] if ev['stat'] else ''}")
    if t == "verify_result":
        label = {"pass": "PASS", "fail": "FAIL", "na": "n/a"}[ev["status"]]
        return line(f"VERIFY ({ev['phase']}) {label}") if ev["phase"] != "initial" else []
    if t == "run_finished":
        return line(f"=== finished: {ev['outcome']} | leader cost ${ev['leader_cost']:.2f} "
                    f"| executor tokens {ev['executor_tokens']}")
    return []


class Emitter:
    """Single exit for everything the run reports: log file + stdout (JSON lines or text)."""

    def __init__(self, log_path, events_mode):
        self.log = open(log_path, "a", encoding="utf-8")
        self.events_mode = events_mode
        self.seq = 0
        self.lock = threading.Lock()

    def emit(self, type_, **data):
        with self.lock:
            self.seq += 1
            ev = {"v": EVENT_VERSION, "seq": self.seq,
                  "ts": datetime.datetime.now().astimezone().isoformat(timespec="milliseconds"),
                  "type": type_, **data}
            text = json.dumps(ev, ensure_ascii=False)
            self.log.write(text + "\n")
            self.log.flush()
            try:
                if self.events_mode:
                    print(text, flush=True)
                else:
                    for out in render(ev):
                        print(out, flush=True)
            except OSError:
                pass  # the reader went away; keep running and keep logging
        return ev


# ----------------------------------------------------------------------------- agents

class Leader:
    def __init__(self, ws, model, timeout, prefix, effort=""):
        self.prefix = prefix
        self.effort = effort
        self.last_call_cost = 0.0
        self.ws, self.model, self.timeout = ws, model, timeout
        self.session_id = None
        self.session_totals = {}
        self.cost = 0.0

    def ask(self, prompt):
        # Plan mode also discourages dispatching implementation. Enforce read-only through the tool set instead.
        cmd = [*self.prefix, "-p", "--output-format", "json",
               "--json-schema", json.dumps(LEADER_SCHEMA),
               "--permission-mode", "default", "--max-budget-usd", "1.0",
               "--tools", "Read,Grep,Glob", "--strict-mcp-config", "--setting-sources", ""]
        if self.model:
            cmd += ["--model", self.model]
        if self.effort:
            cmd += ["--effort", self.effort]
        if self.session_id:
            cmd += ["--resume", self.session_id]
        rc, out, err = run(cmd, self.ws, stdin_text=prompt, timeout=self.timeout)
        if rc != 0:
            raise RuntimeError(f"leader failed (rc={rc}): {tail(err or out, 800)}")
        data = json.loads(out)
        if data.get("is_error"):
            raise RuntimeError(f"leader error: {tail(str(data.get('result')), 800)}")
        self.session_id = data.get("session_id", self.session_id)
        # total_cost_usd is cumulative for the (resumed) session, so track the latest total per
        # session and take the difference; summing the raw values would count earlier calls again.
        total = data.get("total_cost_usd") or 0.0
        before = self.session_totals.get(self.session_id, 0.0)
        self.session_totals[self.session_id] = max(before, total)
        self.last_call_cost = max(total - before, 0.0)
        self.cost = sum(self.session_totals.values())
        decision = data.get("structured_output")
        if not isinstance(decision, dict) or "decision" not in decision:
            raise RuntimeError(f"leader returned no structured decision: {tail(str(data.get('result')), 800)}")
        return decision


def activity_from_line(line, ws):
    """Map one line of `codex exec --json` output to an executor_activity payload (or None)."""
    try:
        ev = json.loads(line)
    except ValueError:
        return None
    item, etype = ev.get("item") or {}, ev.get("type")
    kind = item.get("type")
    if kind == "agent_message" and etype == "item.completed":
        return {"kind": "message", "text": item.get("text", "")}
    if kind == "command_execution":
        done = etype == "item.completed"
        return {"kind": "command", "status": item.get("status"), "command": item.get("command", ""),
                "exit_code": item.get("exit_code"),
                "output": tail(item.get("aggregated_output"), 400) if done else ""}
    if kind == "file_change":
        def rel(p):
            try:
                return str(Path(p).relative_to(ws))
            except ValueError:
                return p
        return {"kind": "file_change", "status": item.get("status"),
                "changes": [{"path": rel(c.get("path", "")), "kind": c.get("kind")}
                            for c in item.get("changes", [])]}
    return None


# Codex "speed": the Fast mode is the `priority` service tier (about 2x speed, uses more quota).
EXECUTOR_TIERS = {"standard": "default", "fast": "priority"}
CODEX_OUTSIDE_FEATURES = {"apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access",
                          "computer_use", "plugins", "remote_plugin"}


def codex_boundary_args(prefix, ws, env):
    """MCP servers and connectors run outside Codex's filesystem sandbox. Disable them per launch.

    Query the installed CLI in this workspace, so project config is included and only supported feature flags are passed.
    If either list cannot be read, refuse the launch rather than assuming the external channels are off."""
    rc, out, err = run([*prefix, "mcp", "list", "--json"], ws, timeout=30, env=env)
    if rc != 0:
        raise RuntimeError(f"cannot read Codex MCP servers: {tail(err or out, 400)}")
    try:
        servers = json.loads(out[out.index("["):])
        if not isinstance(servers, list) or any(not isinstance(s, dict) for s in servers):
            raise ValueError("expected a server list")
    except ValueError as e:
        raise RuntimeError("cannot read Codex MCP servers (unexpected output)") from e
    args = []
    for server in servers:
        if server.get("enabled") is False:
            continue
        name = server.get("name")
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", name):
            raise RuntimeError("a Codex MCP server name cannot be disabled safely; disable it in Codex first")
        args += ["-c", f'mcp_servers.{name}={{command="cmd", enabled=false}}']

    rc, out, err = run([*prefix, "features", "list"], ws, timeout=30, env=env)
    if rc != 0:
        raise RuntimeError(f"cannot read Codex features: {tail(err or out, 400)}")
    features = [m.groups() for line in out.splitlines()
                if (m := re.fullmatch(r"(\S+)\s+.*\s+(true|false)\s*", line.strip()))]
    if not features:
        raise RuntimeError("cannot read Codex features (unexpected output)")
    for name, enabled in features:
        if enabled == "true" and name in CODEX_OUTSIDE_FEATURES:
            args += ["-c", f"features.{name}=false"]
    return args


def run_executor(ws, task, verify_cmd, opts, run_dir, rnd, emit):
    """Run Codex headless. Returns (ok, report, tokens, problems).

    Success needs three signals (rc == 0, a turn.completed event, the -o sidecar file)."""
    last_msg = run_dir / f"round{rnd}_executor_last.txt"
    prompt = EXECUTOR_ROLE + "\nTASK:\n" + task.strip()
    if verify_cmd and not opts.hide_verify:
        prompt += f"\n\nVerification command (run from this directory): {verify_cmd}"
    prefix = cmd_prefix(opts.executor_cmd, "codex")
    env = tmp_env(ws)
    cmd = [*prefix, "exec", "--json", "--sandbox", opts.executor_sandbox,
           "-c", f"model_reasoning_effort={opts.executor_effort}",
           "-c", f"service_tier={EXECUTOR_TIERS[opts.executor_speed]}",
           "-c", f"sandbox_workspace_write.network_access={str(bool(opts.executor_network)).lower()}"]
    if not opts.executor_cmd:  # explicit stand-in programs used by the offline tests do not implement CLI discovery
        cmd += codex_boundary_args(prefix, ws, env)
    if opts.executor_model:
        cmd += ["-m", opts.executor_model]
    cmd += ["-C", str(ws), "-o", str(last_msg), "-"]

    def on_line(line):
        payload = activity_from_line(line, ws)
        if payload:
            emit("executor_activity", round=rnd, **payload)

    rc, out, err = run(cmd, ws, stdin_text=prompt, timeout=opts.executor_timeout, env=env,
                       on_line=on_line)
    (run_dir / f"round{rnd}_executor.jsonl").write_text(out, encoding="utf-8")
    report, tokens, completed = "", 0, False
    for line in out.splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if ev.get("type") == "item.completed" and ev.get("item", {}).get("type") == "agent_message":
            report = ev["item"].get("text", report)
        if ev.get("type") == "turn.completed":
            completed = True
            u = ev.get("usage", {})
            # cached input is re-read context, not new work: count fresh input + output only
            tokens += u.get("input_tokens", 0) - u.get("cached_input_tokens", 0) + u.get("output_tokens", 0)
    sidecar = last_msg.exists()
    if sidecar:
        report = last_msg.read_text(encoding="utf-8", errors="replace").strip() or report
    problems = [m for ok_, m in ((rc == 0, f"exit code {rc}"),
                                 (completed, "no turn.completed event"),
                                 (sidecar, "no last-message file")) if not ok_]
    return not problems, report or tail(err, 800), tokens, problems


def run_verify(ws, verify_cmd):
    """Returns (True|False|None, output); None means no verify command is configured."""
    if not verify_cmd:
        return None, "(no verify command configured)"
    rc, out, err = run(verify_cmd, ws, timeout=300, shell=True, env=tmp_env(ws))
    return rc == 0, tail(out + "\n" + err, 3000)


def status_word(ok):
    return "na" if ok is None else "pass" if ok else "fail"


def ask_confirmation(emit, events_mode, rnd, task):
    """Block until the user approves or rejects the dispatch (stdin: y/n or {"cmd": ...})."""
    emit("awaiting_confirmation", round=rnd, task=task)
    if not events_mode:
        print("dispatch to executor? [Y/n] ", end="", flush=True)
    line = sys.stdin.readline()
    if line == "":
        emit("notice", level="warn", code="stdin_closed",
             message="stdin closed while waiting for confirmation; treating as reject")
        return False
    s = line.strip().lower()
    if s.startswith("{"):
        try:
            return json.loads(s).get("cmd") == "approve"
        except ValueError:
            return False
    return s not in ("n", "no", "reject", "stop")


# ----------------------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workspace", required=True, help="folder the executor works in (becomes a git repo)")
    ap.add_argument("--goal", help="goal file (default: <workspace>/GOAL.md)")
    ap.add_argument("--verify", default="", help="shell command; exit code 0 means checks pass")
    ap.add_argument("--max-rounds", type=int, default=5)
    ap.add_argument("--max-cost", type=float, default=1.0, help="stop when leader cost (USD, list price) exceeds this")
    ap.add_argument("--max-failures", type=int, default=2, help="stop after N consecutive executor failures")
    ap.add_argument("--executor-sandbox", default="workspace-write",
                    choices=["read-only", "workspace-write", "danger-full-access"])
    ap.add_argument("--leader-model", default="")
    ap.add_argument("--leader-effort", default="", choices=["", "low", "medium", "high", "xhigh", "max"],
                    help="Claude thinking effort for the leader (default: whatever `claude` is configured to use)")
    ap.add_argument("--executor-model", default="")
    ap.add_argument("--executor-effort", default="medium",
                    choices=["low", "medium", "high", "xhigh", "max", "ultra"],
                    help="Codex reasoning effort (overrides the global config, which may be 'max')")
    ap.add_argument("--executor-speed", default="standard", choices=sorted(EXECUTOR_TIERS),
                    help="Codex speed: fast = priority service tier (~2x speed, more quota)")
    ap.add_argument("--executor-network", action="store_true",
                    help="allow network inside the executor's workspace-write sandbox")
    ap.add_argument("--executor-timeout", type=int, default=900, help="seconds per executor run")
    ap.add_argument("--leader-cmd", default="", help="replace the `claude` program (for tests)")
    ap.add_argument("--executor-cmd", default="", help="replace the `codex` program (for tests)")
    ap.add_argument("--leader-timeout", type=int, default=300, help="seconds per leader call")
    ap.add_argument("--runs-dir", default="", help="where to write run logs (default: <repo>/runs)")
    ap.add_argument("--hide-verify", action="store_true",
                    help="keep the verify command secret from both agents (hidden acceptance tests)")
    ap.add_argument("--confirm", action="store_true", help="ask before each executor dispatch")
    ap.add_argument("--events", action="store_true", help="stdout carries only JSON event lines (for a GUI)")
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")

    ws = Path(args.workspace).resolve()
    goal_path = Path(args.goal) if args.goal else ws / "GOAL.md"
    if not goal_path.exists():
        sys.exit(f"goal file not found: {goal_path}")
    ws.mkdir(parents=True, exist_ok=True)
    ensure_repo(ws)
    goal = goal_path.read_text(encoding="utf-8")

    runs_root = Path(args.runs_dir) if args.runs_dir else Path(__file__).resolve().parent.parent / "runs"
    run_dir = runs_root / datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    run_dir.mkdir(parents=True)
    stop_file = run_dir / "STOP"
    emitter = Emitter(run_dir / "log.jsonl", args.events)
    emit = emitter.emit

    shown_verify = ('(hidden acceptance suite; you only see its output)' if args.hide_verify and args.verify
                    else args.verify or '(none)')
    leader = Leader(ws, args.leader_model, args.leader_timeout, cmd_prefix(args.leader_cmd, "claude"),
                    args.leader_effort)
    emit("run_started", workspace=str(ws), run_dir=str(run_dir), stop_file=str(stop_file), goal=goal,
         verify={"configured": bool(args.verify), "hidden": bool(args.hide_verify and args.verify),
                 "command": None if args.hide_verify else (args.verify or None)},
         limits={"max_rounds": args.max_rounds, "max_cost": args.max_cost, "max_failures": args.max_failures,
                 "executor_timeout": args.executor_timeout, "leader_timeout": args.leader_timeout},
         executor={"sandbox": args.executor_sandbox, "effort": args.executor_effort,
                   "network": args.executor_network, "model": args.executor_model or None,
                   "speed": args.executor_speed},
         leader={"model": args.leader_model or None, "effort": args.leader_effort or None}, confirm=args.confirm)

    ok, vout = run_verify(ws, args.verify)
    emit("verify_result", phase="initial", status=status_word(ok), output=vout)
    feedback = (f"Initial state of the workspace. Verification {'passes' if ok else 'does not pass yet'}:\n{vout}"
                if args.verify else "Initial state of the workspace; no verify command configured.")
    prompt = f"{LEADER_ROLE}\nGOAL:\n{goal}\n\nVerify command: {shown_verify}\n\n{feedback}"
    fails, tokens_total, rounds_run = 0, 0, 0
    status, outcome = "max_rounds", "max rounds reached"

    try:
        for rnd in range(1, args.max_rounds + 1):
            if stop_file.exists():
                status, outcome = "stopped", "stopped by user"
                break
            rounds_run = rnd
            emit("round_started", round=rnd, max_rounds=args.max_rounds, cost=leader.cost)
            emit("leader_started", round=rnd)
            d = leader.ask(prompt)
            emit("leader_decision", round=rnd, decision=d["decision"], summary=d["summary"], task=d["task"],
                 title=d.get("title", ""), approved=bool(d["approved"]), call_cost=leader.last_call_cost,
                 cost=leader.cost)

            if d["decision"] == "blocked":
                status, outcome = "blocked", "blocked: " + d["summary"]
                break
            if d["decision"] == "done":
                ok, vout = run_verify(ws, args.verify)
                emit("verify_result", phase="on_done", status=status_word(ok), output=vout)
                if ok is False:
                    emit("notice", level="warn", code="done_verify_failed",
                         message="leader said done but verify fails -> continuing")
                    prompt = f"You declared done, but the verify command fails:\n{vout}\nDecide the next step."
                    continue
                if not d["approved"]:
                    emit("notice", level="warn", code="done_unapproved",
                         message="leader said done without approving the diff -> continuing")
                    prompt = ("You declared done but did not approve the latest changes (approved=false). "
                              "Either delegate the fixes you want, or set approved=true if it is acceptable.")
                    continue
                status = "done"
                outcome = "done" + (" (verify passed, diff approved)" if ok else " (diff approved, no verify configured)")
                break
            if not d["task"].strip():
                emit("notice", level="warn", code="empty_task", message="leader delegated an empty task -> asking again")
                prompt = "You chose delegate but gave an empty task. Provide a concrete task or decide done/blocked."
                continue

            if args.confirm and not ask_confirmation(emit, args.events, rnd, d["task"]):
                status, outcome = "stopped", "stopped by user"
                break
            if stop_file.exists():
                status, outcome = "stopped", "stopped by user"
                break
            emit("executor_started", round=rnd, task=d["task"])
            t0 = time.time()
            exec_ok, report, tokens, problems = run_executor(ws, d["task"], args.verify, args, run_dir, rnd, emit)
            tokens_total += tokens
            emit("executor_finished", round=rnd, ok=exec_ok, problems=problems, seconds=time.time() - t0,
                 tokens=tokens, report=report)
            fails = 0 if exec_ok else fails + 1
            sha, stat, diff = commit_round(ws, rnd, d.get("title", ""))
            emit("commit", round=rnd, sha=sha, changed=bool(sha), stat=stat, diff=diff)
            ok, vout = run_verify(ws, args.verify)
            emit("verify_result", phase="after_executor", round=rnd, status=status_word(ok), output=vout)

            if fails >= args.max_failures:
                status, outcome = "executor_failures", f"{fails} consecutive executor failures"
                break
            if leader.cost >= args.max_cost:
                status, outcome = "cost_limit", f"cost limit reached (${leader.cost:.2f})"
                break
            prompt = (f"Round {rnd} result.\nExecutor status: {'ok' if exec_ok else 'FAILED - ' + '; '.join(problems)}\n"
                      f"Executor report:\n{report}\n\nCommit:\n{stat}\n\nDiff:\n{diff}\n\n"
                      f"Verify: {'PASS' if ok else 'FAIL' if ok is False else 'n/a'}\n{vout}\n\n"
                      "Review it against the GOAL and decide the next step.")
    except (RuntimeError, ValueError) as e:
        status, outcome = "error", f"error: {e}"

    emit("run_finished", status=status, outcome=outcome, rounds=rounds_run, leader_cost=leader.cost,
         executor_tokens=tokens_total, run_dir=str(run_dir))


if __name__ == "__main__":
    main()
