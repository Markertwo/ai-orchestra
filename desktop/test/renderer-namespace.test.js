'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { inspect, inspectSources } = require('../scripts/renderer-namespace');

const head = 'const O = window.OrchApp || (window.OrchApp = {});\n';

test('every name the real page files use through O is set by one of them', () => {
  const result = inspect(path.resolve(__dirname, '..'));
  assert.deepEqual(result.errors, []);
});

test('registrations by Object.assign, by assignment and by destructuring all count', () => {
  const files = [
    { file: 'a.js', text: head + 'Object.assign(O, { show, hide });\nO.count = 0;\n({ mode: O.mode, x: local } = read());\nO.total += 1;\n' },
    { file: 'b.js', text: head + 'O.show(); O.hide(); O.count++; if (O.mode === 1) O.total;\n' },
  ];
  assert.deepEqual(inspectSources(files).errors, []);
});

test('a name used through O that nothing sets is reported with the files that use it; a comparison is not a registration', () => {
  const files = [
    { file: 'a.js', text: head + 'Object.assign(O, { show });\nif (O.ready === true) O.show();\n' },
    { file: 'b.js', text: head + 'O.shwo();\n' },
  ];
  assert.deepEqual(inspectSources(files).errors, ['O.ready is used in a.js but no page file sets it', 'O.shwo is used in b.js but no page file sets it']);
});

test('files that do not share O are not read', () => {
  assert.deepEqual(inspectSources([{ file: 'c.js', text: 'const O = {}; O.anything();' }]).errors, []);
});
