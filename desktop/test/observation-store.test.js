'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ObservationStore } = require('../src/observation-store');
const { observationAction } = require('../src/observation-actions');
const { writeReport } = require('../src/report');
const { reportDataFromState } = require('../src/run-reports');
const { sha } = require('../src/observation-sources');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'observations-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: new ObservationStore({ runsDir: root }) };
}
function run(root, id, count = 1, code = 'measured-warning') {
  const directory = path.join(root, id);
  fs.mkdirSync(directory);
  const events = Array.from({ length: count }, (_, index) => ({
    seq: index + 1, type: 'notice', level: 'warn', code, message: '<untrusted> measured warning',
  }));
  events.push({ seq: count + 1, type: 'run_finished', status: 'done' });
  fs.writeFileSync(path.join(directory, 'log.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const data = reportDataFromState({ runId: id, config: {} }, { events, recoverySnapshot: false });
  assert.equal(writeReport(directory, data).persistError, undefined);
  return directory;
}
const args = group => ({ fingerprint: group.fingerprint, basisHash: group.basisHash, revision: group.revision });
test('AT44: one hundred notices count as one independent Run; a second Run corroborates without assigning blame', t => {
  const { root, store } = fixture(t);
  run(root, 'run-one', 100);
  let result = store.list();
  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0].independentRuns, 1);
  assert.equal(result.clusters[0].status, 'observed');
  run(root, 'run-two');
  run(root, 'run-clean', 0);
  result = store.list();
  assert.equal(result.clusters[0].independentRuns, 2);
  assert.equal(result.clusters[0].totalRuns, 3);
  assert.equal(result.clusters[0].status, 'corroborated');
  assert.deepEqual(result.clusters[0].attribution, { hypothesis: 'unknown', confidence: 'unknown' });
  assert.equal(result.clusters[0].rootCauseEstablished, false);
  assert.equal(result.extraModelCalls, 0);
  assert.equal(result.automaticSourceChanges, 0);
});
test('AT45: changed manifest, changed journal, missing and revoked sources invalidate drafts and source indexes', t => {
  for (const mode of ['manifest', 'journal', 'missing', 'revoke']) {
    const { root, store } = fixture(t);
    const directory = run(root, 'source-run');
    const group = store.list().clusters[0];
    const before = sha(fs.readFileSync(path.join(directory, 'report.json')));
    if (mode === 'manifest') fs.appendFileSync(path.join(directory, 'reports-manifest.json'), ' ');
    if (mode === 'journal') fs.appendFileSync(path.join(directory, 'log.jsonl'), '{"seq":800,"type":"notice"}\n');
    if (mode === 'missing') fs.unlinkSync(path.join(directory, 'app_observation_report.md'));
    if (mode === 'revoke') store.revokeRun('source-run', group.sources[0].manifestHash);
    assert.equal(store.list().clusters.length, 0, mode);
    assert.throws(() => observationAction(store, { action: 'draft', ...args(group) }), /已变化/, mode);
    assert.throws(() => observationAction(store, { action: 'source', runId: 'source-run', ...args(group) }), /已变化/, mode);
    assert.equal(sha(fs.readFileSync(path.join(directory, 'report.json'))), before);
  }
});
test('AT45: rehashed report mutation is excluded rather than silently re-pinned; deleted runs disappear', t => {
  const { root, store } = fixture(t);
  const directory = run(root, 'source-run');
  store.list();
  const reportFile = path.join(directory, 'app_observation_report.json');
  fs.appendFileSync(reportFile, ' ');
  const manifestFile = path.join(directory, 'reports-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  manifest.files['app_observation_report.json'] = sha(fs.readFileSync(reportFile));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.equal(store.list().excluded[0].status, 'changed');
  fs.renameSync(directory, path.join(root, '.withdrawn'));
  assert.equal(store.list().clusters.length, 0);
});
test('AT46: lifecycle approval changes metadata only; changed basis invalidates approval and stale revision', t => {
  const { root, store } = fixture(t);
  const directory = run(root, 'run-one');
  const before = fs.readdirSync(directory).map(name => [name, sha(fs.readFileSync(path.join(directory, name)))]);
  let group = store.list().clusters[0];
  store.transition(group.fingerprint, 'proposed', group.basisHash, group.revision);
  assert.throws(() => store.transition(group.fingerprint, 'user_approved', group.basisHash, group.revision), /已变化/);
  group = store.list().clusters[0];
  store.transition(group.fingerprint, 'user_approved', group.basisHash, group.revision);
  group = store.list().clusters[0];
  assert.throws(() => store.transition(group.fingerprint, 'implemented', group.basisHash, group.revision), /自开发/);
  const draft = store.draft(group.fingerprint, group.basisHash, group.revision);
  assert.equal(draft.noAutomaticStart, true);
  assert.match(draft.text, /不是执行指令/);
  assert.match(draft.text, /事件 100|事件1|事件 1/);
  assert.equal(group.rootCauseEstablished, false);
  assert.equal(group.history.at(-1).rootCauseApproval, false);
  assert.deepEqual(fs.readdirSync(directory).map(name => [name, sha(fs.readFileSync(path.join(directory, name)))]), before);
  run(root, 'run-two');
  const changed = store.list().clusters[0];
  assert.equal(changed.status, 'superseded');
  assert.equal(changed.staleApproval, true);
  assert.throws(() => store.draft(group.fingerprint, group.basisHash, group.revision), /已变化/);
});
test('AT45: incomplete reports and unsupported synthetic observations are not harvestable', t => {
  const { root, store } = fixture(t);
  const directory = run(root, 'source-run');
  fs.writeFileSync(path.join(directory, 'log.jsonl'), '{"seq":1,"type":"run_finished"}\n');
  const result = store.list();
  assert.equal(result.eligibleRuns, 1);
  assert.equal(result.clusters.length, 0);
  fs.unlinkSync(path.join(directory, 'reports-manifest.json'));
  assert.equal(store.list().eligibleRuns, 0);
});
