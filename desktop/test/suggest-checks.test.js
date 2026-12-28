'use strict';
require('../scripts/test-sandbox').root();
// The verify commands a project defines (workspace-files.suggestChecks): offered to the person as one-click buttons and to the lead
// when no verify command is set. From the runs of 2026-11-16..22: a Python project with its own .venv, a one-step check
// tools/check.py named in its README and unittest files in tools/tests was offered nothing, so no check ever ran.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { suggestChecks } = require('../src/workspace-files');

function project(files) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-checks-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws, rel), content);
  }
  return ws;
}
const venvPython = process.platform === 'win32' ? '.venv\\Scripts\\python.exe' : '.venv/bin/python';
const venvFile = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';

test('a Python project with its own venv, a check script named in its README and tests in tools/tests gets both, run by its venv', () => {
  const ws = project({
    [venvFile]: '', 'README.md': '验收：`.venv\\Scripts\\python tools\\check.py`', 'tools/check.py': '', 'tools/tests/test_a1_core.py': '', 'tools/build.py': '',
  });
  try {
    const checks = suggestChecks(ws, 8);
    assert.deepEqual(checks.map((c) => c.command), [`${venvPython} tools/check.py`, `${venvPython} -m unittest discover -s tools/tests -q`]);
    assert.match(checks[0].why, /README 里写明的验收方式/);
    assert.match(checks[0].why, /\.venv/);
    assert.equal(suggestChecks(ws).length, 2, 'the window\'s shorter list has them too');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('without a venv, plain python; a check script not named in the README is still offered; a top-level tests/ stays found', () => {
  const ws = project({ 'check.py': '', 'tests/test_x.py': '', 'scripts/verify.py': '' });
  try {
    assert.deepEqual(suggestChecks(ws, 8).map((c) => c.command), ['python check.py', 'python scripts/verify.py', 'python -m unittest discover -s tests -q']);
    assert.doesNotMatch(suggestChecks(ws, 8)[0].why, /README/);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('pytest runs with the project venv; npm projects are unchanged; a file named tests is not a folder', () => {
  const ws = project({ [venvFile]: '', 'pytest.ini': '', 'web/package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'node --test' } }), 'tests': 'not a folder' });
  try {
    assert.deepEqual(suggestChecks(ws, 8).map((c) => c.command), [`${venvPython} -m pytest -q`, 'npm --prefix web run lint', 'npm --prefix web test']);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

// Another project (4 of the last 30 runs): its dataset check is tools/validate.py (offline unless --online), next to tools/build.py; nothing
// was offered, and its Lead tried to run the validator itself.
test('a project validator tools/validate.py is offered; a build script beside it is not', () => {
  const ws = project({ 'tools/validate.py': '', 'tools/build.py': '', 'data/items.json': '[]' });
  try {
    assert.deepEqual(suggestChecks(ws, 8).map((c) => c.command), ['python tools/validate.py']);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});
