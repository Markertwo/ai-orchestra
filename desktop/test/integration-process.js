'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { pinProcess, terminateOwned } = require('../src/owned-process');

const DESKTOP = path.resolve(__dirname, '..');
function killTree(child) {
  const pid = child && child.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    return terminateOwned(child);
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
  const force = setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} } }, 2000);
  child.once('close', () => clearTimeout(force));
  force.unref();
}

function runBoundedProcess(name, args, { timeoutMs, env = process.env } = {}) {
  const logDir = require('../scripts/test-sandbox').fixturePath('integration-logs');
  fs.mkdirSync(logDir, { recursive: true });
  const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const logFile = path.join(logDir, `${name}-${stamp}.log`);
  const output = fs.createWriteStream(logFile, { flags: 'wx' });
  return new Promise((resolve) => {
    let stdout = '', stderr = '', timedOut = false, spawnError = null, settled = false;
    const child = spawn(process.execPath, args, { cwd: DESKTOP, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    pinProcess(child);
    child.stdout.on('data', (data) => { stdout += data.toString(); output.write(data); });
    child.stderr.on('data', (data) => { stderr += data.toString(); output.write(data); });
    child.on('error', (error) => { spawnError = error; });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.on('close', async (code, signal) => {
      if (settled) return;
      settled = true; clearTimeout(timer); output.end();
      await child.ownedCleanup;
      resolve({ code, signal, error: spawnError, timedOut, stdout, stderr, logFile });
    });
  });
}

module.exports = { runBoundedProcess };
