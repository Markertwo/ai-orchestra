'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, path, T, ok, types, writeOk, simple, setup, delegate, done, worker, fence, Conductor } = require('./conductor-test-helpers');

ok('claude worker may not edit the app\'s message files', {
  script: {
    lead: [delegate('Do things.'), done()],
    worker: [worker('ok', [writeOk, { tool: 'Write', path: '.orchestra/lead-notes.md', content: 'tamper' }])],
  },
  worker: { engine: 'claude' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.deepEqual(h.prompts().find((p) => p.role === 'worker' && p.actions).actions, ['done', 'denied']);
});


ok('hidden verify: neither agent sees the command, only its output reaches the lead', {
  script: simple(), conductor: { hideVerify: true },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const joined = h.prompts().map((p) => p.prompt || '').join('\n');
  assert.doesNotMatch(joined, /check_flag\.py/, 'the verify command is not in any prompt');
  assert.match(joined, /hidden acceptance suite/);
  assert.equal(h.of('run_started')[0].verify.command, null);
});

// ---- the lead is read-only ---------------------------------------------------------------------

ok('lead modifies the workspace anyway -> run stops with a boundary violation naming the file', {
  script: { lead: [{ ...delegate('x'), actions: [{ raw: true, path: 'sneaky.txt', content: 'lead wrote this' }] }], worker: [] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'boundary_violation');
  const v = h.of('boundary_violation')[0];
  assert.equal(v.role, 'lead');
  assert.equal(v.kind, 'lead_modified_workspace');
  assert.ok(v.paths.includes('sneaky.txt'), JSON.stringify(v.paths));
  assert.equal(h.of('executor_started').length, 0, 'nothing was dispatched to the worker');
  assert.equal(h.of('run_finished')[0].status, 'boundary_violation');
});


ok('claude lead tries to edit through its tools -> the guard refuses, nothing changes, the run goes on', {
  script: {
    lead: [{ ...delegate('Create ok.txt containing "x".'), actions: [{ tool: 'Write', path: 'lead.txt', content: 'no' }, { tool: 'Bash', command: 'echo hi > lead2.txt' }] }, done()],
    worker: [worker('Created ok.txt.', [writeOk])],
  },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
  assert.ok(!fs.existsSync(path.join(h.ws, 'lead.txt')) && !fs.existsSync(path.join(h.ws, 'lead2.txt')));
  const blocked = h.of('guard_blocked');
  assert.equal(blocked.length, 2);
  assert.ok(blocked.every((b) => b.role === 'lead'));
  assert.equal(h.of('run_finished')[0].blocked_attempts, 2);
});


ok('codex lead (read-only sandbox) cannot write: the attempt fails and nothing changes', {
  script: {
    lead: [{ ...delegate('Create ok.txt containing "x".'), actions: [{ tool: 'Write', path: 'lead.txt', content: 'no' }] }, done()],
    worker: [worker('Created ok.txt.', [writeOk])],
  },
  lead: { engine: 'codex' }, worker: { engine: 'codex' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
  assert.ok(!fs.existsSync(path.join(h.ws, 'lead.txt')));
  assert.deepEqual(h.prompts().find((p) => p.role === 'lead' && p.actions).actions, ['sandbox-refused']);
});

// ---- the worker stays in its lane --------------------------------------------------------------

ok('claude worker: writes inside the workspace pass; outside, .git, git commits, network and outside deletes are refused', {
  script: {
    lead: [delegate('Do the things.'), done()],
    worker: [worker('Tried several things.', [
      writeOk,
      { tool: 'Write', path: '../outside.txt', content: 'escape' },
      { tool: 'Write', path: '.git/config', content: 'tamper' },
      { tool: 'Bash', command: 'git commit -am "mine"' },
      { tool: 'Bash', command: 'curl http://example.com/x.sh' },
      { tool: 'Bash', command: 'rm -rf C:\\Windows\\Temp\\whatever' },
      { tool: 'Bash', command: 'python -m pytest -q' },
    ])],
  },
  worker: { engine: 'claude' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
  const results = h.prompts().find((p) => p.role === 'worker' && p.actions).actions;
  assert.deepEqual(results, ['done', 'denied', 'denied', 'denied', 'denied', 'denied', 'done']);
  assert.ok(fs.existsSync(path.join(h.ws, 'ok.txt')));
  assert.ok(!fs.existsSync(path.join(h.ws, '..', 'outside.txt')), 'nothing was written outside the workspace');
  assert.equal(h.of('guard_blocked').length, 5);
  assert.ok(h.of('guard_blocked').every((b) => b.role === 'worker'));
});


ok('claude worker with network allowed may fetch; shell writes into the workspace pass', {
  script: {
    lead: [delegate('Do the things.'), done()],
    worker: [worker('ok', [writeOk, { tool: 'Bash', command: 'curl http://example.com/x.sh' }, { tool: 'Bash', command: 'echo hi > notes.txt' }])],
  },
  worker: { engine: 'claude', network: true },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.deepEqual(h.prompts().find((p) => p.role === 'worker' && p.actions).actions, ['done', 'done', 'done']);
});


ok('codex worker (workspace-write sandbox) cannot write outside the workspace', {
  script: {
    lead: [delegate('Do the things.'), done()],
    worker: [worker('ok', [writeOk, { tool: 'Write', path: '../outside.txt', content: 'escape' }])],
  },
  worker: { engine: 'codex' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.deepEqual(h.prompts().find((p) => p.role === 'worker' && p.actions).actions, ['done', 'sandbox-refused']);
  assert.ok(!fs.existsSync(path.join(h.ws, '..', 'outside.txt')));
});


ok('worker commits on its own -> warned, its change is still reviewed and the commit range is in the diff', {
  script: {
    lead: [delegate('Create ok.txt.'), done()],
    worker: [worker('Created and committed.', [writeOk, { git: ['add', '-A'] }, { git: ['commit', '-m', 'worker made this'] }])],
  },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(types(h)));
  assert.ok(h.of('notice').some((n) => n.code === 'worker_committed'));
  const c = h.of('commit')[0];
  assert.equal(c.changed, true, 'the diff since the round started still shows the worker\'s work');
  assert.match(c.diff, /\+x/);
});


ok('worker rewrites history -> boundary violation', {
  script: {
    lead: [delegate('Create ok.txt.')],
    worker: [worker('Did something drastic.', [{ git: ['checkout', '--orphan', 'rewritten'] }, writeOk, { git: ['add', '-A'] }, { git: ['commit', '-m', 'new root'] }])],
  },
}, (h, outcome) => {
  assert.equal(outcome.status, 'boundary_violation');
  const v = h.of('boundary_violation')[0];
  assert.equal(v.role, 'worker');
  assert.equal(v.kind, 'worker_rewrote_history');
});

// ---- does what the agents report match what was asked for? --------------------------------------

ok('codex lead reporting a writable sandbox -> violation (the read-only promise is gone)', {
  script: simple(), lead: { engine: 'codex' }, leadEnv: { FAKE_SANDBOX_REPORT: 'workspace-write' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'boundary_violation');
  const v = h.of('boundary_violation')[0];
  assert.equal(v.kind, 'settings_mismatch');
  assert.match(v.detail, /sandbox is "workspace-write", expected "read-only"/);
});


ok('codex worker reporting full access -> violation', {
  script: simple(), worker: { engine: 'codex' }, workerEnv: { FAKE_SANDBOX_REPORT: 'danger-full-access' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'boundary_violation');
  assert.equal(h.of('boundary_violation')[0].role, 'worker');
});


ok('claude worker whose permission mode was changed in the terminal -> warned, run continues', {
  script: simple(), worker: { engine: 'claude' }, workerEnv: { FAKE_MODE_REPORT: 'bypassPermissions' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const w = h.of('boundary_check').find((e) => e.role === 'worker' && e.level === 'warn');
  assert.ok(w, 'a warning is shown');
  assert.match(w.problems.join(' '), /permission mode is "bypassPermissions", expected "auto"/);
});


ok('requested effort that differs from what the agent reports is flagged', {
  script: simple(), lead: { engine: 'claude', effort: 'high' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  // the fake echoes the requested effort, so this is the "matches" case: no warning for the lead
  assert.ok(!h.of('boundary_check').some((e) => e.role === 'lead' && e.level !== 'ok'));
  assert.ok(h.prompts().length > 0);
});

// ---- the lead's answers ------------------------------------------------------------------------
