'use strict';
// Genuine packaged entry point and normal IPC quit. No smoke bootstrap, fake
// CLI or main-process replacement. Profile, runs and CLI homes are test-owned.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict'),{spawn}=require('node:child_process'),{fileURLToPath}=require('node:url');
const WebSocket=require('ws');
const {verifyPortable,hashFile}=require('./portable');
const {pinProcess,terminateOwned}=require('../src/owned-process');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const within=(base,file)=>{const rel=path.relative(base,file);return rel===''||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));};
const deadline=(promise,ms,label)=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(label+' timed out')),ms);promise.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});});
function getJson(port,route){return new Promise((resolve,reject)=>{const request=http.get({host:'127.0.0.1',port,path:route,timeout:1000},response=>{let text='';response.on('data',b=>{text+=b;});response.on('end',()=>{try{resolve(JSON.parse(text));}catch(error){reject(error);}});});request.on('error',reject);request.on('timeout',()=>request.destroy(Error('DevTools endpoint unavailable')));});}
class DevTools {
 constructor(socket){this.socket=socket;this.next=1;this.pending=new Map();this.errors=[];
  socket.on('message',bytes=>{const message=JSON.parse(String(bytes));if(message.id){const task=this.pending.get(message.id);if(!task)return;this.pending.delete(message.id);message.error?task.reject(Error(JSON.stringify(message.error))):task.resolve(message.result);}
   else if(message.method==='Runtime.exceptionThrown')this.errors.push(message.params.exceptionDetails);});
  socket.on('close',()=>{for(const task of this.pending.values())task.reject(Error('DevTools closed'));this.pending.clear();});
 }
 static async open(url){const socket=new WebSocket(url);await deadline(new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);}),10000,'DevTools connection');return new DevTools(socket);}
 call(method,params={}){const id=this.next++;return deadline(new Promise((resolve,reject)=>{this.pending.set(id,{resolve,reject});this.socket.send(JSON.stringify({id,method,params}));}),15000,method);}
 async evaluate(expression){const r=await this.call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;}
 close(){this.socket.close();}
}
async function runColdSmoke({directory=process.env.ORCH_PACKAGE_OUTPUT,outDirectory=process.env.ORCH_PACKAGE_SMOKE_OUTPUT||path.join(os.tmpdir(),'orchestra-cold-'+Date.now()),timeoutMs=45000}={}){
 if(!directory)throw Error('provide the existing portable directory');
 const verified=verifyPortable(directory),packageRoot=fs.realpathSync.native(directory),out=path.resolve(outDirectory),repository=path.resolve(__dirname,'../..');
 if(within(packageRoot,out)||within(repository,out))throw Error('cold smoke output must be outside source and package');
 if(fs.existsSync(out))throw Error('cold smoke output already exists; preserve it and use a new directory');
 fs.mkdirSync(out,{recursive:true});
 const manifest=JSON.parse(fs.readFileSync(path.join(packageRoot,'package-manifest.json'),'utf8'));
 const profile=path.join(out,'profile'),runs=path.join(profile,'runs'),codexHome=path.join(out,'codex-home'),claudeHome=path.join(out,'claude-home');
 for(const file of [profile,runs,codexHome,claudeHome])fs.mkdirSync(file,{recursive:true});
 const env={...process.env,ORCH_PROFILE_DIR:profile,CODEX_HOME:codexHome,CLAUDE_CONFIG_DIR:claudeHome,DISABLE_AUTOUPDATER:'1'};
 for(const key of Object.keys(env))if(key.startsWith('ORCH_SMOKE_')||key.startsWith('FAKE_')||key==='ELECTRON_RUN_AS_NODE'||key==='ORCH_RUNS_DIR')delete env[key];
 const stdoutFile=path.join(out,'stdout.log'),stderrFile=path.join(out,'stderr.log'),stdout=fs.openSync(stdoutFile,'wx'),stderr=fs.openSync(stderrFile,'wx');
 const args=['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile];
 const started=Date.now(),child=spawn(path.join(packageRoot,manifest.executable),args,{cwd:packageRoot,env,windowsHide:false,stdio:['ignore',stdout,stderr]});
 let exit=null,startError=null,cdp=null;
 const closed=new Promise(resolve=>child.once('close',(code,signal)=>{exit={code,signal};resolve(exit);}));child.once('error',error=>{startError=error;});
 const identity=pinProcess(child),receipt={task:'M-L3-01',kind:'genuine_packaged_cold_start',startedAtUtc:new Date(started).toISOString(),sourceCommit:manifest.sourceCommit,
  package:verified,command:{executable:path.join(packageRoot,manifest.executable),args},creationIdentity:identity,profile,runs,privateCliHomes:{codex:codexHome,claude:claudeHome},smokeBootstrap:false,fakeCliOverrides:false,modelTurns:0,remoteCI:false,status:'RUNNING'};
 let failure=null;
 try{
  assert.ok(identity,'packaged process creation must be registered before cleanup can be authorized');
  const until=Date.now()+timeoutMs,portFile=path.join(profile,'DevToolsActivePort');let page;
  while(Date.now()<until){
   if(startError)throw startError;if(exit)throw Error('packaged App exited before readiness: '+JSON.stringify(exit));
   try{const port=Number(fs.readFileSync(portFile,'utf8').split('\n')[0]);const targets=await getJson(port,'/json/list');page=targets.find(x=>x.type==='page'&&x.url.startsWith('file:')&&x.url.endsWith('/renderer/index.html'));if(page)break;}catch{}
   await sleep(100);
  }
  assert.ok(page,'packaged renderer did not become available');
  cdp=await DevTools.open(page.webSocketDebuggerUrl);await cdp.call('Runtime.enable');await cdp.call('Page.enable');
  let facts;
  while(Date.now()<until){
   facts=await cdp.evaluate(`(async()=>{if(document.readyState!=='complete'||!window.orch?.info)return null;const info=await window.orch.info();return {title:document.title,href:location.href,userAgent:navigator.userAgent,goal:!!document.getElementById('f-goal'),terminals:document.querySelectorAll('.xterm').length,api:['startRun','info','quit','observationsList','jobsList','lessonsList'].every(k=>typeof window.orch[k]==='function'),running:info.running,launching:info.launching,owner:info.owner,session:info.session};})()`);
   if(facts?.terminals===2)break;await sleep(100);
  }
  assert.ok(facts);assert.match(facts.title,/AI Orchestra/);assert.equal(facts.goal,true);assert.equal(facts.api,true);assert.equal(facts.terminals,2);
  assert.equal(facts.running,false);assert.ok(!facts.launching);assert.ok(facts.owner&&facts.session);
  assert.equal(fs.realpathSync.native(fileURLToPath(facts.href)),fs.realpathSync.native(path.join(packageRoot,'resources/app/desktop/src/renderer/index.html')));
  assert.ok(facts.userAgent.includes('Electron/'+manifest.electronVersion),'actual locked Electron runtime loaded');
  assert.deepEqual(cdp.errors,[],'no renderer exceptions');
  receipt.readyMs=Date.now()-started;receipt.facts=facts;
  await cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const screenshot=await cdp.call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false}),png=path.join(out,'cold-start.png');fs.writeFileSync(png,Buffer.from(screenshot.data,'base64'),{flag:'wx'});receipt.screenshot={file:png,bytes:fs.statSync(png).size,sha256:hashFile(png)};
  receipt.quitRequestedAtUtc=new Date().toISOString();cdp.evaluate('window.orch.quit()').catch(()=>{});
  const result=await deadline(closed,20000,'normal packaged quit');assert.equal(result.code,0,'normal before-quit must exit without forced termination');
  receipt.normalExit=result;receipt.totalMs=Date.now()-started;receipt.after=verifyPortable(packageRoot);
  // No runs folder is named for the app: a packaged app must choose its profile, never its own installation folder.
  assert.ok(fs.statSync(runs).isDirectory(),'packaged App keeps run records in its profile');assert.equal(fs.existsSync(path.join(packageRoot,'resources/app/runs')),false,'packaged App must not write run records into its installation');
  assert.equal(fs.readdirSync(runs).some(x=>/^\d{8}-\d{6}-\d{6}$/.test(x)),false,'cold startup must not create a model Run');receipt.status='PASS';
 }catch(error){failure=error;receipt.status='FAIL';receipt.error=error.stack||String(error);}
 finally{
  cdp?.close();
  if(!exit){receipt.cleanup=await terminateOwned(child);try{await deadline(closed,12000,'creation-bound owned cleanup');}catch(error){receipt.cleanupWaitError=error.message;}}
  fs.closeSync(stdout);fs.closeSync(stderr);receipt.finishedAtUtc=new Date().toISOString();receipt.logs=[stdoutFile,stderrFile].map(file=>({file,bytes:fs.statSync(file).size,sha256:hashFile(file)}));
  fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
 }
 if(failure)throw Object.assign(failure,{receipt:path.join(out,'receipt.json')});return{...receipt,receipt:path.join(out,'receipt.json')};
}
module.exports={runColdSmoke};
if(require.main===module){const args=process.argv.slice(2);if(args.length&&!(args.length===2&&args[0]==='--directory')){console.error('usage: node scripts/portable-cold-smoke.js [--directory portable-directory]');process.exitCode=2;}else runColdSmoke(args.length?{directory:args[1]}:{}).then(result=>console.log(JSON.stringify(result)),error=>{console.error(error.stack||error);if(error.receipt)console.error('RETAINED_RECEIPT '+error.receipt);process.exitCode=1;});}
