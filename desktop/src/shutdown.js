'use strict';
// Closing the app must always end the process. The native terminal library can, rarely, leave the process unable to exit
// (found with real terminals: exiting while a pseudo-console is still being torn down). A zombie would also hold the
// single-instance lock, so the next launch would silently do nothing. The watchdog is a SEPARATE tiny process: it works
// even when this one is stuck in native code.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { captureIdentity, guardedTerminationScript, powershell } = require('./owned-process');

function watchdogCommand(pid, imageName, seconds) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('invalid pid');
  if (!/^[\w.-]+$/.test(imageName)) throw new Error('invalid image name');
  // ping is the classic way to sleep in cmd; the image-name filter makes a recycled PID harmless
  return `ping -n ${Math.max(2, Math.round(seconds) + 1)} 127.0.0.1 >nul & taskkill /F /T /FI "PID eq ${pid}" /FI "IMAGENAME eq ${imageName}"`;
}

function armWatchdog({ pid = process.pid, image = path.basename(process.execPath), seconds = 8 } = {}) {
  if (process.platform !== 'win32') return null;
  watchdogCommand(pid, image, seconds); // retain the original argument validation and public compatibility helper
  const identity = captureIdentity(pid);
  if (!identity || identity.name.toLowerCase() !== image.toLowerCase()) return null;
  // PowerShell does not execute this multiline command under DETACHED_PROCESS.
  // Hidden with no inherited stdio remains independent after this App exits.
  const child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-Command', guardedTerminationScript(identity, seconds)], { stdio: 'ignore', windowsHide: true });
  child.unref();
  return child;
}

module.exports = { armWatchdog, watchdogCommand };
