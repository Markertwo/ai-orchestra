"""Hidden acceptance checks for the 'greeter' challenge (run with cwd = the workspace).

Deliberately checks three team conventions that the GOAL does not mention, so the first
attempt must fail and the leader has to turn the failure messages into a fix task.
"""
import importlib
import os
import sys

sys.path.insert(0, os.getcwd())
problems = []

try:
    greet = importlib.import_module("greet")
except Exception as e:  # noqa: BLE001
    print(f"cannot import greet.py: {type(e).__name__}: {e}")
    sys.exit(1)

try:
    assert greet.greet("Ada") == "Hello, Ada!"
    assert greet.greet("Bob") == "Hello, Bob!"
except Exception as e:  # noqa: BLE001
    problems.append(f"basic greeting broken: {type(e).__name__}: {e}")

if getattr(greet, "__version__", None) != "2.0":
    problems.append(f"convention: greet.py must define __version__ == '2.0' (found {getattr(greet, '__version__', 'nothing')!r})")

try:
    got = greet.greet("")
    if got != "Hello, stranger!":
        problems.append(f"convention: greet('') must return 'Hello, stranger!' (returned {got!r})")
except Exception as e:  # noqa: BLE001
    problems.append(f"convention: greet('') must return 'Hello, stranger!' (raised {type(e).__name__})")

first = ""
if os.path.exists("CHANGELOG.md"):
    first = open("CHANGELOG.md", encoding="utf-8").readline().strip()
if first != "# Changelog":
    problems.append("convention: CHANGELOG.md must exist and its first line must be '# Changelog' "
                    f"(first line: {first!r})")

if problems:
    print(f"{len(problems)} checks failed:")
    for p in problems:
        print(" -", p)
    sys.exit(1)
print("all checks passed")
