'use strict';
// Error-finding rules only: names that do not exist, code that cannot run, keys that overwrite each other.
// No style or formatting rules, so this never asks for a rewrite of existing files (several are hash-frozen).
const globals = require('globals');

const rules = {
  'no-undef': 'error',
  'no-const-assign': 'error',
  'no-dupe-keys': 'error',
  'no-dupe-args': 'error',
  'no-dupe-class-members': 'error',
  'no-dupe-else-if': 'error',
  'no-duplicate-case': 'error',
  'no-func-assign': 'error',
  'no-import-assign': 'error',
  'no-obj-calls': 'error',
  'no-self-assign': 'error',
  'no-setter-return': 'error',
  'no-this-before-super': 'error',
  'no-unreachable': 'error',
  'no-unsafe-finally': 'error',
  'no-unsafe-negation': 'error',
  'no-compare-neg-zero': 'error',
  'no-async-promise-executor': 'error',
  'getter-return': 'error',
  'use-isnan': 'error',
  'valid-typeof': 'error',
};

module.exports = [
  { ignores: ['node_modules/**', 'smoke-output/**', 'dist/**', 'test/fixtures/**'] },
  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node } },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules,
  },
  {
    // Page scripts are plain <script> files: each publishes its API on window and app.js reads it from there.
    files: ['src/renderer/**/*.js', 'src/shared/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, module: 'readonly', Terminal: 'readonly', FitAddon: 'readonly' } },
  },
];
