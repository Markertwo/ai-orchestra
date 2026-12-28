'use strict';
const grants = new WeakMap();
function issueSelfDevelopment(manager, metadata) {
  const grant = Object.freeze({});
  grants.set(grant, { manager, metadata: structuredClone(metadata) });
  return grant;
}
function consumeSelfDevelopment(grant, manager, runId, workspace) {
  const issued = grant && grants.get(grant);
  if (!issued || issued.manager !== manager || issued.metadata.candidate !== workspace) {
    throw new Error('自开发授权不属于当前管理器或候选目录');
  }
  grants.delete(grant);
  return { ...issued.metadata, kind: 'app_self_development', runId };
}
module.exports = { issueSelfDevelopment, consumeSelfDevelopment };

