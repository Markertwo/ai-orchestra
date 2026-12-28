"""Fake `claude -p` for orchestrator tests.

Behaviour comes from the JSON file named by FAKE_SCRIPT: {"leader": [call0, call1, ...]}.
The last entry repeats once the list is exhausted. Call counts live in FAKE_STATE.
Every call (argv + stdin prompt) is appended to FAKE_LOG.

Entry fields: decision, summary, task, title, approved, cost, and optionally
`mode`: "garbage" | "no_structured" | "crash" | "is_error".
"""
import json
import os
import sys

from fake_common import next_index, log_call

prompt = sys.stdin.read()
idx = next_index("leader")
log_call({"who": "leader", "idx": idx, "argv": sys.argv[1:], "prompt": prompt})
entries = json.load(open(os.environ["FAKE_SCRIPT"], encoding="utf-8"))["leader"]
e = entries[min(idx, len(entries) - 1)]
mode = e.get("mode", "ok")
if e.get("sleep"):
    import time
    time.sleep(e["sleep"])

if mode == "crash":
    print("fake leader crashed", file=sys.stderr)
    sys.exit(1)
if mode == "garbage":
    print("this is not json")
    sys.exit(0)

# like the real CLI, total_cost_usd is cumulative over the resumed session
cumulative = sum(entries[min(i, len(entries) - 1)].get("cost", 0.01) for i in range(idx + 1))
result = {"type": "result", "is_error": mode == "is_error", "session_id": "sess-fake",
          "total_cost_usd": cumulative, "result": "boom" if mode == "is_error" else "ok"}
if mode != "no_structured" and mode != "is_error":
    result["structured_output"] = {
        "decision": e.get("decision", "delegate"), "summary": e.get("summary", "s"),
        "task": e.get("task", "do the thing"), "title": e.get("title", "t"),
        "approved": e.get("approved", False)}
print(json.dumps(result))
