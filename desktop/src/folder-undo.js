'use strict';
// Whole-run undo for content snapshots; Git undo keeps its existing implementation.
const fs = require('node:fs');
const path = require('node:path');
const { FolderHistory, isFolderRef } = require('./folder-history');
const { skipped } = require('./analysis-lanes');

function assertFolderBoundary(workspace) {
  const pending = [workspace];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.git') throw new Error('文件快照撤销拒绝嵌套或新增 Git 仓库');
      if (skipped(entry.name)) continue;
      const file = path.join(directory, entry.name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
        throw new Error('文件快照撤销拒绝符号链接、junction 或硬链接');
      }
      if (stat.isDirectory()) pending.push(file);
    }
  }
}

function planFolderUndo(workspace, base, final) {
  if (!isFolderRef(base) || !isFolderRef(final)) throw new Error('文件快照和 Git 版本不能混用');
  assertFolderBoundary(workspace);
  const history = new FolderHistory(workspace);
  if (history.head() !== final) throw new Error('运行后有新的快照，为了保留外来改动，不自动撤销');
  if (history.manifest().fingerprint !== history.read(final).fingerprint) {
    throw new Error('运行后有未提交或被忽略的外来改动，不自动撤销');
  }
  const count = history.details(base, final).length;
  const names = history.changes(base, final).map(file => file.path);
  return { kind: 'folder', dir: workspace, base, final, count, names };
}

function applyFolderUndo(plan, runId) {
  const current = planFolderUndo(plan.dir, plan.base, plan.final);
  const history = new FolderHistory(plan.dir);
  history.restorePaths(plan.base, current.names);
  const undo = history.commit(`undo run ${runId}`, { body: `Preserved final snapshot: ${plan.final}` });
  return { resetTo: plan.base, undoneCommits: current.count, keptAs: plan.final, undoHead: undo.head };
}

module.exports = { planFolderUndo, applyFolderUndo };
