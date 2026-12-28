'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function scopeOfText(text) {
  if (Buffer.isBuffer(text)) text = text.toString('utf8');
  return JSON.parse(execFileSync('python', [path.join(__dirname, 'config-snapshot.py'), 'scope', '--file', '-'], {
    input: text, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  }));
}

function scopedConfigHashes() {
  const codexFile = path.join(os.homedir(), '.codex/config.toml');
  const raw = execFileSync('python', [path.join(__dirname, 'config-snapshot.py'), 'scope', '--file', codexFile], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  const entries = [[codexFile, JSON.parse(raw)]];
  for (const name of ['.claude/settings.json', '.claude/settings.local.json', '.codex/hooks.json']) {
    const file = path.join(os.homedir(), name);
    const hash = fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'absent';
    entries.push([file, hash]);
  }
  return Object.fromEntries(entries);
}

module.exports = { scopedConfigHashes, scopeOfText };
