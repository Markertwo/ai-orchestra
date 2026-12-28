'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { listThreads, threadDigest, threadAgents, threadCosts, threadUsage } = require('../src/history');
const { EvidenceArchive } = require('../src/evidence-archive');
const { clearHistoryIndex } = require('../src/history-index');

const tempRoot = require('../scripts/test-sandbox').fixturePath('history-index');
let seq = 0;
function fresh() {
  const root = path.join(tempRoot, `case-${process.pid}-${++seq}`);
  fs.mkdirSync(root, { recursive: true });
  clearHistoryIndex();
  return root;
}
function id(i) { return `20261020-${String(i).padStart(6, '0')}-run`; }
function makeRun(root, n, { thread = `thread-${n}`, workspace = 'C:/projects/alpha', goal = `goal ${n}`, state, report, notes = [], events = [], cost, usage_detail } = {}) {
  const runId = id(n), dir = path.join(root, runId);
  fs.mkdirSync(dir, { recursive: true });
  const rows = [{ type: 'run_started', thread_id: thread, workspace, goal }, ...notes.map((text) => ({ type: 'user_note', text })), ...events];
  if (cost) rows.push({ type: 'run_finished', status: 'done', cost, usage_detail });
  fs.writeFileSync(path.join(dir, 'log.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.utimesSync(path.join(dir, 'log.jsonl'), new Date(Date.UTC(2026, 9, 20, 0, 0, n)), new Date(Date.UTC(2026, 9, 20, 0, 0, n)));
  if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ v: 2, runId, ...state }));
  if (report) {
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report));
    fs.writeFileSync(path.join(dir, 'report.md'), report.markdown || '# delivery report');
  }
  return { id: runId, dir, archive: new EvidenceArchive(dir) };
}
function remove(root) { fs.rmSync(root, { recursive: true, force: true }); clearHistoryIndex(); }

test('history search finds full multiline goals, short Chinese terms, public input and long verified evidence', (t) => {
  const root = fresh(); t.after(() => remove(root));
  const goal = '第一行标题\n' + 'x'.repeat(100) + ' ERROR_7312 C:/very/long/path/NEEDLE';
  const run = makeRun(root, 1, { thread: 'old-thread', goal, notes: ['用户插话中的短词：修复'], events: [{ type: 'verify_result', output: 'hidden acceptance secret' }] });
  run.archive.archive('x'.repeat(25000) + ' 公开回复末尾 长归档关键字 🧪', { logicalId: `${run.id}:reply`, sourceEvent: 'agent_reply', role: 'lead', kind: 'public_reply' });
  assert.equal(listThreads(root, { query: '标题' }).length, 1);
  assert.equal(listThreads(root, { query: 'error_7312' }).length, 1);
  assert.equal(listThreads(root, { query: 'NEEDLE' }).length, 1);
  assert.equal(listThreads(root, { query: '插话中的短词' }).length, 1);
  assert.equal(listThreads(root, { query: '归档关键字' }).length, 1);
  assert.equal(listThreads(root, { query: '🧪' }).length, 1);
  assert.equal(listThreads(root, { query: 'private acceptance body' }).length, 0);
  assert.equal(listThreads(root, { query: 'hidden acceptance secret' }).length, 0);
});

test('older thread remains addressable for digest and agents after 601 newer threads', (t) => {
  const root = fresh(); t.after(() => remove(root));
  makeRun(root, 1, { thread: 'historic-thread', goal: 'old complete request with detail', state: { agents: { lead: { engine: 'claude', id: 'old-session' } } }, report: { goal: 'old complete request with detail', status: 'done', verdict: { code: 'accepted' } } });
  for (let i = 2; i <= 602; i++) makeRun(root, i, { thread: `new-thread-${i}` });
  assert.match(threadDigest(root, 'historic-thread'), /old complete request with detail/);
  assert.deepEqual(threadAgents(root, 'historic-thread').lead, { engine: 'claude', id: 'old-session' });
  assert.equal(listThreads(root, { limit: 1, query: 'old complete request' })[0].id, 'historic-thread');
});

test('thread costs and usage include every run and exclude the requested run', (t) => {
  const root = fresh(); t.after(() => remove(root));
  for (let i = 1; i <= 601; i++) makeRun(root, i, { thread: 'one-thread', cost: { lead: 1, worker: 2 }, ...(i === 1 ? { usage_detail: { lead: {}, worker: {} } } : {}) });
  assert.deepEqual(threadCosts(root, 'one-thread'), { lead: 601, worker: 1202 });
  assert.deepEqual(threadCosts(root, 'one-thread', id(1)), { lead: 600, worker: 1200 });
  const usage = threadUsage(root, 'one-thread');
  assert.equal(usage.missing, 600);
  assert.equal(threadUsage(root, 'one-thread', id(1)).missing, 600);
});

