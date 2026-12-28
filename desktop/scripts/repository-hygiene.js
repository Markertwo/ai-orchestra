'use strict';
// Inspect the Git index plus working sizes. Historical exemptions are exact
// immutable blobs, never a general exception for a folder or file extension.
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const MAX_TRACKED_BYTES=500000;
const baselineFile=path.join(__dirname,'repository-hygiene-baseline.json');
function inspectRepository(repository,{baseline=JSON.parse(fs.readFileSync(baselineFile,'utf8')).files}={}){
 const root=fs.realpathSync.native(repository);
 if(!fs.existsSync(path.join(root,'.git')))throw Error('hygiene requires its own Git repository');
 const options={cwd:root,windowsHide:true,encoding:'utf8',maxBuffer:32*1024*1024};
 const records=execFileSync('git',['ls-files','--stage','-z'],options).split('\0').filter(Boolean).map(line=>{
  const m=/^(\d+) ([a-f0-9]{40,64}) ([0-3])\t([\s\S]+)$/.exec(line);if(!m)throw Error('invalid Git index row');
  return{mode:m[1],oid:m[2],stage:Number(m[3]),path:m[4]};
 });
 const ids=[...new Set(records.map(x=>x.oid))];
 const sizes=new Map();
 if(ids.length){
  const output=execFileSync('git',['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],{...options,input:ids.join('\n')+'\n'});
  for(const line of output.trim().split('\n')){const m=/^([a-f0-9]{40,64}) (\w+) (\d+)$/.exec(line.trim());if(!m)throw Error('Git object size is unavailable');sizes.set(m[1],{type:m[2],bytes:Number(m[3])});}
 }
 const grandfather=new Map(baseline.map(x=>[x.path,x])),errors=[],grandfathered=[];
 for(const row of records){
  if(row.stage!==0){errors.push({path:row.path,reason:'unmerged index entry'});continue;}
  if(row.path.split('/').some(x=>x.toLowerCase()==='.tmp')||/\.tmp$/i.test(row.path))errors.push({path:row.path,reason:'tracked temporary path'});
  const object=sizes.get(row.oid);if(object.type!=='blob')continue;
  let workingBytes=null;try{const st=fs.lstatSync(path.join(root,row.path));if(st.isFile())workingBytes=st.size;}catch(error){if(error.code!=='ENOENT')throw error;}
  if(Math.max(object.bytes,workingBytes||0)<=MAX_TRACKED_BYTES)continue;
  const old=grandfather.get(row.path);
  if(old&&old.oid===row.oid&&old.bytes===object.bytes&&(workingBytes===null||workingBytes===old.bytes))grandfathered.push({path:row.path,oid:row.oid,bytes:object.bytes});
  else errors.push({path:row.path,reason:'new tracked file exceeds 500 KB',blobBytes:object.bytes,workingBytes,oid:row.oid});
 }
 return{ok:errors.length===0,thresholdBytes:MAX_TRACKED_BYTES,trackedFiles:records.length,grandfathered,errors};
}
module.exports={inspectRepository,MAX_TRACKED_BYTES};
if(require.main===module){const r=inspectRepository(process.argv[2]||path.resolve(__dirname,'../..'));console.log(JSON.stringify({repositoryHygiene:r.ok?'PASS':'FAIL',...r}));process.exitCode=r.ok?0:1;}
