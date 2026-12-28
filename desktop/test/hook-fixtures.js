'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { createHookSnapshot } = require('../src/hook-snapshot');

const ROOT = require('../scripts/test-sandbox').fixturePath('hook-snapshots');
// Each test-file process gets its own namespace. Labels remain stable inside that process where
// session reuse is intentional, while parallel files and later test runs cannot share snapshots.
const PROCESS_NAMESPACE = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
function hookSnapshotFor(label, options) {
  const key = crypto.createHash('sha256').update(String(label)).digest('hex').slice(0, 24);
  return createHookSnapshot(path.join(ROOT, `${PROCESS_NAMESPACE}-${key}`), options);
}

function sessionDirForTest(label) {
  const key = crypto.createHash('sha256').update(String(label)).digest('hex').slice(0, 24);
  return path.join(ROOT, 'manager-sessions', `${PROCESS_NAMESPACE}-${key}`);
}

module.exports = { hookSnapshotFor, sessionDirForTest };
