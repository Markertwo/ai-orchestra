'use strict';
require('../scripts/test-sandbox').root();
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const library=path.resolve(__dirname,'../scripts/repository-hygiene.js');
function api(){assert.ok(fs.existsSync(library),'repository hygiene gate must exist');return require(library);}
function fixture(){const root=fs.mkdtempSync(path.join(require('../scripts/test-sandbox').fixturePath('fixtures'),'hygiene-'));cp.execFileSync('git',['init','-b','main'],{cwd:root,windowsHide:true,stdio:'ignore'});return root;}
function stage(root,name,content){const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,content);cp.execFileSync('git',['add','-f','--',name],{cwd:root,windowsHide:true});return cp.execFileSync('git',['rev-parse',':'+name],{cwd:root,encoding:'utf8',windowsHide:true}).trim();}
test('M-L3-01 tracked file boundary is exactly 500000 bytes, including working bytes behind a small staged pointer',()=>{
 const {inspectRepository}=api(),root=fixture();stage(root,'allowed.txt',Buffer.alloc(500000,65));
 assert.equal(inspectRepository(root,{baseline:[]}).ok,true);
 stage(root,'large.txt',Buffer.alloc(500001,65));assert.equal(inspectRepository(root,{baseline:[]}).ok,false);
 stage(root,'large.txt','small pointer');fs.writeFileSync(path.join(root,'large.txt'),Buffer.alloc(500001,65));
 assert.ok(inspectRepository(root,{baseline:[]}).errors.some(e=>e.path==='large.txt'),'a small Git pointer cannot conceal a newly tracked large working file');
});
test('M-L3-01 tracked temporary directories and temporary files are rejected',()=>{
 const {inspectRepository}=api(),root=fixture();
 for(const name of ['.tmp/x.txt','nested/.TMP/x.txt','scratch.tmp'])stage(root,name,'x');
 const result=inspectRepository(root,{baseline:[]});assert.equal(result.ok,false);
 for(const name of ['.tmp/x.txt','nested/.TMP/x.txt','scratch.tmp'])assert.ok(result.errors.some(e=>e.path===name));
});
test('M-L3-01 historical large evidence is allowed only at the exact original blob and size',()=>{
 const {inspectRepository}=api(),root=fixture(),bytes=Buffer.alloc(500001,65),oid=stage(root,'historical.json',bytes);
 const baseline=[{path:'historical.json',oid,bytes:bytes.length}];assert.equal(inspectRepository(root,{baseline}).ok,true);
 bytes[0]=66;stage(root,'historical.json',bytes);assert.equal(inspectRepository(root,{baseline}).ok,false,'new content cannot acquire historical exemption');
});
test('M-L3-01 hygiene never discovers a parent Git repository for an ordinary subfolder',()=>{
 const {inspectRepository}=api(),root=fixture(),child=path.join(root,'ordinary');fs.mkdirSync(child);
 assert.throws(()=>inspectRepository(child,{baseline:[]}),/own Git repository/);
});
test('M-L3-01 npm check actually rejects a new oversized tracked file outside desktop',()=>{
 const root=fixture(),desktop=path.join(root,'desktop'),scripts=path.join(desktop,'scripts');
 for(const name of ['src','scripts','test'])fs.mkdirSync(path.join(desktop,name),{recursive:true});
 const pkg={name:'check-fixture',version:'0.0.0',dependencies:{},devDependencies:{},engines:{node:'>=22'}};
 fs.writeFileSync(path.join(desktop,'package.json'),JSON.stringify(pkg));fs.writeFileSync(path.join(desktop,'package-lock.json'),JSON.stringify({packages:{'':pkg}}));
 fs.copyFileSync(path.resolve(__dirname,'../scripts/check.js'),path.join(scripts,'check.js'));
 if(fs.existsSync(library)){fs.copyFileSync(library,path.join(scripts,'repository-hygiene.js'));fs.writeFileSync(path.join(scripts,'repository-hygiene-baseline.json'),JSON.stringify({files:[]}));}
 stage(root,'new-evidence.json',Buffer.alloc(500001,65));
 const result=cp.spawnSync(process.execPath,[path.join(scripts,'check.js')],{cwd:desktop,windowsHide:true,encoding:'utf8'});
 assert.equal(result.status,1,'npm check must enforce repository hygiene, including evidence outside desktop: '+result.stdout+result.stderr);
});
