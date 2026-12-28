'use strict';
// Best-effort observation of model executors under this session's registered native PIDs.
// Command lines are classified inside the OS query and never returned, archived or displayed.
const { EventEmitter } = require('node:events');
const { execFile } = require('node:child_process');
const path = require('node:path');

function unexpectedModels(rows, roots) {
  const strictBirths = rows.some(p => p.createdTicks !== undefined);
  const births = new Map(rows.map(p => [p.pid, /^\d+$/.test(String(p.createdTicks ?? '')) ? BigInt(p.createdTicks) : null]));
  const owned = new Set(roots.filter(n => Number.isInteger(n) && n > 0 && (!strictBirths || births.get(n) != null)));
  let changed;
  do {
    changed = false;
    for (const p of rows) if (owned.has(p.parentPid) && !owned.has(p.pid) &&
      (!strictBirths || (births.get(p.pid) != null && births.get(p.parentPid) != null && births.get(p.pid) >= births.get(p.parentPid)))) { owned.add(p.pid); changed = true; }
  } while (changed);
  const registered = new Set(roots);
  return rows.filter((p) => owned.has(p.pid) && !registered.has(p.pid) && p.model && !p.informational)
    .map(({ pid, parentPid, model, opaque, createdTicks }) => ({ pid, parentPid, model, ...(opaque ? { opaque: true, createdTicks } : {}) }));
}

// Windows retains a dead parent's PID on an orphan. A newly reused PID must never adopt that older process.
// Optional birth identities are used by acceptance shutdown audits; no command lines leave this query.
function ownedWindowsScript(roots, expectedBirths = {}) {
  const ids = roots.filter((n) => Number.isInteger(n) && n > 0);
  const identities = Object.entries(expectedBirths).map(([id, born]) => {
    if (!ids.includes(Number(id)) || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(born)) throw new Error('invalid process birth identity');
    return `${Number(id)}='${born}'`;
  }).join(';');
  return `$ErrorActionPreference='Stop'
$allRows = @(Get-CimInstance Win32_Process)
$parentsById = @{}
foreach ($row in $allRows) { $parentsById[[int]$row.ProcessId] = $row }
$expectedBirths = @{${identities}}
$ownedIds = [System.Collections.Generic.HashSet[int]]::new()
@(${ids.join(',')}) | ForEach-Object {
  $rootId = [int]$_; $rootRow = $parentsById[$rootId]
  if ($null -ne $rootRow) {
    if ($null -eq $rootRow.CreationDate) { throw 'owned root creation time unavailable' }
    if (-not $expectedBirths.ContainsKey($rootId) -or $rootRow.CreationDate.ToUniversalTime().ToString('o') -eq $expectedBirths[$rootId]) { [void]$ownedIds.Add($rootId) }
  }
}
do { $changed = $false; foreach ($row in $allRows) {
  if ($ownedIds.Contains([int]$row.ParentProcessId)) {
    $parentRow = $parentsById[[int]$row.ParentProcessId]
    if ($null -eq $parentRow.CreationDate -or $null -eq $row.CreationDate) { throw 'owned descendant creation time unavailable' }
    if ($row.CreationDate -ge $parentRow.CreationDate -and $ownedIds.Add([int]$row.ProcessId)) { $changed = $true }
  }
} } while ($changed)`;
}

// Codex re-runs its own binary for native tools: `codex.exe --codex-run-as-<tool>` (apply_patch, filesystem helper) and, in
// the elevated Windows sandbox, `codex.exe --run-as-windows-sandbox ...` for every sandboxed command or file edit.
// Those helpers call no model; a model process started under one is still owned and still detected.
const CODEX_HELPER = '^\\s*(?:"[^"]*"|\\S+)\\s+--(?:codex-)?run-as-[a-z-]+(?:\\s|$)';
// Claude Code's Windows build runs its bundled ripgrep as its own binary: `claude.exe --no-config ...` for the Grep and Glob
// tools and for the file list it builds at start (measured, 2.1.312: `--no-config --files --hidden`, `--no-config --hidden
// --glob --max-columns -c -H --null`). In a project with many files it lives for seconds and was taken for a delegation.
// The Claude CLI itself rejects `--no-config` ("unknown option") before any model call, so this first argument is no way
// around the check; a model process started under it is still owned and still detected.
const CLAUDE_RIPGREP = '^\\s*(?:"[^"]*"|\\S+)\\s+--no-config(?:\\s|$)';
// The Antigravity CLI starts its own updater as a child: `agy --bg-updater --app --gemini` (measured, agy 1.5.2, in the real window
// at every start). It calls no model; seen after the first input it would have been taken for a delegation and stopped the run.
// A model process started under it is still owned and still detected.
const AGY_HELPER = '^\\s*(?:"[^"]*"|\\S+)\\s+--bg-updater(?:\\s|$)';
// Windows returns no command line for a process it has only just created, or for one under the sandbox account (measured,
// Codex 0.164 elevated sandbox: a file edit's `--run-as-windows-sandbox` helper and its short-lived `.sandbox-bin\codex.exe`
// child were both seen that way and stopped the Worker). Such an "opaque" process is judged once its command line can be
// read, and flagged if it is still unreadable after OPAQUE_GRACE_MS: a helper exits or becomes readable well before that.
const OPAQUE_GRACE_MS = 15000;

