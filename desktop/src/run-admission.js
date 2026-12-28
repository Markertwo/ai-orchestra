'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const APP_ROOT = path.resolve(__dirname, '../..');
const GiB = 1024 ** 3;
const within = (root, file) => { const r = path.relative(root, file); return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)); };

// Every entry is listed to find aliases. Test runs (browser profiles, before/after copies) can leave far more files in a
// project than its sources, so the limit only bounds the time of a pathological tree; the scan runs off the main process
// (admitWorkspace) so the window and open terminals stay responsive while it lasts.
const MAX_ENTRIES = 1000000;

const appFail = detail => { throw Object.assign(new Error('普通任务不能修改 AI Orchestra 的源码、配置或运行数据；请通过正式自开发入口发起。' + detail), { code: 'app_source_protected' }); };
function guardsFor(appRoots) {
  return [].concat(appRoots).map(root => {
    const app = fs.realpathSync.native(root), data = ['workspaces', '.tmp'].map(n => path.join(app, n));
    return { app, protectedPath: target => within(app, target) && !data.some(d => within(d, target)) };
  });
}

// A goal string or renderer boolean cannot authorize edits to the running App.
// The quick part: the folder itself is not the App, inside it, or a parent of it. Returns the folder's real path.
function assertNotAppFolder(workspace, appRoots = APP_ROOT) {
  const ws = fs.realpathSync.native(workspace);
  for (const g of guardsFor(appRoots)) if (within(ws, g.app) || g.protectedPath(ws)) appFail('');
  return ws;
}

// The whole part: no symlink/junction inside leads out of the folder or into the App. One pass serves every App root.
function assertOrdinaryWorkspace(workspace, appRoots = APP_ROOT, { maxEntries = MAX_ENTRIES } = {}) {
  const ws = assertNotAppFolder(workspace, appRoots), guards = guardsFor(appRoots);
  const pending = [[ws, '']]; let entries = 0;
  const sizes = new Map();                    // entries under each top-level folder, to say what makes a folder too big
  while (pending.length) {
    const [dir, top] = pending.pop();
    let list;
    // A folder another account owns (e.g. pip temp files left by the Codex sandbox user) cannot be listed; this
    // account cannot reach the App through it either, so it does not block the run.
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (dir !== ws && (e.code === 'EPERM' || e.code === 'EACCES')) continue; throw e; }
    for (const entry of list) {
      if (top) sizes.set(top, (sizes.get(top) || 0) + 1);
      if (++entries > maxEntries) {
        const biggest = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, n]) => `${name}（至少 ${n} 项）`).join('、');
        appFail(`工作区超过 ${maxEntries} 个条目，无法完整确认目录别名；请把用不到的大文件夹移出工作区${biggest ? '，最大的是 ' + biggest : ''}。`);
      }
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target; try { target = fs.realpathSync.native(file); } catch { appFail('存在无法核对的目录别名。'); }
        if (!within(ws, target) || guards.some(g => g.protectedPath(target))) appFail('工作区包含指向范围外的 symlink/junction。');
      } else if (entry.isDirectory() && !['.git', 'node_modules', '.orchestra'].includes(entry.name)) pending.push([file, top || entry.name]);
    }
  }
  return ws;
}

// The same check, awaited: the listing runs in a background thread (in place when no thread can be started).
async function admitWorkspace(workspace, appRoots = APP_ROOT, options) {
  assertNotAppFolder(workspace, appRoots);    // the quick refusal needs no thread
  return require('./tree-worker').admission(workspace, [].concat(appRoots), options);
}

function sampleResources() { return { availableMemory: os.freemem(), totalMemory: os.totalmem(), cpus: os.availableParallelism?.() || os.cpus().length }; }
function resourceAdmission(sample, { newCLIs = 2, workers = 1, maxWorkers = 1, hostReserve = 2 * GiB, perCLI = GiB } = {}) {
  const requiredMemory = hostReserve + newCLIs * perCLI;
  const result = { allowed: false, newCLIs, workers, maxWorkers, requiredMemory, availableMemory: sample?.availableMemory ?? null, totalMemory: sample?.totalMemory ?? null, cpus: sample?.cpus ?? null,
    policy: { hostReserve, perCLI, version: 'r1-admission-v1' } };
  if (workers > maxWorkers) result.reason = `需要 ${workers} 个 Worker，当前并发上限为 ${maxWorkers}。请串行执行或调整设置。`;
  else if (!Number.isFinite(result.availableMemory) || result.availableMemory < 0) result.reason = '无法取得可用内存，未启动 CLI；请恢复资源监测后重试。';
  else if (result.availableMemory < requiredMemory) result.reason = `资源不足，未启动 CLI：可用内存 ${Math.floor(result.availableMemory / 1048576)} MiB，启动 ${newCLIs} 个 CLI 并保留主机余量需要 ${Math.ceil(requiredMemory / 1048576)} MiB。请释放内存或稍后重试。`;
  else { result.allowed = true; result.reason = ''; }
  return result;
}

module.exports = { APP_ROOT, MAX_ENTRIES, assertNotAppFolder, assertOrdinaryWorkspace, admitWorkspace, sampleResources, resourceAdmission };
