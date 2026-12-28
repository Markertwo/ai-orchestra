"""Fake `codex exec` for orchestrator tests (same contract: prompt on stdin, -C dir, -o file).

Script file: {"executor": [call0, call1, ...]}, last entry repeats.
Entry fields: mode, write ({filename: content} created in the -C directory), tokens, sleep.
Modes: "ok" | "exit1" | "no_completed" | "no_sidecar" | "sleep".
"""
import json
import os
import sys
import time

from fake_common import next_index, log_call

prompt = sys.stdin.read()
argv = sys.argv[1:]
idx = next_index("executor")
log_call({"who": "executor", "idx": idx, "argv": argv, "prompt": prompt})
entries = json.load(open(os.environ["FAKE_SCRIPT"], encoding="utf-8"))["executor"]
e = entries[min(idx, len(entries) - 1)]
mode = e.get("mode", "ok")
workdir = argv[argv.index("-C") + 1]
sidecar = argv[argv.index("-o") + 1]

if mode == "sleep":
    time.sleep(e.get("sleep", 30))
if mode == "sleep_with_child":
    # like npm's codex.cmd: a wrapper that starts a child which inherits our stdout/stderr pipes
    import subprocess
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    with open(os.environ["FAKE_CHILD_PID"], "w") as f:
        f.write(str(child.pid))
    time.sleep(60)
if mode == "exit1":
    print("fake executor failed", file=sys.stderr)
    sys.exit(1)
if e.get("delay"):
    time.sleep(e["delay"])

for name, content in e.get("write", {}).items():
    with open(os.path.join(workdir, name), "w", encoding="utf-8") as f:
        f.write(content)

msg = e.get("report", "fake report")
events = [{"type": "thread.started", "thread_id": "t"}, {"type": "turn.started"},
          {"type": "item.completed", "item": {"id": "i0", "type": "agent_message", "text": msg}}]
if e.get("activity"):
    changes = [{"path": os.path.join(workdir, n), "kind": "add"} for n in e.get("write", {})]
    events += [
        {"type": "item.started", "item": {"id": "i1", "type": "command_execution", "command": "python -m unittest",
                                          "aggregated_output": "", "exit_code": None, "status": "in_progress"}},
        {"type": "item.completed", "item": {"id": "i1", "type": "command_execution", "command": "python -m unittest",
                                            "aggregated_output": "OK\n", "exit_code": 0, "status": "completed"}},
        {"type": "item.completed", "item": {"id": "i2", "type": "file_change", "changes": changes,
                                            "status": "completed"}}]
    if e["activity"] == "wrapped":
        # real Codex on Windows reports commands wrapped like this (note the doubled backslashes)
        wrapped = r'"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command ' + "'python -m pytest -q'"
        events += [
            {"type": "item.started", "item": {"id": "i3", "type": "command_execution", "command": wrapped,
                                              "aggregated_output": "", "exit_code": None, "status": "in_progress"}},
            {"type": "item.completed", "item": {"id": "i3", "type": "command_execution", "command": wrapped,
                                                "aggregated_output": "1 passed\n", "exit_code": 1, "status": "failed"}}]
if mode != "no_completed":
    events.append({"type": "turn.completed",
                   "usage": {"input_tokens": e.get("tokens", 100), "output_tokens": 0}})
for ev in events:
    print(json.dumps(ev))
if mode != "no_sidecar":
    with open(sidecar, "w", encoding="utf-8") as f:
        f.write(msg)
