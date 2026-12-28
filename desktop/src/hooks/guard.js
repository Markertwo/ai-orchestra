'use strict';
// Claude Code PreToolUse hook: the tool-level boundary for a Claude agent. argv[2] is a JSON config file:
//   { role: "lead" | "worker", workspace, audit, network }
// Decisions are appended to the audit file, so the app (and you) can see what was blocked.
//
// What this enforces, and what it cannot:
//   - hard:   file-edit tools may only write inside the workspace (never into .git); the lead may not write at all. When the
//             person chose folders for the request (<workspace>/.orchestra/scope.json, see scope.js), only inside those
//             (and .tmp/, for throwaway files).
//   - best effort: shell commands are screened for history rewrites, writes outside the workspace, network and
//     system-level commands. A determined command can still slip past a text screen; the app therefore also
//     re-checks the real git state after every turn (see conductor.js). There is no OS sandbox for Claude.
// On any internal error it DENIES (fail closed).
const fs = require('node:fs');
const path = require('node:path');

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const DELEGATION_TOOLS = ['Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage'];
const UNSAFE_MCP = /(?:^|[_-])(?:node[_-]?repl|cua[_-]?repl|computer|browser|chrome|preview|playwright|shell|terminal|exec|delegate|subagent|spawn[_-]?agent)(?:[_-]|$)/i;
const READ_MCP = /^(?:read|get|list|search|find|fetch|query|resolve|lookup|describe|inspect|calculate|count|check)(?:[_A-Z-]|$)/i;

const GIT_MUTATING = new Set(['commit', 'push', 'pull', 'fetch', 'reset', 'checkout', 'switch', 'branch', 'stash', 'clean', 'rebase', 'merge', 'cherry-pick',
  'revert', 'tag', 'am', 'apply', 'restore', 'rm', 'mv', 'worktree', 'filter-branch', 'update-ref', 'reflog', 'gc', 'remote', 'config', 'submodule', 'init', 'clone']);
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);

// Every git invocation in a command line, reduced to its subcommand: `git -C . clean -fd` -> "clean".
// (The global options before the subcommand can hide it from a plain pattern match.)
function gitSubcommands(cmd) {
  const out = [];
  for (const m of String(cmd).matchAll(/\bgit\b([^;&|\n]*)/gi)) {
    const tokens = m[1].trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i].replace(/^["']|["']$/g, '');
      if (GIT_OPTIONS_WITH_VALUE.has(t)) { i++; continue; }
      if (t.startsWith('-')) continue;
      out.push(t.toLowerCase());
      break;
    }
  }
  return out;
}
const gitMutates = (cmd) => gitSubcommands(cmd).some((s) => GIT_MUTATING.has(s));
const SYSTEM_DANGEROUS = /\bformat\s+[a-z]:|\b(diskpart|shutdown|restart-computer|stop-computer|reg\s+(?:add|delete|import)|schtasks|sc\s+(?:delete|config|stop)|netsh|takeown|icacls|cipher\s+\/w|bcdedit|vssadmin|net\s+user|set-executionpolicy|stop-process|taskkill)\b/i;
const NETWORK = /\b(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|npm\s+(?:install|i|add|ci)|pnpm\s+(?:install|add)|yarn\s+(?:install|add)|pip3?\s+install|python\s+-m\s+pip\s+install|winget|choco|scoop)\b/i;
// `>` as a redirection, not as part of `=>` (an arrow function in an inline script), `->` or `>=`
const WRITE_VERB = /((?<![=-])>>?(?!=)|\b(rm|rmdir|del|erase|mv|move|cp|copy|xcopy|robocopy|mkdir|md|touch|tee|ni|new-item|remove-item|ri|set-content|add-content|out-file|move-item|copy-item|rename-item|sed\s+-i|truncate)\b)/i;
// A path counts only where a WORD starts (not the tail of `.orchestra/x.md`, which is relative): the lookbehind sees to that. `<` is
// not a word start here: `</div>` in a quoted string is markup, and `< file` only reads. A UNC path is \\host\share, not any `\\`:
// the host cannot end in `-` or `.`, and an escape written with a doubled backslash in code (`[\\u4e00-\\u9fa5]`, `\\d\\s`, `\\x41\\`)
// is not a host (runs 20261104-045128 and 20261122-064312: a CJK regex in a patch script was refused as a write outside).
const UNC_HOST = String.raw`\\\\(?!(?:[dDwWsSbBnrtfv]|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{2})\\)[A-Za-z0-9._$-]*[A-Za-z0-9_$]\\`;
const PATH_TOKEN = new RegExp(String.raw`(?<=^|[\s"'=(>,;|&])(?:[A-Za-z]:[\\/][^\s"'|;&<>)]*|${UNC_HOST}[^\s"'|;&<>)]*|` +
  String.raw`\/[A-Za-z]\/[^\s"'|;&<>)]*|\/[^\s"'|;&<>)]+|~[\\/][^\s"'|;&<>)]*|\.\.[\\/][^\s"'|;&<>)]*|\$HOME[^\s"'|;&<>)]*|%[A-Za-z]+%[^\s"'|;&<>)]*|\$env:[A-Za-z]+[^\s"'|;&<>)]*)`, 'g');
