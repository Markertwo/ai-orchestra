'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, path, ok, setup, delegate, done, worker, writeOk } = require('./conductor-test-helpers');

ok('AT61: an empty native reply is replaced by App facts and reaches the Lead with actual files and checks', {
  script: { lead: [delegate('Create ok.txt', { title: 'artifact' }), done()], worker: [worker('', [writeOk])] },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const e = h.of('executor_finished')[0];
  assert.equal(e.report_producer, 'app'); assert.equal(e.report_missing, true); assert.ok(e.report.length > 0);
  assert.match(e.report, /Worker 未提供报告/); assert.match(e.report, /"producer": "app"/); assert.match(e.report, /ok\.txt/);
  const archived = fs.readFileSync(path.join(h.conductor.runDir, e.report_evidence.ref), 'utf8');
  assert.equal(archived, e.report);
  const lead = h.prompts().filter(x => x.role === 'lead' && x.prompt).at(-1).prompt;
  assert.match(lead, /App-generated factual report/); assert.match(lead, /ok\.txt/); assert.match(lead, /PASS/);
  assert.equal(h.conductor.st.fails, 0, 'missing prose does not turn successful native work into failure');
  assert.equal(h.conductor.model.m.attempts[0].launchReceipt.sent, true);
  assert.equal(h.conductor.model.m.attempts[0].status, 'COMPLETED');
});

test('AT14/16: late acceptance and an uncertain submission cannot finish a newer attempt or trigger automatic replay', { timeout: 120000 }, async () => {
  const h = await setup({ script: { lead: [delegate('One task')], worker: [] } });
  h.sessions.worker.submit = async (_body, { marker }) => {
    setTimeout(() => h.sessions.worker.emit('receipt', { marker, sent: true, nativeTurnId: 'late-turn' }), 25);
    throw Object.assign(new Error('transport lost after submit'), { infrastructure: true, deliveryUnknown: true });
  };
  try {
    const result = await h.conductor.run();
    assert.equal(result.status, 'transport_error');
    await new Promise(resolve => setTimeout(resolve, 60));
    const a = h.conductor.model.m.attempts[0];
    assert.equal(a.status, 'UNKNOWN'); assert.equal(a.launchReceipt, null);
    assert.equal(h.of('executor_started').length, 1); assert.equal(h.of('executor_finished')[0].report_producer, 'app');
    assert.equal(h.sessions.worker.listenerCount('receipt'), 0, 'old turn receipt callback was removed');
  } finally { h.cleanup(); }
});

// The terminal session ends an agy turn itself when agy runs another model than the chosen one (pty-session.js failAgyModel). That
// error is a transport error with modelMismatch; for the worker it used to end the run as "terminal connection failure".
for (const role of ['worker', 'lead']) {
  test(`a ${role} turn the session ended because the CLI runs another model ends the run as model_mismatch, not as a transport error`, { timeout: 120000 }, async () => {
    const h = await setup({ script: { lead: [delegate('One task')], worker: [] } });
    h.sessions[role].submit = async () => { throw Object.assign(new Error('Antigravity CLI is running gemini-3.8-flash-high, not the chosen model gemini-bogus-9-low'), { code: 'agy_model_replaced', infrastructure: true, modelMismatch: true, why: 'transport' }); };
    try {
      const result = await h.conductor.run();
      assert.equal(result.status, 'model_mismatch');
      assert.equal(result.text, `${role}: Antigravity CLI is running gemini-3.8-flash-high, not the chosen model gemini-bogus-9-low`);
    } finally { h.cleanup(); }
  });
}
