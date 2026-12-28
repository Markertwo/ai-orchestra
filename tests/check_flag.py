"""Verify command used by the tests: passes iff ok.txt exists in the current directory."""
import os
import sys

if os.path.exists("ok.txt"):
    print("flag present")
    sys.exit(0)
print("ok.txt is missing")
sys.exit(1)
