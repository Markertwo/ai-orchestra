'use strict';
const assert = require('node:assert/strict');
const fingerprint = 'a'.repeat(64);
const basisHash = 'b'.repeat(64);
const manifestHash = 'c'.repeat(64);
const eventHash = 'd'.repeat(64);
function result(runId) {
  return { ok: true, value: {
    sampledRuns: 3, eligibleRuns: 2, statement: '只读聚合；不启动额外模型，归因未确认。', excluded: [],
    clusters: [{ fingerprint, basisHash, revision: 0, status: 'corroborated', observation: '<img src=x> measured warning',
      independentRuns: 2, totalRuns: 2, impact: '实际记录的影响', reproduction: '尚需复现', suggestion: '先核对证据',
      sources: [{ runId, manifestHash, eventSeq: 9, eventHash }], history: [] }],
  } };
}
async function expand(h) {
  await h.pointerClick('#tab-observations');
  await h.sleep(80);
  await h.q("document.querySelector('#observations summary').scrollIntoView({block:'center'})");
  await h.pointerClick('#observations summary');
}
module.exports = h => {
  const { scenario, open, q, called, close, pointerClick, sleep, shot, RID, getWindow } = h;
  scenario('T22-observations: narrow details expose exact sources without creating a model task', async () => {
    await open({ observationsList: () => result(RID) }, { width: 1366, height: 768, zoom: 1.5 });
    await expand(h);
    assert.equal(await q("document.querySelectorAll('#observations img').length"), 0);
    assert.match(await q("$('observations').textContent"), /独立运行 2\/2/);
    assert.match(await q("$('observations').textContent"), /归因 unknown/);
    assert.match(await q("$('observations').textContent"), new RegExp(eventHash));
    assert.equal(await q('document.documentElement.scrollWidth > innerWidth'), false);
    await shot('t22-observations-narrow');
    assert.equal(called('startRun').length, 0);
    assert.equal(called('startTerminals').length, 0);
    await close();
  });
  scenario('T22-observations: keyboard action appends a source-bound draft and preserves original cursor', async () => {
    await open({ observationsList: () => result(RID), observationAction: () => ({ ok: true, value: {
      noAutomaticStart: true, text: '核对来源事件9；不是自动修复',
    } }) });
    await h.set('f-goal', '原有草稿');
    await q("$('f-goal').setSelectionRange(2,2)");
    await expand(h);
    await q("document.querySelector('.observation-draft').scrollIntoView({block:'center'})");
    await q("document.querySelector('.observation-draft').focus()");
    getWindow().webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    getWindow().webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await sleep(120);
    assert.equal(await q("$('f-goal').value"), '原有草稿\n\n核对来源事件9；不是自动修复');
    assert.equal(await q("$('f-goal').selectionStart"), 2);
    assert.equal(await q("document.activeElement.id"), 'f-goal');
    assert.deepEqual(called('observationAction')[0].args[0], { action: 'draft', fingerprint, basisHash, revision: 0 });
    assert.equal(called('startRun').length, 0);
    await close();
  });
  scenario('T22-observations: a late draft cannot overwrite typing or the next conversation', async () => {
    let release;
    await open({ observationsList: () => result(RID),
      observationAction: () => new Promise(resolve => { release = resolve; }),
      newSession: () => ({ session: 'next', terminals: {} }) });
    await h.set('f-goal', '原有草稿');
    await expand(h);
    await q("document.querySelector('.observation-draft').scrollIntoView({block:'center'})");
    await pointerClick('.observation-draft');
    await h.click('#h-new');
    await h.set('f-goal', '新对话草稿');
    release({ ok: true, value: { text: 'STALE_OLD_SOURCE' } });
    await sleep(100);
    assert.equal(await q("$('f-goal').value"), '新对话草稿');
    assert.equal(called('startRun').length, 0);
    await close();
  });
  scenario('T22-observations: source opening is revalidated; revoked source error never opens the old file', async () => {
    await open({ observationsList: () => result(RID), observationAction: () => ({ ok: false, error: '来源已撤回' }) });
    await expand(h);
    await q("document.querySelector('.observation-source button').scrollIntoView({block:'center'})");
    await pointerClick('.observation-source button');
    assert.equal(called('openReport').length, 0);
    assert.equal(called('observationAction')[0].args[0].action, 'source');
    await close();
  });
};
