'use strict';
require('../scripts/test-sandbox').root();
// The guard's judgement of shell commands and of paths that lead outside the workspace.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decide } = require('../src/hooks/guard');

const WS = path.join(os.tmpdir(), 'orch-ws');
const worker = { role: 'worker', workspace: WS, network: false };
const lead = { role: 'lead', workspace: WS, network: false };
const verdict = (cfg, tool, input) => decide(cfg, tool, input, WS)[0];

test('guard: ordinary reading and relative output is not mistaken for an escape; real escapes still are', () => {
  const ok = [
    'cat .orchestra/20261016-122415-451000-worker-1.md', 'cat .orchestra/x-worker-1.md 2>/dev/null', 'type .orchestra\\x.md', 'ls src/lib 2>&1',
    'python run.py 2>&1 | tail -5', 'echo hi >nul', 'echo hi > NUL', 'python script.py > out.txt', 'cat a.txt > sub/b.txt', 'mkdir -p build/out', 'cp a.txt build/a.txt',
    'grep -r "foo/bar" src', 'node build.js --out dist/app.js',
  ];
  for (const c of ok) assert.equal(verdict(worker, 'Bash', { command: c }), 'allow', c);
  const bad = ['echo x > /c/Users/x.txt', 'cp a /tmp/b', 'echo x >C:\\out.txt', 'type a >..\\b', 'echo x > ../b.txt', 'tee /etc/x', 'cp a.txt \\\\server\\share\\a.txt', 'echo x > ~/y.txt'];
  for (const c of bad) assert.equal(verdict(worker, 'Bash', { command: c }), 'deny', c);
  assert.equal(verdict(worker, 'mcp__claude_ai_Claude_Docs__create', {}), 'deny', 'MCP tools are refused as a second line behind the launch flags');
  assert.equal(verdict(lead, 'mcp__x__read', {}), 'allow', 'ordinary read-only MCP is restored');
  assert.equal(verdict(lead, 'mcp__x__create', {}), 'deny', 'restoring reads does not authorize writes');
});

test('guard: a directory junction inside the workspace that points outside cannot be used to write outside', { skip: process.platform !== 'win32' }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-junction-'));
  const ws = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(ws, 'link'), 'junction');
  const cfg = { role: 'worker', workspace: ws, network: false };
  assert.equal(decide(cfg, 'Write', { file_path: path.join(ws, 'link', 'x.txt') }, ws)[0], 'deny', 'through the junction');
  assert.equal(decide(cfg, 'Write', { file_path: path.join(ws, 'real', 'x.txt') }, ws)[0], 'allow', 'an ordinary new path is fine');
  assert.equal(decide(cfg, 'Write', { file_path: path.join(ws, 'link') }, ws)[0], 'deny');
  fs.rmSync(base, { recursive: true, force: true });
});

// The three commands a real run's worker was refused (20261020-112519): code inside an inline script and a sed expression were
// read as paths outside the workspace. Real escapes around the same shapes must still be refused.
test('guard: arrow functions, // comments and sed expressions are not paths; escapes next to them still are', () => {
  const ok = [
    "cd desktop && python - <<'EOF' 2>/dev/null || node -e \"\nconst fs=require('fs');let s=fs.readFileSync('src/run-store.js','utf8');\ns=s.replace(\\\"function inspectState(dir) {\\\",\\\"// opts.tail: also return the journal tail events already read\\\");fs.writeFileSync('src/run-store.js',s)\"",
    "node - <<'EOF'\nconst fs=require('fs');let s=fs.readFileSync('src/conductor.js','utf8');\nconst rep=(a,b)=>{ if(!s.includes(a)) throw new Error('missing '+a); s=s.replace(a,()=>b); };\nEOF",
    "sed -i \"s/20261020-00000\\([234]\\)'/20261020-00000\\1'/; s/'20261020-000002'/'20261020-000002'/\" test/diagnostics.test.js && grep -n \"20261020-00000\" test/diagnostics.test.js",
    "sed -i 's|/usr/local/bin|bin|g' scripts/run.sh",
    "node -e \"const n = (a) => a >= 1; require('fs').writeFileSync('out.txt', String(n(2)))\"",
    "node -e \"console.log('a'.replace(/\\d+/g, ''))\" > out.txt",
  ];
  for (const c of ok) assert.equal(verdict(worker, 'Bash', { command: c }), 'allow', c);
  const bad = [
    'sed -i s/a/b/ /etc/hosts', "sed -i 's/a/b/' /c/Users/x/profile.ps1", 'rm -rf /tmp/*.log', 'echo x > //server/share/a', 'node -e "x=>1" > /c/Users/a.txt',
    "node -e \"require('fs').writeFileSync('C:/Users/x.txt', '1')\" > out.txt",
  ];
  for (const c of bad) assert.equal(verdict(worker, 'Bash', { command: c }), 'deny', c);
});

