'use strict';
require('../scripts/test-sandbox').root();
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),cp=require('node:child_process'),{EventEmitter}=require('node:events'),{createRequire}=require('node:module');

function load(relative, expose=''){
 const file=path.resolve(__dirname,'..',relative),real=createRequire(file),calls=[],moduleValue={exports:{}};
 const child=()=>{const c=new EventEmitter();Object.assign(c,{pid:424242,exitCode:null,stdout:new EventEmitter(),stderr:new EventEmitter(),kill(){calls.push({nativeKill:true});},unref(){},ref(){}});c.stdout.setEncoding=c.stderr.setEncoding=function(){return this;};return c;};
 const owned={pinProcess(){return null;},captureIdentity(){return null;},terminateOwned(){return Promise.resolve({status:'refused',reason:'unregistered birth identity'});},guardedTerminationScript(){throw Error('unknown identity must not build a terminator');}};
 const processValue={platform:'win32',pid:process.pid,execPath:process.execPath,env:process.env,kill(){calls.push({processKill:true});}};
 const load=id=>id==='node:child_process'?{...cp,spawn(...args){calls.push({spawn:args});return child();},spawnSync(...args){calls.push({spawnSync:args});return{status:0,stdout:''};}}:id.endsWith('/owned-process')||id==='./owned-process'?owned:real(id);
 load.resolve=real.resolve;
 const revision=process.env.ORCH_CLEANUP_BASELINE_REV;
 if(revision&&!/^[a-f0-9]{7,40}$/.test(revision))throw Error('invalid source replay revision');
 const source=revision?cp.execFileSync('git',['show',revision+':desktop/'+relative],{cwd:path.resolve(__dirname,'../..'),encoding:'utf8',windowsHide:true}):fs.readFileSync(file,'utf8');
 vm.runInNewContext(source+(expose?'\nmodule.exports.__probe='+expose+';':''),{require:load,module:moduleValue,exports:moduleValue.exports,__dirname:path.dirname(file),process:processValue,console,Buffer,setTimeout,clearTimeout,setInterval,clearInterval},{filename:file});
 return{api:moduleValue.exports,calls,child};
}
const killActions=calls=>calls.filter(c=>c.nativeKill||c.processKill||/taskkill|Stop-Process|\.Kill\(/i.test(JSON.stringify(c.spawn||c.spawnSync||'')));

test('M-F04 watchdog refuses a target without a verified owned creation identity',()=>{
 const f=load('src/shutdown.js');f.api.armWatchdog({pid:424242,image:'electron.exe',seconds:2});
 assert.equal(killActions(f.calls).length,0,'PID/image alone cannot authorize delayed termination');
});
test('M-F04 verification cannot terminate an unregistered or reused process PID',()=>{
 const f=load('src/gitops.js');f.api.killTree(f.child());
 assert.equal(killActions(f.calls).length,0,'unknown process creation must fail closed');
});
test('M-F04 bounded Electron driver cannot terminate an unregistered process PID',()=>{
 const f=load('scripts/run-child.js');f.api.killTree(f.child());
 assert.equal(killActions(f.calls).length,0,'driver cannot fall back to PID-only taskkill or kill');
});
test('M-F04 Codex backend stop cannot terminate an unregistered or reused PID',async()=>{
 const f=load('src/codex-rpc.js'),client=new EventEmitter();client.close=()=>{};
 const rpc=new f.api.CodexRpc({}, {client});rpc.server=f.child();rpc.stop();
 assert.equal(killActions(f.calls).length,0,'backend stop requires its pinned birth');
 await rpc.stopped;
});
test('M-F04 PTY stop cannot terminate an unregistered or reused PID',()=>{
 const f=load('src/pty-session.js'),terminal=f.child();
 const state={killRequested:false,rpc:null,release(){},watcher:{stop(){}},state:'ready',pty:terminal};
 f.api.AgentSession.prototype.kill.call(state);
 assert.equal(killActions(f.calls).length,0,'native handle cleanup and descendant termination need owned registration');
});

test('M-F04 integration timeout driver cannot terminate an unregistered PID',()=>{
 const f=load('test/integration-process.js','killTree');f.api.__probe(f.child());
 assert.equal(killActions(f.calls).length,0,'integration timeout must not fall back to bare PID termination');
});

test('M-F04 catalog timeout cannot terminate an unregistered PID',async()=>{
 const f=load('src/catalog.js','readCodexModels');await f.api.__probe(1);
 assert.equal(killActions(f.calls).length,0,'catalog cleanup also requires creation registration');
});
