'use strict';
const assert = require('node:assert/strict');
const sourceId = 'c'.repeat(64);
const hash = 'd'.repeat(64);
const report = () => ({
  status: 'done', verdict: { code: 'verified', title: '已核验' }, rounds: 1, gate: { pass: true },
  usage: { tokens: { lead: null, worker: null } }, changes: { files: [], added: 0, deleted: 0 }, verify: {},
  boundary: { checks: {}, blocked: [], violations: [] }, open: [],
  evidenceFacts: [{ id: 'ev-check-1', kind: 'check', producer: 'app', outputEvidence: { sourceId, sha256: hash } }],
});
async function show(h, handlers = {}, display) {
  const value = report();
  await h.open({ getReport: () => ({ ok: true, value: { json: value } }), ...handlers }, display);
  h.emit('onEvent', h.started());
  h.emit('onEvent', { type: 'delivery_report', report: value });
  await h.sleep(100);
  await h.q("document.querySelector('.report-evidence summary').scrollIntoView({block:'center'})");
  await h.pointerClick('.report-evidence summary');
  await h.q("document.querySelector('.report-evidence button').scrollIntoView({block:'center'})");
  await h.pointerClick('.report-evidence button');
}
function registerSourceCases(h) {
  const { scenario, q, pointerClick, called, close, shot, sleep, RID } = h;
  scenario('T21-evidence: source pages retain exact Run/source/hash identity and render untrusted text safely', async () => {
    await show(h, { readEvidenceSource: (_run, _source, offset) => ({ ok: true, value: {
      status: 'ok', text: offset ? 'LAST中文🙂' : '<img src=x onerror="alert(1)">', offset,
      nextOffset: offset ? null : 20000, totalChars: 20007, source: { sha256: hash },
    } }) }, { width: 1366, height: 768, zoom: 1.5 });
    await sleep(90);
    assert.equal(await q("$('modal').hidden"), false);
    assert.equal(await q("document.querySelectorAll('#modal img').length"), 0);
    assert.match(await q("$('evidence-source-text').textContent"), /<img src=/);
    assert.deepEqual(called('readEvidenceSource')[0].args, [RID, sourceId, 0, hash]);
    await shot('t21-evidence-source-narrow');
    await pointerClick('#evidence-source-next');
    await sleep(80);
    assert.equal(await q("$('evidence-source-text').textContent"), 'LAST中文🙂');
    assert.deepEqual(called('readEvidenceSource')[1].args, [RID, sourceId, 20000, hash]);
    await close();
  });
  scenario('T21-evidence: a late source response cannot open a dialog in the next conversation', async () => {
    let release;
    await show(h, { readEvidenceSource: () => new Promise(resolve => { release = resolve; }),
      newSession: () => ({ session: 'next', terminals: {} }) });
    assert.equal(typeof release, 'function');
    await h.click('#h-new');
    await sleep(100);
    release({ ok: true, value: { status: 'ok', text: 'OLD_SOURCE', offset: 0,
      nextOffset: null, totalChars: 10, source: { sha256: hash } } });
    await sleep(100);
    assert.equal(await q("$('modal').hidden"), true);
    assert.equal(await q("document.body.textContent.includes('OLD_SOURCE')"), false);
    await close();
  });
}
function registerConclusionCase(h) {
  h.scenario('T21-evidence: the header and report refuse a stale green verdict for a partial result', async () => {
    const value = { ...report(), status: 'partial', gate: { pass: false } };
    await h.open({ getReport: () => ({ ok: true, value: { json: value } }) });
    h.emit('onEvent', h.started());
    h.emit('onEvent', { type: 'delivery_report', report: value });
    h.emit('onEvent', { type: 'run_finished', status: 'partial', verdict: value.verdict, gate: value.gate });
    await h.sleep(100);
    assert.equal(await h.q("$('status').textContent"), '部分完成');
    assert.equal(await h.q("document.querySelector('#report .verdict-conclusion').textContent"), '部分完成');
    assert.equal(await h.q("$('status').className.includes('done')"), false);
    await h.close();
  });
}
module.exports = h => {
  registerSourceCases(h);
  registerConclusionCase(h);
};