function queryWindows(roots) {
  const ids = roots.filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return Promise.resolve([]);
  const script = `${ownedWindowsScript(ids)}
$safeRows = @($allRows | Where-Object { $ownedIds.Contains([int]$_.ProcessId) } | ForEach-Object {
  $engine = $null
  if ($_.Name -match '^(claude|codex|agy|gemini)(?:\\.exe)?$') { $engine = $Matches[1].ToLower() }
  elseif ($_.Name -eq 'node.exe' -and $_.CommandLine -match '(?:@anthropic-ai[/\\\\]claude-code|@openai[/\\\\]codex)[/\\\\]') { $engine = 'model-cli-wrapper' }
  $helper = ($engine -eq 'codex' -and $_.CommandLine -match '${CODEX_HELPER}') -or ($engine -eq 'claude' -and $_.CommandLine -match '${CLAUDE_RIPGREP}') -or ($engine -eq 'agy' -and $_.CommandLine -match '${AGY_HELPER}')
  $opaque = ($engine -eq 'codex' -or $engine -eq 'claude' -or $engine -eq 'agy' -or $engine -eq 'gemini') -and [string]::IsNullOrEmpty($_.CommandLine)
  $flags = ''
  # option names only, outside quoted text: never a value, a path or words of a prompt
  if ($engine) { $bare = [regex]::Replace([string]$_.CommandLine, '"[^"]*"', ' '); $flags = (@([regex]::Matches($bare, '(?<=\\s)--?[A-Za-z][A-Za-z0-9-]{0,40}') | ForEach-Object { $_.Value } | Select-Object -Unique -First 12) -join ' ') }
  [pscustomobject]@{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; createdTicks = [string]$_.CreationDate.ToUniversalTime().Ticks; model = $engine; opaque = [bool]$opaque; informational = [bool]($helper -or $_.CommandLine -match '\\s--(?:help|version)\\s*"?\\s*$'); flags = $flags }
})
ConvertTo-Json -InputObject $safeRows -Compress`;
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 8000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
    if (err) { reject(new Error('owned process-tree observation unavailable')); return; }
    try { const rows = JSON.parse(stdout || '[]'); resolve(Array.isArray(rows) ? rows : [rows]); } catch { reject(new Error('invalid process-tree observation')); }
  }));
}

// Every terminal that uses the Windows query samples on one shared clock: one PowerShell process reads the process table for
// all of them (the union of their roots) instead of one process per terminal every 1.5 s. A terminal with no turn in progress
// is sampled every IDLE_EVERY ticks (6 s); a model process started under it is still found, a little later.
const IDLE_EVERY = 4;
const group = { members: new Set(), timer: null, busy: false, tick: 0 };
async function sampleGroup() {
  if (group.busy) return;
  group.tick++;
  const due = [...group.members].filter(m => !m.closed && !m.inflight && (group.tick % IDLE_EVERY === 0 || m.active()));
  if (!due.length) return;
  group.busy = true;
  const batch = due.map(m => [m, m.roots()]), union = [...new Set(batch.flatMap(([, roots]) => roots))];
  try { const rows = await queryWindows(union); for (const [m, roots] of batch) m.consume(roots, rows); }
  catch (err) { for (const [m] of batch) m.unavailable(err); }
  finally { group.busy = false; }
}
function joinGroup(monitor) {
  group.members.add(monitor);
  if (!group.timer) { group.timer = setInterval(sampleGroup, monitor.intervalMs); group.timer.unref(); }
}
function leaveGroup(monitor) {
  group.members.delete(monitor);
  if (!group.members.size && group.timer) { clearInterval(group.timer); group.timer = null; }
}

