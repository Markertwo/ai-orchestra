'use strict';
const assert = require('node:assert/strict');
module.exports = h => {
  const { scenario, open, close, emit, q, js, pointerClick, called, shot, sleep, RID, A, settingsOf } = h;
  const ref = { runId: RID, epoch: 2, workerId: 'worker-2', assignmentId: 'assignment-2', attemptId: 'attempt-2' };
  async function live(enabled = true, handlers = {}, display) {
    await open({ info: () => ({ running: true, runId: RID,
      terminals: { lead: { state: 'idle' }, worker: { state: 'idle' }, 'worker-2': { state: 'busy' } },
      run: { runId: RID, threadId: RID, workspace: A, goal: 'worker controls', stage: 'worker', round: 1,
        maxRounds: 5, settings: settingsOf(A), workerTurns: [ref] },
    }), ...handlers }, display);
    emit('onWorkerSlots', { workers: { enabled, slots: [
      { workerId: 'worker-1', sessionState: 'idle' }, { workerId: 'worker-2', sessionState: 'busy' },
    ] } });
    await sleep(80);
    await pointerClick('.worker-tab[aria-controls="view-worker-2"]');
  }
  registerConfirmCases(h, live, ref);
  registerRetainedCases(h, live);
};
function registerConfirmCases(h, live, ref) {
  const { scenario, close, emit, q, pointerClick, called, shot, sleep } = h;
  scenario('T17-control: restored exact Worker task requires confirmation and preserves sibling and global controls', async () => {
    await live(true, {}, { width: 1366, height: 768, zoom: 1.5 });
    await pointerClick('#btn-more');
    await pointerClick('#btn-stop-worker');
    assert.equal(called('stopWorker').length, 0);
    assert.match(await q("$('modal-body').textContent"), /需求仍有效/);
    await shot('t17-stop-one-confirm-narrow');
    await pointerClick('#modal-ok');
    await sleep(80);
    const input = called('stopWorker')[0].args[0];
    assert.deepEqual({ ...input, requestId: undefined }, { ...ref, requestId: undefined });
    assert.match(input.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(called('stop').length, 0);
    assert.equal(called('manualControl').length, 0);
    await close();
  });
  scenario('T17-control: cancelled confirmation and default multi-off cannot issue a Worker interrupt', async () => {
    await live();
    await pointerClick('#btn-more');
    await pointerClick('#btn-stop-worker');
    await pointerClick('#modal-cancel');
    assert.equal(called('stopWorker').length, 0);
    await close();
    await live(false);
    await pointerClick('#btn-more');
    assert.equal(await q("$('btn-stop-worker').hidden"), true);
    assert.equal(called('stopWorker').length, 0);
    await close();
  });
}
function registerRetainedCases(h, live) {
  const { scenario, close, emit, q, js, pointerClick, called, shot, sleep, RID } = h;
  scenario('T17-control: a finished Run while the confirmation is open cannot stop a subsequent task', async () => {
    await live();
    await pointerClick('#btn-more');
    await pointerClick('#btn-stop-worker');
    emit('onRunExit', {});
    await sleep(80);
    await pointerClick('#modal-ok');
    assert.equal(called('stopWorker').length, 0);
    await close();
  });
  scenario('T17-control: hiding a Worker keeps its output and never means stopping or completing it', async () => {
    await live();
    emit('onTermData', { role: 'worker-2', data: 'RETAINED-WORKER-OUTPUT\r\n' });
    await pointerClick('.worker-tab-close');
    assert.equal(called('stopWorker').length, 0);
    await pointerClick('.worker-tabs > button[aria-label]');
    await pointerClick('.worker-restore .pop-item');
    emit('onEvent', { type: 'executor_finished', worker_id: 'worker-2', status: 'CANCELLED', ok: false });
    await sleep(80);
    assert.equal(await q("document.querySelector('#view-worker-2').hidden"), false);
    assert.match(await q("document.querySelector('[aria-controls=\"view-worker-2\"]').textContent"), /未完成/);
    await shot('t17-cancelled-worker-retained');
    await close();
  });
  scenario('T17-control: startup failure keeps actual diagnostics behind the existing source reader', async () => {
    const sourceId = 'e'.repeat(64), sha256 = 'f'.repeat(64);
    await live(true, { readEvidenceSource: () => ({ ok: true, value: { status: 'ok', text: 'actual native exit 17',
      offset: 0, nextOffset: null, totalChars: 21, source: { sha256 } } }) });
    emit('onTermState', { role: 'worker-2', state: 'exited', startupFailure: {
      runId: RID, workerId: 'worker-2', error: 'exited before ready', evidence: { sourceId, sha256 },
    } });
    await sleep(80);
    await js(`document.querySelector('[aria-controls="view-worker-2"]').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    await sleep(80);
    assert.deepEqual(called('readEvidenceSource')[0].args, [RID, sourceId, 0, sha256]);
    assert.match(await q("$('evidence-source-text').textContent"), /actual native exit 17/);
    assert.match(await q("document.querySelector('[aria-controls=\"view-worker-2\"]').textContent"), /启动失败/);
    await shot('t17-startup-failure-source');
    await close();
  });
}