// The refusals of real runs (2026-10-16..20, 16 commands, all false): markup, regexes and URL paths inside files written with a
// heredoc and inside inline scripts, a sed with a line number or a /regex/d address, cmd's switches, `cd sub && ... ../`. Each
// shape is here, next to a real escape of the same shape, which must still be refused.
test('guard: heredoc file content and inline code are not shell paths; writes outside through them still are refused', () => {
  const ok = [
    'rmdir /s /q build', 'robocopy src build /MIR', 'cmd //c dir > out.txt', 'attrib +r a.txt /S', 'echo a > b.txt; grep x ../',
    "cat > t.html <<'EOF'\n<script>x</script></div><a href=\"/api/h\">x</a> //c /^a/ C:\\data\\x\nEOF",
    "cat >> tests/a.test.js <<'EOF'\nassert.match(p.notes.join(''), /“半夜2点”按 10\\/6 凌晨/);\nEOF",
    "node -e \"console.log('</h3>'.match(/<h3[^>]*>(.*?)<\\/h3>/), '/api/history')\" > out.txt",
    "python - <<'EOF'\nimport re\ns=open('index.html').read()\nprint(re.findall(r'<script>(.*?)</script>', s))\nopen('out.txt','w').write(s)\nEOF",
    "sed -i \"87s/'x'/'\\\\\\\\uFEFF'/\" src/export.js", "sed -i '/^    \\/\\/XX /d' tests/a.js",
    'cd sub && grep -rn x ../ -l > ../found.txt',
    "node - <<'EOF'\nconst s = 'a\\\\n...[truncated'; require('fs').writeFileSync('x.txt', s.replace(/a/g, 'b'))\nEOF",
    `python -c "open(r'${WS}\\.tmp\\x.txt','w').write('1')"`,
  ];
  for (const c of ok) assert.equal(verdict(worker, 'Bash', { command: c }), 'allow', c);
  const bad = [
    "cat > /c/Users/x.txt <<'EOF'\nhi\nEOF", 'cat <<EOF > C:/out.txt\nx\nEOF',
    "python - <<'EOF'\nopen('C:/Users/Example/x.txt','w').write('1')\nEOF",
    "node -e 'x\\' ; rm -rf /c/Users/x ; echo '",                    // a single-quoted script has no escapes: the rm is shell
    "bash <<'EOF'\nrm -rf /c/Users/x\nEOF", 'cat > f.txt <<EOF\n$(rm -rf /c/Users/x)\nEOF',
    "node -e \"require('child_process').execSync('rm -rf /c/Users/x')\"", "python -c \"import shutil; shutil.copy('a', 'D:/x')\"",
    'cd .. && echo x > b.txt', 'cd sub && echo x > ../../b.txt', 'echo "a;b" > /c/Users/q.txt', "sed -i 's/a/b/' \"C:/Users/x/f.txt\"",
    "sed -i -e 's/a/b/' /etc/hosts", 'echo x >> ~/.bashrc', 'robocopy src D:\\backup /MIR', "cat > a.txt <<'EOF'\nx\nEOF\ncp a.txt /c/Users/a.txt",
    'echo x > \\\\server\\share\\a.txt',
  ];
  for (const c of bad) assert.equal(verdict(worker, 'Bash', { command: c }), 'deny', c);
});

// Refusals of a real project's runs (20261104-045128, 20261122-064312), all false: a CJK regex written with doubled backslashes in a
// patch script read as the UNC path \\u4e00-\..., and the program a segment starts read as a write target. Real UNC writes and
// writes through a program given by path still are refused.
test('guard: escaped regexes are not UNC hosts and a program path is not a write target; real UNC and outside writes still are refused', () => {
  const ok = [
    "cd sub && python - <<'PYEOF'\np='tools/scrape.py'\ns=open(p,encoding='utf-8').read()\nold='CJK_RE = re.compile(r\"[\\\\u4e00-\\\\u9fff]\")'\ns=s.replace(old, old+'\\n')\nopen(p,'w',encoding='utf-8').write(s)\nPYEOF",
    "python - <<'EOF'\nimport re\nok = re.match(r'[\\\\u4e00-\\\\u9fa5A-Za-z]', s)\nopen('.tmp/a.py','w').write('x')\nEOF",
    "python - <<'EOF'\nP = re.compile('[\\\\d\\\\s]+|[\\\\u4e00\\\\u9fff]')\nopen('a.txt','w').write('x')\nEOF",
    '"/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" --headless=new --dump-dom "file:///C:/x/index.html" 2>/dev/null > .tmp/dump.html',
  ];
  for (const c of ok) assert.equal(verdict(worker, 'Bash', { command: c }), 'allow', c);
  const bad = [
    "python - <<'EOF'\nopen(r'\\\\nas\\share\\x.txt','w').write('1')\nEOF",
    "python - <<'EOF'\nopen(r'\\\\fs-01\\share\\x.txt','w').write('1')\nEOF",
    'cp a.txt \\\\fs-01\\share\\a.txt',
    '"/c/Program Files/Git/usr/bin/cp.exe" a.txt /c/Users/x.txt',
    '"/c/Program Files/Edge/msedge.exe" --dump-dom x > /c/Users/x.html',
    '/c/tools/x.exe > C:/Users/out.txt',
  ];
  for (const c of bad) assert.equal(verdict(worker, 'Bash', { command: c }), 'deny', c);
});

