'use strict';
const assert = require('node:assert/strict');

module.exports = h => {
  const { scenario, open, close, emit, started, js, q, click, pointerClick, shot, sleep, called } = h;
  async function seats(display) {
    await open({ newSession: () => ({ session: 'next', terminals: {} }) }, display);
    emit('onWorkerSlots', { workers: { enabled: true, slots: [
      { workerId: 'worker-1', sessionState: 'idle', reason: '主任务' },
      { workerId: 'worker-2', sessionState: 'busy', reason: '独立审阅' },
    ] } });
    emit('onTermState', { role: 'worker-2', state: 'busy', observed: { model: 'actual-model' } });
    await sleep(100);
  }

  scenario('T16-tabs: background output preserves keyboard focus and the composer cursor', async () => {
    await seats();
    await js(`document.querySelector('.worker-tab').focus()`);
    emit('onTermData', { role: 'worker-2', data: 'new background output\r\n' });
    await sleep(100);
    assert.equal(await q("document.activeElement.classList.contains('worker-tab')"), true);
    await js(`document.getElementById('f-goal').focus()`);
    emit('onTermData', { role: 'worker-2', data: 'second background output\r\n' });
    await sleep(80);
    assert.equal(await q("document.activeElement.id"), 'f-goal');
    assert.match(await q("document.querySelector('[aria-controls=\"view-worker-2\"]').textContent"), /●/);
    await close();
  });

  scenario('T16-tabs: hide and restore controls remain pointer accessible at 150 percent', async () => {
    await seats({ width: 1366, height: 768, zoom: 1.5 });
    assert.equal(await q("document.querySelector('.worker-tab').textContent.match(/W1/g).length"), 1);
    await pointerClick('.worker-tab[aria-controls="view-worker-2"]');
    await pointerClick('.worker-tab-close');
    assert.equal(await q("$('view-worker').hidden"), false);
    await pointerClick('.worker-tabs > button[aria-label]');
    await pointerClick('.worker-restore .pop-item');
    assert.equal(await q("$('view-worker-2').hidden"), false);
    assert.equal(await q("document.querySelector('.worker-tab').title.includes('实际模型未知')"), true);
    await shot('t16-tabs-multi-worker-narrow');
    await close();
  });

  scenario('T16-tabs: a new conversation removes old extra seats and retained output', async () => {
    await seats();
    emit('onTermData', { role: 'worker-2', data: 'OLD-CONVERSATION-OUTPUT\r\n' });
    emit('onEvent', started());
    await sleep(80);
    await click('#h-new');
    await sleep(180);
    assert.equal(await q("document.querySelector('.worker-tabs').hidden"), true);
    assert.equal(await q("$('view-worker-2') === null"), true);
    await close();
  });

  scenario('T16-tabs: completed assignments stay pending until the final evidence gate passes', async () => {
    await seats();
    emit('onEvent', started());
    emit('onEvent', { type: 'executor_started', worker_id: 'worker-2', task: '核对实际文件', round: 1 });
    emit('onEvent', { type: 'executor_finished', worker_id: 'worker-2', status: 'COMPLETED', ok: true, round: 1 });
    await sleep(80);
    const status = "document.querySelector('[aria-controls=\"view-worker-2\"] .worker-tab-state').textContent";
    assert.equal(await q(status), '待核验');
    emit('onEvent', { type: 'run_finished', status: 'done', rounds: 1, gate: { pass: true } });
    await sleep(100);
    assert.equal(await q(status), '已核验');
    await close();
  });

  scenario('M2-feed: two Workers of one round keep their own cards, names and failure reasons', async () => {
    await seats();
    emit('onEvent', started());
    const ids = n => ({ worker_id: 'worker-' + n, assignment_id: 'a-00' + n, attempt_id: 'att-00' + n, batch_id: 'b-001', epoch: 1, workspace: 'C:\fixtures\lane-' + n });
    emit('onEvent', { type: 'executor_started', round: 1, task: '读第一份', ...ids(1) });
    emit('onEvent', { type: 'executor_started', round: 1, task: '读第二份', ...ids(2) });
    emit('onEvent', { type: 'executor_finished', round: 1, ok: true, status: 'COMPLETED', seconds: 3, report: 'W1-REPORT', ...ids(1) });
    emit('onEvent', { type: 'executor_finished', round: 1, ok: false, status: 'FAILED', seconds: 4, error: 'W2-SPECIFIC-ERROR', report: 'W2-REPORT', ...ids(2) });
    emit('onEvent', { type: 'lane_integration_conflict', files: ['src/a.js'] });
    emit('onEvent', { type: 'run_finished', status: 'failed', rounds: 1 });
    await sleep(120);
    const cards = await q("[...document.querySelectorAll('#feed .card.executor')].map(c => ({ role: c.querySelector('.role').textContent, badge: c.querySelector('.badge').textContent, text: c.textContent }))");
    assert.equal(cards.length, 2);
    assert.match(cards[0].role, /执行者 W1/); assert.equal(cards[0].badge, '成功'); assert.match(cards[0].text, /W1-REPORT/); assert.doesNotMatch(cards[0].text, /W2-/);
    assert.match(cards[1].role, /执行者 W2/); assert.equal(cards[1].badge, '失败'); assert.match(cards[1].text, /问题：W2-SPECIFIC-ERROR/); assert.match(cards[1].text, /W2-REPORT/);
    assert.match(await q("$('feed').textContent"), /合并 Worker 结果时发生冲突（src\/a\.js）/);
    await close();
  });

  scenario('M2-seats: W2 placeholder, attention title and the model chip with tabs shown', async () => {
    await seats();
    emit('onTermState', { role: 'worker-2', state: 'closed' });
    await sleep(60);
    assert.equal(await q("$('empty-worker-2').hidden"), false);
    emit('onTermState', { role: 'worker-2', state: 'busy', attention: true, dialog: { kind: 'approval', question: 'Allow?', options: [], canEnter: true } });
    await sleep(80);
    assert.equal(await q("$('empty-worker-2').hidden"), true);
    assert.match(await q("$('attn').textContent"), /W2 终端在等你回答/);
    await js("[...document.querySelectorAll('#attn button')].find(b => b.textContent === '到终端里自己处理').click()");
    await sleep(80);
    assert.equal(await q("$('view-worker-2').hidden"), false);
    assert.equal(await q("getComputedStyle($('cost-worker')).display !== 'none'"), true);
    assert.ok(await q("$('pick-worker').getBoundingClientRect().width") > 70); assert.ok(await q("document.querySelector('.worker-tab').getBoundingClientRect().width") >= 24, 'the W1 tab stays readable');
    await shot('m2-seats-worker-tabs-header');
    await close();
  });

  scenario('btw: a refused side question comes back to the box; answers leave with the conversation', async () => {
    await open({ askSide: () => ({ ok: false, error: '领导的终端没有打开' }) });
    await js("(() => { const g = document.getElementById('f-goal'); g.value = '/btw 为什么刚才失败了'; g.dispatchEvent(new Event('input')); })()");
    await click('#btn-start');
    await sleep(120);
    assert.match(await q("$('side-answers').textContent"), /没有答上：领导的终端没有打开/);
    assert.equal(await q("$('f-goal').value"), '/btw 为什么刚才失败了');
    await click('#h-new');
    await sleep(180);
    assert.equal(await q("$('side-answers').children.length"), 0);
    assert.equal(await q("$('side-answers').hidden"), true);
    assert.match(await q("$('f-goal').placeholder"), /@ 引用文件.*\/btw/);
    await close();
  });

  scenario('M2-retired: a W2 closed after collection reads as closed, with no restart offer', async () => {
    await seats();
    emit('onTermState', { role: 'worker-2', state: 'closed' });
    await sleep(60);
    assert.match(await q("$('empty-worker-2').textContent"), /W2 是领导按需增派的执行者/);
    emit('onWorkerSlots', { workers: { enabled: true, slots: [
      { workerId: 'worker-1', sessionState: 'idle', lifecycle: 'idle' },
      { workerId: 'worker-2', sessionState: 'exited', lifecycle: 'retired', reason: '独立审阅' },
    ] } });
    emit('onTermState', { role: 'worker-2', state: 'exited', retired: true });
    await sleep(80);
    assert.equal(await q("document.querySelector('[aria-controls=\"view-worker-2\"] .worker-tab-state').textContent"), '已收束');
    assert.match(await q("$('hint-worker-2').textContent"), /结果已收齐/);
    assert.equal(await q("$('hint-worker-2').querySelector('.restart-terminal') === null"), true, 'no button that would restart Lead and W1');
    await close();
  });

  scenario('M2-settings: the Worker limit goes with the switch to the terminals and the run', async () => {
    await open();
    await js("(() => { const $ = (id) => document.getElementById(id); $('f-workspace').value = 'C:/fixtures/project-A'; $('f-multi-worker').checked = true; $('f-max-workers').value = '3'; $('f-max-workers').dispatchEvent(new Event('change')); })()");
    await click('#btn-terminals');
    await sleep(150);
    const start = called('startTerminals').pop();
    assert.ok(start, 'terminals were started');
    assert.equal(start.args[0].multiWorkerEnabled, true); assert.equal(start.args[0].maxWorkers, 3);
    await js("(() => { const e = document.getElementById('f-max-workers'); e.value = '99'; e.dispatchEvent(new Event('change')); })()");
    assert.equal(await q("$('f-max-workers').value"), '8', 'an out-of-range limit shows what the App will use');
    assert.equal(await q("JSON.parse(localStorage.getItem('orch.v2')).maxWorkers"), 8);
    await click('#btn-settings'); await sleep(150); await js("document.getElementById('f-multi-worker').scrollIntoView({ block: 'center' })"); await sleep(100);
    await shot('m2-settings-worker-limit');
    await close();
  });
};
