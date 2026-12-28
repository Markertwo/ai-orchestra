'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./run-store');
const { inventory, sha } = require('./self-dev-files');
function migrateProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置快照格式不可用');
  if (value.v !== undefined && ![1, 2].includes(value.v)) throw new Error('未知或不可逆配置格式，切换前已阻断');
  if (value.selfDevelopment?.v > 1) throw new Error('未知自开发数据格式，切换前已阻断');
  return { ...structuredClone(value), selfDevelopment: { v: 1, ...value.selfDevelopment } };
}
async function backupState(runsDir, target, configuration) {
  fs.mkdirSync(target);
  const data = path.join(target, 'runs');
  if (fs.existsSync(runsDir)) await fs.promises.cp(runsDir, data, {
    recursive: true, errorOnExist: true, force: false,
    filter: file => {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('运行数据备份不能包含目录别名');
      return true;
    },
  });
  else fs.mkdirSync(data);
  const profile = configuration || { v: 1 };
  const config = JSON.stringify(profile, null, 2);
  atomicWrite(path.join(target, 'configuration.json'), config);
  const original = { configurationHash: sha(config), data: inventory(data), createdAt: new Date().toISOString() };
  atomicWrite(path.join(target, 'backup.json'), JSON.stringify(original, null, 2));
  return original;
}
function restoreState(backup, destination) {
  if (fs.existsSync(destination)) throw new Error('回退目标必须为空目录，以保留当前数据');
  const receipt = JSON.parse(fs.readFileSync(path.join(backup, 'backup.json'), 'utf8'));
  const config = fs.readFileSync(path.join(backup, 'configuration.json'), 'utf8');
  if (sha(config) !== receipt.configurationHash || inventory(path.join(backup, 'runs')).sha256 !== receipt.data.sha256) {
    throw new Error('回退备份已变化');
  }
  fs.mkdirSync(destination);
  fs.cpSync(path.join(backup, 'runs'), path.join(destination, 'runs'), { recursive: true, errorOnExist: true, force: false });
  fs.writeFileSync(path.join(destination, 'configuration.json'), config, { flag: 'wx' });
  return { configurationHash: sha(config), dataHash: inventory(path.join(destination, 'runs')).sha256,
    currentDataPreserved: true, restoredAt: new Date().toISOString() };
}
module.exports = { migrateProfile, backupState, restoreState };

