'use strict';
// Real install, start, reinstall over the old copy, and uninstall of the built installer. It changes the current user's
// programs, shortcuts and profile, so it only runs on a disposable CI machine.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{spawn,execFileSync}=require('node:child_process');
const WebSocket=require('ws');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,ms,label){const end=Date.now()+ms;for(;;){const value=await check();if(value)return value;if(Date.now()>end)throw Error(label+' timed out');await sleep(200);}}
const targets=port=>new Promise((resolve,reject)=>{const request=http.get({host:'127.0.0.1',port,path:'/json/list',timeout:1000},response=>{let text='';response.on('data',b=>{text+=b;});response.on('end',()=>{try{resolve(JSON.parse(text));}catch(error){reject(error);}});});request.on('error',reject);request.on('timeout',()=>request.destroy(Error('timeout')));});
async function startAndQuit(executable,profile){
 const env={...process.env};for(const key of Object.keys(env))if(key.startsWith('ORCH_')||key==='ELECTRON_RUN_AS_NODE')delete env[key];
 const portFile=path.join(profile,'DevToolsActivePort');fs.rmSync(portFile,{force:true});
 const child=spawn(executable,['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],{env,cwd:path.dirname(executable),stdio:'ignore'});
 let code=null,failure=null,socket=null;child.once('close',value=>{code=value;});child.once('error',error=>{failure=error;});
 try{
  const page=await until(async()=>{if(failure)throw failure;if(code!==null)throw Error('installed app exited early: '+code);try{return(await targets(Number(fs.readFileSync(portFile,'utf8').split('\n')[0]))).find(x=>x.type==='page'&&x.url.endsWith('/renderer/index.html'));}catch{return null;}},60000,'installed window');
  socket=new WebSocket(page.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
  let next=0;const pending=new Map();socket.on('message',bytes=>{const m=JSON.parse(String(bytes));pending.get(m.id)?.(m.result);pending.delete(m.id);});
  const evaluate=expression=>new Promise(resolve=>{const id=++next;pending.set(id,resolve);socket.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,returnByValue:true}}));}).then(r=>r.result?.value);
  await until(()=>evaluate("document.querySelectorAll('.xterm').length===2&&!!document.querySelector('[data-feedback-open]')&&typeof window.orch.openFeedback==='function'"),30000,'installed page');
  evaluate('window.orch.quit()').catch(()=>{});
  await until(()=>code!==null,30000,'normal quit');assert.equal(code,0);
 }finally{socket?.terminate();if(code===null)child.kill();}
}
async function main(){
 if(process.env.CI!=='true')throw Error('installer smoke changes installed programs and shortcuts; it only runs on CI');
 const {version}=require('../package.json'),setup=path.resolve(__dirname,`../dist/AI-Orchestra-Setup-${version}-x64.exe`);
 const local=path.join(process.env.LOCALAPPDATA,'Programs'),profile=path.join(process.env.APPDATA,'AI Orchestra'),step=text=>console.log('PASS '+text);
 const desktop=execFileSync('powershell',['-NoProfile','-Command',"[Environment]::GetFolderPath('Desktop')"],{encoding:'utf8'}).trim();
 const links=[path.join(desktop,'AI Orchestra.lnk'),path.join(process.env.APPDATA,'Microsoft/Windows/Start Menu/Programs/AI Orchestra.lnk')];
 const find=()=>(fs.existsSync(local)?fs.readdirSync(local):[]).map(x=>path.join(local,x)).find(x=>fs.existsSync(path.join(x,'AIOrchestra.exe')));
 const complete=folder=>{for(const file of JSON.parse(fs.readFileSync(path.join(folder,'package-manifest.json'),'utf8')).files)assert.equal(fs.statSync(path.join(folder,file.path)).size,file.bytes,file.path);};
 assert.equal(find(),undefined,'a clean machine is required');
 execFileSync(setup,['/S'],{timeout:300000});
 const folder=find();assert.ok(folder,'installed for the current user');complete(folder);for(const link of links)assert.ok(fs.existsSync(link),link);step('install: '+path.basename(folder));
 await startAndQuit(path.join(folder,'AIOrchestra.exe'),profile);step('start and normal quit');
 const record=path.join(profile,'runs/installer-smoke.txt');fs.mkdirSync(path.dirname(record),{recursive:true});fs.writeFileSync(record,'keep');
 execFileSync(setup,['/S'],{timeout:300000});
 assert.equal(find(),folder);complete(folder);assert.equal(fs.readFileSync(record,'utf8'),'keep');
 await startAndQuit(path.join(folder,'AIOrchestra.exe'),profile);step('install over the existing copy keeps records and starts');
 const uninstaller=fs.readdirSync(folder).find(x=>/^Uninstall .*\.exe$/.test(x));assert.ok(uninstaller,'uninstaller exists');
 execFileSync(path.join(folder,uninstaller),['/S'],{timeout:300000}); // hands over to a copy of itself and returns early
 await until(()=>!fs.existsSync(folder)&&links.every(x=>!fs.existsSync(x)),120000,'uninstall');
 assert.equal(fs.readFileSync(record,'utf8'),'keep');step('uninstall removes the program and shortcuts, keeps records');
}
main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
