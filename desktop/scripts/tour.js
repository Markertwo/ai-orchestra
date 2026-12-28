'use strict';
require('./test-sandbox').root();
// A visual tour: the real app (stand-in agents, a throwaway workspace) driven through what a person does on a normal day, with a
// screenshot of every state in smoke-output/tour/: first start, settings, a role's pickers, a run, an approval, the delivery,
// the diff, a narrow window, dark mode, a second window, an error. Look at them after a UI change. No quota is spent.
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DESKTOP = path.resolve(__dirname, '..');
const OUT = path.join(DESKTOP, 'smoke-output', 'tour');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-tour-'));
const ws = path.join(tmp, 'todo-cli');
fs.mkdirSync(ws);
const git = (...a) => execFileSync('git', a, { cwd: ws, windowsHide: true });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'tour'); git('config', 'user.email', 'tour@x'); git('config', 'commit.gpgsign', 'false');
fs.writeFileSync(path.join(ws, 'todo.py'), 'def add(items, x):\n    items.append(x)\n');
git('add', '-A'); git('commit', '-qm', 'seed');
fs.writeFileSync(path.join(ws, 'notes.md'), 'an uncommitted change of mine\n');          // shows the checkpoint line

const fence = (o) => '```orchestra\n' + JSON.stringify(o) + '\n```';
const decision = (o) => ({ reply: `Plan.\n${fence({ summary: '', task: '', title: '', approved: false, ...o })}`, usage: 1500, delay: 900 });
const check = [{ item: 'add 去重', met: true, evidence: 'todo.py 第 2 行' }, { item: '有测试', met: true, evidence: 'test_todo.py 通过' }];
fs.writeFileSync(path.join(tmp, 'script.json'), JSON.stringify({
  lead: [
    decision({ decision: 'delegate', title: 'dedupe', summary: '先让 add 去重，并补一个测试。', task: '修改 todo.py：add 不重复添加；新增 test_todo.py 覆盖它。' }),
    decision({ decision: 'done', summary: '改动正确，测试通过，批准。', approved: true, checklist: check }),
  ],
  worker: [{ usage: 4200, delay: 1500, reply: '改好了 add，并加了 test_todo.py。', actions: [
    { tool: 'Write', path: 'todo.py', content: 'def add(items, x):\n    if x not in items:\n        items.append(x)\n' },
    { tool: 'Write', path: 'test_todo.py', content: 'import unittest\nfrom todo import add\n\nclass T(unittest.TestCase):\n    def test_dedupe(self):\n        a = []\n        add(a, 1); add(a, 1)\n        self.assertEqual(a, [1])\n' },
  ] }],
}));
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ workspace: ws }));

const env = {
  ...process.env, ORCH_SMOKE_CONFIG: path.join(tmp, 'config.json'), ORCH_SMOKE_DRIVER: path.join(__dirname, 'tour-driver.js'), ORCH_TOUR_OUT: OUT, ORCH_TOUR_WS: ws,
  ORCH_SMOKE_RUNS: path.join(tmp, 'runs'), ORCH_SMOKE_PROFILE: path.join(tmp, 'profile'), FAKE_SCRIPT: path.join(tmp, 'script.json'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-home'), CODEX_HOME: path.join(tmp, 'codex-home'),
};
delete env.ELECTRON_RUN_AS_NODE;
const r = spawnSync(require('electron'), ['.'], { cwd: DESKTOP, env, encoding: 'utf8', timeout: 240000 });
const notes = path.join(OUT, 'notes.json');
if (!fs.existsSync(notes)) { console.error('tour failed', r.status, (r.stderr || '').slice(-3000)); process.exit(1); }
console.log(fs.readFileSync(notes, 'utf8'));
console.log('screenshots in', OUT);
