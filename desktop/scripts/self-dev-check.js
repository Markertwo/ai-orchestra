'use strict';
// This script is copied into the stable controller and never read from the writable candidate.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { inventory } = require('../src/self-dev-files');
function checkCandidate(candidate) {
  const directory = fs.realpathSync.native(candidate);
  const entries = inventory(directory).files;
  const errors = [];
  let checked = 0;
  for (const entry of entries) {
    if (!/^desktop\/(src|scripts|test)\/.*\.(c?js)$/.test(entry.file)) continue;
    checked++;
    try { new vm.Script(fs.readFileSync(path.join(directory, entry.file), 'utf8'), { filename: entry.file }); }
    catch (error) { errors.push({ file: entry.file, message: error.message }); }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'desktop/package.json'), 'utf8'));
  const locked = JSON.parse(fs.readFileSync(path.join(directory, 'desktop/package-lock.json'), 'utf8')).packages[''];
  for (const key of ['name', 'version', 'dependencies', 'devDependencies', 'engines']) {
    if (JSON.stringify(manifest[key]) !== JSON.stringify(locked[key])) errors.push({ file: 'package-lock.json', message: key });
  }
  if (!checked) errors.push({ file: 'desktop/src', message: 'candidate has no source files' });
  return { checker: __filename, candidate: directory, checked, errors, candidateHash: inventory(directory).sha256,
    candidateCodeExecutedBySyntaxChecker: false, functionalTestsRequiredSeparately: true };
}
if (require.main === module) {
  try {
    const result = checkCandidate(process.argv[2]);
    console.log(JSON.stringify(result));
    process.exitCode = result.errors.length ? 1 : 0;
  } catch (error) {
    console.error(error.stack);
    process.exitCode = 1;
  }
}
module.exports = { checkCandidate };

