"""Brake / control-flow tests for orchestra/orchestrate.py using fake claude + codex programs.

    python -m unittest discover -s tests -v

No network, no quota: the real orchestrator runs as a subprocess against tests/fake_*.py.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ORCH = HERE.parent / "orchestra" / "orchestrate.py"
FAKE_LEADER, FAKE_CODEX, CHECK_FLAG = (HERE / "fake_leader.py", HERE / "fake_codex.py", HERE / "check_flag.py")


def delegate(task="do the thing", cost=0.01, title="t", **kw):
    return {"decision": "delegate", "task": task, "cost": cost, "title": title, **kw}


def done(approved=True, **kw):
    return {"decision": "done", "task": "", "approved": approved, **kw}


OK = {"mode": "ok", "write": {"ok.txt": "x"}}      # executor succeeds and satisfies verify
NOOP = {"mode": "ok"}                              # executor succeeds but changes nothing


class Result:
    def __init__(self, proc, tmp, seconds):
        self.proc, self.seconds, self.ws = proc, seconds, tmp / "ws"
        self.calls = [json.loads(line) for line in (tmp / "calls.jsonl").read_text(encoding="utf-8").splitlines()] \
            if (tmp / "calls.jsonl").exists() else []
        runs = sorted((tmp / "runs").glob("*/log.jsonl"))
        self.records = [json.loads(line) for line in runs[-1].read_text(encoding="utf-8").splitlines()] if runs else []

    def calls_of(self, who):
        return [c for c in self.calls if c["who"] == who]

    @property
    def outcome(self):
        final = self.of_type("run_finished")
        return final[-1]["outcome"] if final else None

    def of_type(self, type_):
        return [r for r in self.records if r["type"] == type_]


def scenario(leader, executor=(NOOP,), args=(), seed=None, stdin=None, goal=True):
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
        tmp = Path(d)
        ws = tmp / "ws"
        ws.mkdir()
        if goal:
            (ws / "GOAL.md").write_text("Make ok.txt exist.", encoding="utf-8")
        for name, content in (seed or {}).items():
            (ws / name).write_text(content, encoding="utf-8")
        (tmp / "script.json").write_text(json.dumps({"leader": list(leader), "executor": list(executor)}), encoding="utf-8")
        env = {**os.environ, "FAKE_SCRIPT": str(tmp / "script.json"), "FAKE_STATE": str(tmp / "state.json"),
               "FAKE_LOG": str(tmp / "calls.jsonl"), "PYTHONIOENCODING": "utf-8"}
        cmd = [sys.executable, str(ORCH), "--workspace", str(ws), "--runs-dir", str(tmp / "runs"),
               "--verify", f'python "{CHECK_FLAG}"',
               "--leader-cmd", f'"{sys.executable}" "{FAKE_LEADER}"',
               "--executor-cmd", f'"{sys.executable}" "{FAKE_CODEX}"', *args]
        t0 = time.time()
        proc = subprocess.run(cmd, env=env, input=stdin, capture_output=True, text=True,
                              encoding="utf-8", timeout=120, cwd=str(HERE))
        return Result(proc, tmp, time.time() - t0)


class Brakes(unittest.TestCase):
    def test_happy_path(self):
        r = scenario([delegate(), done()], [OK])
        self.assertTrue(r.outcome.startswith("done"), r.proc.stdout)
        self.assertEqual((len(r.calls_of("leader")), len(r.calls_of("executor"))), (2, 1))
        self.assertIn("Verify: PASS", r.calls_of("leader")[1]["prompt"])

    def test_max_rounds(self):
        for n in (2, 5):    # two different values, so a hard-coded limit cannot pass
            with self.subTest(max_rounds=n):
                r = scenario([delegate()], [NOOP], args=["--max-rounds", str(n)])
                self.assertEqual(r.outcome, "max rounds reached")
                self.assertEqual(len(r.calls_of("executor")), n)

    def test_consecutive_executor_failures_stop_the_run(self):
        r = scenario([delegate()], [{"mode": "exit1"}], args=["--max-rounds", "5", "--max-failures", "2"])
        self.assertEqual(r.outcome, "2 consecutive executor failures")
        self.assertEqual(len(r.calls_of("executor")), 2)

    def test_failure_counter_resets_after_a_success(self):
        executor = [{"mode": "exit1"}, NOOP, {"mode": "exit1"}, NOOP]
        r = scenario([delegate()], executor, args=["--max-rounds", "4", "--max-failures", "2"])
        self.assertEqual(r.outcome, "max rounds reached")

    def test_missing_turn_completed_counts_as_failure(self):
        r = scenario([delegate()], [{"mode": "no_completed"}], args=["--max-failures", "1"])
        self.assertEqual(r.outcome, "1 consecutive executor failures")
        self.assertEqual(r.of_type("executor_finished")[0]["problems"], ["no turn.completed event"])

    def test_missing_sidecar_file_counts_as_failure(self):
        r = scenario([delegate()], [{"mode": "no_sidecar"}], args=["--max-failures", "1"])
        self.assertEqual(r.outcome, "1 consecutive executor failures")
        self.assertEqual(r.of_type("executor_finished")[0]["problems"], ["no last-message file"])

    def test_executor_timeout(self):
        r = scenario([delegate()], [{"mode": "sleep", "sleep": 25}],
                     args=["--executor-timeout", "2", "--max-failures", "1"])
        self.assertEqual(r.outcome, "1 consecutive executor failures")
        self.assertLess(r.seconds, 20, "timeout did not cut the executor off")
        self.assertIn("exit code 124", r.of_type("executor_finished")[0]["problems"])

    def test_leader_timeout(self):
        r = scenario([{"decision": "delegate", "sleep": 25}], args=["--leader-timeout", "2"])
        self.assertTrue(r.outcome.startswith("error: leader failed (rc=124)"), r.outcome)
        self.assertLess(r.seconds, 20)

    def test_cost_limit(self):
        r = scenario([delegate(cost=0.6)], [NOOP], args=["--max-cost", "1.0", "--max-rounds", "5"])
        self.assertTrue(r.outcome.startswith("cost limit reached"), r.outcome)
        self.assertEqual(len(r.calls_of("leader")), 2)

    def test_cost_is_not_double_counted_for_a_resumed_session(self):
        # each call adds 0.4; the reported totals are cumulative: 0.4, 0.8, 1.2.
        # Real spend after 2 calls is 0.8 (< 1.0), so a third call must still happen.
        r = scenario([delegate(cost=0.4)], [NOOP], args=["--max-cost", "1.0", "--max-rounds", "9"])
        self.assertEqual(len(r.calls_of("leader")), 3)
        costs = [x["call_cost"] for x in r.of_type("leader_decision")]
        for got, want in zip(costs, (0.4, 0.4, 0.4)):
            self.assertAlmostEqual(got, want, places=6)

    def test_leader_blocked_stops_without_calling_executor(self):
        r = scenario([{"decision": "blocked", "summary": "need a human"}])
        self.assertEqual(r.outcome, "blocked: need a human")
        self.assertEqual(len(r.calls_of("executor")), 0)

    def test_user_can_refuse_dispatch(self):
        r = scenario([delegate()], args=["--confirm"], stdin="n\n")
        self.assertEqual(r.outcome, "stopped by user")
        self.assertEqual(len(r.calls_of("executor")), 0)


class DoneGate(unittest.TestCase):
    def test_done_without_approval_is_sent_back(self):
        r = scenario([done(approved=False), done(approved=True)], seed={"ok.txt": "x"})
        self.assertTrue(r.outcome.startswith("done"), r.proc.stdout)
        self.assertEqual(len(r.calls_of("leader")), 2)
        self.assertIn("did not approve", r.calls_of("leader")[1]["prompt"])

    def test_done_with_failing_verify_is_sent_back(self):
        r = scenario([done(approved=True), delegate(), done(approved=True)], [OK])
        self.assertTrue(r.outcome.startswith("done"), r.proc.stdout)
        self.assertEqual((len(r.calls_of("leader")), len(r.calls_of("executor"))), (3, 1))
        self.assertIn("ok.txt is missing", r.calls_of("leader")[1]["prompt"])

    def test_empty_task_is_reprompted_not_dispatched(self):
        r = scenario([delegate(task=""), done()], seed={"ok.txt": "x"})
        self.assertTrue(r.outcome.startswith("done"))
        self.assertEqual(len(r.calls_of("executor")), 0)
        self.assertIn("empty task", r.calls_of("leader")[1]["prompt"])


class BadLeaderOutput(unittest.TestCase):
    def assert_clean_error(self, r, prefix):
        self.assertEqual(r.proc.returncode, 0, r.proc.stderr)       # no traceback
        self.assertNotIn("Traceback", r.proc.stderr)
        self.assertTrue((r.outcome or "").startswith(prefix), r.outcome)

    def test_garbage_output(self):
        self.assert_clean_error(scenario([{"mode": "garbage"}]), "error:")

    def test_missing_structured_output(self):
        self.assert_clean_error(scenario([{"mode": "no_structured"}]), "error: leader returned no structured decision")

    def test_crash(self):
        self.assert_clean_error(scenario([{"mode": "crash"}]), "error: leader failed")

    def test_is_error_flag(self):
        self.assert_clean_error(scenario([{"mode": "is_error"}]), "error: leader error")


class Plumbing(unittest.TestCase):
    def test_hidden_verify_is_not_shown_to_either_agent(self):
        r = scenario([delegate(), done()], [OK], args=["--hide-verify"])
        self.assertNotIn("check_flag", r.calls_of("executor")[0]["prompt"])
        self.assertNotIn("check_flag", r.calls_of("leader")[0]["prompt"])
        self.assertIn("hidden acceptance suite", r.calls_of("leader")[0]["prompt"])

    def test_verify_is_shown_by_default(self):
        r = scenario([delegate(), done()], [OK])
        self.assertIn("check_flag", r.calls_of("executor")[0]["prompt"])

    def test_leader_session_is_resumed(self):
        r = scenario([delegate(), done()], [OK])
        first, second = (c["argv"] for c in r.calls_of("leader"))
        self.assertNotIn("--resume", first)
        self.assertEqual(second[second.index("--resume") + 1], "sess-fake")

    def test_each_round_is_committed_with_the_leaders_title(self):
        r = scenario([delegate(title="Add ok file"), done()], [OK])
        # the workspace is deleted after the run, so check the recorded `git show --stat` line
        stat = r.of_type("commit")[0]["stat"]
        self.assertIn("round 1: Add ok file", stat)

    def test_executor_reasoning_effort_and_sandbox_are_passed(self):
        r = scenario([delegate(), done()], [OK], args=["--executor-effort", "low"])
        argv = r.calls_of("executor")[0]["argv"]
        self.assertIn("model_reasoning_effort=low", argv)
        self.assertEqual(argv[argv.index("--sandbox") + 1], "workspace-write")

    def test_executor_speed_maps_to_service_tier(self):
        std = scenario([delegate(), done()], [OK]).calls_of("executor")[0]["argv"]
        fast = scenario([delegate(), done()], [OK], args=["--executor-speed", "fast"]).calls_of("executor")[0]["argv"]
        self.assertIn("service_tier=default", std)
        self.assertIn("service_tier=priority", fast)

    def test_models_and_leader_effort_are_passed(self):
        r = scenario([delegate(), done()], [OK], args=["--leader-model", "opus", "--leader-effort", "high",
                                                       "--executor-model", "gpt-6-luna", "--executor-effort", "ultra"])
        lead = r.calls_of("leader")[0]["argv"]
        self.assertEqual(lead[lead.index("--model") + 1], "opus")
        self.assertEqual(lead[lead.index("--effort") + 1], "high")
        ex = r.calls_of("executor")[0]["argv"]
        self.assertEqual(ex[ex.index("-m") + 1], "gpt-6-luna")
        self.assertIn("model_reasoning_effort=ultra", ex)

    def test_leader_effort_flag_absent_by_default(self):
        self.assertNotIn("--effort", scenario([delegate(), done()], [OK]).calls_of("leader")[0]["argv"])

    def test_network_setting_is_explicit_in_both_directions(self):
        base = scenario([delegate(), done()], [OK]).calls_of("executor")[0]["argv"]
        net = scenario([delegate(), done()], [OK], args=["--executor-network"]).calls_of("executor")[0]["argv"]
        self.assertIn("sandbox_workspace_write.network_access=false", base)
        self.assertNotIn("sandbox_workspace_write.network_access=true", base)
        self.assertIn("sandbox_workspace_write.network_access=true", net)

    def test_leader_has_only_read_tools_and_ignores_external_tools_and_settings(self):
        lead = scenario([done()], seed={"ok.txt": "x"}).calls_of("leader")[0]["argv"]
        self.assertEqual(lead[lead.index("--tools") + 1], "Read,Grep,Glob")
        self.assertEqual(lead[lead.index("--permission-mode") + 1], "default")
        self.assertIn("--strict-mcp-config", lead)
        self.assertEqual(lead[lead.index("--setting-sources") + 1], "")

    def test_missing_goal_file_exits_nonzero(self):
        r = scenario([done()], goal=False)
        self.assertNotEqual(r.proc.returncode, 0)
        self.assertIn("goal file not found", r.proc.stderr)


if __name__ == "__main__":
    unittest.main()
