'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require('electron'), [path.resolve(__dirname, '..')], { env, stdio: 'inherit' });
child.once('error', (e) => { console.error(e.message); process.exitCode = 1; });
child.once('exit', (code) => { process.exitCode = code ?? 1; });
