'use strict';
require('../scripts/test-sandbox').root();
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{createRequire}=require('node:module'),{EventEmitter}=require('node:events');
function fixture(){
 const file=path.resolve(__dirname,'../src/owned-process.js'),real=createRequire(file),moduleValue={exports:{}};
 const state={birth:'2026-10-24T21:00:00.0000000Z',queries:0,spawns:[]};
 const load=id=>id==='node:child_process'?{execFileSync(){state.queries++;return JSON.stringify({pid:77,name:'node.exe',createdAt:state.birth});},spawn(){throw Error('unit fixture must never terminate a real process');}}:real(id);
 vm.runInNewContext(fs.readFileSync(file,'utf8'),{require:load,module:moduleValue,exports:moduleValue.exports,__dirname:path.dirname(file),process:{platform:'win32',pid:11,env:process.env},Buffer,console,setTimeout,clearTimeout},{filename:file});
 return{api:moduleValue.exports,state};
}
test('M-F04 a registered handle cannot be rebound to a reused PID creation',()=>{
 const f=fixture(),child={pid:77},first=f.api.pinProcess(child);
 f.state.birth='2026-10-24T21:01:00.0000000Z';
 assert.equal(f.api.pinProcess(child),first,'registration pins the original creation for the object lifetime');
 assert.equal(f.state.queries,1,'repeated registration cannot silently acquire another process');
});
test('M-F04 unknown objects cannot authorize even a native handle close',async()=>{
 const f=fixture();let closed=false;const r=await f.api.terminateOwned({pid:77},{closeNative(){closed=true;}});
 assert.equal(r.status,'refused');assert.equal(closed,false);assert.equal(f.state.queries,0);
});

test('M-F04 ConPTY creation is pinned when its initially zero PID becomes available',()=>{
 const f=fixture(),socket=new EventEmitter(),child={pid:0,_socket:socket};
 assert.equal(f.api.pinProcess(child),null);
 child.pid=77;socket.emit('ready_datapipe');
 const original=f.state.birth;f.state.birth='2026-10-24T21:02:00.0000000Z';
 assert.equal(f.api.pinProcess(child).createdAt,original,'ready pins the first creation before a later PID reuse');
 assert.equal(f.state.queries,1);
});
test('M-F04 watchdog script checks pinned creation and retains OS handles for termination',()=>{
 const f=fixture(),ref=f.api.pinProcess({pid:77}),script=f.api.guardedTerminationScript(ref,2);
 assert.ok(script.includes(ref.createdAt));assert.match(script,/CreationDate/);assert.match(script,/SafeHandle/);assert.match(script,/StartTime/);
 assert.doesNotMatch(script,/taskkill|Stop-Process/);assert.match(script,/Start-Sleep -Milliseconds 2000/);
 assert.throws(()=>f.api.terminationScript([{pid:0,name:'node.exe',createdAt:ref.createdAt}]));
 assert.throws(()=>f.api.guardedTerminationScript({...ref,createdAt:"x'; bad"},2));
});

test('M-F04 real Windows guard preserves a different birth then ends its registered owned process',{skip:process.platform!=='win32',timeout:35000},async()=>{
 const cp=require('node:child_process'),api=require('../src/owned-process');
 const child=cp.spawn(process.execPath,['-e',"process.on('message',m=>{if(m==='test-finish')process.exit(0)});console.log('OWNED_READY');setInterval(()=>{},1000);setTimeout(()=>process.exit(0),20000)"],{windowsHide:true,stdio:['ignore','pipe','ignore','ipc']});
 const exited=new Promise(resolve=>child.once('exit',resolve));
 try{
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('owned test child did not become ready')),5000);child.stdout.once('data',()=>{clearTimeout(timer);resolve();});});
  const ref=api.pinProcess(child);assert.ok(ref,'the actual child creation must be observed while App-owned');
  const wrong={...ref,createdAt:'2000-01-01T00:00:00.0000000Z'};
  const result=cp.execFileSync(api.powershell(),['-NoProfile','-NonInteractive','-Command',api.guardedTerminationScript(wrong,0)],{windowsHide:true,encoding:'utf8',timeout:8000});
  assert.equal(JSON.parse(result).checked,0,'same PID/image with another birth is never opened for termination');
  await new Promise(resolve=>setImmediate(resolve));assert.equal(child.exitCode,null);
  const closed=await api.terminateOwned(child);assert.equal(closed.status,'checked',JSON.stringify(closed));assert.ok(closed.checked>=1);assert.ok(closed.terminated>=1);
  await exited;
 }finally{if(child.connected){try{child.send('test-finish');}catch{}}await exited;}
});

