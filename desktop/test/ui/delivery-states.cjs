'use strict';
const assert = require('node:assert/strict');
const pendingOf = runId => ({
  kind: 'strategy', runId, strategyId: 'restored-strategy', version: 4, recommendedId: 'a',
  proposals: ['a', 'b'].map(id => ({ id, organization: '组织方案 ' + id, workers: 1,
    steps: ['读取实际文件', '实现并核验'], value: '减少返工', costRisk: '一次核验', verification: '检查实际产物' })),
});
async function live(h, extra = {}, display) {
  await h.open({ info: () => ({
    running: true, runId: h.RID, terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } },
    run: { runId: h.RID, threadId: h.RID, workspace: h.A, goal: '恢复交互状态', stage: 'lead', round: 2, maxRounds: 5,
      settings: h.settingsOf(h.A), ...extra },
  }) }, display);
}
async function seats(h) {
  await live(h);
  h.emit('onWorkerSlots', { workers: { enabled: true, slots: [
    { workerId: 'worker-1', sessionState: 'idle' }, { workerId: 'worker-2', sessionState: 'idle' },
  ] } });
  await h.sleep(80);
}
function restoreCases(h) {
  const { scenario, js, q, pointerClick, called, shot, close } = h;
  scenario('T21-delivery: restored strategy selection agrees with the header and preserves drafts at 150 percent', async () => {
    await live(h, { awaiting: pendingOf(h.RID) }, { width: 1366, height: 768, zoom: 1.5 });
    await js("document.getElementById('f-goal').value='保留的草稿'");
    await shot('t21-restored-strategy-before-assertion');
    assert.equal(await q("$('status').textContent"), '选择组织方案');
    assert.equal(await q("document.querySelector('.strategy-panel').hidden"), false);
    assert.equal(called('selectStrategy').length, 0);
    await js(`document.querySelector('.strategy-choice[value="b"]').scrollIntoView({block:'center'})`);
    await pointerClick('.strategy-choice[value="b"]');
    await pointerClick('.strategy-panel button');
    assert.equal(await q("$('f-goal').value"), '保留的草稿');
    assert.equal(called('selectStrategy')[0].args[0].version, 4);
    await close();
  });
  scenario('T21-delivery: restored orchestration pause agrees with the header without resuming input', async () => {
    await live(h, { orchestrationPause: { pauseId: 'restored-pause', revision: 2, state: 'held' } });
    assert.equal(await q("$('status').textContent"), '已暂停新派发');
    assert.equal(called('orchestrationControl').length, 0);
    await close();
  });
}
function workerCases(h) {
  const { scenario, emit, js, q, pointerClick, sleep, close, getWindow } = h;
  scenario('T21-delivery: Ctrl+2 focuses the selected Worker terminal and Ctrl+K returns to the draft', async () => {
    await seats(h);
    await pointerClick('.worker-tab[aria-controls="view-worker-2"]');
    await js("document.getElementById('f-goal').focus()");
    const win = getWindow();
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: '2', modifiers: ['control'] });
    await sleep(80);
    assert.equal(await q("document.activeElement.closest('.worker-view')?.id"), 'view-worker-2');
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'K', modifiers: ['control'] });
    await sleep(80);
    assert.equal(await q("document.activeElement.id"), 'f-goal');
    await close();
  });
  scenario('T21-delivery: a successful global gate does not verify an optional or unintegrated Worker result', async () => {
    await seats(h);
    emit('onEvent', { type: 'executor_started', worker_id: 'worker-2', assignment_id: 'a-optional', task: '可选候选' });
    emit('onEvent', { type: 'executor_finished', worker_id: 'worker-2', assignment_id: 'a-optional', status: 'COMPLETED' });
    emit('onEvent', { type: 'run_finished', status: 'done', gate: { pass: true }, verified_assignments: [] });
    await sleep(90);
    assert.equal(await q("document.querySelector('[aria-controls=\"view-worker-2\"] .worker-tab-state').textContent"), '待核验');
    await close();
  });
  scenario('T21-delivery: reused assignment IDs in a new Run cannot verify an old Worker result', async () => {
    await seats(h);
    emit('onEvent', { type: 'executor_started', worker_id: 'worker-2', assignment_id: 'a-001', task: '旧结果' });
    emit('onEvent', { type: 'executor_finished', worker_id: 'worker-2', assignment_id: 'a-001', status: 'COMPLETED' });
    emit('onEvent', h.started('20261018-030000-000001'));
    emit('onEvent', { type: 'run_finished', status: 'done', gate: { pass: true }, verified_assignments: ['a-001'] });
    await sleep(90);
    assert.notEqual(await q("document.querySelector('[aria-controls=\"view-worker-2\"] .worker-tab-state').textContent"), '已核验');
    await close();
  });
}
function legacyCase(h) {
  h.scenario('T21-delivery: unmarked legacy limits stay labelled as turns and a fresh Run resets the unit', async () => {
    await live(h);
    assert.match(await h.q("$('round-limit-more').textContent"), /旧版决策回合/);
    h.emit('onEvent', { type: 'leader_decision', protocol: 2, decision: 'checks', round_accounting: 'legacy_turns' });
    await h.sleep(70);
    assert.match(await h.q("$('round-limit-more').textContent"), /旧版决策回合/);
    h.emit('onEvent', h.started('20261018-030000-000001'));
    await h.sleep(70);
    assert.match(await h.q("$('round-limit-more').textContent"), /Worker 批次/);
    await h.close();
  });
}
module.exports = h => {
  restoreCases(h);
  workerCases(h);
  legacyCase(h);
};
