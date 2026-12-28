'use strict';
const assert = require('node:assert/strict');
const authorizationId = 'self-dev-11111111-1111-1111-1111-111111111111';
const manifestHash = 'a'.repeat(64);
const prepared = { authorizationId, manifestHash, goal: 'Add visible feature', plan: 'Independent tests',
  candidate: 'C:/owned/self-dev/candidate', controllerHash: 'b'.repeat(64), backupHash: 'c'.repeat(64) };
async function begin(h) {
  await h.pointerClick('#btn-more');
  await h.pointerClick('#btn-self-dev');
  await h.set('selfdev-goal', 'Add visible feature');
  await h.pointerClick('#modal-ok');
  await h.sleep(100);
}
module.exports = h => {
  const { scenario, open, close, q, called, pointerClick, sleep, shot } = h;
  scenario('T23-selfdev: explicit entry prepares a concrete candidate without starting a model; cancel preserves draft', async () => {
    await open({ selfDevPrepare: () => ({ ok: true, value: prepared }) }, { width: 1366, height: 768, zoom: 1.5 });
    await h.set('f-goal', '原有草稿');
    await begin(h);
    assert.equal(called('selfDevStart').length, 0);
    assert.equal(called('startRun').length, 0);
    assert.match(await q("$('modal').textContent"), /C:\/owned\/self-dev\/candidate/);
    assert.match(await q("$('modal').textContent"), new RegExp(prepared.controllerHash));
    assert.equal(await q('document.documentElement.scrollWidth > innerWidth'), false);
    await shot('t23-selfdev-candidate-review-narrow');
    await pointerClick('#modal-cancel');
    assert.equal(await q("$('f-goal').value"), '原有草稿');
    assert.equal(called('selfDevStart').length, 0);
    await close();
  });
  scenario('T23-selfdev: start carries the exact reviewed authorization and current role choices through its dedicated API', async () => {
    await open({ selfDevPrepare: () => ({ ok: true, value: prepared }), selfDevStart: () => ({ ok: true, value: {} }) });
    await begin(h);
    await pointerClick('#modal-ok');
    await sleep(80);
    const payload = called('selfDevStart')[0].args[0];
    assert.equal(payload.authorizationId, authorizationId);
    assert.equal(payload.manifestHash, manifestHash);
    assert.ok(payload.config.lead.engine && payload.config.worker.engine);
    assert.equal(called('startRun').length, 0);
    assert.equal(await q("$('btn-self-dev-verify').disabled"), false);
    await close();
  });
  scenario('T23-selfdev: late preparation cannot start a task in the next conversation', async () => {
    let release;
    await open({ selfDevPrepare: () => new Promise(resolve => { release = resolve; }),
      newSession: () => ({ session: 'next', terminals: {} }) });
    await begin(h);
    await h.click('#h-new');
    await h.set('f-goal', '新对话草稿');
    release({ ok: true, value: prepared });
    await sleep(100);
    assert.equal(await q("$('modal').hidden"), true);
    assert.equal(await q("$('f-goal').value"), '新对话草稿');
    assert.equal(called('selfDevStart').length, 0);
    await close();
  });
  scenario('T23-selfdev: an observation draft carries its exact source basis into the reviewed self-development request', async () => {
    const fingerprint = 'd'.repeat(64);
    const basisHash = 'e'.repeat(64);
    const text = '先核对这条工程观察的公开来源';
    await open({ selfDevPrepare: () => ({ ok: true, value: prepared }),
      observationsList: () => ({ ok: true, value: { sampledRuns: 1, eligibleRuns: 1, excluded: [],
        clusters: [{ fingerprint, basisHash, revision: 2, status: 'observed', observation: 'measured issue',
          independentRuns: 1, totalRuns: 1, sources: [], history: [] }] } }),
      observationAction: () => ({ ok: true, value: { sourceFingerprint: fingerprint, basisHash, revision: 2, text } }) });
    await pointerClick('#tab-observations');
    await q("document.querySelector('#observations summary').scrollIntoView({block:'center'})");
    await pointerClick('#observations summary');
    await q("document.querySelector('.observation-draft').scrollIntoView({block:'center'})");
    await pointerClick('.observation-draft');
    await pointerClick('#btn-more');
    await pointerClick('#btn-self-dev');
    assert.equal(await q("$('selfdev-goal').value"), text);
    await pointerClick('#modal-ok');
    await sleep(80);
    assert.deepEqual(called('selfDevPrepare')[0].args[0].sourceObservation, { fingerprint, basisHash, revision: 2 });
    await pointerClick('#modal-cancel');
    assert.equal(called('selfDevStart').length, 0);
    await close();
  });
  scenario('T23-selfdev: implemented and verified metadata select a bound candidate without launching models', async () => {
    let status = 'user_approved';
    let revision = 2;
    const value = () => ({ sampledRuns: 2, eligibleRuns: 2, excluded: [], clusters: [{
      fingerprint: 'd'.repeat(64), basisHash: 'e'.repeat(64), revision, status, observation: 'measured issue',
      independentRuns: 2, totalRuns: 2, sources: [], history: [], implementationChoices: [{
        authorizationId, runId: 'native-run', candidateCommit: 'f'.repeat(40), status: 'verified', inCandidate: true,
      }],
    }] });
    await open({ observationsList: () => ({ ok: true, value: value() }), observationAction: input => {
      status = input.target;
      revision++;
      return { ok: true, value: value() };
    } });
    await pointerClick('#tab-observations');
    for (const target of ['implemented', 'verified']) {
      await q("document.querySelector('#observations summary').scrollIntoView({block:'center'})");
      await pointerClick('#observations summary');
      await q("document.querySelector('.observation-record').scrollIntoView({block:'center'})");
      await pointerClick('.observation-record');
      const payload = called('observationAction').at(-1).args[0];
      assert.equal(payload.target, target);
      assert.equal(payload.proof.authorizationId, authorizationId);
      assert.equal(payload.proof.rebindBasisHash, 'e'.repeat(64));
    }
    assert.equal(called('startRun').length, 0);
    assert.equal(called('selfDevStart').length, 0);
    await close();
  });
};
