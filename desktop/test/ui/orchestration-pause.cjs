'use strict';
const assert = require('node:assert/strict');
module.exports = h => {
  const { scenario, open, close, emit, js, q, pointerClick, called, shot, sleep, RID, A, settingsOf, getWindow } = h;
  const pause = { pauseId: 'pause-exact', revision: 3, state: 'held' };
  async function live(saved = null, display) {
    await open({ info: () => ({
      running: true, runId: RID, terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } },
      run: { runId: RID, threadId: RID, workspace: A, goal: 'pause test', stage: 'lead', round: 2, maxRounds: 5,
        settings: settingsOf(A), orchestrationPause: saved },
    }) }, display);
  }
  scenario('T20-pause: reload restores the pause and only explicit resume carries the exact token', async () => {
    await live(pause);
    assert.equal(await q("$('orchestration-banner').hidden"), false);
    assert.equal(called('orchestrationControl').length, 0);
    await pointerClick('#btn-more');
    await pointerClick('#orchestration-pause');
    assert.deepEqual(called('orchestrationControl').map(c => c.args), [[RID, 'resume', 'pause-exact', 3]]);
    emit('onEvent', { type: 'orchestration_pause', ...pause, state: 'released' });
    await sleep(70);
    assert.equal(await q("$('orchestration-banner').hidden"), true);
    await close();
  });
  scenario('T20-pause: narrow pending pause keeps terminals and composer usable with keyboard menu access', async () => {
    await live(null, { width: 1366, height: 768, zoom: 1.5 });
    await pointerClick('#btn-more');
    await pointerClick('#orchestration-pause');
    assert.deepEqual(called('orchestrationControl')[0].args.slice(0, 2), [RID, 'pause']);
    emit('onEvent', { type: 'orchestration_pause', ...pause, state: 'requested' });
    await sleep(80);
    await shot('t20-pause-narrow-before-bounds');
    const bounds = await q(`['orchestration-banner','f-goal','pane-worker'].map(id => {
      const r=$(id).getBoundingClientRect();return {id,x:r.x,y:r.y,w:r.width,h:r.height,b:r.bottom};})`);
    for (const r of bounds) {
      assert.ok(r.x >= 0 && r.w > 100 && r.b <= 512, JSON.stringify(r));
      assert.ok(r.h >= (r.id === 'pane-worker' ? 100 : 18), JSON.stringify(r));
    }
    await js("document.getElementById('btn-more').focus()");
    assert.equal(await q('document.activeElement.id'), 'btn-more');
    getWindow().webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    getWindow().webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await sleep(150);
    assert.equal(await q("$('more-menu').hidden"), false);
    await shot('t20-pause-narrow');
    await close();
  });
  scenario('T20-pause: Worker takeover targets the selected real tab', async () => {
    await live();
    emit('onWorkerSlots', { workers: { enabled: true, slots: [
      { workerId: 'worker-1', sessionState: 'idle' }, { workerId: 'worker-2', sessionState: 'idle' },
    ] } });
    await sleep(80);
    await pointerClick('.worker-tab[aria-controls="view-worker-2"]');
    await pointerClick('#btn-more');
    await pointerClick('#manual-worker');
    assert.deepEqual(called('manualControl').map(c => c.args), [[RID, 'worker-2', 'take', '']]);
    await close();
  });
};
