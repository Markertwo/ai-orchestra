'use strict';
require('../scripts/test-sandbox').root();
// The complete pre-refactor class stays a frozen test input. Production nonce,
// time, Git metadata and model behavior are not changed by this replay harness.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto'),cp=require('node:child_process'),{EventEmitter}=require('node:events'),{createRequire}=require('node:module');
const {WorkerRegistry}=require('../src/worker-registry'),git=require('../src/gitops'),{emptyUsage}=require('../src/usage');
const sourceFile=path.resolve(__dirname,'../src/conductor.js'),baselineFile=path.join(__dirname,'fixtures/conductor-before-m-l3-02.cjs');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const sourceLines=text=>text.replace(/\r\n?/g,'\n'); // Git checkout line endings only; submitted prompts are never normalized.
const baselineHash='15ed8ab5eeba96946d3827b8d488c1823662269da0c127d375073b25df545cd0';
// Intended behavior changes since M-L3-02, applied in memory to the frozen class after its hash check (the fixture bytes stay
// frozen); each must apply exactly once. During a multi-Worker batch W1's run-wide progress listener no longer repeats the
// assignment runner's own progress event.
const INTENDED=[['      const onProgress = (p) => {\n        if (this.storageFailure) return;','      const onProgress = (p) => {\n        if (this.storageFailure || (role === \'worker\' && this.batchInFlight)) return;'],
 // a judgement records the requirement revision it judged (a later edit makes it stale for the gate)
 ['        st.reviewResults[x.requirementId] = { ...x, evidenceRefs, decisionId: d.decisionId, round: st.round, batchId: d.review.batchId };','        const requirementRevision = this.ledger.get(x.requirementId)?.revision;\n        st.reviewResults[x.requirementId] = { ...x, evidenceRefs, decisionId: d.decisionId, round: st.round, batchId: d.review.batchId, ...(requirementRevision !== undefined ? { requirementRevision } : {}) };'],
 // the final check reuses a passing check of the very same files instead of running the suite again (verify-reuse.js)
 ['    const ver = await this.verifyStep(\'on_done\', this.st.round);','    const ver = await require(\'./verify-reuse\').finalVerify(this);']];
