'use strict';
// Syntax, lockfile, repository hygiene, IPC contract, page namespace and error-finding lint gate, including the sandbox preload, renderer and test harnesses.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : /\.(c?js)$/.test(e.name) ? [path.join(dir, e.name)] : []);
}
let failed = 0, checked = 0;
for (const folder of ['src', 'scripts', 'test']) for (const file of files(path.join(root, folder))) {
  checked++;
  try { new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file }); }
  catch (e) { failed++; console.error(e.message + '\n' + path.relative(root, file)); }
}
// Keep the lockfile root and manifest in agreement without touching installed dependencies.
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages[''];
for (const key of ['name', 'version', 'dependencies', 'devDependencies', 'engines']) {
  if (JSON.stringify(manifest[key]) !== JSON.stringify(lock[key])) { failed++; console.error(`package-lock root differs from package.json: ${key}`); }
}
// Every tracked path is checked, even when it is outside desktop/.
try {
  const hygiene = require('./repository-hygiene').inspectRepository(path.resolve(root, '..'));
  console.log(JSON.stringify({ repositoryHygiene: hygiene.ok ? 'PASS' : 'FAIL', ...hygiene }));
  failed += hygiene.errors.length;
} catch (error) { failed++; console.error('Repository hygiene failed: ' + error.message); }
// The bridge is hand-written on three sides (main, sandboxed preload, page); a misspelt channel is an error here, not at click time.
try {
  const bridge = require('./ipc-contract').inspect(root);
  console.log(JSON.stringify({ ipcContract: bridge.ok ? 'PASS' : 'FAIL', handlers: bridge.handlers, events: bridge.events, exposed: bridge.exposed }));
  for (const error of bridge.errors) { failed++; console.error('IPC contract: ' + error); }
} catch (error) { failed++; console.error('IPC contract check failed: ' + error.message); }
// The page's files share one object (window.OrchApp): a name used through it that no file sets would be undefined only when run.
try {
  const shared = require('./renderer-namespace').inspect(root);
  console.log(JSON.stringify({ rendererNamespace: shared.ok ? 'PASS' : 'FAIL', defined: shared.defined, used: shared.used }));
  for (const error of shared.errors) { failed++; console.error('Renderer namespace: ' + error); }
} catch (error) { failed++; console.error('Renderer namespace check failed: ' + error.message); }
// Error-finding lint (undefined names, duplicate keys, unreachable code). Rules are in eslint.config.js; no style rules.
{
  const lint = require('node:child_process').spawnSync(process.execPath, [path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js'), '.'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (lint.status !== 0) { failed++; console.error((lint.stdout || '') + (lint.stderr || '') + (lint.error ? lint.error.message : '') || 'ESLint failed'); }
  console.log(JSON.stringify({ eslint: lint.status === 0 ? 'PASS' : 'FAIL' }));
}
console.log(`Checked ${checked} JavaScript files and dependency lock; ${failed} errors`);
process.exitCode = failed ? 1 : 0;