// 2026-11-06: the synchronous queries froze the App's main thread 0.3-1 s each (about 2 s per terminal reopen, measured) and
// up to 8 s under load; Windows closed the window as not responding (Application Hang, 2026-11-04). The App paths use these.
function asyncFixture(){
 const file=path.resolve(__dirname,'../src/owned-process.js'),real=createRequire(file),moduleValue={exports:{}};
 const state={birth:'2026-10-24T21:00:00.0000000Z',sync:0,async:0,spawns:0,calls:[]};
 const load=id=>id==='node:child_process'?{
  execFileSync(){state.sync++;throw Error('the App path must not block on a synchronous query');},
  execFile(_file,args,_opts,cb){state.async++;const script=args[args.length-1];state.calls.push(script);
   const rows=/-ne \$PID/.test(script)?[{pid:77,name:'node.exe',createdAt:state.birth},{pid:78,name:'node.exe',createdAt:state.birth}]:[{pid:77,name:'node.exe',createdAt:state.birth}];
   setTimeout(()=>cb(null,JSON.stringify(rows)),20);},
  spawn(){state.spawns++;const c=new EventEmitter();c.stdout=new EventEmitter();c.stderr=new EventEmitter();setTimeout(()=>{c.stdout.emit('data',JSON.stringify({checked:2,terminated:2}));c.emit('close',0);},10);return c;},
 }:real(id);
 vm.runInNewContext(fs.readFileSync(file,'utf8'),{require:load,module:moduleValue,exports:moduleValue.exports,__dirname:path.dirname(file),process:{platform:'win32',pid:11,env:process.env},Buffer,console,setTimeout,clearTimeout},{filename:file});
 return{api:moduleValue.exports,state};
}
test('pinProcessAsync and terminateOwned never run a synchronous query',async()=>{
 const f=asyncFixture(),child={pid:77};
 const ref=await f.api.pinProcessAsync(child);
 assert.equal(ref.pid,77);assert.equal(f.state.sync,0);
 assert.equal(await f.api.pinProcessAsync(child),ref,'a registered creation is kept, not queried again');
 assert.equal(f.state.async,1);
 let closed=0;const r=await f.api.terminateOwned(child,{closeNative(){closed++;}});
 assert.equal(r.status,'checked');assert.equal(closed,1);assert.equal(f.state.sync,0);assert.equal(f.state.spawns,1);
 assert.equal(await child.ownedCleanup,r,'whoever awaits ownedCleanup waits for the whole termination');
});
test('a termination requested while the identity is still being captured waits for it, then terminates',async()=>{
 const f=asyncFixture(),child={pid:77};
 const pinning=f.api.pinProcessAsync(child);
 let closed=0;const r=await f.api.terminateOwned(child,{closeNative(){closed++;}});
 await pinning;
 assert.equal(r.status,'checked');assert.equal(closed,1);assert.equal(f.state.sync,0);
});
test('ConPTY with PID 0 is pinned asynchronously once its data pipe is ready',async()=>{
 const f=asyncFixture(),socket=new EventEmitter(),child={pid:0,_socket:socket};
 const pinning=f.api.pinProcessAsync(child);
 assert.equal(f.state.async,0,'nothing is queried for PID 0');
 child.pid=77;socket.emit('ready_datapipe');
 assert.equal((await pinning).pid,77);assert.equal(f.state.sync,0);
});
test('a registered process that already ended still has the App\'s own native handle closed (nothing is terminated)',async()=>{
 const file=path.resolve(__dirname,'../src/owned-process.js'),real=createRequire(file),moduleValue={exports:{}};let spawns=0,snap=0;
 const load=id=>id==='node:child_process'?{execFileSync(){throw Error('no sync query');},
  execFile(_f,args,_o,cb){const script=args[args.length-1];if(/-ne \$PID/.test(script)){snap++;setTimeout(()=>cb(null,'[]'),10);}else setTimeout(()=>cb(null,JSON.stringify([{pid:77,name:'node.exe',createdAt:'2026-10-24T21:00:00.0000000Z'}])),10);},
  spawn(){spawns++;throw Error('nothing may be terminated');}}:real(id);
 vm.runInNewContext(fs.readFileSync(file,'utf8'),{require:load,module:moduleValue,exports:moduleValue.exports,__dirname:path.dirname(file),process:{platform:'win32',pid:11,env:process.env},Buffer,console,setTimeout,clearTimeout},{filename:file});
 const api=moduleValue.exports,child={pid:77};await api.pinProcessAsync(child);
 let closed=0;const r=await api.terminateOwned(child,{closeNative(){closed++;}});
 assert.equal(r.status,'gone-or-reused');assert.equal(snap,1);assert.equal(closed,1,'our handle is closed');assert.equal(spawns,0,'no terminator ran');
});
