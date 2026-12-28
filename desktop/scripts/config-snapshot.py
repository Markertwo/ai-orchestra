"""AT09: parse TOML and measure only keys Orchestra can affect; never print values."""
import argparse
import hashlib
import json
import pathlib
import sys
import time
import tomllib

POLICY_KEYS = {
    "model", "model_provider", "model_reasoning_effort", "model_reasoning_summary",
    "service_tier", "approval_policy", "approvals_reviewer", "sandbox_mode", "permissions", "network_access",
    "writable_roots", "exclude_tmpdir_env_var", "exclude_slash_tmp",
}
MCP_POLICY_KEYS = {"enabled", "default_tools_approval_mode", "approval_mode", "required"}
FEATURE_KEYS = {
    "multi_agent", "multi_agent_v2", "apps", "browser_use", "browser_use_external",
    "browser_use_full_cdp_access", "computer_use",
}


def leaves(value, table=()):
    for key, item in value.items():
        if isinstance(item, dict):
            yield from leaves(item, (*table, key))
        else:
            yield table, key, item


def read(file):
    if str(file) == "-":
        return tomllib.loads(sys.stdin.read())
    if not file.exists():
        return {}
    return tomllib.loads(file.read_text(encoding="utf-8-sig"))


def digest(value):
    encoded = json.dumps(value, sort_keys=True, default=str).encode()
    return hashlib.sha256(encoded).hexdigest()


def orchestra_key(table, key):
    if len(table) == 2 and table[0] == "projects" and key == "trust_level":
        return True
    local = table[2:] if len(table) >= 2 and table[0] == "profiles" else table
    if not local:
        return key in POLICY_KEYS
    if local[0] == "features":
        return key in FEATURE_KEYS
    if local == ("agents",):
        return key in {"enabled", "max_threads"}
    if local == ("notice",):
        return key == "hide_rate_limit_model_nudge"
    if local[0] == "mcp_servers":
        return key in MCP_POLICY_KEYS
    return local == ("sandbox_workspace_write",) and key in POLICY_KEYS


def scope(file):
    result = {}
    for table, key, value in leaves(read(file)):
        if orchestra_key(table, key):
            result[json.dumps([list(table), key], ensure_ascii=False)] = digest(value)
    return result


def observe(file, seconds):
    previous = {(table, key): digest(value) for table, key, value in leaves(read(file))}
    started = time.time()
    changes = []
    while time.time() - started < seconds:
        time.sleep(min(2, max(0, seconds - (time.time() - started))))
        current = {(table, key): digest(value) for table, key, value in leaves(read(file))}
        changed = sorted(key for key in previous.keys() | current.keys() if previous.get(key) != current.get(key))
        if changed:
            changes.append({"at": time.time(), "keys": [{"table": list(t), "key": k} for t, k in changed]})
        previous = current
    return {"startedAtUnix": started, "seconds": seconds, "changes": changes, "valuesRecorded": False}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["scope", "observe", "trust"])
    parser.add_argument("--file", type=pathlib.Path, default=pathlib.Path.home() / ".codex/config.toml")
    parser.add_argument("--seconds", type=int, default=180)
    parser.add_argument("--out", type=pathlib.Path)
    args = parser.parse_args()
    if args.mode == "observe":
        result = observe(args.file, args.seconds)
    elif args.mode == "trust":
        result = [key for key in read(args.file).get("projects", {}) if "ai-orchestra" in key.lower()]
    else:
        result = scope(args.file)
    text = json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text, encoding="utf-8")
    else:
        print(text)


if __name__ == "__main__":
    main()
