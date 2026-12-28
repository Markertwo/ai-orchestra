"""Event-stream contract tests (docs/EVENTS.md): what a GUI can rely on.

    python -m unittest discover -s tests -v
"""
import contextlib
import datetime
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from test_orchestrator import (CHECK_FLAG, FAKE_CODEX, FAKE_LEADER, NOOP, OK, ORCH, delegate, done,
                               scenario)

KNOWN_TYPES = {"run_started", "verify_result", "round_started", "leader_started", "leader_decision", "notice",
               "awaiting_confirmation", "executor_started", "executor_activity", "executor_finished",
               "commit", "run_finished"}


def events_of(result):
    return [json.loads(line) for line in result.proc.stdout.splitlines()]


def types_of(events):
    return [e["type"] for e in events]


def is_subsequence(needle, haystack):
    it = iter(haystack)
    return all(any(x == y for y in it) for x in needle)


class StreamContract(unittest.TestCase):
    def test_stdout_is_pure_json_lines_with_increasing_seq(self):
        r = scenario([delegate(), done()], [OK], args=["--events"])
        lines = r.proc.stdout.splitlines()
        self.assertTrue(lines)
        events = [json.loads(line) for line in lines]          # every single line must be JSON
        self.assertEqual([e["seq"] for e in events], list(range(1, len(events) + 1)))
        for e in events:
            self.assertEqual(e["v"], 1)
            self.assertIn(e["type"], KNOWN_TYPES)
            datetime.datetime.fromisoformat(e["ts"])           # ISO-8601 with offset
        self.assertEqual(r.proc.returncode, 0)

    def test_event_order_for_a_two_round_run(self):
        events = events_of(scenario([delegate(), done()], [OK], args=["--events"]))
        t = types_of(events)
        self.assertEqual((t[0], t[-1]), ("run_started", "run_finished"))
        self.assertTrue(is_subsequence(
            ["run_started", "verify_result", "round_started", "leader_started", "leader_decision",
             "executor_started", "executor_finished", "commit", "verify_result",
             "round_started", "leader_started", "leader_decision", "verify_result", "run_finished"], t), t)
        self.assertEqual(events[-1]["status"], "done")
        self.assertEqual(events[-1]["rounds"], 2)

    def test_log_file_holds_exactly_the_streamed_events(self):
        r = scenario([delegate(), done()], [OK], args=["--events"])
        self.assertEqual(r.records, events_of(r))

    def test_text_mode_renders_the_same_events_as_readable_lines(self):
        r = scenario([delegate(), done()], [OK])
        out = r.proc.stdout
        for needle in ("LEADER [delegate]", "TASK:", "EXECUTOR ok", "COMMIT", "VERIFY (after_executor) PASS",
                       "=== finished: done"):
            self.assertIn(needle, out)
        self.assertFalse(any(line.startswith("{") for line in out.splitlines()))

    def test_run_started_describes_the_run(self):
        e = events_of(scenario([done()], args=["--events", "--max-rounds", "3", "--executor-effort", "low"],
                               seed={"ok.txt": "x"}))[0]
        self.assertEqual(e["type"], "run_started")
        self.assertEqual(e["limits"]["max_rounds"], 3)
        self.assertEqual(e["executor"]["effort"], "low")
        self.assertEqual(e["executor"]["speed"], "standard")
        self.assertIsNone(e["leader"]["effort"])
        self.assertTrue(e["verify"]["configured"] and not e["verify"]["hidden"])
        self.assertIn("Make ok.txt exist.", e["goal"])
        self.assertTrue(e["stop_file"].endswith("STOP"))

    def test_hidden_verify_never_appears_in_the_stream(self):
        r = scenario([delegate(), done()], [OK], args=["--events", "--hide-verify"])
        self.assertNotIn("check_flag", r.proc.stdout)
        first = events_of(r)[0]
        self.assertTrue(first["verify"]["hidden"])
        self.assertIsNone(first["verify"]["command"])

    def test_executor_activity_is_streamed_with_relative_paths(self):
        act = {"mode": "ok", "write": {"ok.txt": "x"}, "activity": True}
        events = events_of(scenario([delegate(), done()], [act], args=["--events"]))
        activity = [e for e in events if e["type"] == "executor_activity"]
        kinds = {a["kind"] for a in activity}
        self.assertEqual(kinds, {"message", "command", "file_change"})
        cmd_done = [a for a in activity if a["kind"] == "command" and a["status"] == "completed"][0]
        self.assertEqual((cmd_done["command"], cmd_done["exit_code"], cmd_done["output"]), ("python -m unittest", 0, "OK"))
        change = [a for a in activity if a["kind"] == "file_change"][0]["changes"][0]
        self.assertEqual(change, {"path": "ok.txt", "kind": "add"})
        # activity arrives between executor_started and executor_finished
        t = types_of(events)
        self.assertLess(t.index("executor_started"), t.index("executor_activity"))
        self.assertLess(t.index("executor_activity"), t.index("executor_finished"))

    def test_every_way_a_run_can_end_has_a_status_code(self):
        cases = [
            ("done", dict(leader=[delegate(), done()], executor=[OK])),
            ("max_rounds", dict(leader=[delegate()], executor=[NOOP], args=["--max-rounds", "2"])),
            ("blocked", dict(leader=[{"decision": "blocked", "summary": "help"}])),
            ("executor_failures", dict(leader=[delegate()], executor=[{"mode": "exit1"}])),
            ("cost_limit", dict(leader=[delegate(cost=0.9)], executor=[NOOP], args=["--max-cost", "1.0"])),
            ("error", dict(leader=[{"mode": "garbage"}])),
            ("stopped", dict(leader=[delegate()], args=["--confirm"], stdin="n\n")),
        ]
        for status, kw in cases:
            with self.subTest(status=status):
                kw["args"] = ["--events", *kw.get("args", [])]
                final = events_of(scenario(**kw))[-1]
                self.assertEqual((final["type"], final["status"]), ("run_finished", status))


