'use strict';
require('../scripts/test-sandbox').root();
// Antigravity CLI usage is priced at the providers' public API rates: its Gemini models from Google's Gemini API page (checked
// 2026-11-07, with the increases Google announced there), its Claude models from the Claude table; GPT-OSS stays unpriced.
const test = require('node:test');
const assert = require('node:assert/strict');
const { geminiRate, agyCostParts } = require('../src/pricing');

const NOV = Date.parse('2026-11-07T12:00:00Z');
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

test('agy model ids with an effort tier find their Gemini row; another model of the family does not', () => {
  for (const id of ['gemini-3.8-flash', 'gemini-3.8-flash-low', 'gemini-3.8-flash-high', 'gemini-2.5-flash-001']) assert.ok(geminiRate(id, { at: NOV }), id);
  assert.equal(geminiRate('gemini-3.8-flash-lite-x', { at: NOV }), null, 'flash-lite is not a tier of flash');
  assert.equal(geminiRate('gemini-9-ultra', { at: NOV }), null);
  assert.equal(geminiRate('gemini-2.5-flash-lite', { at: NOV }).in, 0.1, 'the longer name wins');
});

test('announced increases apply from their date; long prompts use their own rate', () => {
  assert.equal(geminiRate('gemini-4-argon-high', { at: NOV }).in, 2);
  assert.equal(geminiRate('gemini-4-argon-high', { at: Date.parse('2026-12-01T00:00:00Z') }).in, 4);
  assert.equal(geminiRate('gemini-3.8-flash-low', { at: Date.parse('2026-12-31T23:59:59Z') }).out, 3.75);
  assert.equal(geminiRate('gemini-3.8-flash-low', { at: Date.parse('2027-01-01T00:00:00Z') }).out, 7.5);
  assert.equal(geminiRate('gemini-3.1-pro-preview', { promptTokens: 200000, at: NOV }).in, 2);
  assert.equal(geminiRate('gemini-3.1-pro-preview', { promptTokens: 200001, at: NOV }).in, 4);
});

test('one agy call: cached input at the cache rate, thinking billed as output; unknown providers stay unpriced', () => {
  const u = { input: 100000, cacheRead: 20000, output: 2000, thinking: 1000 };
  const flash = agyCostParts('gemini-3.8-flash-low', u, { at: NOV });
  close(flash.input, 80000 * 0.75 / 1e6); close(flash.cacheRead, 20000 * 0.075 / 1e6); close(flash.output, 3000 * 3.75 / 1e6);
  assert.equal(flash.cacheWrite, 0);
  assert.ok(agyCostParts('claude-sonnet-5-5-medium', u, { at: NOV }), 'agy Claude models use the Claude table');
  assert.equal(agyCostParts('gpt-oss-120b-medium', u, { at: NOV }), null);
});
