'use strict';
const assert = require('node:assert/strict');
module.exports = h => {
  const { scenario, open, close, emit, started, js, q, pointerClick, shot, sleep, called, getWindow, RID } = h;
  const pending = () => ({
    type: 'strategy_proposals', kind: 'strategy', runId: RID, strategyId: 'strategy-1', version: 2, recommendedId: 'a',
    proposals: ['a', 'b'].map(id => ({
      id, organization: id === 'a' ? '先完成核心路径' : '先验证主要风险', workers: 1,
      steps: ['读取实际文件', '实现并核验'], value: '减少后续返工', costRisk: '需要额外一次检查',
      verification: 'App 执行验收并交给 Lead 阅读',
    })),
  });
  async function assertLayout() {
    const layout = await q(`(() => {
      const term = $('stage').getBoundingClientRect();
      const composer = $('f-goal').getBoundingClientRect();
      const panel = document.querySelector('.strategy-panel').getBoundingClientRect();
      return { terminalHeight: term.height, composerBottom: composer.bottom, panelBottom: panel.bottom, height: innerHeight };
    })()`);
    assert.ok(layout.terminalHeight >= 120, 'strategy selection must preserve terminal layout: ' + JSON.stringify(layout));
    assert.ok(layout.composerBottom <= layout.height, 'the draft must remain within the viewport');
    assert.ok(layout.panelBottom <= layout.height, 'the entire choice panel must fit within the viewport');
  }
  scenario('T18-strategy: choose and merge real cards, with no default consent', async () => {
    await open();
    emit('onEvent', started());
    emit('onEvent', pending());
    await sleep(100);
    await assertLayout();
    assert.equal(await q("document.querySelectorAll('.strategy-choice:checked').length"), 0);
    assert.equal(await q("document.querySelector('.strategy-panel button').disabled"), true);
    await shot('t18-strategy-choice');
    await pointerClick('.strategy-choice[value="a"]');
    await pointerClick('.strategy-choice[value="b"]');
    await js(`document.querySelector('.strategy-adjustment').value='合并，先核验风险';void 0;`);
    await pointerClick('.strategy-panel button');
    assert.deepEqual(called('selectStrategy').map(call => call.args[0]), [{
      runId: RID, strategyId: 'strategy-1', version: 2, proposalIds: ['a', 'b'], adjustment: '合并，先核验风险',
    }]);
    assert.equal(await q("document.querySelector('.strategy-panel').hidden"), true);
    await close();
  });
  scenario('T18-strategy: narrow layout supports keyboard choice and keeps the draft', async () => {
    await open({}, { width: 1366, height: 768, zoom: 1.5 });
    await js(`document.getElementById('f-goal').value='保留的草稿';void 0;`);
    emit('onEvent', started());
    emit('onEvent', pending());
    await sleep(100);
    await assertLayout();
    await js(`document.querySelector('.strategy-choice').focus();void 0;`);
    getWindow().webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    getWindow().webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await sleep(100);
    assert.equal(await q("document.querySelector('.strategy-choice').checked"), true);
    assert.equal(await q("$('f-goal').value"), '保留的草稿');
    await shot('t18-strategy-narrow-keyboard');
    await pointerClick('.strategy-panel button');
    assert.equal(called('selectStrategy').length, 1);
    await close();
  });
  scenario('T18-strategy: a stale rejected choice stays visible and preserves the adjustment', async () => {
    await open({ selectStrategy: () => ({ ok: false, error: '方案已更新' }) });
    emit('onEvent', started());
    emit('onEvent', pending());
    await sleep(100);
    await pointerClick('.strategy-choice[value="a"]');
    await js(`document.querySelector('.strategy-adjustment').value='别丢掉';void 0;`);
    await pointerClick('.strategy-panel button');
    assert.equal(await q("document.querySelector('.strategy-panel').hidden"), false);
    assert.equal(await q("document.querySelector('.strategy-adjustment').value"), '别丢掉');
    assert.match(await q("document.querySelector('.strategy-error').textContent"), /方案已更新/);
    emit('onEvent', { type: 'run_finished', status: 'stopped', rounds: 0 });
    await sleep(80);
    assert.equal(await q("document.querySelector('.strategy-panel').hidden"), true);
    await close();
  });
};
