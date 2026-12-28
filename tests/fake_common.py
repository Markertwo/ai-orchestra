import json
import os


def next_index(who):
    """Per-role call counter persisted in FAKE_STATE (each call is a fresh process)."""
    path = os.environ["FAKE_STATE"]
    state = {}
    if os.path.exists(path):
        state = json.load(open(path, encoding="utf-8"))
    idx = state.get(who, 0)
    state[who] = idx + 1
    json.dump(state, open(path, "w", encoding="utf-8"))
    return idx


def log_call(entry):
    with open(os.environ["FAKE_LOG"], "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")