// `2>&1`, `2>/dev/null`, `>nul` write nothing; they must not make a harmless command look like a write.
const REDIRECT_NOISE = /\d*>&\d+|\d*>>?\s*(?:\/dev\/null|nul)(?![\w.\\/-])/gi;
// A sed expression (`s/old/new/g`, `87s|a|b|`) is text to match, not a path: `s/2026\([0-9]\)/x/` must not read as the path /2026...
const SED_EXPRESSION = /(?<=^|[\s"';])(?:\d+(?:,\d+)?|\$)?s([/|#,:])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*/g;
// What looks like a path but is not one: slashes alone (a `//` comment in an inline script), a /regex/ with escapes like \d or \(,
// a switch of a Windows program (`rmdir /s /q`, `robocopy /MIR`, `attrib /A:H`), or Git Bash's `//c` for cmd's own /c.
const notAPath = (p) => /^\/+$/.test(p) || (/^\/(?![A-Za-z]\/)/.test(p) && /\\[dDwWsSbB()[\]{}.+*?|^$1-9]/.test(p)) ||
  /^\/[A-Za-z?]$/.test(p) || /^\/[A-Z][A-Z0-9]{1,7}(?::\S*)?$/.test(p) || /^\/\/[A-Za-z]+$/.test(p);

// ---- what of a command is shell, and what is code or data ----------------------------------------------------------
// Real refusals (runs of 2026-10-16..20, all false): regexes, markup and URL paths inside inline scripts and inside files written
// with a heredoc were read as paths outside the workspace. So the shell words are screened as before, but:
// - a heredoc into `cat`/`tee` is the file's content (data): its destination is on the shell line, the body is not screened;
// - a heredoc into an interpreter, and `node -e` / `python -c` code, is code: there a bare /word is a regex, a URL or markup far
//   more often than a file, so code is screened only for paths that cannot be anything else (C:\..., \\host\share, ~/, $HOME);
// - an unquoted heredoc or a double-quoted script with $(...) or `...` runs shell inside it: that stays screened as shell.
const DATA_INTO = new Set(['cat', 'tee']);
const CODE_INTO = new Set(['python', 'python3', 'py', 'node', 'deno', 'bun', 'ruby', 'perl', 'php']);
const EXPANDS = /\$\(|`/;
const INLINE_CODE = /\b(?:node|python3?|py|deno|bun|ruby|perl|php)(?:\.exe)?(?:\s+-{1,2}[A-Za-z][\w-]*)*?\s+(?:-[ecpr]|--eval|--print)\s+("(?:\\[\s\S]|[^"\\])*"|'[^']*')/gi;
const STRONG_PATH = new RegExp(String.raw`(?<=^|[\s"'${'`'}=(,;[{])(?:[A-Za-z]:[\\/]|${UNC_HOST}|~[\\/]|\$HOME\b|%[A-Za-z]+%|\$env:[A-Za-z]+)[^\s"'${'`'}|;&<>)\]},]*`, 'g');
const CODE_WRITES = /\b(?:write\w*|append\w*|open|mkdirs?|makedirs|mkdtemp|rmdir|rmtree|rm|unlink\w*|remove|rename\w*|copy\w*|move|symlink\w*|truncate|chmod|Set-Content|Out-File)\s*\(/i;
// code that hands a command line to a shell (`execSync('rm -rf ...')`, `subprocess.run(...)`): that line is screened as shell
const CODE_RUNS_SHELL = /\b(?:exec\w*|spawn\w*|system|popen|Popen|check_output|check_call|call|run)\s*\(|child_process|subprocess/;

// The command's word that a heredoc on this line feeds: `cd x && python - <<'EOF'` -> "python", and past variables set for it:
// `PYTHONIOENCODING=utf-8 .venv/Scripts/python - <<'EOF'` -> "python".
function consumerOf(before) {
  const seg = before.split(/[;&|]/).pop().trim().replace(/^(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, '');
  const word = (seg.match(/^(?:sudo\s+)?(\S+)/) || [])[1] || '';
  return path.basename(word.replace(/["']/g, '')).toLowerCase().replace(/\.exe$/, '');
}

// Splits a command into the text the shell reads as words and the pieces of code it hands to an interpreter.
function shellAndCode(cmd) {
  const lines = String(cmd).split('\n');
  const shell = [];
  const code = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    shell.push(line);
    const docs = [];
    for (const m of line.matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/g)) {
      if (line[m.index - 1] !== '<') docs.push({ strip: m[1] === '-', quoted: Boolean(m[2]), tag: m[3], into: consumerOf(line.slice(0, m.index)) });
    }
    for (const d of docs) {
      const body = [];
      while (++i < lines.length) {
        const l = lines[i].replace(/\r$/, '');
        if ((d.strip ? l.replace(/^\t+/, '') : l).trim() === d.tag) break;
        body.push(lines[i]);
      }
      const text = body.join('\n');
      const expands = !d.quoted && EXPANDS.test(text);
      if (CODE_INTO.has(d.into)) code.push(text);
      if (expands || (!DATA_INTO.has(d.into) && !CODE_INTO.has(d.into))) shell.push(text);
    }
  }
  const words = shell.join('\n').replace(INLINE_CODE, (all, quoted) => {
    const body = quoted[0] === '"' ? quoted.slice(1, -1).replace(/\\(["\\$`])/g, '$1') : quoted.slice(1, -1);
    code.push(body);
    return quoted[0] === '"' && EXPANDS.test(body) ? all : all.slice(0, all.length - quoted.length) + '""';
  });
  return { words, code };
}

// The command split where the shell runs one command after another (; && || | & and new lines), outside quotes. `2>&1` and `&>`
// are redirections, not separators.
function segments(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (ch === q) q = null;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (ch === ';' || ch === '\n' || ch === '|' || (ch === '&' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>')) {
      out.push(cur);
      cur = '';
      if ((ch === '|' || ch === '&') && cmd[i + 1] === ch) i++;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const gitBashPath = (p) => (/^\/[A-Za-z](\/|$)/.test(p) ? `${p[1]}:${p.slice(2) || '/'}` : p);
const outsideOf = (ws, cwd) => (p) => /^(~|\$HOME|%|\$env:)/i.test(p) || !inside(ws, path.resolve(cwd, gitBashPath(p)));

// The first path a command writes to outside the workspace, or null. `cd dir &&` is followed, so `cd sub && grep x ../` is judged
// from sub/, and a write after a cd out of the workspace is one. A cd to somewhere the guard cannot know ($VAR, ~, -) leaves the
// folder as it was.
function overlapsPath(a, b) { return inside(a, b) || inside(b, a); }
function protectedTarget(cfg, target) { return (cfg.protectedPaths || []).some((p) => overlapsPath(p, target)); }

function shellWritesOutside(ws, cmd, cwd0, depth = 0, protectedPaths = []) {
  const { words, code } = shellAndCode(cmd);
  let cwd = cwd0 || ws;
  for (const seg of segments(words)) {
    const cd = seg.match(/^cd(?:\s+\/d)?\s+("[^"]*"|'[^']*'|\S+)$/i);
    if (cd) {
      const arg = cd[1].replace(/^["']|["']$/g, '');
      if (!/^[~$%-]/.test(arg)) cwd = path.resolve(cwd, gitBashPath(arg));
      continue;
    }
    let probe = seg.replace(REDIRECT_NOISE, ' ');
    if (/\bsed\b/i.test(probe)) {
      // the script of a sed (`sed -i '/^ \/\/x /d' f`, `-e '...'`) is text to match; the files after it are still paths
      probe = probe.replace(/\bsed((?:\s+-[A-Za-z]+)*)\s+('[^']*'|"(?:\\[\s\S]|[^"\\])*")/gi, "sed$1 ''").replace(/(\s-e\s*)('[^']*'|"(?:\\[\s\S]|[^"\\])*")/g, "$1''")
        .replace(SED_EXPRESSION, ' ');
    }
    if (!WRITE_VERB.test(probe)) continue;
    if (!inside(ws, cwd)) return cwd;
    // The program a segment starts is run, not written: `"/c/Program Files/.../msedge.exe" --dump-dom x > .tmp/a.html` writes only
    // .tmp/a.html (run 20261104-045128). Its arguments and redirections are still screened.
    const args = probe.replace(/^\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/, ' ');
    const hit = (args.match(PATH_TOKEN) || []).filter((p) => !/^\/dev\/null$/i.test(p) && !/^nul$/i.test(p) && !notAPath(p)).find((p) => {
      const target = path.resolve(cwd, gitBashPath(p));
      return outsideOf(ws, cwd)(p) || protectedPaths.some((root) => overlapsPath(root, target));
    });
    if (hit) return hit;
  }
  for (const c of code) {
    const hit = (CODE_WRITES.test(c) && (c.match(STRONG_PATH) || []).find((p) => {
      const target = path.resolve(cwd, gitBashPath(p));
      return outsideOf(ws, cwd)(p) || protectedPaths.some((root) => overlapsPath(root, target));
    })) || (CODE_RUNS_SHELL.test(c) && depth < 2 && shellWritesOutside(ws, c, cwd, depth + 1, protectedPaths));
    if (hit) return hit;
  }
  return null;
}

const norm = (p) => path.resolve(p).replace(/\//g, '\\').toLowerCase();

// The folders the person allows changes in for the run going on: [] when there is no scope file. A file that is there but
// cannot be read throws (the guard then refuses: fail closed).
function scopeOf(ws) {
  let text;
  try { text = fs.readFileSync(path.join(ws, '.orchestra', 'scope.json'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const folders = JSON.parse(text).folders;
  if (!Array.isArray(folders)) throw new Error('scope file without folders');
  return folders.filter((f) => typeof f === 'string' && f);
}

// The real location of a path that may not exist yet: symlinks and directory junctions inside the workspace that point
// elsewhere are followed, so they cannot be used to write outside it.
function realish(p) {
  const abs = path.resolve(p);
  const rest = [];
  let cur = abs;
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync.native(cur), ...rest); } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return abs;
}

function inside(root, target) {
  const rel = path.relative(norm(realish(root)), norm(realish(target)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
// Whether a write would land in git's own data. Both sides are resolved to where they really are, like inside(): a directory
// junction or symlink in the workspace that points at .git (`alias/config` -> `.git/config`) is caught as .git itself. Any `.git`
// segment counts (nested repositories, submodules), and so does every git directory the app was told about (`cfg.gitDirs`: a
// linked worktree's real git directory lives outside the workspace's own `.git` file).
const touchesGit = (cfg, target) => {
  const real = realish(target);
  const rel = path.relative(norm(realish(cfg.workspace)), norm(real)).split(/[\\/]/);
  if (rel.some((seg) => seg === '.git')) return true;
  return (cfg.gitDirs || []).some((d) => d && inside(d, real));
};

// The model CLIs: Claude Code, Codex, the Antigravity CLI (agy) and the Gemini CLI. Starting one from a tool is a delegation.
function delegatesCommand(cmd) {
  const parts = shellAndCode(String(cmd));
  const direct = segments(parts.words).some((s) => {
    if (/^(?:["']?[^\s"']*[\\/])?["']?(?:claude|codex|agy|gemini)(?:\.(?:exe|cmd|ps1))?["']?(?:\s|$)/i.test(s)) return !/\s--?(?:help|version)\s*$/.test(s);
    if (/^(?:bash|sh|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/i.test(s) && /(?:^|[\s"';&|])(?:claude|codex|agy|gemini)(?:\.(?:exe|cmd|ps1))?(?:\s|$)/i.test(s)) return true;
    return /^(?:npx|bunx|npm\s+(?:exec|run))\s+.*(?:@anthropic-ai[\\/]claude-code|@openai[\\/]codex|@google[\\/]gemini-cli|\bclaude\b|\bcodex\b|\bgemini\b)/i.test(s) || /^node\s+.*(?:claude-code|@openai[\\/]codex|gemini-cli)[\\/]/i.test(s);
  });
  return direct || parts.code.some((c) => /(?:child_process|subprocess|\b(?:spawn\w*|exec\w*|system|popen|Popen)\s*\()/i.test(c) && /["'`](?:[^"'`]*[\\/])?(?:claude|codex|agy|gemini)(?:\.(?:exe|cmd|ps1))?["'`]|@anthropic-ai[\\/]claude-code|@openai[\\/]codex|@google[\\/]gemini-cli/i.test(c));
}

// Python's open() that only reads: open(p), open(p, 'rb'), open(p, encoding='utf-8'), open(p, mode='r'). Anything the screen cannot
// read as a literal read mode (a variable mode, 'w', 'a', 'x', '+', os.open flags) stays a write.
function readOpenCalls(c) {
  let out = '';
  let last = 0;
  for (const m of c.matchAll(/(?<![\w.])open\s*\(/g)) {
    let depth = 1;
    let q = null;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < c.length && depth; i++) {
      const ch = c[i];
      if (q) { if (ch === '\\') i++; else if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") q = ch;
      else if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
    }
    if (depth) continue;
    const args = [];
    let cur = '';
    let d = 0;
    q = null;
    for (const ch of c.slice(start, i - 1)) {
      if (q) { cur += ch; if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") q = ch;
      if ('([{'.includes(ch)) d++;
      if (')]}'.includes(ch)) d--;
      if (ch === ',' && !d) { args.push(cur.trim()); cur = ''; } else cur += ch;
    }
    args.push(cur.trim());
    const readMode = (a) => /^(['"])[rbtU]*\1$/.test(a);
    const literal = (a) => /^(?:[rRbBuU]?(['"])[^'"]*\1|-?\d+|None)$/.test(a);
    const ok = args.slice(1).every((a, k) => {
      const kw = a.match(/^(\w+)\s*=\s*([\s\S]+)$/);
      if (kw) return kw[1] === 'mode' ? readMode(kw[2]) : ['encoding', 'errors', 'newline', 'buffering'].includes(kw[1]) && literal(kw[2]);
      return k === 0 ? readMode(a) : literal(a);
    });
    if (ok) { out += c.slice(last, m.index) + 'read_only_open('; last = m.index + m[0].length; }
  }
  return out + c.slice(last);
}
// What an inline script does that the lead's read-only shell does not allow: writing files (printing to stdout is not writing).
const codeWrites = (c) => CODE_WRITES.test(readOpenCalls(c).replace(/\b(?:sys\.)?(?:stdout|stderr)(?:\.buffer)?\.write\s*\(|\bprocess\.(?:stdout|stderr)\.write\s*\(/g, 'print('));

// Environment variables a read-only command may set first; others (NODE_OPTIONS, LD_PRELOAD, ...) can load code and are refused.
const SAFE_ENV = String.raw`(?:PYTHONIOENCODING|PYTHONUTF8|PYTHONDONTWRITEBYTECODE|LANG|LC_ALL|NO_COLOR|TERM)`;
const ENV_VALUE = String.raw`(?:'[^']*'|"[^"$${'`'}]*"|[^\s;&|$${'`'}]*)`;
const ENV_PREFIX = new RegExp(String.raw`^(?:${SAFE_ENV}=${ENV_VALUE}\s+)+`);
const ENV_SET = new RegExp(String.raw`^(?:export\s+${SAFE_ENV}=${ENV_VALUE}|\$env:${SAFE_ENV}\s*=\s*${ENV_VALUE})$`, 'i');
const READ_COMMANDS = /^(?:cd|pwd|ls|dir|cat|type|head|tail|wc|grep|rg|findstr|stat|diff|cut|echo|Write-Output|Get-Content|Get-ChildItem|Get-Item|Get-Location|Get-FileHash|Test-Path|Resolve-Path|Measure-Object|Select-Object|Where-Object|Sort-Object|Group-Object|Select-String|Format-Table|Format-List|Out-String|ConvertTo-Json|ConvertFrom-Json)$/i;

function readOnlyShell(cmd) {
  const parts = shellAndCode(String(cmd));
  const code = parts.code;
  // `python - <<'EOF'` feeds the interpreter: the heredoc marker is not a redirection, its body was screened as code
  const words = parts.words.replace(/<<-?\s*(['"]?)[A-Za-z_][\w.-]*\1/g, ' ');
  if (gitMutates(cmd) || SYSTEM_DANGEROUS.test(cmd) || /(?:\b(?:Set-Content|Add-Content|Out-File|Remove-Item|New-Item|Copy-Item|Move-Item|Tee-Object|Export-\w+|tee)\b|--pre(?:\s|=)|-(?:exec|delete|fprint\w*|fls)\b|\bsort\b[^;|&\n]*\s-(?:[A-Za-z]*o|-output)|\bsed\b[^;|&\n]*\s-(?:[A-Za-z]*i|-in-place))/i.test(words)) return false;
  if (/[<>]/.test(words.replace(REDIRECT_NOISE, ' '))) return false;
  // PowerShell script blocks (Where-Object { }, Sort-Object { }, a calculated property) and `(Get-Item x).Method()` can call .NET:
  // static calls and the methods that change files are refused, and so are the cmdlets that run other code.
  if (/::|\.(?:Delete|MoveTo|CopyTo|Create\w*|Write\w*|Append\w*|Encrypt|Decrypt|Set\w*|Open\w*|Save\w*|Remove\w*|Clear\w*)\s*\(|\b(?:Invoke-Expression|iex|Invoke-Item|Invoke-Command|Start-Process|Start-Job|ForEach-Object)\b/i.test(words)) return false;
  if (code.some((c) => codeWrites(c) || /child_process|subprocess|\bos\.system|\b(?:spawn\w*|execSync|execFile\w*|eval)\s*\(/i.test(c))) return false;
  return segments(words).every((seg) => {
    if (ENV_SET.test(seg)) return true;
    // PowerShell's `(Get-Item x).Length` and `(Get-ChildItem d).Count` read a property of what the command returns
    const s = seg.replace(ENV_PREFIX, '').replace(/^\(\s*/, '');
    const word = (s.match(/^("[^"]*"|'[^']*'|[^\s()]+)/) || [])[1] || '';
    const bare = word.replace(/^["']|["']$/g, '');
    const rest = s.slice(word.length);
    if (!/[\\/]/.test(bare) && READ_COMMANDS.test(bare)) return true;
    if (bare === 'sort') return true;                                   // -o / --output refused above
    if (bare === 'uniq') return /^(?:\s+-[\w-]+)*\s*$/.test(rest);      // `uniq in out` writes out
    if (bare === 'sed') return /^\s+-n\s+(['"]?)\d+(?:,(?:\d+|\$))?p\1(?:\s|$)/.test(rest); // `sed -n 93,400p f` prints lines
    if (bare === 'git') return /^\s+(?:status|diff|log|show|ls-files|ls-tree|rev-parse|rev-list|cat-file)\b/i.test(rest);
    // An interpreter given inline code (screened above), by name or by path (`.venv/Scripts/python.exe`, a system install); a script
    // file is refused. Leading interpreter switches (`-I`, `-B`, `-X utf8`) are allowed.
    const program = bare.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (['node', 'python', 'python3', 'py'].includes(program)) return /^(?:\s+-[BEIOSsuq]+|\s+-X\s+\S+)*\s+(?:-[ec]\s|-(?:\s|$))/.test(rest) && code.length > 0;
    return false;
  });
}

function forkedSkill(cfg, input) {
  const name = String(input.skill || input.name || '').split(':').pop();
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return true;
  const roots = [cfg.workspace, require('node:os').homedir()];
  const files = [...(cfg.skillFiles?.[String(input.skill || input.name)] || cfg.skillFiles?.[String(input.skill || input.name).toLowerCase()] || [])];
  for (const root of roots) for (const dir of ['.claude', '.agents', '.codex']) files.push(path.join(root, dir, 'skills', name, 'SKILL.md'));
  return files.some((file) => {
    try { const data = fs.readFileSync(file, 'utf8').slice(0, 16384); const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(data); return Boolean(front && /^context:\s*["']?fork["']?\s*$/m.test(front[1])); }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  });
}

// Installed plugin Skills may also fork. Index only plugin source caches, never auth or session stores.
function installedSkillFiles() {
  const home = require('node:os').homedir();
  const queue = [path.join(home, '.claude', 'plugins', 'cache'), path.join(home, '.codex', 'plugins', 'cache')].map((dir) => ({ dir, depth: 0 }));
  const found = {};
  for (let visited = 0; queue.length && visited < 6000; visited++) {
    const { dir, depth } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || ['node_modules', '.git'].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 8) queue.push({ dir: file, depth: depth + 1 });
      if (entry.isFile() && entry.name === 'SKILL.md' && path.basename(path.dirname(dir)) === 'skills') {
        const skill = path.basename(dir);
        const plugin = path.basename(path.dirname(path.dirname(path.dirname(dir))));
        for (const key of [skill, `${plugin}:${skill}`]) (found[key.toLowerCase()] ||= []).push(file);
      }
    }
  }
  return found;
}

function decide(cfg, tool, input, cwd) {
  if (cfg.assignmentReadOnly === true && cfg.role === 'worker') return decide({ ...cfg, role: 'lead', scratchServer: null, assignmentReadOnly: false }, tool, input, cwd);
  const ws = cfg.workspace;
  if (DELEGATION_TOOLS.includes(tool)) return ['deny', 'Model delegation is disabled. Ask the Lead through the report; the Lead dispatches only through the App.'];
  if (tool === 'Skill' && forkedSkill(cfg, input)) return ['deny', 'This Skill uses context: fork and would start another model executor. Use an ordinary same-session Skill or ask the Lead.'];
  if (/^mcp__/i.test(String(tool))) {
    if (cfg.role === 'lead' && cfg.scratchServer && String(tool).startsWith(`mcp__${cfg.scratchServer}__`)) {
      const name = String(tool).split('__').pop();
      const parts = String(input.path || '').replace(/\\/g, '/').split('/');
      if (!cfg.leadScratchRoot || input.runId !== cfg.runId || !['read_note', 'write_note'].includes(name) || parts.some((p) => !p || p === '.' || p === '..' || /[:\x00]/.test(p)) || path.isAbsolute(String(input.path))) return ['deny', 'invalid run-local Lead scratch request'];
      return ['allow', 'Lead scratch only; not a delivery artifact'];
    }
    if (UNSAFE_MCP.test(tool) || /(?:^|__|_)(?:run_code|execute|evaluate|spawn_agent|delegate|invoke_model)(?:_|$)/i.test(tool)) return ['deny', 'This MCP tool runs code or delegates outside the native role boundary.'];
    const name = String(tool).split('__').pop();
    if (READ_MCP.test(name) && !/(?:write|edit|create|delete|remove|update|append|upload|send|execute|evaluate)/i.test(name)) return ['allow', 'ordinary read-only MCP; native permissions still apply'];
    const target = input.file_path || input.path || input.notebook_path;
    if (cfg.role === 'lead' || !target) return ['deny', 'This MCP action has no authorized workspace write target; ask the person for external operations.'];
    return decide(cfg, 'Write', { file_path: target }, cwd);
  }
  if (WRITE_TOOLS.has(tool)) {
    if (cfg.role === 'lead') return ['deny', 'The lead is read-only. Describe the change as a task for the worker instead.'];
    const target = path.resolve(cwd || ws, input.file_path || input.notebook_path || '');
    if (!input.file_path && !input.notebook_path) return ['deny', 'no target path given'];
    if (!inside(ws, target)) return ['deny', `Blocked: ${target} is outside the workspace ${ws}.`];
    if (protectedTarget(cfg, target)) return ['deny', 'Blocked: the application hook snapshot is protected.'];
    if (touchesGit(cfg, target)) return ['deny', 'Blocked: the .git folder is managed by the app.'];
    if (inside(path.join(ws, '.orchestra'), target)) return ['deny', 'Blocked: .orchestra holds the messages the app sends; do not edit it.'];
    const scope = scopeOf(ws);
    if (scope.length && !inside(path.join(ws, '.tmp'), target) && !scope.some((d) => inside(path.join(ws, d), target))) {
      return ['deny', `Blocked: for this request the person allows changes only in ${scope.map((d) => d + '/').join(', ')} (and .tmp/). Read anything; change files only there.`];
    }
    return ['allow', target];
  }
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(input.command || '');
    if (delegatesCommand(cmd)) return ['deny', 'Starting another model executor (Claude, Codex, Antigravity or Gemini CLI) is disabled. Ask the Lead; do not launch a CLI or Agent Team.'];
    if (cfg.role === 'lead') return readOnlyShell(cmd) ? ['allow', 'read-only shell analysis'] : ['deny', 'The lead may only run read-only shell analysis. Ask the App to run tests or delegate changes to the Worker.'];
    if (gitMutates(cmd)) return ['deny', 'Blocked: git history/branches/config are managed by the app; do not commit, reset, checkout, etc.'];
    if (SYSTEM_DANGEROUS.test(cmd)) return ['deny', 'Blocked: system-level command.'];
    if (!cfg.network && NETWORK.test(cmd)) return ['deny', 'Blocked: network access is off for this run.'];
    const outside = shellWritesOutside(ws, cmd, cwd, 0, cfg.protectedPaths || []);
    if (outside && protectedTarget(cfg, path.resolve(cwd || ws, gitBashPath(outside)))) return ['deny', 'Blocked: the command writes to a protected application hook snapshot.'];
    if (outside) return ['deny', `Blocked: the command writes outside the workspace (${outside}).`];
    return ['allow', cmd.slice(0, 200)];
  }
  return ['allow', ''];
}

function audit(cfg, entry) {
  try { fs.appendFileSync(cfg.audit, JSON.stringify({ at: Date.now(), role: cfg.role, ...entry }) + '\n'); } catch { /* best effort */ }
}

function main() {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch { cfg = null; }
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { input += c; });
  process.stdin.on('end', () => {
    let verdict;
    try {
      const ev = JSON.parse(input || '{}');
      if (!cfg) throw new Error('guard config unreadable');
      const [decision, why] = decide(cfg, ev.tool_name, ev.tool_input || {}, ev.cwd);
      if (decision === 'deny' || WRITE_TOOLS.has(ev.tool_name) || SHELL_TOOLS.has(ev.tool_name)) {
        const t = ev.tool_input || {};
        audit(cfg, { tool: ev.tool_name, decision, detail: why, subject: String(t.command || t.file_path || t.notebook_path || '').slice(0, 300) });
      }
      verdict = { decision, why };
    } catch (e) {
      if (cfg) audit(cfg, { tool: '?', decision: 'deny', detail: 'guard error: ' + e.message });
      verdict = { decision: 'deny', why: 'The boundary guard failed, so the action was refused (' + e.message + ').' };
    }
    if (verdict.decision === 'deny') {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.why },
      }));
    }
    process.exit(0);
  });
}

if (require.main === module) main();
module.exports = { decide, inside, DELEGATION_TOOLS, UNSAFE_MCP, delegatesCommand, readOnlyShell, forkedSkill, installedSkillFiles };
