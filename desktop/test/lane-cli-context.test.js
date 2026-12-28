'use strict';
require('../scripts/test-sandbox').root();
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),{spawnSync}=require('node:child_process');
function reply(context){
 const result=spawnSync(process.execPath,[path.join(__dirname,'fixtures/lane-cli.cjs')],{windowsHide:true,encoding:'utf8',input:JSON.stringify({body:'runId "fixture", runEpoch 1, roundIndex 3\n'+context,step:{reply:'{"batchId":"{{reviewBatch}}"}'},marker:'fixture',id:'fake',turn:1})+'\n'});
 assert.equal(result.status,0,result.stderr);const row=JSON.parse(result.stdout);assert.equal(row.error,undefined);return JSON.parse(row.result.text).batchId;
}
test('M-F01-H1 fake CLI copies the App review-revision batch after request_checks',()=>{
 assert.equal(reply('REVIEW REVISION AVAILABLE: batch "b-001". A required requirement still has your not_met/blocked judgement.'),'b-001');
});
test('M-F01-H1 the current required batch remains authoritative over an older revision hint',()=>{
 assert.equal(reply('REVIEW REQUIRED: judge batch "b-002"\nREVIEW REVISION AVAILABLE: batch "b-001".'),'b-002');
});
test('M-F01-H1 absent review context cannot fabricate a batch id',()=>{
 assert.equal(reply('No batch review requested'),'{{reviewBatch}}');
});
