'use strict';
// Every Windows termination starts with a creation identity captured while the
// process belongs to this App. Bare PIDs are never a termination authority.
const {execFileSync,execFile,spawn}=require('node:child_process');
const path=require('node:path');
const {ownedWindowsScript}=require('./process-tree');
const registered=new WeakMap(),issued=new WeakSet(),pending=new WeakMap();
const powershell=()=>path.join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
const valid=ref=>ref&&Number.isInteger(ref.pid)&&ref.pid>0&&/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(ref.createdAt)&&typeof ref.name==='string';
const rowExpression="[pscustomobject]@{pid=[int]$_.ProcessId;name=$_.Name;createdAt=$_.CreationDate.ToUniversalTime().ToString('o')}";
function query(script){
 const out=execFileSync(powershell(),['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,encoding:'utf8',timeout:8000,maxBuffer:1024*1024});
 const value=JSON.parse(out.trim()||'[]');return Array.isArray(value)?value:value?[value]:[];
}
// The same query without blocking: the App's main thread also pumps the window and every terminal. Each synchronous query held
// it for 0.3-1 s on an idle machine (measured 2026-11-06, about 2 s per terminal reopen) and up to its 8 s timeout under load;
// Windows then reports the window as not responding and offers to close it (Application Hang, electron.exe, 2026-11-04).
function queryAsync(script){
 return new Promise((resolve,reject)=>execFile(powershell(),['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,encoding:'utf8',timeout:8000,maxBuffer:1024*1024},(err,out)=>{
  if(err){reject(err);return;}
  try{const value=JSON.parse(String(out).trim()||'[]');resolve(Array.isArray(value)?value:value?[value]:[]);}catch(e){reject(e);}
 }));
}
const identityScript=pid=>`${ownedWindowsScript([process.pid])}\n@($allRows | Where-Object { [int]$_.ProcessId -eq ${pid} -and $ownedIds.Contains([int]$_.ProcessId) } | ForEach-Object { ${rowExpression} }) | ConvertTo-Json -Compress`;
function identityOf(rows,pid){
 const row=rows.find(x=>x.pid===pid);if(!valid(row))return null;
 const ref=Object.freeze({...row,ownerPid:process.pid});issued.add(ref);return ref;
}
function captureIdentity(pid){
 if(process.platform!=='win32'||!Number.isInteger(pid)||pid<=0)return null;
 try{return identityOf(query(identityScript(pid)),pid);}catch{return null;}
}
async function captureIdentityAsync(pid){
 if(process.platform!=='win32'||!Number.isInteger(pid)||pid<=0)return null;
 try{return identityOf(await queryAsync(identityScript(pid)),pid);}catch{return null;}
}
// pinProcess without blocking. A termination requested meanwhile waits for it (terminateOwned follows `pending`).
function pinProcessAsync(child){
 if(!child||typeof child!=='object')return Promise.resolve(null);
 if(registered.has(child))return Promise.resolve(registered.get(child));
 if(pending.has(child))return pending.get(child);
 const capture=async()=>{
  // ConPTY exposes PID 0 until its data pipe is ready: bind the first creation on that event (or give up at exit / 8 s)
  if(child.pid===0&&child._socket?.once)await new Promise(resolve=>{
   let exit=null;const done=()=>{clearTimeout(timer);child._socket.removeListener('ready_datapipe',done);exit?.dispose?.();resolve();};
   const timer=setTimeout(done,8000);timer.unref?.();
   exit=typeof child.onExit==='function'?child.onExit(done):null;child._socket.once('ready_datapipe',done);
  });
  const ref=await captureIdentityAsync(child.pid);
  if(ref&&!registered.has(child))registered.set(child,ref);
  return registered.get(child)||null;
 };
 const ready=capture().catch(()=>null).then(ref=>{pending.delete(child);return ref;});
 pending.set(child,ready);return ready;
}
function pinProcess(child){
 if(!child||typeof child!=='object')return null;
 if(registered.has(child))return registered.get(child);
 if(pending.has(child))return null;
 const ref=captureIdentity(child.pid);if(ref)registered.set(child,ref);
 // ConPTY opens its data pipe asynchronously and exposes PID 0 until ready.
 // Bind the first available creation on that native readiness event, even if
 // shutdown was already requested; never reacquire a registered object's PID.
 if(!ref&&child.pid===0&&child._socket?.once){
  let finish;
  const ready=new Promise(resolve=>{finish=()=>{clearTimeout(timer);child._socket.removeListener('ready_datapipe',onReady);exit?.dispose();pending.delete(child);resolve(registered.get(child)||null);};});
  const onReady=()=>{const born=captureIdentity(child.pid);if(born)registered.set(child,born);finish();};
  const timer=setTimeout(()=>finish(),8000);timer.unref?.();
  const exit=typeof child.onExit==='function'?child.onExit(()=>finish()):null;
  pending.set(child,ready);child._socket.once('ready_datapipe',onReady);
 }
 return ref;
}
const snapshotScript=ref=>`${ownedWindowsScript([ref.pid],{[ref.pid]:ref.createdAt})}\n@($allRows | Where-Object { $ownedIds.Contains([int]$_.ProcessId) -and [int]$_.ProcessId -ne $PID } | ForEach-Object { ${rowExpression} }) | ConvertTo-Json -Compress`;
function ownedSnapshotAsync(ref){
 if(!issued.has(ref)||!valid(ref))return Promise.resolve([]);
 return queryAsync(snapshotScript(ref));
}
// Open and retain OS process handles, check their start time against the same
// CIM creation identity, then terminate via those handles. PID reuse between
// observation and action cannot redirect a handle to a different process.
const killBody=`
$handles=@()
$allCurrent=@(Get-CimInstance Win32_Process)
$currentById=@{};foreach($row in $allCurrent){$currentById[[int]$row.ProcessId]=$row}
foreach($ref in $references){
 $row=$currentById[[int]$ref.pid]
 if($null -eq $row -or [int]$row.ProcessId -eq $PID -or $null -eq $row.CreationDate){continue}
 if($row.Name -ne $ref.name -or $row.CreationDate.ToUniversalTime().ToString('o') -ne $ref.createdAt){continue}
 $ownedProcess=$null
 try{
  $ownedProcess=[System.Diagnostics.Process]::GetProcessById([int]$ref.pid)
  $pinnedHandle=$ownedProcess.SafeHandle
  if($null -eq $pinnedHandle -or $pinnedHandle.IsInvalid -or $pinnedHandle.IsClosed){$ownedProcess.Dispose();continue}
  $difference=[Math]::Abs($ownedProcess.StartTime.ToUniversalTime().Ticks-$row.CreationDate.ToUniversalTime().Ticks)
  if($difference -gt 10000){$ownedProcess.Dispose();continue}
  $handles+=@{process=$ownedProcess;handle=$pinnedHandle}
 }catch{if($null -ne $ownedProcess){$ownedProcess.Dispose()}}
}
$terminated=0
try{foreach($entry in $handles){try{if(-not $entry.process.HasExited){$entry.process.Kill();$terminated++}}catch{}}}
finally{foreach($entry in $handles){$entry.process.Dispose()}}
ConvertTo-Json -Compress -InputObject ([pscustomobject]@{checked=$handles.Count;terminated=$terminated})
`;
function terminationScript(references){
 if(!Array.isArray(references)||references.some(ref=>!valid(ref)))throw Error('invalid process creation references');
 const encoded=Buffer.from(JSON.stringify(references)).toString('base64');
 return `$ErrorActionPreference='Stop'\n$references=ConvertFrom-Json ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))\n${killBody}`;
}
function guardedTerminationScript(ref,seconds=0){
 if(!valid(ref)||!Number.isFinite(seconds)||seconds<0)throw Error('invalid guarded termination');
 return `$ErrorActionPreference='Stop'\nStart-Sleep -Milliseconds ${Math.round(seconds*1000)}\n${ownedWindowsScript([ref.pid],{[ref.pid]:ref.createdAt})}\n`+
  `$references=@($allRows | Where-Object {$ownedIds.Contains([int]$_.ProcessId) -and [int]$_.ProcessId -ne $PID} | ForEach-Object { ${rowExpression} })\n${killBody}`;
}
function runTermination(references){
 if(!references.length)return Promise.resolve({status:'gone-or-reused',checked:0});
 return new Promise(resolve=>{
  const child=spawn(powershell(),['-NoProfile','-NonInteractive','-Command',terminationScript(references)],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output='',diagnostic='';child.stdout.on('data',b=>{output+=b;});child.stderr.on('data',b=>{diagnostic=(diagnostic+b).slice(-16000);});
  child.once('error',()=>resolve({status:'unverified',reason:'identity-bound terminator could not start'}));
  child.once('close',code=>{let counts={};try{counts=JSON.parse(output);}catch{}resolve({status:code===0?'checked':'unverified',exitCode:code,...counts,...(code!==0?{diagnostic}: {})});});
 });
}
function terminateOwned(child,{closeNative}={}){
 if(child&&pending.has(child)){
  const cleanup=pending.get(child).then(()=>terminateOwned(child,{closeNative}));
  child.ownedCleanup=cleanup;return cleanup;
 }
 const ref=child&&registered.get(child);
 if(!ref)return Promise.resolve({status:'refused',reason:'process creation identity was not registered'});
 // (the snapshot is taken without blocking the main thread; whoever awaits ownedCleanup waits for all of it)
 const cleanup=(async()=>{
  let references;try{references=await ownedSnapshotAsync(ref);}catch{return {status:'unverified',reason:'owned process identities could not be verified'};}
  // The registered root has ended on its own (the snapshot now runs off the main thread, a moment later than before): nothing is
  // terminated, but the App's own native handle is still closed. Left open, a PTY's pipes kept the App process alive (measured
  // 2026-11-06: terminal-manager tests never exited; 2 sockets and a server still open). Closing our handle reaches no other process.
  if(!references.length){if(closeNative){try{closeNative();}catch{}}return {status:'gone-or-reused',checked:0};}
  // Children are handled before the root. A PTY's native handle is closed only
  // after the registered root has just passed the creation identity check.
  references.sort((a,b)=>(a.pid===ref.pid)-(b.pid===ref.pid));
  if(closeNative){try{closeNative();}catch{}}
  return runTermination(references);
 })();
 child.ownedCleanup=cleanup;return cleanup;
}
// The descendants of a registered terminal that were started at or after `bornAfter` (ms since the epoch), never the terminal's
// own process or its console host. Used when the App interrupts an agy turn: Esc stops the model, not the commands it moved to the
// background (measured, agy 1.5.2: a 120 s command kept running after Esc, and agy would wake the model again when it ended).
// Processes that existed before the turn (an MCP server, for example) are left alone. Same identity checks as terminateOwned.
const isoMs=s=>{const m=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?Z$/.exec(String(s));return m?Date.parse(`${m[1]}.${(m[2]||'0').padEnd(3,'0').slice(0,3)}Z`):NaN;};
function terminateTurnChildren(child,{bornAfter}={}){
 const ref=child&&registered.get(child);
 if(!ref)return Promise.resolve({status:'refused',reason:'process creation identity was not registered'});
 if(!Number.isFinite(bornAfter))return Promise.resolve({status:'refused',reason:'no turn start given'});
 return (async()=>{
  let references;try{references=await ownedSnapshotAsync(ref);}catch{return {status:'unverified',reason:'owned process identities could not be verified'};}
  references=references.filter(r=>r.pid!==ref.pid&&!/^(?:conhost|OpenConsole)\.exe$/i.test(r.name)&&isoMs(r.createdAt)>=bornAfter-1000);
  return runTermination(references);
 })();
}
module.exports={pinProcess,pinProcessAsync,captureIdentity,captureIdentityAsync,terminateOwned,terminateTurnChildren,guardedTerminationScript,terminationScript,powershell};
