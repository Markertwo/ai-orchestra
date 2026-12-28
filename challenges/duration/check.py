"""Hidden acceptance checks for the 'duration' challenge. Run with cwd = the workspace.

Prints one line per failed check (this output is all the leader sees), exits 1 on failure.
"""
import importlib
import os
import sys

sys.path.insert(0, os.getcwd())
try:
    mod = importlib.import_module("durations")
except Exception as e:  # noqa: BLE001
    print(f"cannot import durations.py: {type(e).__name__}: {e}")
    sys.exit(1)

failures, total = [], 0


def check(label, fn):
    global total
    total += 1
    try:
        fn()
    except AssertionError as e:
        failures.append(f"{label}: {e}")
    except Exception as e:  # noqa: BLE001
        failures.append(f"{label}: unexpected {type(e).__name__}: {e}")


def parses(text, expected):
    def f():
        got = mod.parse_duration(text)
        assert got == expected and type(got) is int, f"got {got!r} ({type(got).__name__}), expected {expected}"
    check(f"parse_duration({text!r})", f)


def rejects(text, exc=ValueError):
    def f():
        try:
            got = mod.parse_duration(text)
        except exc:
            return
        raise AssertionError(f"should raise {exc.__name__}, returned {got!r}")
    check(f"parse_duration({text!r})", f)


def formats(seconds, expected):
    def f():
        got = mod.format_duration(seconds)
        assert got == expected, f"got {got!r}, expected {expected!r}"
    check(f"format_duration({seconds!r})", f)


for text, exp in [("30s", 30), ("5m", 300), ("2h", 7200), ("1d", 86400), ("1w", 604800),
                  ("1h30m", 5400), ("1h 30m", 5400), ("1H30M", 5400), (" 45s ", 45),
                  ("1.5h", 5400), ("0.5m", 30), ("1w2d3h4m5s", 788645), ("1h0m", 3600),
                  ("0s", 0), ("90m", 5400), ("2.25m", 135), ("1d12h", 129600)]:
    parses(text, exp)

for text in ["", "   ", "90", "h", "1x", "1h2h", "30m1h", "1.5h30m", "1.5s", "0.1s", "-5s",
             "1h-5m", "1 h", "1,5h", "1h30", "abc", "1h 30", "m5"]:
    rejects(text)
rejects(90, TypeError)
rejects(None, TypeError)

for secs, exp in [(0, "0s"), (59, "59s"), (60, "1m"), (3600, "1h"), (5400, "1h30m"),
                  (90061, "1d1h1m1s"), (604800, "1w"), (788645, "1w2d3h4m5s"), (86400, "1d")]:
    formats(secs, exp)


def neg():
    try:
        mod.format_duration(-1)
    except ValueError:
        return
    raise AssertionError("should raise ValueError for negative input")


check("format_duration(-1)", neg)


def roundtrip():
    for n in (0, 1, 59, 60, 61, 3599, 3600, 86399, 86400, 604799, 604800, 1234567):
        back = mod.parse_duration(mod.format_duration(n))
        assert back == n, f"roundtrip {n} -> {mod.format_duration(n)!r} -> {back}"


check("roundtrip", roundtrip)

if failures:
    print(f"{len(failures)} of {total} checks failed:")
    for line in failures:
        print(" -", line)
    sys.exit(1)
print(f"all {total} checks passed")
