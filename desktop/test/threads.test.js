'use strict';
require('../scripts/test-sandbox').root();
// Conversations: runs sent one after another in the same workspace are one entry of the list; opening one and sending a message
// carries on, with new terminals told what came before.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listThreads, threadDigest, runSettings } = require('../src/history');
const { TerminalManager } = require('../src/terminal-manager');
const { sessionDirForTest } = require('./hook-fixtures');
const { setup, delegate, done, worker } = require('./helpers');

const T = { timeout: 120000 };
const ev = (type, extra = {}) => JSON.stringify({ v: 1, type, ...extra }) + '\n';

function makeRun(root, id, { goal, thread, workspace = 'C:\\proj\\alpha', status = 'done', ageSec = 0, report = null, state = null } = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'log.jsonl');
  fs.writeFileSync(file, ev('run_started', { goal, workspace, ...(thread ? { thread_id: thread } : {}) }) + ev('run_finished', { status }));
  const t = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(file, t, t);
  if (report) { fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report)); fs.writeFileSync(path.join(dir, 'report.md'), '# r'); }
  if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
}

test('list: runs of one thread are one conversation, newest first; a run without a thread id is a conversation of its own', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-thr-'));
  makeRun(root, '20260101-000001', { goal: 'build the parser', thread: '20260101-000001', ageSec: 900 });
  makeRun(root, '20260101-000002', { goal: 'add a CLI flag', thread: '20260101-000001', ageSec: 600 });
  makeRun(root, '20260101-000003', { goal: 'old style run', ageSec: 300, workspace: 'D:\\other\\beta\\' });
  makeRun(root, '20260101-000004', { goal: 'now fix the flag', thread: '20260101-000001', status: 'stopped', ageSec: 100 });
  const list = listThreads(root);
  assert.deepEqual(list.map((t) => t.id), ['20260101-000001', '20260101-000003']);
  const t = list[0];
  assert.equal(t.title, 'build the parser', 'named after its first request');
  assert.equal(t.lastGoal, 'now fix the flag');
  assert.equal(t.runCount, 3);
  assert.equal(t.status, 'stopped', 'the state of the latest request');
  assert.equal(t.latestRunId, '20260101-000004');
  assert.deepEqual(t.runIds, ['20260101-000001', '20260101-000002', '20260101-000004'], 'oldest first');
  assert.equal(t.folder, 'alpha');
  assert.equal(list[1].folder, 'beta', 'a trailing slash does not hide the folder name');
  assert.equal(list[1].runCount, 1);
  assert.deepEqual(listThreads(path.join(root, 'missing')), []);
  assert.equal(listThreads(root, 1).length, 1);
});

test('a thread id that is not a plain id is ignored (the run stands alone)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-thr-'));
  makeRun(root, '20260101-000001', { goal: 'x', thread: '../../etc' });
  assert.equal(listThreads(root)[0].id, '20260101-000001');
});

test('digest: what the earlier requests asked and delivered, from the app\'s own reports; bad ids refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-thr-'));
  const rep = (goal, files, summary) => ({ v: 1, goal, status: 'done', outcome: 'done', verdict: { code: 'accepted', title: '已验收' }, leadSummary: summary, changes: { files: files.map((p) => ({ path: p })) } });
  makeRun(root, '20260101-000001', { goal: 'build the parser', thread: 't1', ageSec: 300, report: rep('build the parser\nwith tests', ['parser.py', 'test_parser.py'], 'parser done and tested') });
  makeRun(root, '20260101-000002', { goal: 'no report here', thread: 't1', status: 'stopped', ageSec: 200 });
  makeRun(root, '20260101-000003', { goal: 'another conversation', thread: 't2', ageSec: 100 });
  const d = threadDigest(root, 't1');
  assert.match(d, /Earlier request 1 of 2[\s\S]*build the parser\nwith tests/);
  assert.match(d, /Files changed: parser\.py, test_parser\.py/);
  assert.match(d, /parser done and tested/);
  assert.match(d, /Earlier request 2 of 2[\s\S]*no report here[\s\S]*stopped \(no delivery report\)/);
  assert.doesNotMatch(d, /another conversation/);
  assert.equal(threadDigest(root, 'nothing-here'), '');
  assert.throws(() => threadDigest(root, '../x'), /invalid thread id/);
  const long = threadDigest(root, 't1', { maxChars: 120 });
  assert.ok(long.length < 200 && /left out/.test(long), 'a long conversation is cut from the old end');
});

