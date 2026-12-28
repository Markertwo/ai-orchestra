'use strict';
const fs = require('node:fs');
const { atomicWrite } = require('./run-store');
// A private session config, never a user's global CLI configuration. Failure to restore stops the run.
function restrictAssignment(session, readOnly) {
  if (!readOnly || session.engine !== 'claude') return () => {};
  const file = session.launch.guardConfig;
  if (!file) throw new Error('只读任务缺少受信guard配置，未派发');
  const before = fs.readFileSync(file, 'utf8'), config = JSON.parse(before);
  const during = JSON.stringify({ ...config, assignmentReadOnly: true }); atomicWrite(file, during);
  return () => {
    if (fs.readFileSync(file, 'utf8') !== during) throw new Error('任务guard配置在执行中改变，未覆盖未知内容');
    atomicWrite(file, before);
  };
}
module.exports = { restrictAssignment };
