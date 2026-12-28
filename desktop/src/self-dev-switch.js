'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { sha } = require('./self-dev-files');
const { nodeBinary } = require('./engines');
const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
function scriptFor(receipt, kind, profileDir, runsDir) {
  const program = kind === 'candidate' ? receipt.candidate : receipt.controller;
  const root = path.dirname(receipt.controller);
  const distribution = path.join(receipt.controller, 'desktop/node_modules/electron');
  const executable = path.join(distribution, 'dist', fs.readFileSync(path.join(distribution, 'path.txt'), 'utf8').trim());
  const dataSource = kind === 'candidate' ? runsDir : path.join(root, 'backup/runs');
  const checker = path.join(receipt.controller, 'desktop/scripts/self-dev-switch-check.js');
  const checkerHash = sha(fs.readFileSync(checker));
  return [
    "$ErrorActionPreference = 'Stop'",
    "Write-Host '请先通过应用菜单退出 AI Orchestra，再运行此脚本。当前程序和数据会保留。'",
    'if ((Get-FileHash -LiteralPath ' + quote(checker) + ' -Algorithm SHA256).Hash.ToLowerInvariant() -ne ' +
      quote(checkerHash) + ") { throw '启动检查器已变化' }",
    '& ' + quote(nodeBinary()) + ' ' + [checker, receipt.controller, receipt.candidate, receipt.controllerHash,
      receipt.candidateFullHash, kind].map(quote).join(' '),
    "if ($LASTEXITCODE -ne 0) { throw '程序哈希核对未通过' }",
    '$base = ' + quote(root),
    '$slot = Join-Path $base (' + quote(kind + '-launch-') + ' + [guid]::NewGuid().ToString())',
    '$slot = [IO.Path]::GetFullPath($slot)',
    'if (-not $slot.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {',
    "  throw '启动目录越界'",
    '}',
    "New-Item -ItemType Directory -Path $slot | Out-Null",
    "$launchProfile = Join-Path $slot 'profile'",
    'if (Test-Path -LiteralPath ' + quote(profileDir) + ') {',
    '  Copy-Item -LiteralPath ' + quote(profileDir) + ' -Destination $launchProfile -Recurse -ErrorAction Stop',
    '}',
    "$data = Join-Path $slot 'runs'",
    'Copy-Item -LiteralPath ' + quote(dataSource) + ' -Destination $data -Recurse -ErrorAction Stop',
    '$env:ORCH_PROFILE_DIR = $launchProfile',
    '$env:ORCH_RUNS_DIR = $data',
    'Start-Process -FilePath ' + quote(executable) + ' -ArgumentList ' + quote('"' + path.join(program, 'desktop') + '"') +
      ' -WorkingDirectory ' + quote(path.join(program, 'desktop')) + ' -WindowStyle Hidden',
    "Write-Host ('独立启动目录：' + $slot)",
  ].join('\r\n') + '\r\n';
}
function writeSwitchScripts(receipt, profileDir, runsDir) {
  const root = path.dirname(receipt.controller);
  const files = [];
  for (const kind of ['candidate', 'rollback']) {
    const file = path.join(root, kind === 'candidate' ? 'start-candidate.ps1' : 'rollback-program-config-data.ps1');
    const content = Buffer.from('\ufeff' + scriptFor(receipt, kind, profileDir, runsDir), 'utf8');
    fs.writeFileSync(file, content, { flag: 'wx' });
    files.push({ path: file, sha256: sha(content), bytes: content.length, encoding: 'UTF-8 BOM' });
  }
  return files;
}
module.exports = { writeSwitchScripts, scriptFor };