test('settings: a run\'s workspace, team and limits can be read back; a run without a saved state gives null', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-thr-'));
  const roles = { lead: { engine: 'claude', model: 'opus', effort: 'high', speed: 'standard' }, worker: { engine: 'codex', model: '', effort: 'medium', speed: 'fast', network: true } };
  makeRun(root, '20260101-000001', { goal: 'x', state: { config: { workspace: 'C:\\w', verify: 'pytest', hideVerify: true, maxRounds: 7, maxTokens: 50000, roles, threadId: 'tt' } } });
  makeRun(root, '20260101-000002', { goal: 'y' });
  const s = runSettings(root, '20260101-000001');
  assert.equal(s.workspace, 'C:\\w');
  assert.equal(s.verify, 'pytest', 'the person\'s own window gets their own verify command back');
  assert.equal(s.hideVerify, true);
  assert.equal(s.maxRounds, 7);
  assert.equal(s.threadId, 'tt');
  assert.deepEqual(s.roles, roles);
  assert.equal(runSettings(root, '20260101-000002'), null);
  assert.throws(() => runSettings(root, '../x'), /invalid run id/);
});

test('a follow-up in a conversation: the lead of a new run is told what came before, and the run joins the thread', T, async () => {
  const h = await setup({
    script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('ok', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
    conductor: { threadId: 'conv-1', earlier: '### Earlier request 1 of 1\nRequest: build the parser\nOutcome: 已验收' },
  });
  try {
    assert.equal((await h.conductor.run()).status, 'done');
    const started = h.of('run_started')[0];
    assert.equal(started.thread_id, 'conv-1');
    assert.equal(started.continued, true);
    const first = h.prompts().find((p) => p.role === 'lead' && p.prompt).prompt;
    assert.match(first, /EARLIER IN THIS CONVERSATION/);
    assert.match(first, /<<<UNTRUSTED earlier-work [0-9a-f]+>>>[\s\S]*Request: build the parser[\s\S]*<<<END/, 'background is wrapped as data');
    assert.ok(first.indexOf('EARLIER IN THIS CONVERSATION') < first.indexOf('GOAL:'), 'it comes before the new goal');
    const st = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'state.json'), 'utf8'));
    assert.equal(st.config.threadId, 'conv-1');
  } finally { h.cleanup(); }
});

test('a run that is not a follow-up names its own conversation and its lead is told nothing about earlier work', T, async () => {
  const h = await setup({ script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('ok', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] } });
  try {
    await h.conductor.run();
    const started = h.of('run_started')[0];
    assert.equal(started.thread_id, h.conductor.runId, 'the first request names the conversation');
    assert.equal(started.continued, false);
    assert.doesNotMatch(h.prompts().find((p) => p.role === 'lead' && p.prompt).prompt, /EARLIER IN THIS CONVERSATION/);
  } finally { h.cleanup(); }
});

test('manager: a bad thread id is refused before anything starts', T, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-thr-'));
  const m = new TerminalManager({ runsDir: path.join(tmp, 'runs'), sessionsDir: sessionDirForTest(tmp) });
  const base = { workspace: tmp, goal: 'g', lead: { engine: 'claude' }, worker: { engine: 'codex' } };
  for (const bad of ['../x', 5, {}, 'a/b']) await assert.rejects(() => m.startRun({ ...base, threadId: bad }), /invalid thread id/, String(bad));
  assert.equal(m.running, false);
  assert.ok(!m.launching, 'nothing is being launched');
});
