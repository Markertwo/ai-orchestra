"""The orchestrator's own git commits: they must not depend on the repository's hooks or signing, and a commit that did
not happen must never be reported as one.

    python -m unittest discover -s tests -v
"""
import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path

ORCH = Path(__file__).resolve().parent.parent / "orchestra" / "orchestrate.py"
spec = importlib.util.spec_from_file_location("orchestrate", ORCH)
orchestrate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(orchestrate)


def sh(ws, *args):
    return subprocess.run(["git", *args], cwd=ws, capture_output=True, text=True, check=True).stdout.strip()


class Commits(unittest.TestCase):
    def repo(self):
        d = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(d.cleanup)
        ws = Path(d.name)
        orchestrate.ensure_repo(ws)
        return ws

    def test_failing_hook_and_forced_signing_do_not_make_a_commit_vanish(self):
        ws = self.repo()
        hook = ws / ".git" / "hooks" / "pre-commit"
        hook.write_text("#!/bin/sh\necho lint failed >&2\nexit 1\n", encoding="utf-8")
        hook.chmod(0o755)
        sh(ws, "config", "commit.gpgsign", "true")
        sh(ws, "config", "gpg.program", "definitely-not-a-program")
        before = sh(ws, "rev-parse", "--short", "HEAD")
        (ws / "w.txt").write_text("work", encoding="utf-8")
        sha, stat, diff = orchestrate.commit_round(ws, 1, "Add w")
        self.assertNotEqual(sha, before, "a real new commit, not the old HEAD")
        self.assertEqual(sha, sh(ws, "rev-parse", "--short", "HEAD"))
        self.assertIn("+work", diff)
        self.assertEqual(sh(ws, "status", "--porcelain"), "")

    def test_a_commit_that_fails_for_good_is_an_error(self):
        ws = self.repo()
        (ws / "w.txt").write_text("work", encoding="utf-8")
        (ws / ".git" / "index.lock").write_text("", encoding="utf-8")      # another git process "holds" the repository
        with self.assertRaises(RuntimeError) as cm:
            orchestrate.commit_round(ws, 1, "x")
        self.assertIn("git commit failed", str(cm.exception))

    def test_nothing_changed_is_reported_as_nothing(self):
        ws = self.repo()
        self.assertEqual(orchestrate.commit_round(ws, 1, "x"), ("", "no file changes", ""))

    def test_long_diff_keeps_its_beginning(self):
        ws = self.repo()
        (ws / "a.txt").write_text("FIRST-MARKER\n" + "x" * 20000, encoding="utf-8")
        (ws / "z.txt").write_text("LAST-MARKER\n" + "y" * 20000, encoding="utf-8")
        _, stat, diff = orchestrate.commit_round(ws, 1, "big")
        self.assertIn("FIRST-MARKER", diff)
        self.assertNotIn("LAST-MARKER", diff)
        self.assertIn("diff truncated", diff)
        self.assertIn("z.txt", stat)


if __name__ == "__main__":
    unittest.main()
