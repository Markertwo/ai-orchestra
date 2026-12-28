'use strict';
require('../scripts/test-sandbox').root();
// The final check reuses a passing check only while nothing it measured can have changed (verify-reuse.js).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const git = require('../src/gitops');
const { captureTree } = require('../src/delivery-evidence');
const { finalVerify } = require('../src/verify-reuse');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'verify-reuse-'));
  const workspace = path.join(root, 'ws'), runDir = path.join(root, 'run');
  fs.mkdirSync(workspace); fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a\n');
  await git.ensureWorkspace(workspace);
  const tree = await captureTree(workspace, []);
  const events = [], ran = [];
  const c = {
    workspace, runDir, verify: 'npm test', seq: 0,
    st: { round: 2, verifyRuns: [], lastVerify: null },
    declaredArtifacts: () => [],
    waitForAutomation: async () => {},
    saveState() {},
    emitEvent(type, fields) {
      const ev = { v: 1, seq: ++this.seq, ts: new Date().toISOString(), type, ...fields };
      events.push(ev); fs.appendFileSync(path.join(runDir, 'log.jsonl'), JSON.stringify(ev) + '\n');
    },
    async verifyStep(phase, round) { ran.push(phase); return { ok: true, output: 'ran again', evidenceId: 'ev-check-9' }; },
  };
  // the check after the Worker: passed on a clean tree
  c.emitEvent('verify_result', { phase: 'after_executor', round: 1, status: 'pass', output: 'all passed', tree_clean: true, touched: [], evidence_id: 'ev-check-1' });
  c.st.lastVerify = { phase: 'after_executor', round: 1, status: 'pass', treeClean: true, touched: [], timedOut: false, evidenceId: 'ev-check-1',
    head: tree.head, snapshotFingerprint: tree.fingerprint, checks: [{ name: 'npm test', status: 'pass', durationMs: 4000 }], attachment: 'verify-01-after_executor.txt' };
  c.st.verifyRuns.push(c.st.lastVerify);
  return { c, events, ran, workspace };
}

test('the final check reuses a passing check of the very same files and says so', async t => {
  const { c, events, ran } = await fixture(t);
  const v = await finalVerify(c);
  assert.equal(v.ok, true); assert.equal(v.reused, true); assert.equal(v.evidenceId, 'ev-check-1'); assert.deepEqual(ran, []);
  const ev = events.at(-1);
  assert.equal(ev.phase, 'on_done'); assert.deepEqual([ev.reused_from.phase, ev.reused_from.evidence_id], ['after_executor', 'ev-check-1']);
  assert.equal(c.st.lastVerify.phase, 'on_done'); assert.equal(c.st.lastVerify.reusedFrom.evidenceId, 'ev-check-1');
});

test('a changed file, a Worker turn, other chosen checks, a failed or old check, or no check all run the suite again', async t => {
  const cases = {
    'file changed': async f => fs.writeFileSync(path.join(f.workspace, 'a.txt'), 'b\n'),
    'new untracked file': async f => fs.writeFileSync(path.join(f.workspace, 'new.txt'), 'n\n'),
    'worker ran': async f => f.c.emitEvent('executor_started', { round: 2 }),
    'checks chosen': async f => f.c.emitEvent('checks_chosen', { round: 2, checks: [] }),
    'later check touched files': async f => f.c.emitEvent('verify_result', { phase: 'requested', round: 2, status: 'pass', tree_clean: true, touched: ['x'] }),
    'failed': async f => { f.c.st.lastVerify.status = 'fail'; },
    'unclean tree': async f => { f.c.st.lastVerify.treeClean = false; },
    'timed out': async f => { f.c.st.lastVerify.timedOut = true; },
    'no check configured': async f => { f.c.verify = ''; },
    'too old': async f => {
      const log = path.join(f.c.runDir, 'log.jsonl'), rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
      rows[0].ts = new Date(Date.now() - 31 * 60 * 1000).toISOString(); fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = await fixture(t); await change(f);
    const v = await finalVerify(f.c);
    assert.deepEqual(f.ran, ['on_done'], name); assert.equal(v.reused, undefined, name);
  }
});