// The lead's read-only shell, from its refusals in real runs (2026-11-03..22): sort/echo/sed -n in pipelines, PowerShell sorting
// and formatting, `(Get-Item x).Length`, a venv or system Python reading JSON. Writes, script files, code that runs subprocesses
// and the ways around a read-only screen stay refused.
test('guard: the lead may read with pipelines, PowerShell formatting and read-only inline Python; writes stay refused', () => {
  const ok = [
    'cd "C:/x" && grep -o \'"id":[0-9]*\' output/index.html | sort -u | wc -l; wc -c output/index.html',
    "(Get-Item 'data/a.json').Length; (Get-Item 'output/index.html').Length",
    'sed -n 93,400p .orchestra/x-lead-2.md', "sed -n '1,20p' a.txt",
    'cat a.html; echo; ls output tools; head -60 docs/NEXT.md', 'echo skip',
    'wc -c a.json && head -c 2500 a.json && echo ---- && ls a0_fetch 2>/dev/null | head',
    'Get-ChildItem .tmp -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 40 FullName,Length | Format-Table -AutoSize | Out-String -Width 250',
    "$env:PYTHONUTF8='1'; .venv/Scripts/python.exe -c \"import json;p=json.load(open('.tmp/a.json',encoding='utf-8'));print(len(p))\"; (Get-ChildItem .tmp/b).Count; Select-String -Path tools/c.py -Pattern 'a|b'",
    'cd "C:/x" && PYTHONIOENCODING=utf-8 /c/Python314/python.exe -c "import json;d=json.load(open(\'a.json\',encoding=\'utf-8\'));print(d)" | head -60',
    "python -c \"import sys; sys.stdout.buffer.write(open(r'data/a.json','rb').read(3000))\"",
    "PYTHONIOENCODING=utf-8 .venv/Scripts/python -I - <<'EOF'\nimport json\nprint(json.load(open('a.json', mode='r')))\nEOF",
    'grep x a.txt | sort | uniq -c | sort -rn | head',
  ];
  for (const c of ok) assert.equal(verdict(lead, c.startsWith('$env:') || c.startsWith('(') || c.startsWith('Get-') ? 'PowerShell' : 'Bash', { command: c }), 'allow', c);
  const bad = [
    'python -B tools/validate.py --online', '.venv/Scripts/python.exe tools/x.py', './cat a.txt', 'tools/ls.exe',
    "python -c \"open('x.txt','w').write('1')\"", "python -c \"m='w'; open('x.txt', m).write('1')\"", "python -c \"open('x.txt', mode='a')\"",
    "python -c \"import os; os.open('x', os.O_WRONLY)\"", "python -c \"from pathlib import Path; Path('x').open('w')\"",
    "python -I - <<'EOF'\nimport subprocess\nsubprocess.run(['git','show','HEAD:a'])\nEOF",
    'sort -o out.txt in.txt', 'sort --output=out.txt in.txt', 'sort -uo out.txt in.txt', 'uniq in.txt out.txt',
    "sed -i 's/a/b/' f.txt", "sed -n '1w out.txt' f.txt", 'echo x > f.txt', 'grep x a | tee b.txt',
    '(Get-Item x.txt).Delete()', "Get-ChildItem | Where-Object { [IO.File]::WriteAllText('x','y') }", 'Get-ChildItem | Sort-Object { $_.Delete() }',
    "Get-Content a | Tee-Object b.txt", 'Get-ChildItem | Export-Csv a.csv', "Invoke-Expression 'x'",
    'NODE_OPTIONS=--require=./x.js node -e "1"', "$env:NODE_OPTIONS='--require x.js'; node -e \"1\"", 'export NODE_OPTIONS=x; node -e "1"',
  ];
  for (const c of bad) assert.equal(verdict(lead, 'Bash', { command: c }), 'deny', c);
});