// A model can only start another model after it was given something to do. A model-named process born before the first input
// reached the terminal (measured 2026-10-28: Claude Code 2.1.312 resuming a conversation in a large project, both terminals,
// before any message) is the CLI's own start-up work: it is reported with its option names, and the terminal is not stopped.
// `judgeFrom` returns when the first input was typed (ms since the epoch), or null while nothing has been typed yet.
const ticksAt = (ms) => (BigInt(Math.floor(ms)) + 62135596800000n) * 10000n;   // .NET UTC ticks, as createdTicks
const bornBefore = (ticks, ms) => ms == null || (/^\d+$/.test(String(ticks ?? '')) && BigInt(ticks) < ticksAt(ms));

class ProcessTreeMonitor extends EventEmitter {
  constructor({ roots, query = queryWindows, intervalMs = 1500, opaqueGraceMs = OPAQUE_GRACE_MS, now = Date.now, active = () => true, judgeFrom = null }) {
    super(); Object.assign(this, { roots, query, intervalMs, opaqueGraceMs, now, active, judgeFrom }); this.closed = false; this.opaqueSince = new Map(); this.startupSeen = new Set();
  }
  start() {
    if (this.timer || this.joined || this.closed) return;
    if (this.query === queryWindows) { this.joined = true; joinGroup(this); }
    else { this.timer = setInterval(() => this.sample(), this.intervalMs); this.timer.unref(); }
    this.sample();
  }
  async sample() {
    if (this.closed || this.inflight) return;
    this.inflight = true;
    try {
      const roots = this.roots();
      this.consume(roots, await this.query(roots));
    } catch (err) { this.unavailable(err); }
    finally { this.inflight = false; }
  }
  // rows of a query over (at least) these roots
  consume(roots, rows) {
    if (this.closed) return;
    if (JSON.stringify([...roots].sort()) !== JSON.stringify([...this.roots()].sort())) return;
    let found = unexpectedModels(rows, roots);
    const at = this.now(), alive = new Map();
    if (this.judgeFrom) {
      const from = this.judgeFrom(), byPid = new Map(rows.map(r => [r.pid, r])), early = [];
      found = found.filter(p => { const row = byPid.get(p.pid) || {}; if (!bornBefore(row.createdTicks, from)) return true; early.push({ p, row }); return false; });
      const fresh = early.filter(({ p, row }) => !this.startupSeen.has(`${p.pid}:${row.createdTicks}`));
      for (const { p, row } of fresh) this.startupSeen.add(`${p.pid}:${row.createdTicks}`);
      if (fresh.length) this.emit('startup', { code: 'startup_model_process', processes: fresh.map(({ p, row }) => ({ pid: p.pid, parentPid: p.parentPid, model: p.model, flags: row.flags || '' })) });
    }
    for (const p of found.filter(p => p.opaque)) { const key = `${p.pid}:${p.createdTicks}`; alive.set(key, this.opaqueSince.get(key) ?? at); }
    this.opaqueSince = alive;
    // Option names only (never values) go with the violation, so the record says what kind of process it was
    // (2026-11-07: a plugin's `codex app-server` was logged as just "codex" and took a re-run to identify).
    const flagsOf = new Map(rows.map(r => [r.pid, r.flags]));
    const models = found.filter(p => !p.opaque || at - alive.get(`${p.pid}:${p.createdTicks}`) >= this.opaqueGraceMs)
      .map(({ pid, parentPid, model, opaque }) => ({ pid, parentPid, model, ...(flagsOf.get(pid) ? { flags: flagsOf.get(pid) } : {}), ...(opaque ? { opaque: true } : {}) }));
    if (models.length) { this.emit('violation', { code: 'unregistered_model_process', processes: models }); this.stop(); }
  }
  unavailable(err) { if (!this.closed && !this.warned) { this.warned = true; this.emit('unavailable', { code: 'process_observation_unavailable', message: err.message }); } }
  stop() { this.closed = true; clearInterval(this.timer); this.timer = null; if (this.joined) { this.joined = false; leaveGroup(this); } }
}

module.exports = { ProcessTreeMonitor, unexpectedModels, queryWindows, ownedWindowsScript, CODEX_HELPER, CLAUDE_RIPGREP, AGY_HELPER, OPAQUE_GRACE_MS };