function intended(source){let text=sourceLines(source);for(const [from,to]of INTENDED){assert.equal(text.split(from).length,2,'intended change applies once: '+from);text=text.replace(from,to);}return text;}
function beforeClass(){const bytes=fs.readFileSync(baselineFile);assert.equal(sha(sourceLines(bytes.toString())),baselineHash,'the original source fixture cannot be refreshed after refactoring');const moduleValue={exports:{}};
 vm.runInNewContext(intended(bytes.toString()),{require:createRequire(sourceFile),module:moduleValue,exports:moduleValue.exports,__dirname:path.dirname(sourceFile),__filename:baselineFile,process,Buffer,console,Date,AbortController,AbortSignal,setTimeout,clearTimeout,setInterval,clearInterval,queueMicrotask,structuredClone},{filename:baselineFile});return moduleValue.exports;
}
function shape(value){if(Array.isArray(value))return value.map(shape);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,shape(item)]));return value===null?'null':typeof value;}
function decision(body,number,action,extra={}){const ctx=/runId "([^"]+)", runEpoch (\d+), roundIndex (\d+)/.exec(body);assert.ok(ctx);const review=/REVIEW REQUIRED: judge batch "([^"]+)"/.exec(body)||/REVIEW REVISION AVAILABLE: batch "([^"]+)"/.exec(body);const result={protocolVersion:2,type:'lead_turn',runId:ctx[1],runEpoch:Number(ctx[2]),roundIndex:Number(ctx[3]),decisionId:'golden-d-'+number,summary:'deterministic original behavior',title:'golden step',action,...extra};if(result.review)result.review.batchId=review?.[1];return '```orchestra\n'+JSON.stringify(result)+'\n```';}
class FixtureSession extends EventEmitter{
 constructor(id,cwd,perform){super();Object.assign(this,{id,engine:'claude',launch:{cwd,sessionId:id},state:'ready',observed:{},usage:{fresh:0,cost:0,detail:emptyUsage(),measured:true,sequence:0},perform,turn:0,startupHookSeen:true});}
 agentRef(){return{engine:'claude',id:this.id};}
 async submit(body,options){this.turn++;this.pending=true;this.state='busy';this.emit('state');this.emit('receipt',{marker:options.marker,sent:true,nativeSessionId:this.id});
  const native=(name,input,text)=>{const itemId=this.id+'-'+this.turn+'-'+name;this.emit('public_event',{kind:'tool_call',phase:'started',itemId,name,input});this.emit('public_event',{kind:'tool_result',phase:'completed',itemId,text,isError:false});this.emit('progress',{text:name,step:name==='Read'?{kind:'read',file:input.file_path,itemId}:{kind:'write',file:input.file_path,itemId}});};
  const read=name=>{const file=path.join(this.launch.cwd,name),text=fs.readFileSync(file,'utf8');native('Read',{file_path:file},text);return text;};
  const write=(name,text)=>{const file=path.join(this.launch.cwd,name);fs.writeFileSync(file,text);native('Write',{file_path:file,content:text},'written');};
  const text=await this.perform(body,this.turn,{read,write});this.pending=false;this.state='idle';this.usage={...this.usage,fresh:this.turn*10,sequence:this.turn};this.emit('usage');this.emit('state');return{text,payload:{session_id:this.id,id:options.marker},seconds:1};
 }
 abortTurn(){}
 async killAndWait(){this.state='exited';this.emit('exit');}
}
async function replay(Constructor,active,multi){
 fs.mkdirSync(active);const workspace=path.join(active,'primary');fs.mkdirSync(workspace);fs.writeFileSync(path.join(workspace,'seed.txt'),'seed\n');
 cp.execFileSync('git',['init','-b','main'],{cwd:workspace,windowsHide:true,stdio:'ignore'});await git.gitStrict(workspace,['config','user.name','Orchestra Golden']);await git.gitStrict(workspace,['config','user.email','golden@localhost']);await git.ensureRepo(workspace);
 const checker=path.join(active,'check.cjs');fs.writeFileSync(checker,"require('node:assert/strict').equal(require('node:fs').readFileSync('answer.txt','utf8'),'seed\\n');console.log('GOLDEN_CHECK_PASS')");
 let releaseSecond;const firstCollected=new Promise(resolve=>{releaseSecond=resolve;});
 const requirement=[{ref:'r1',text:'answer.txt contains the complete original seed',kind:'required',sourceMessageIds:['m-001']}];
 const assignment={worker:{kind:'existing',workerId:'worker-1'},workspaceMode:'primary_write',objective:'read seed.txt and create answer.txt with its exact bytes',requirementIds:[multi?'R-001':'r1'],expectedArtifacts:['answer.txt']};
 const lead=new FixtureSession('golden-lead',workspace,async(body,n,{read})=>{
  if(n===1){read('seed.txt');return decision(body,n,{kind:'delegate_batch',...(multi?{reason:'independent seed observations',parallelBenefit:'two complementary read-only observations',integrationPlan:'collect both before W1 writes',assignments:[{worker:{kind:'existing',workerId:'worker-1'},workspaceMode:'read_only',objective:'read original seed',requirementIds:['r1'],expectedArtifacts:[]},{worker:{kind:'new'},workspaceMode:'read_only',objective:'independently read original seed',requirementIds:['r1'],expectedArtifacts:[]}]}:{assignments:[assignment]})},{requirements:requirement});}
  if(multi&&n===2)return decision(body,n,{kind:'delegate_batch',assignments:[assignment]},{review:{batchId:'pending',results:[{requirementId:'R-001',status:'not_met',evidenceRefs:['ev-check-2'],basis:'App check still fails before delivery'}]}});
  read('answer.txt');return decision(body,n,{kind:'finish',conclusion:'succeeded',summary:'current complete bytes and App check'},{review:{batchId:'pending',results:[{requirementId:'R-001',status:'met',evidenceRefs:['ev-diff-1','ev-lead-current',multi?'ev-check-3':'ev-check-2'],basis:'complete current artifact and measured check'}]}});
 });
 const worker=new FixtureSession('golden-w1',workspace,async(body,n,{read,write})=>{const seed=read('seed.txt');if(!multi||n===2)write('answer.txt',seed);return 'original seed fully observed; assigned work complete';});
 const sessions={lead,worker};let registry=null;
 if(multi)registry=new WorkerRegistry({primary:worker,workspace,template:{engine:'claude'},enabled:true,maxWorkers:2,factory:async spec=>{const extra=new FixtureSession('golden-w2',spec.workspace,async(body,n,{read})=>{await firstCollected;read('seed.txt');return 'independent complete original seed observation';});sessions[spec.workerId]=extra;return extra;}});
 const c=new Constructor({workspace,goal:'Read the original seed and deliver its exact bytes as answer.txt.',verify:`"${process.execPath}" "${checker}"`,runsDir:path.join(active,'runs'),runId:'20300101-120000-000000',maxRounds:6,maxStagnation:4,sessions,roles:{lead:{engine:'claude'},worker:{engine:'claude'}},lessonStore:{list(){return[];},discover(){}},multiWorkerEnabled:multi,maxWorkers:2,workerRegistry:registry,createWorker:registry?spec=>registry.request(spec):null,workerLaneRoot:path.join(active,'lanes')});
 const events=[];c.on('event',e=>{events.push(e);if(e.type==='executor_finished'&&e.worker_id==='worker-1')releaseSecond();});
 try{
  const outcome=await c.run();assert.equal(outcome.status,'done',JSON.stringify({outcome,events:events.filter(e=>e.type==='notice'||e.type==='leader_decision')}));
  const state=JSON.parse(fs.readFileSync(path.join(c.runDir,'state.json'),'utf8'));
  const messages=events.filter(e=>e.type==='message_sent').map(e=>({role:e.role,marker:e.marker,bytes:fs.readFileSync(path.join(c.runDir,e.evidence.ref)).toString('base64')}));
  const sequence=JSON.parse(JSON.stringify(events));
  return{outcome:JSON.parse(JSON.stringify(outcome)),messages,sequence,stateShape:shape(state),turns:{lead:lead.turn,worker:worker.turn},assignments:state.model.assignments.length};
 }finally{registry?.detach();for(const session of Object.values(sessions))await session.killAndWait();}
}
async function golden(multi){
 const outer=fs.mkdtempSync(path.join(require('../scripts/test-sandbox').fixturePath('fixtures'),'golden-'+(multi?'m2-':'r1-'))),active=path.join(outer,'active'),before=path.join(outer,'before-pass');
 const performance=require('node:perf_hooks').performance;
 const original={Date:global.Date,randomBytes:crypto.randomBytes,randomUUID:crypto.randomUUID,performanceNow:Object.getOwnPropertyDescriptor(performance,'now'),environment:{GIT_AUTHOR_DATE:process.env.GIT_AUTHOR_DATE,GIT_COMMITTER_DATE:process.env.GIT_COMMITTER_DATE}};
 const RealDate=Date;global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:['2030-01-01T12:00:00Z']));}static now(){return RealDate.parse('2030-01-01T12:00:00Z');}};
 crypto.randomBytes=size=>size===4?Buffer.from('abcdef01','hex'):original.randomBytes(size);let sequence=0;
 crypto.randomUUID=()=>`00000000-0000-4000-8000-${String(++sequence).padStart(12,'0')}`;
 Object.defineProperty(performance,'now',{value:()=>0,configurable:true});
 Object.assign(process.env,{GIT_AUTHOR_DATE:'2030-01-01T12:00:00Z',GIT_COMMITTER_DATE:'2030-01-01T12:00:00Z'});
 try{
  const Old=beforeClass(),Current=require('../src/conductor');
  const baseline=await replay(Old.Conductor,active,multi);fs.writeFileSync(path.join(outer,'before.json'),JSON.stringify(baseline,null,2)+'\n',{flag:'wx'});
  assert.equal(path.dirname(active),outer);assert.equal(path.dirname(before),outer);fs.renameSync(active,before);sequence=0;
  const current=await replay(Current.Conductor,active,multi);fs.writeFileSync(path.join(outer,'after.json'),JSON.stringify(current,null,2)+'\n',{flag:'wx'});
  assert.deepEqual(current.messages,baseline.messages,'every full submitted Lead/Worker prompt byte');
  assert.deepEqual(current.sequence,baseline.sequence,'every complete App event payload in order');
  assert.deepEqual(current.stateShape,baseline.stateShape,'state.json recursive field/array/value-type structure');
  assert.deepEqual(current.turns,baseline.turns);assert.equal(current.assignments,multi?3:1);
 }finally{
  global.Date=original.Date;crypto.randomBytes=original.randomBytes;crypto.randomUUID=original.randomUUID;
  if(original.performanceNow)Object.defineProperty(performance,'now',original.performanceNow);else delete performance.now;
  for(const [key,value]of Object.entries(original.environment)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
}
test('M-L3-02 R1 exact prompt bytes, App event sequence and state structure match the frozen pre-refactor class',{timeout:60000},()=>golden(false));
test('M-L3-02 M2 exact prompt bytes, App event sequence and state structure match the frozen pre-refactor class',{timeout:60000},()=>golden(true));
