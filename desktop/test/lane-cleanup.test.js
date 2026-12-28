'use strict';
require('../scripts/test-sandbox').root();
// The person's cleanup of multi-Worker data: ended runs lose their copies, worktrees and orchestra/<run>/* branches; a run going
// on, an interrupted one that can continue, a branch the project has checked out and other runs' branches stay.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scanLanes, cleanLanes, laneRoot } = require('../src/lane-cleanup');
const { writeRunState } = require('../src/run-store');
const { TRASH } = require('../src/run-trash');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
function repo(dir) {
  fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'base'); return dir;
}
function run(runsDir, id, status, workspace) {
  const dir = path.join(runsDir, id); fs.mkdirSync(dir, { recursive: true });
  writeRunState(dir, { status, config: { workspace, goal: 'g' }, round: 1 }); return dir;
}
function copy(dir) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'f.txt'), 'x'.repeat(1000)); }

test('cleanup removes ended runs\' lane folders, worktrees and branches; running and resumable runs keep theirs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-lanes-'));
  try {
    const runsDir = path.join(root, 'runs'), lanes = laneRoot(runsDir), project = repo(path.join(root, 'project'));
    // ended run A: an analysis copy, a write-lane worktree on its own branch, a W1 branch
    run(runsDir, 'A', 'done', project);
    copy(path.join(lanes, 'A', 'analysis-1'));
    const worktree = path.join(lanes, 'A', 'b-1', 'w1');
    git(project, 'worktree', 'add', '-q', '-b', 'orchestra/A/p/slot-1', worktree, 'HEAD');
    git(project, 'branch', 'orchestra/A/p/worker-1');
    git(project, 'branch', 'orchestra/AB/p/slot-1'); // another run whose id starts the same: not touched
    // interrupted run B, running run C, deleted conversation D (its run is in the trash)
    run(runsDir, 'B', 'running', project); copy(path.join(lanes, 'B', 'analysis-1')); git(project, 'branch', 'orchestra/B/p/slot-1');
    run(runsDir, 'C', 'done', project); copy(path.join(lanes, 'C', 'analysis-1'));
    run(path.join(runsDir, TRASH), 'D', 'failed', project); copy(path.join(lanes, 'D', 'analysis-1'));
    // F: its conversation was deleted twice, so its run is in the trash as F~2; its branch is still found
    run(path.join(runsDir, TRASH), 'F~2', 'done', project); copy(path.join(lanes, 'F', 'analysis-1')); git(project, 'branch', 'orchestra/F/p/slot-1');
    // ended run E whose project is still on the run's W1 branch
    const other = repo(path.join(root, 'other'));
    run(runsDir, 'E', 'stopped', other); copy(path.join(lanes, 'E', 'b-1', 'i')); git(other, 'switch', '-q', '-c', 'orchestra/E/p/worker-1');
    const busy = id => id === 'C';

    const scan = await scanLanes(runsDir, { busy });
    assert.deepEqual(scan.runs.map(r => r.id), ['A', 'D', 'E', 'F']);
    assert.deepEqual(scan.kept, [{ id: 'B', reason: '中断的运行还可以继续' }, { id: 'C', reason: '正在运行' }]);
    assert.equal(scan.branches, 4);
    assert.ok(scan.bytes >= 3000 && scan.files >= 5, `${scan.bytes} bytes, ${scan.files} files`);

    const result = await cleanLanes(runsDir, { busy });
    assert.deepEqual(result.cleaned.map(r => r.id), ['A', 'D', 'F']);
    assert.deepEqual(result.failed.map(r => [r.id, r.problems]), [['E', ['分支 orchestra/E/p/worker-1 正被项目使用，已保留']]]);
    assert.equal(result.branches, 3);
    for (const id of ['A', 'D', 'E', 'F']) assert.equal(fs.existsSync(path.join(lanes, id)), false, id + ' folder removed');
    assert.deepEqual(fs.readdirSync(path.join(lanes, '.cleaning')), ['E.json'], 'only E, which kept a branch, is still written down');
    for (const id of ['B', 'C']) assert.equal(fs.existsSync(path.join(lanes, id, 'analysis-1', 'f.txt')), true, id + ' kept');
    assert.deepEqual(git(project, 'branch', '--format=%(refname:short)').split('\n').sort(), ['main', 'orchestra/AB/p/slot-1', 'orchestra/B/p/slot-1']);
    assert.equal(git(project, 'worktree', 'list', '--porcelain').includes('w1'), false, 'Git forgot the removed worktree');
    assert.equal(git(other, 'symbolic-ref', '--short', 'HEAD'), 'orchestra/E/p/worker-1');
    const note = JSON.parse(fs.readFileSync(path.join(runsDir, 'A', 'lanes-cleaned.json'), 'utf8'));
    assert.deepEqual(note.branches.sort(), ['orchestra/A/p/slot-1', 'orchestra/A/p/worker-1']);
    assert.ok(note.bytes >= 1000);
    assert.equal(fs.existsSync(path.join(runsDir, TRASH, 'D', 'lanes-cleaned.json')), true, 'a trashed run gets its note in the trash');
    assert.equal(fs.existsSync(path.join(runsDir, TRASH, 'F~2', 'lanes-cleaned.json')), true);
    // the kept branch is found again; once the project left it, the next cleanup finishes the run
    const again = await scanLanes(runsDir, { busy });
    assert.deepEqual(again.runs.map(r => [r.id, r.branches.map(b => b.name)]), [['E', ['orchestra/E/p/worker-1']]]);
    git(other, 'switch', '-q', 'main');
    const second = await cleanLanes(runsDir, { busy });
    assert.deepEqual([second.cleaned.map(r => r.id), second.failed, second.branches], [['E'], [], 1]);
    assert.equal(git(other, 'branch', '--list', 'orchestra/*'), '');
    assert.deepEqual(fs.readdirSync(path.join(lanes, '.cleaning')), []);
    assert.deepEqual((await scanLanes(runsDir, { busy })).runs, [], 'nothing left to clean');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('a cleanup interrupted after the folder was removed is found again by what it wrote down first', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-lanes-'));
  try {
    const runsDir = path.join(root, 'runs'), lanes = laneRoot(runsDir), project = repo(path.join(root, 'project'));
    // the run's state is gone too: only the note written before removing anything still names its repository
    copy(path.join(lanes, 'G', 'analysis-1')); git(project, 'branch', 'orchestra/G/p/slot-1');
    fs.mkdirSync(path.join(lanes, '.cleaning'), { recursive: true });
    fs.writeFileSync(path.join(lanes, '.cleaning', 'G.json'), JSON.stringify([project]));
    fs.rmSync(path.join(lanes, 'G'), { recursive: true, force: true }); // the process ended here
    const scan = await scanLanes(runsDir);
    assert.deepEqual(scan.runs.map(r => [r.id, r.branches.map(b => b.name)]), [['G', ['orchestra/G/p/slot-1']]]);
    const result = await cleanLanes(runsDir);
    assert.deepEqual([result.cleaned.map(r => r.id), result.branches], [['G'], 1]);
    assert.equal(git(project, 'branch', '--list', 'orchestra/*'), '');
    assert.deepEqual((await scanLanes(runsDir)).runs, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
