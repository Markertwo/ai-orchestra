'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, path, T, Conductor } = require('./conductor-test-helpers');

test('requested model/effort that the agent contradicts is flagged (unit)', () => {
  const fixtureRoot = require('../scripts/test-sandbox').fixturePath('fixtures');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(fixtureRoot, 'conductor-metadata-'));
  const stub = (observed) => ({ observed, on() {}, submit: async () => ({}) });
  const c = new Conductor({
    workspace: '.', goal: '', runsDir: path.join(tmp, 'runs'),
    sessions: { lead: stub({ model: 'claude-sonnet-5-5', effort: 'low' }), worker: stub({}) },
    roles: { lead: { engine: 'claude', model: 'claude-opus-5-5', effort: 'high', expect: {} }, worker: { expect: {} } },
  });
  fs.mkdirSync(c.runDir, { recursive: true });
  const events = [];
  c.on('event', (e) => events.push(e));
  // AT08: the model is pinned. Another model running is not a warning to read later: the run stops and says which one ran.
  assert.throws(() => c.verifyObserved('lead'), (e) => e.modelMismatch === true && e.boundary === true && /running model "claude-sonnet-5-5", requested "claude-opus-5-5"/.test(e.message));
  const problems = events.find((e) => e.type === 'boundary_check').problems.join(' ');
  assert.match(problems, /running model "claude-sonnet-5-5", requested "claude-opus-5-5"/);
  assert.match(problems, /effort "low", requested "high"/);
  const notice = events.find((e) => e.code === 'model_mismatch');
  assert.deepEqual([notice.role, notice.requested, notice.observed], ['lead', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  // an effort that differs alone stays a warning (a CLI may clamp it), and a dated id of the same model is the same model
  c.sessions.lead.observed = { model: 'claude-opus-5-5-20261001', effort: 'low' };
  assert.equal(c.verifyObserved('lead'), 'warn');
  fs.rmSync(tmp, { recursive: true, force: true });
});

