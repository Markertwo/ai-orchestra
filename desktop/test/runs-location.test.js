'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { runsLocation } = require('../src/runs-location');

const repoRoot = path.join('C:', 'code', 'orchestra'), userData = path.join('C:', 'profile');

test('from source, run records stay beside the code', () => {
  assert.equal(runsLocation({ env: {}, packaged: false, repoRoot, userData }), path.join(repoRoot, 'runs'));
});

test('a packaged app keeps run records in its profile, not in its installation folder', () => {
  const resources = path.join('C:', 'Program Files', 'AIOrchestra', 'resources', 'app');
  const chosen = runsLocation({ env: {}, packaged: true, repoRoot: resources, userData });
  assert.equal(chosen, path.join(userData, 'runs'));
  assert.ok(path.relative(resources, chosen).startsWith('..'));
});

test('an explicit folder wins in both cases, and the smoke hook wins over it', () => {
  for (const packaged of [false, true]) {
    assert.equal(runsLocation({ env: { ORCH_RUNS_DIR: 'D:\runs' }, packaged, repoRoot, userData }), 'D:\runs');
    assert.equal(runsLocation({ env: { ORCH_RUNS_DIR: 'D:\runs', ORCH_SMOKE_RUNS: 'E:\smoke' }, packaged, repoRoot, userData }), 'E:\smoke');
  }
});