@contextlib.contextmanager
def live_run(leader, executor, args=()):
    """A running orchestrator we can talk to: read events as they arrive, write to its stdin."""
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
        tmp = Path(d)
        ws = tmp / "ws"
        ws.mkdir()
        (ws / "GOAL.md").write_text("Make ok.txt exist.", encoding="utf-8")
        (tmp / "script.json").write_text(json.dumps({"leader": list(leader), "executor": list(executor)}))
        env = {**os.environ, "FAKE_SCRIPT": str(tmp / "script.json"), "FAKE_STATE": str(tmp / "state.json"),
               "FAKE_LOG": str(tmp / "calls.jsonl"), "PYTHONIOENCODING": "utf-8"}
        cmd = [sys.executable, str(ORCH), "--events", "--workspace", str(ws), "--runs-dir", str(tmp / "runs"),
               "--verify", f'python "{CHECK_FLAG}"',
               "--leader-cmd", f'"{sys.executable}" "{FAKE_LEADER}"',
               "--executor-cmd", f'"{sys.executable}" "{FAKE_CODEX}"', *args]
        proc = subprocess.Popen(cmd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf-8")
        run = type("Live", (), {})()
        run.proc, run.events, run.tmp = proc, [], tmp
        cond = threading.Condition()

        def reader():
            for line in proc.stdout:
                with cond:
                    run.events.append(json.loads(line))
                    cond.notify_all()
            with cond:
                cond.notify_all()

        threading.Thread(target=reader, daemon=True).start()

        def wait_for(type_, count=1, timeout=30):
            deadline = time.time() + timeout
            with cond:
                while sum(e["type"] == type_ for e in run.events) < count:
                    left = deadline - time.time()
                    if left <= 0:
                        raise AssertionError(f"never saw {count}x {type_}; saw {types_of(run.events)}")
                    cond.wait(timeout=min(left, 0.5))
            return [e for e in run.events if e["type"] == type_][count - 1]

        def send(text):
            proc.stdin.write(text)
            proc.stdin.flush()

        run.wait_for, run.send = wait_for, send
        try:
            yield run
            proc.wait(timeout=60)
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait()
            time.sleep(0.2)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    stream.close()
                except OSError:
                    pass


class Control(unittest.TestCase):
    def test_stop_file_ends_the_run_gracefully_after_the_current_step(self):
        slow_ok = {**OK, "delay": 2}
        with live_run([delegate()], [slow_ok], ["--max-rounds", "5"]) as run:
            stop_file = run.wait_for("run_started")["stop_file"]
            run.wait_for("executor_started")
            Path(stop_file).write_text("", encoding="utf-8")
        final = run.events[-1]
        self.assertEqual((final["status"], final["outcome"], final["rounds"]), ("stopped", "stopped by user", 1))
        self.assertEqual(len([e for e in run.events if e["type"] == "executor_finished"]), 1)  # step completed, not killed

    def test_confirmation_over_stdin_approve_then_reject(self):
        with live_run([delegate()], [NOOP], ["--confirm", "--max-rounds", "5"]) as run:
            first = run.wait_for("awaiting_confirmation", 1)
            self.assertEqual(first["round"], 1)
            run.send('{"cmd": "approve"}\n')
            run.wait_for("executor_finished", 1)
            run.wait_for("awaiting_confirmation", 2)
            run.send("n\n")
        final = run.events[-1]
        self.assertEqual((final["status"], len([e for e in run.events if e["type"] == "executor_started"])),
                         ("stopped", 1))

    def test_stop_requested_while_waiting_for_approval_wins_over_approve(self):
        with live_run([delegate()], [NOOP], ["--confirm"]) as run:
            stop_file = run.wait_for("run_started")["stop_file"]
            run.wait_for("awaiting_confirmation")
            Path(stop_file).write_text("", encoding="utf-8")
            run.send("y\n")
        self.assertEqual(run.events[-1]["status"], "stopped")
        self.assertFalse([e for e in run.events if e["type"] == "executor_started"])

    def test_closed_stdin_counts_as_reject_and_says_so(self):
        events = events_of(scenario([delegate()], args=["--events", "--confirm"], stdin=""))
        self.assertEqual(events[-1]["status"], "stopped")
        warn = [e for e in events if e["type"] == "notice"]
        self.assertTrue(warn and warn[0]["level"] == "warn")
        self.assertEqual(warn[0]["code"], "stdin_closed")

    def test_every_notice_has_a_stable_code(self):
        r = scenario([done(approved=False), delegate(task=""), done(approved=True)], args=["--events"],
                     seed={"ok.txt": "x"})
        codes = [e["code"] for e in events_of(r) if e["type"] == "notice"]
        self.assertEqual(codes, ["done_unapproved", "empty_task"])
        r = scenario([done(), delegate(), done()], [OK], args=["--events"])
        self.assertEqual([e["code"] for e in events_of(r) if e["type"] == "notice"], ["done_verify_failed"])


def pid_alive(pid):
    if os.name == "nt":      # os.kill(pid, 0) would TERMINATE the process on Windows
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
                             capture_output=True, text=True).stdout
        return f'"{pid}"' in out
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class ProcessTree(unittest.TestCase):
    def test_timeout_kills_the_whole_tree_and_does_not_hang(self):
        pid_file_dir = tempfile.mkdtemp()
        pid_file = os.path.join(pid_file_dir, "child.pid")
        os.environ["FAKE_CHILD_PID"] = pid_file
        try:
            r = scenario([delegate()], [{"mode": "sleep_with_child"}],
                         args=["--events", "--executor-timeout", "3", "--max-failures", "1"])
        finally:
            del os.environ["FAKE_CHILD_PID"]
        self.assertLess(r.seconds, 25, "orchestrator hung waiting for a grandchild holding the pipe")
        self.assertEqual(events_of(r)[-1]["status"], "executor_failures")
        with open(pid_file) as f:
            pid = int(f.read())
        time.sleep(1)
        self.assertFalse(pid_alive(pid), "grandchild process survived the timeout")


if __name__ == "__main__":
    unittest.main()
