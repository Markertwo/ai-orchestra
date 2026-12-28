'use strict';
require('../scripts/test-sandbox').root();
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {reworkReviewContext}=require('../src/rework-review'),{contentHash}=require('../src/delivery-evidence'),{validateLeadTurn}=require('../src/control-gateway');
function fixture(){
 const workspace=fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(),'rework-review-'));fs.writeFileSync(path.join(workspace,'shared.txt'),'red\nblue');
 const assignments=[{assignmentId:'a1',batchId:'b1',workspaceMode:'primary_write',lane:{planId:'p1'},requirementIds:['R-001']},{assignmentId:'a2',batchId:'b1',workspaceMode:'isolated_write',lane:{planId:'p1'},requirementIds:['R-002']},{assignmentId:'a3',batchId:'b2',workspaceMode:'primary_write',requirementIds:['R-001','R-002']}];
 const items={old1:{id:'old1',kind:'diff',delivery:false,attemptId:'t1',files:{'shared.txt':'red'}},old2:{id:'old2',kind:'diff',delivery:false,attemptId:'t2',files:{'shared.txt':'blue'}},fresh:{id:'fresh',kind:'diff',delivery:true,attemptId:'t3',files:{'shared.txt':contentHash(workspace,'shared.txt')}}};
 const c={workspace,st:{lanePlans:{p1:{id:'p1',status:'conflict'}},model:{assignments,attempts:assignments.map((x,i)=>({attemptId:'t'+(i+1),assignmentId:x.assignmentId,status:'COMPLETED'})),batches:[{batchId:'b1'},{batchId:'b2'}]}},facts:{state:{items}}};
 const ctx={runId:'run',epoch:1,round:3,phase:'M2',checkIds:[],requirementIds:['R-001','R-002','R-003'],messageIds:['m-001'],waiverMessageIds:[],reviewBatchId:'b2',firstTurn:false};
 const raw={protocolVersion:2,type:'lead_turn',runId:'run',runEpoch:1,roundIndex:3,decisionId:'final',review:{batchId:'b2',results:[{requirementId:'R-001',status:'met',evidenceRefs:['old1']},{requirementId:'R-002',status:'met',evidenceRefs:['old2','ev-lead-current']}]},action:{kind:'finish',conclusion:'succeeded'}};
 return {c,ctx,raw,items};
}
test('L2-F05 T29f gateway refuses old unpublished facts even with current Lead reads, then admits real rework facts',()=>{
 const {c,ctx,raw}=fixture(),reworkReview=reworkReviewContext(c,'b2');assert.ok(reworkReview);
 const bad=validateLeadTurn(raw,{...ctx,reworkReview});assert.equal(bad.ok,false);assert.equal(bad.error.code,'E_REWORK_EVIDENCE');assert.match(bad.error.message,/fresh/);
 raw.review.results.forEach(x=>x.evidenceRefs=['fresh','ev-lead-current']);assert.equal(validateLeadTurn(raw,{...ctx,reworkReview}).ok,true);
});
test('L2-F05 changed bytes, incomplete or unrelated attempts cannot supply rework facts',()=>{
 for(const mutate of [f=>fs.writeFileSync(path.join(f.c.workspace,'shared.txt'),'changed'),f=>f.c.st.model.attempts[2].status='FAILED',f=>f.c.st.model.assignments[2].requirementIds=[]]){
  const f=fixture();mutate(f);const context=reworkReviewContext(f.c,'b2');f.raw.review.results.forEach(x=>x.evidenceRefs=['fresh']);assert.equal(validateLeadTurn(f.raw,{...f.ctx,reworkReview:context}).ok,false);
 }
});
test('L2-F05 duplicated requirement cannot use only unpublished candidate fact; not_met remains available',()=>{
 const {c,ctx,raw}=fixture(),reworkReview=reworkReviewContext(c,'b2');raw.review.results= [{requirementId:'R-003',status:'met',evidenceRefs:['old1']}];assert.equal(validateLeadTurn(raw,{...ctx,reworkReview}).ok,false);
 raw.review.results[0].status='not_met';assert.equal(validateLeadTurn(raw,{...ctx,reworkReview}).ok,true);
});
test('L2-F05 non-lane R1 and original candidate review have no rework context',()=>{
 const {c}=fixture();assert.equal(reworkReviewContext(c,'b1'),null);c.st.lanePlans={};assert.equal(reworkReviewContext(c,'b2'),null);
});
