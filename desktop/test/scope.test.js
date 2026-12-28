'use strict';
require('../scripts/test-sandbox').root();
// The folders the person allows changes in, held in a real run: the agents are told, a Claude worker's edits elsewhere are
// refused by its guard, and whatever any worker changed elsewhere is put back before the round is committed.
// Real PTYs with the fake agents (see helpers.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, delegate, done, worker } = require('./helpers');

const T = { timeout: 120000 };
const ok = (name, opts, fn) => test(name, T, async () => {
  const h = await setup(opts);
  try { await fn(h, await h.conductor.run()); } finally { h.cleanup(); }
});
const prompts = (h, role) => h.prompts().filter((p) => p.role === role && p.prompt).map((p) => p.prompt);

ok('a Codex worker\'s changes outside the chosen folders are put back before the commit, and the lead is told which', {
  script: {
    lead: [delegate('Add src/a.txt.'), done()],
    worker: [worker('Added src/a.txt; also tidied the README and left notes.txt.', [
      { tool: 'Write', path: 'src/a.txt', content: 'a' }, { raw: true, path: 'README.md', content: 'changed\n' }, { raw: true, path: 'notes.txt', content: 'n' },
    ])],
  },
  verify: '', conductor: { scope: ['src'] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const ws = h.conductor.workspace;
  assert.deepEqual(h.of('run_started')[0].scope, ['src']);
  assert.match(prompts(h, 'lead')[0], /SCOPE \(chosen by the person\): files may be CHANGED only inside src\//);
  assert.match(prompts(h, 'worker')[0], /Change files ONLY inside src\/ \(and \.tmp\/ for throwaway files\)/);
  const n = h.of('notice').find((e) => e.code === 'scope_reverted');
  assert.deepEqual(n.files, ['README.md', 'notes.txt']);
  assert.deepEqual(n.failed, []);
  assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'seed\n', 'a tracked file is back as it was (as git checks it out)');
  assert.equal(fs.existsSync(path.join(ws, 'notes.txt')), false, 'a new file outside is removed');
  assert.equal(fs.readFileSync(path.join(ws, 'src', 'a.txt'), 'utf8'), 'a', 'the work inside stays');
  const commit = h.of('commit')[0];
  assert.match(commit.stat, /src\/a\.txt/);
  assert.doesNotMatch(commit.stat, /README|notes/);
  assert.match(prompts(h, 'lead')[1], /OUTSIDE THE SCOPE: the app put back the worker's changes to README\.md, notes\.txt/);
  assert.equal(fs.existsSync(path.join(ws, '.orchestra', 'scope.json')), false, 'the guard\'s copy is gone after the run');
  assert.deepEqual(h.conductor.snapshot().settings.scope, ['src']);
});

ok('a Claude worker is refused file edits outside the chosen folders by its guard, before anything is written', {
  script: {
    lead: [delegate('Add src/b.txt.'), done()],
    worker: [worker('Added src/b.txt.', [
      { tool: 'Write', path: 'README.md', content: 'no' }, { tool: 'Write', path: 'src/b.txt', content: 'b' }, { tool: 'Write', path: '.tmp/scratch.py', content: 's' },
    ])],
  },
  worker: { engine: 'claude' }, verify: '', conductor: { scope: ['src'] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const ws = h.conductor.workspace;
  assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), 'seed\n');
  assert.equal(fs.readFileSync(path.join(ws, 'src', 'b.txt'), 'utf8'), 'b');
  assert.equal(fs.existsSync(path.join(ws, '.tmp', 'scratch.py')), true, 'throwaway files are allowed');
  assert.equal(h.of('notice').filter((e) => e.code === 'scope_reverted').length, 0, 'nothing to put back: the guard refused it');
  const blocked = h.of('guard_blocked').map((e) => e.detail).join('\n');
  assert.match(blocked, /allows changes only in src\//);
});

// Evaluation 2026-10-29: answering "yes, allow test/" could not change the setting, so the Lead asked again and again while the
// Worker's test edits kept being put back. The person can now change the scope during the run, and the Lead is told.
test('the person widens the scope during the run: later changes are kept, the Lead is told as a message of the person', T, async () => {
  const h = await setup({
    script: {
      lead: [delegate('Add a line to README.'), delegate('Add the line to README again.'), done()],
      worker: [worker('Edited README.', [{ raw: true, path: 'README.md', content: 'first\n' }]), worker('Edited README.', [{ raw: true, path: 'README.md', content: 'second\n' }])],
    },
    verify: '', conductor: { scope: ['src'] },
  });
  try {
    let changed = null;
    h.conductor.on('event', (e) => { if (e.type === 'commit' && e.round === 1 && !changed) changed = h.conductor.changeScope([]); });
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    assert.deepEqual(changed && [changed.changed, changed.scope], [true, []]);
    const ws = h.conductor.workspace;
    assert.deepEqual(h.of('notice').find((e) => e.code === 'scope_reverted').files, ['README.md'], 'round 1: still outside, put back');
    assert.deepEqual(h.of('scope_changed').map((e) => [e.from, e.to]), [[['src'], []]]);
    assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), 'second\n', 'round 2: allowed now, kept');
    assert.ok(prompts(h, 'lead').some((p) => /修改了可改动的文件夹：现在是 整个工作目录（原来是 src\/）/.test(p)), 'the Lead is told');
    assert.deepEqual(h.conductor.snapshot().settings.scope, []);
    assert.deepEqual(h.conductor.changeScope([]).changed, false, 'the same scope again changes nothing');
  } finally { h.cleanup(); }
});

ok('without a scope nothing changes: the whole workspace, no scope text, no scope file', {
  script: { lead: [delegate('Edit the README.'), done()], worker: [worker('Done.', [{ raw: true, path: 'README.md', content: 'new\n' }])] },
  verify: '',
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.deepEqual(h.of('run_started')[0].scope, []);
  assert.doesNotMatch(prompts(h, 'lead')[0], /SCOPE/);
  assert.doesNotMatch(prompts(h, 'worker')[0], /Change files ONLY/);
  assert.equal(fs.readFileSync(path.join(h.conductor.workspace, 'README.md'), 'utf8'), 'new\n');
});
