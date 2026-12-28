'use strict';
require('../scripts/test-sandbox').root();
// The exploration ledger's judgement (explore.js): what is "the same hypothesis again" and what is "nothing learned".
const test = require('node:test');
const assert = require('node:assert/strict');
const { similarity, recordRound, normalizeExplore, ledgerText, SAME } = require('../src/explore');

test('a reworded hypothesis is the same one, in English and Chinese; a different idea about the same thing is not', () => {
  for (const [a, b] of [['the timeout is a wall clock timer', 'The timeout is a wall-clock timer.'], ['超时是固定的墙钟计时器', '超时是一个固定墙钟计时器'],
    ['guard treats // comments as paths', 'The guard treats a // comment as a path'], ['缓存失效导致首屏慢', '首屏慢是因为缓存失效']]) assert.ok(similarity(a, b) >= SAME, `${a} | ${b}`);
  for (const [a, b] of [['超时是因为活动事件缺失', '超时是因为硬上限太低'], ['the timeout fires because activity events are missing', 'the timeout fires because the hard limit is too low'],
    ['首屏慢是因为缓存失效', '首屏慢是因为图片太大']]) assert.ok(similarity(a, b) < SAME, `${a} | ${b}`);
});

test('results are filed under the hypothesis they answer; repeats are not filed; empty or repeated results count as nothing learned', () => {
  const ledger = [];
  assert.deepEqual(recordRound(ledger, { hypothesis: 'H1 the cache is cold' }, 1), { repeatOf: null, retryOf: null, learnedNothing: false }, 'round 1 has nothing to learn from yet');
  assert.equal(recordRound(ledger, { hypothesis: 'H2 the parser is quadratic', learned: 'start-up reads 40 MB' }, 2).learnedNothing, false);
  assert.equal(ledger[0].result, 'start-up reads 40 MB');
  const again = recordRound(ledger, { hypothesis: 'the cache is cold (H1)', learned: 'parsing is linear' }, 3);
  assert.equal(again.repeatOf.round, 1);
  assert.equal(ledger.length, 2, 'a repeated hypothesis is sent back, not filed');
  assert.equal(recordRound(ledger, { hypothesis: 'H4 antivirus scans the files', learned: '没有' }, 4).learnedNothing, true);
  assert.equal(recordRound(ledger, { hypothesis: 'H5 the disk is slow', learned: 'Start-up reads 40 MB.' }, 5).learnedNothing, true, 'the same result again');
  assert.equal(recordRound(ledger, { hypothesis: 'H6 a lock is held', learned: '' }, 6).learnedNothing, true);
  for (const nothing of ['nothing', 'Nothing new.', 'no new information', 'N/A', '无', '没有新发现', '暂无进展。']) assert.equal(recordRound([{ round: 1, hypothesis: 'h', result: '' }], { learned: nothing }, 2).learnedNothing, true, nothing);
  for (const fact of ['没有发现内存泄漏', '无法复现', 'none of the 5 caches were cold', 'nothing is written before the lock']) assert.equal(recordRound([{ round: 1, hypothesis: 'h', result: '' }], { learned: fact }, 2).learnedNothing, false, fact);
});

test('an experiment that did not run may be retried once; the retry is in the ledger; only `retry: true` counts', () => {
  const ledger = [];
  recordRound(ledger, { hypothesis: 'b is quadratic' }, 1);
  assert.ok(recordRound(ledger, { hypothesis: 'b is quadratic', learned: 'did not run', retry: 'yes' }, 2).repeatOf, 'not a boolean: a repeat');
  const r = recordRound(ledger, { hypothesis: 'b is quadratic', learned: 'did not run', retry: true }, 3);
  assert.equal(r.repeatOf, null);
  assert.equal(r.retryOf.round, 1);
  assert.deepEqual(ledger.map((e) => [e.round, e.retryOf || null]), [[1, null], [3, 1]]);
  assert.equal(recordRound(ledger, { hypothesis: 'b is quadratic', learned: 'b 0.3 s', retry: true }, 4).repeatOf.round, 1, 'one retry per hypothesis');
  assert.equal(normalizeExplore({ hypothesis: 'h', retry: true }).retry, true);
  assert.equal(normalizeExplore({ hypothesis: 'h', retry: 1 }).retry, undefined);
});

test('malformed explore fields are dropped, never a reason to reject the decision; the ledger reads back with its charter', () => {
  assert.equal(normalizeExplore('x'), null);
  assert.equal(normalizeExplore({ hypothesis: 3 }), null);
  assert.deepEqual(normalizeExplore({ hypothesis: ' h\n1 ', charter: { question: 'q', success: 7 } }), { hypothesis: 'h 1', learned: '', charter: { question: 'q', success: '', stop: '' } });
  const text = ledgerText({ question: 'q', stop: 's' }, [{ round: 1, hypothesis: 'h', result: 'r' }, { round: 2, hypothesis: 'h2', result: '' }]);
  assert.equal(text, 'Question: q\nStop when: s\n- Round 1: "h" -> r\n- Round 2: "h2" -> (result not reported yet)');
});

test('the lead\'s brief reaches a window in the background as a notification that says the run goes on', () => {
  const { notificationFor } = require('../src/notify');
  const n = notificationFor({ kind: 'event', ev: { type: 'lead_brief', text: '启动时读了 40 MB，\n下一步看缓存。' } }, { where: 'app' });
  assert.equal(n.title, '[app] 💬 领导同步进展（运行继续）');
  assert.equal(n.body, '启动时读了 40 MB， 下一步看缓存。');
});
