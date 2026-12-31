'use strict';
// Windows unpacked distribution using the already locked Electron runtime.
// Source stays in resources/app/desktop so main, hooks and renderer use their
// original relative paths. No installer or additional build dependency.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{execFileSync}=require('node:child_process');
const MANIFEST='package-manifest.json';
const within=(base,file)=>{const rel=path.relative(base,file);return rel===''||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));};
const future=file=>fs.existsSync(file)?fs.realpathSync.native(file):path.join(future(path.dirname(file)),path.basename(file));
const forbidden=name=>['.git','.tmp','auth.json','.credentials.json','credentials.json','.npmrc','.env'].includes(name.toLowerCase())||name.toLowerCase().startsWith('.env.');
function hashFile(file){const fd=fs.openSync(file,'r'),hash=crypto.createHash('sha256'),buffer=Buffer.allocUnsafe(65536);try{for(;;){const n=fs.readSync(fd,buffer,0,buffer.length,null);if(!n)break;hash.update(buffer.subarray(0,n));}}finally{fs.closeSync(fd);}return hash.digest('hex');}
function copyTree(source,destination,{exclude=()=>false}={}){
 const stat=fs.lstatSync(source);if(stat.isSymbolicLink())throw Error('package input must be a physical file: '+source);
 if(exclude(source)||forbidden(path.basename(source)))return;
 if(stat.isDirectory()){fs.mkdirSync(destination,{recursive:true});for(const name of fs.readdirSync(source))copyTree(path.join(source,name),path.join(destination,name),{exclude});}
 else if(stat.isFile()){fs.mkdirSync(path.dirname(destination),{recursive:true});fs.copyFileSync(source,destination,fs.constants.COPYFILE_EXCL);}
}
function inventory(directory){const files=[];function visit(current){for(const e of fs.readdirSync(current,{withFileTypes:true})){const file=path.join(current,e.name),relative=path.relative(directory,file).replaceAll(path.sep,'/');if(relative===MANIFEST)continue;if(e.isSymbolicLink())throw Error('package alias is forbidden: '+relative);if(e.isDirectory())visit(file);else if(e.isFile())files.push({path:relative,bytes:fs.statSync(file).size,sha256:hashFile(file)});}}visit(directory);return files.sort((a,b)=>a.path.localeCompare(b.path));}
function productionClosure(desktop,manifest,lock){
 const modules=path.join(desktop,'node_modules'),selected=new Map(),optionalMissing=[];
 function locate(name,parent){
  for(let current=parent;within(desktop,current);current=path.dirname(current)){
   const file=path.join(current,'node_modules',name,'package.json');if(fs.existsSync(file))return path.dirname(file);if(current===desktop)break;
  }
  return null;
 }
 function add(name,parent,optional=false){
  if(!/^(@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name))throw Error('invalid dependency name');
  const directory=locate(name,parent);
  if(!directory){if(optional){optionalMissing.push(name);return;}throw Error('missing runtime dependency: '+name);}
  const resolved=fs.realpathSync.native(directory);if(!within(modules,resolved))throw Error('runtime dependency is outside local node_modules');
  if(selected.has(directory))return;
  const pkg=JSON.parse(fs.readFileSync(path.join(directory,'package.json'),'utf8')),relative=path.relative(desktop,directory).replaceAll(path.sep,'/');
  if(!lock.packages?.[relative]||lock.packages[relative].version!==pkg.version)throw Error('unlocked runtime dependency: '+name);
  const entry={name,version:pkg.version,directory,relative};selected.set(directory,entry);
  for(const child of Object.keys(pkg.dependencies||{}))add(child,directory);
  for(const child of Object.keys(pkg.optionalDependencies||{}))add(child,directory,true);
 }
 for(const name of Object.keys(manifest.dependencies||{}))add(name,desktop);
 for(const name of Object.keys(manifest.optionalDependencies||{}))add(name,desktop,true);
 return{dependencies:[...selected.values()],optionalMissing:[...new Set(optionalMissing)].sort()};
}
// Gives the renamed Electron program this app's own icon and file properties. resedit comes with electron-builder.
function stampExecutable(file,{version,icon,copyright}){
 const {NtExecutable,NtExecutableResource,Data,Resource}=require(require.resolve('resedit',{paths:[path.dirname(require.resolve('app-builder-lib/package.json'))]}));
 const program=NtExecutable.from(fs.readFileSync(file)),resources=NtExecutableResource.from(program),images=Data.IconFile.from(fs.readFileSync(icon)).icons.map(x=>x.data);
 const groups=Resource.IconGroupEntry.fromEntries(resources.entries),info=Resource.VersionInfo.fromEntries(resources.entries)[0];
 if(!groups.length||!info)throw Error('Electron executable has no icon or version resource to replace');
 for(const group of groups)Resource.IconGroupEntry.replaceIconsForResource(resources.entries,group.id,group.lang,images);
 const [major,minor,patch]=version.split(/[.-]/).map(Number);
 for(const language of info.getAllLanguagesForStringValues()){
  info.setFileVersion(major,minor,patch,0,language.lang);info.setProductVersion(major,minor,patch,0,language.lang);
  info.setStringValues(language,{ProductName:'AI Orchestra',FileDescription:'AI Orchestra',CompanyName:'Markertwo',LegalCopyright:copyright,InternalName:'AIOrchestra',OriginalFilename:'AIOrchestra.exe',FileVersion:version,ProductVersion:version});
 }
 info.outputToResourceEntries(resources.entries);resources.outputResource(program);fs.writeFileSync(file,Buffer.from(program.generate()));
}
function buildPortable({stamp=null,desktopRoot=path.resolve(__dirname,'..'),electronDirectory,destination=process.env.ORCH_PACKAGE_OUTPUT||path.join(os.tmpdir(),'ai-orchestra-portable-'+Date.now())}={}){
 const desktop=fs.realpathSync.native(desktopRoot),repository=path.dirname(desktop),out=future(path.resolve(destination));
 if(within(repository,out))throw Error('package destination must be outside the source repository');
 if(fs.existsSync(out))throw Error('package destination already exists; preserve it and choose a new path');
 const manifest=JSON.parse(fs.readFileSync(path.join(desktop,'package.json'),'utf8')),lock=JSON.parse(fs.readFileSync(path.join(desktop,'package-lock.json'),'utf8'));
 for(const key of ['name','version','dependencies','devDependencies','engines'])if(JSON.stringify(manifest[key])!==JSON.stringify(lock.packages?.['']?.[key]))throw Error('package lock root mismatch: '+key);
 const closure=productionClosure(desktop,manifest,lock),electron=fs.realpathSync.native(electronDirectory||path.dirname(require('electron')));
 if(!fs.existsSync(path.join(electron,'electron.exe')))throw Error('Windows Electron runtime is missing');
 const runtimePackage=JSON.parse(fs.readFileSync(path.join(electron,'../package.json'),'utf8')),lockedElectronVersion=lock.packages?.['node_modules/electron']?.version;
 if(runtimePackage.name!=='electron'||!lockedElectronVersion||runtimePackage.version!==lockedElectronVersion)throw Error('Electron runtime differs from dependency lock');
 for(const location of ['skills','.claude/skills','.agents/skills'])if(!fs.existsSync(path.join(repository,location,'orchestra-iterate/SKILL.md')))throw Error('physical shared Skill copy is missing: '+location);
 const license=path.join(repository,'LICENSE');
 for(const file of [license,path.join(desktop,'assets/icon.png'),path.join(desktop,'assets/icon.ico')])if(!fs.existsSync(file))throw Error('package input is missing: '+path.relative(repository,file));
 // All dependency and source admission happens before a new output is created.
 copyTree(electron,out,{exclude:file=>path.relative(electron,file).replaceAll(path.sep,'/')==='resources/default_app.asar'});
 fs.renameSync(path.join(out,'electron.exe'),path.join(out,'AIOrchestra.exe'));
 if(fs.existsSync(path.join(out,'electron_wer.dll')))fs.renameSync(path.join(out,'electron_wer.dll'),path.join(out,'AIOrchestra_wer.dll'));
 const app=path.join(out,'resources/app');fs.mkdirSync(app,{recursive:true});
 fs.writeFileSync(path.join(app,'package.json'),JSON.stringify({name:manifest.name,productName:'AI Orchestra',version:manifest.version,main:'desktop/src/main.js'},null,2)+'\n',{flag:'wx'});
 for(const name of ['package.json','package-lock.json'])copyTree(path.join(desktop,name),path.join(app,'desktop',name));
 copyTree(path.join(desktop,'src'),path.join(app,'desktop/src'));
 for(const name of ['icon.png','icon.ico'])copyTree(path.join(desktop,'assets',name),path.join(app,'desktop/assets',name)); // window and tray icon
 copyTree(license,path.join(out,'LICENSE.AIOrchestra.txt')); // LICENSE itself is Electron's
 if(stamp)stamp(path.join(out,'AIOrchestra.exe'),{version:manifest.version,icon:path.join(desktop,'assets/icon.ico'),copyright:(/^Copyright.*$/m.exec(fs.readFileSync(license,'utf8'))||[''])[0].trim()});
 for(const location of ['skills','.claude/skills','.agents/skills'])copyTree(path.join(repository,location,'orchestra-iterate'),path.join(app,location,'orchestra-iterate'));
 for(const dependency of closure.dependencies)copyTree(dependency.directory,path.join(app,'desktop',dependency.relative),{exclude:file=>path.basename(file)==='node_modules'});
 let sourceCommit=null,workingTreeDirty=null;if(fs.existsSync(path.join(repository,'.git'))){const options={cwd:repository,encoding:'utf8',windowsHide:true};sourceCommit=execFileSync('git',['rev-parse','HEAD'],options).trim();workingTreeDirty=execFileSync('git',['status','--porcelain','-z'],options).length>0;}
 const result={format:'ai-orchestra-portable-v1',createdAtUtc:new Date().toISOString(),sourceCommit,workingTreeDirty,platform:'win32',architecture:process.arch,electronVersion:lockedElectronVersion,
  executable:'AIOrchestra.exe',main:'resources/app/desktop/src/main.js',
  dependencies:closure.dependencies.map(({directory,...x})=>x),optionalMissing:closure.optionalMissing,files:inventory(out)};
 fs.writeFileSync(path.join(out,MANIFEST),JSON.stringify(result,null,2)+'\n',{flag:'wx'});
 // Published with the app: the manifest itself never names a folder of the build machine.
 verifyPortable(out);return{...result,root:out};
}
function verifyPortable(directory){
 const root=fs.realpathSync.native(directory),file=path.join(root,MANIFEST),manifest=JSON.parse(fs.readFileSync(file,'utf8'));
 if(manifest.format!=='ai-orchestra-portable-v1'||!Array.isArray(manifest.files))throw Error('invalid portable package manifest');
 const actual=inventory(root),expected=new Map(manifest.files.map(x=>[x.path,x]));
 if(expected.size!==manifest.files.length)throw Error('duplicate portable inventory entry');
 for(const entry of actual){const old=expected.get(entry.path);if(!old)throw Error('unexpected portable package file: '+entry.path);if(old.sha256!==entry.sha256||old.bytes!==entry.bytes)throw Error('portable package mismatch: '+entry.path);expected.delete(entry.path);}
 if(expected.size)throw Error('portable package file missing: '+[...expected.keys()][0]);
 return{status:'PASS',directory:root,files:actual.length,manifestSha256:hashFile(file),sourceCommit:manifest.sourceCommit};
}
module.exports={buildPortable,stampExecutable,verifyPortable,hashFile};
if(require.main===module){try{const args=process.argv.slice(2);if(args.length&&!(args.length===2&&args[0]==='--out'))throw Error('usage: node scripts/portable.js [--out external-directory]');const result=buildPortable({stamp:stampExecutable,...(args.length?{destination:args[1]}:{})});console.log(JSON.stringify({status:'PASS',directory:result.root,executable:path.join(result.root,result.executable),sourceCommit:result.sourceCommit,workingTreeDirty:result.workingTreeDirty,dependencies:result.dependencies,verification:verifyPortable(result.root)}));}catch(error){console.error(error.stack||error);process.exitCode=1;}}