test('all 5001 threads paginate and the oldest thread remains searchable', (t) => {
  const root = fresh(); t.after(() => remove(root));
  for (let i = 1; i <= 5001; i++) makeRun(root, i, { thread: `thread-${i}`, goal: i === 1 ? 'oldest needle' : `goal ${i}` });
  assert.equal(listThreads(root, { limit: 2, offset: 5000 }).length, 1);
  assert.equal(listThreads(root, { limit: 1, query: 'oldest needle' })[0].id, 'thread-1');
  assert.equal(listThreads(root, { limit: 6000, maxRuns: 5000 }).length, 5000, 'an explicitly supplied legacy cap remains honored');
});

test('workspace/project filter compares canonical exact paths, not prefixes', (t) => {
  const root = fresh(); t.after(() => remove(root));
  const base = path.join(root, 'workspaces');
  const a = path.join(base, 'project'); const ab = path.join(base, 'project-extra');
  fs.mkdirSync(a, { recursive: true }); fs.mkdirSync(ab, { recursive: true });
  makeRun(root, 1, { thread: 'a', workspace: a });
  makeRun(root, 2, { thread: 'ab', workspace: ab });
  assert.deepEqual(listThreads(root, { workspace: a }).map((x) => x.id), ['a']);
  assert.deepEqual(listThreads(root, { project: ab }).map((x) => x.id), ['ab']);
});

test('cache invalidates same-length log edits, report changes, deleted runs, torn lines and corrupt archives', (t) => {
  const root = fresh(); t.after(() => remove(root));
  const run = makeRun(root, 1, { thread: 'mutable', goal: 'needleword', report: { goal: 'report-old', status: 'done' } });
  assert.equal(listThreads(root, { query: 'needleword' }).length, 1);
  let log = fs.readFileSync(path.join(run.dir, 'log.jsonl'), 'utf8').replace('needleword', 'bravoword');
  fs.writeFileSync(path.join(run.dir, 'log.jsonl'), log);
  const changedAt = new Date(Date.now() + 2000); fs.utimesSync(path.join(run.dir, 'log.jsonl'), changedAt, changedAt);
  assert.equal(listThreads(root, { query: 'needleword' }).length, 0);
  assert.equal(listThreads(root, { query: 'bravoword' }).length, 1);
  fs.writeFileSync(path.join(run.dir, 'report.json'), JSON.stringify({ goal: 'report-new', status: 'done' }));
  const reportChangedAt = new Date(Date.now() + 4000); fs.utimesSync(path.join(run.dir, 'report.json'), reportChangedAt, reportChangedAt);
  fs.writeFileSync(path.join(run.dir, 'report.md'), '# report-md-new');
  assert.equal(listThreads(root, { query: 'report-old' }).length, 0);
  assert.equal(listThreads(root, { query: 'report-new' }).length, 1);
  assert.equal(listThreads(root, { query: 'report-md-new' }).length, 1);
  run.archive.archive('missing archive sentinel', { logicalId: `${run.id}:missing`, sourceEvent: 'agent_reply', role: 'lead', kind: 'public_reply' });
  run.archive.archive('corrupt archive sentinel', { logicalId: `${run.id}:corrupt`, sourceEvent: 'agent_reply', role: 'lead', kind: 'public_reply' });
  const entries = JSON.parse(fs.readFileSync(path.join(run.dir, 'evidence', 'index.json'), 'utf8')).sources;
  fs.rmSync(path.join(run.dir, ...entries[0].ref.split('/')));
  fs.writeFileSync(path.join(run.dir, ...entries[1].ref.split('/')), 'xxxx');
  assert.equal(listThreads(root, { query: 'missing archive sentinel' }).length, 0);
  assert.equal(listThreads(root, { query: 'corrupt archive sentinel' }).length, 0);
  fs.appendFileSync(path.join(run.dir, 'log.jsonl'), '{"type":"user_note","text":"half-line needle');
  assert.equal(listThreads(root, { query: 'half-line needle' }).length, 0);
  fs.rmSync(run.dir, { recursive: true, force: true });
  assert.equal(listThreads(root, { query: 'bravoword' }).length, 0);
});

test('legacy logs without evidence remain searchable from existing raw content and digest fallback', (t) => {
  const root = fresh(); t.after(() => remove(root));
  makeRun(root, 1, { thread: 'legacy', goal: 'legacy full target\nsecond row' });
  assert.equal(listThreads(root, { query: 'second row' }).length, 1);
  assert.match(threadDigest(root, 'legacy'), /legacy full target\nsecond row/);
});

test('very long run_started records beyond the list edge remain addressable', (t) => {
  const root = fresh(); t.after(() => remove(root));
  const goal = 'long goal ' + 'x'.repeat(300 * 1024) + ' END_NEEDLE';
  makeRun(root, 1, { thread: 'oversized-goal', goal });
  assert.equal(listThreads(root, { query: 'end_needle' }).length, 1);
  assert.match(threadDigest(root, 'oversized-goal'), /END_NEEDLE/);
});
