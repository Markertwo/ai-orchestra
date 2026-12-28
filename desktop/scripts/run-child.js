'use strict';
const { spawn, spawnSync } = require('node:child_process');
const { pinProcess, terminateOwned } = require('../src/owned-process');

function killTree(child) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  if (process.platform === 'win32') {
    return terminateOwned(child);
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
  const force = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }, 2000);
  child.once('close', () => clearTimeout(force));
  force.unref();
}

function runChild(command, args, { cwd, env = process.env, timeoutMs, windowsHide = true } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error('timeoutMs must be positive');
  return new Promise((resolve) => {
    let stdout = '', stderr = '', error = null, timedOut = false, settled = false;
    const child = spawn(command, args, { cwd, env, windowsHide, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    pinProcess(child);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', (value) => { error = value; });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.once('close', async (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      await child.ownedCleanup;
      resolve({ status: code == null ? 1 : code, code, signal, error, timedOut, stdout, stderr });
    });
  });
}

module.exports = { runChild, killTree };
