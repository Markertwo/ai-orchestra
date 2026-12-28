"""Headless agents must not inherit channels outside the workspace sandbox."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ORCH = Path(__file__).resolve().parent.parent / "orchestra" / "orchestrate.py"
spec = importlib.util.spec_from_file_location("orchestrate_boundaries", ORCH)
orchestrate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(orchestrate)


class Boundaries(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(d.cleanup)
        self.ws = Path(d.name)
        self.opts = SimpleNamespace(executor_cmd="", hide_verify=False, executor_sandbox="workspace-write",
                                    executor_effort="low", executor_speed="standard", executor_model="",
                                    executor_network=False, executor_timeout=10)
        self.calls = []
        self.mcp = (0, json.dumps([{"name": "docs", "enabled": True}, {"name": "off", "enabled": False}]), "")
        self.features = (0, "apps stable true\nplugins experimental true\ncomputer_use experimental false\n"
                             "an_unrelated_feature stable true\n", "")

    def run_cli(self, cmd, cwd, **kwargs):
        self.calls.append(cmd)
        if cmd[1:] == ["mcp", "list", "--json"]:
            return self.mcp
        if cmd[1:] == ["features", "list"]:
            return self.features
        self.assertIn("exec", cmd, cmd)
        Path(cmd[cmd.index("-o") + 1]).write_text("finished", encoding="utf-8")
        return 0, '{"type":"turn.completed","usage":{}}\n', ""

    def execute(self):
        with patch.object(orchestrate, "cmd_prefix", return_value=["codex"]), \
                patch.object(orchestrate, "run", side_effect=self.run_cli):
            return orchestrate.run_executor(self.ws, "test", "", self.opts, self.ws, 1, lambda *a, **kw: None)

    def assert_refused(self):
        with self.assertRaises(RuntimeError):
            self.execute()
        self.assertFalse(any("exec" in cmd for cmd in self.calls), "no executor may run with an unknown boundary")

    def test_enabled_external_channels_are_disabled_on_the_executor_command(self):
        self.assertTrue(self.execute()[0])
        cmd = self.calls[-1]
        self.assertIn('mcp_servers.docs={command="cmd", enabled=false}', cmd)
        self.assertIn("features.apps=false", cmd)
        self.assertIn("features.plugins=false", cmd)
        self.assertFalse(any("mcp_servers.off" in arg for arg in cmd))
        self.assertNotIn("features.computer_use=false", cmd)
        self.assertNotIn("features.an_unrelated_feature=false", cmd)

    def test_a_failed_mcp_query_prevents_the_executor_from_starting(self):
        self.mcp = (1, "", "configuration error")
        self.assert_refused()

    def test_an_unreadable_mcp_list_prevents_the_executor_from_starting(self):
        for output in ("not json", "{}", '["unexpected"]', '[{"enabled":true}]'):
            with self.subTest(output=output):
                self.calls.clear()
                self.mcp = (0, output, "")
                self.assert_refused()

    def test_a_server_name_that_cannot_be_overridden_safely_is_refused(self):
        self.mcp = (0, '[{"name":"a.b","enabled":true}]', "")
        self.assert_refused()

    def test_a_failed_feature_query_prevents_the_executor_from_starting(self):
        self.features = (1, "", "configuration error")
        self.assert_refused()

    def test_an_unreadable_feature_list_prevents_the_executor_from_starting(self):
        self.features = (0, "unexpected output", "")
        self.assert_refused()

    def test_explicit_test_program_overrides_do_not_probe_the_real_cli(self):
        self.opts.executor_cmd = "stand-in"
        self.assertTrue(self.execute()[0])
        self.assertEqual(len(self.calls), 1)
        self.assertIn("exec", self.calls[0])


if __name__ == "__main__":
    unittest.main()
