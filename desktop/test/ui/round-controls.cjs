'use strict';
const assert = require('node:assert/strict');
module.exports = h => {
  const { scenario, open, close, emit, started, js, q, click, pointerClick, called, shot, sleep, RID, getWindow, A, settingsOf } = h;
  async function live(display) {
    await open({ info: () => ({
      running: true, runId: RID, terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } },
      run: {
        runId: RID, threadId: RID, workspace: A, goal: 'budget controls', stage: 'lead', round: 1, maxRounds: 1,
        settings: { ...settingsOf(A), maxRounds: 1 },
      },
    }) }, display);
  }
  scenario('T19-rounds: explicit extension asks first and forwards the exact active run and number', async () => {
    await open();
    assert.equal(await q("$('f-rounds').value"), '6', 'a new form starts in fast mode and uses its documented preset');
    await close();
    await live();
    emit('onEvent', started());
    emit('onEvent', { type: 'batch_round', worker_round: 1, max_rounds: 1, batch_id: 'b-001' });
    await sleep(100);
    await pointerClick('#btn-more');
    await pointerClick('#round-limit-more');
    assert.equal(called('extendRounds').length, 0);
    assert.equal(await q("$('modal').hidden"), false);
    await js(`document.getElementById('round-limit-extra').value='2';void 0;`);
    await pointerClick('#modal-ok');
    assert.deepEqual(called('extendRounds').map(call => call.args), [[RID, 2]]);
    emit('onEvent', { type: 'round_limit_changed', previous: 1, next: 3 });
    await sleep(80);
    assert.equal(await q("$('stat-round').textContent"), '1/3');
    await close();
  });
  scenario('T19-rounds: narrow confirmation is keyboard accessible and cancelling changes nothing', async () => {
    await live({ width: 1366, height: 768, zoom: 1.5 });
    emit('onEvent', started());
    await sleep(80);
    await pointerClick('#btn-more');
    await pointerClick('#round-limit-more');
    await shot('t19-round-limit-narrow');
    assert.equal(await q("$('modal').hidden"), false);
    getWindow().webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
    getWindow().webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    await sleep(80);
    assert.equal(await q("document.activeElement.id"), 'round-limit-extra');
    getWindow().webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    getWindow().webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await sleep(80);
    assert.equal(called('extendRounds').length, 0);
    assert.equal(await q("$('modal').hidden"), true);
    await close();
  });
  scenario('T19-rounds: actual batch counts are independent of the decision clock', async () => {
    await open();
    emit('onEvent', started());
    emit('onEvent', { type: 'round_started', round: 7, worker_round: 2, max_rounds: 4 });
    await sleep(60);
    assert.equal(await q("$('stat-round').textContent"), '2/4');
    emit('onEvent', { type: 'run_finished', status: 'max_rounds', rounds: 4 });
    await sleep(60);
    await click('#btn-more');
    assert.equal(await q("$('round-limit-more').disabled"), true);
    await close();
  });
};
