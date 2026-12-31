'use strict';
// Builds the Windows installer and the zip from the verified portable directory. Results go to desktop/dist (git-ignored).
// Nothing is signed, uploaded or published here. `--zip` builds the zip only: making the installer runs a freshly built,
// unsigned helper program, which Windows Smart App Control blocks (spawn UNKNOWN) where it is on.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{execFileSync}=require('node:child_process');
const {buildPortable,stampExecutable,hashFile}=require('./portable');
function buildInstaller({zipOnly=false}={}){
 const desktop=path.resolve(__dirname,'..'),{version}=require('../package.json'),dist=path.join(desktop,'dist');
 const names=[...(zipOnly?[]:[`AI-Orchestra-Setup-${version}-x64.exe`]),`AI-Orchestra-${version}-win-x64.zip`],sums=path.join(dist,'SHA256SUMS.txt');
 for(const file of [...names.map(x=>path.join(dist,x)),sums])if(fs.existsSync(file))throw Error('release file already exists; move it away first: '+file);
 const staging=fs.mkdtempSync(path.join(os.tmpdir(),'ai-orchestra-release-')),built=path.join(staging,'out');
 try{
  const portable=buildPortable({destination:path.join(staging,'AI Orchestra'),stamp:stampExecutable});
  // Without a certificate the files stay unsigned; auto-discovery is off so the result never depends on the machine.
  execFileSync(process.execPath,[require.resolve('electron-builder/cli.js'),'--win',...(zipOnly?['zip']:[]),'--x64','--prepackaged',portable.root,'--config','electron-builder.json','--config.directories.output='+built,'--publish','never'],
   {cwd:desktop,stdio:'inherit',windowsHide:true,env:{...process.env,CSC_IDENTITY_AUTO_DISCOVERY:'false'}});
  // Only a complete build reaches dist: a failed one must not leave a half-made installer behind.
  fs.mkdirSync(dist,{recursive:true});for(const name of names)fs.copyFileSync(path.join(built,name),path.join(dist,name),fs.constants.COPYFILE_EXCL);
  const files=names.map(name=>({name,bytes:fs.statSync(path.join(dist,name)).size,sha256:hashFile(path.join(dist,name))}));
  fs.writeFileSync(sums,files.map(x=>`${x.sha256}  ${x.name}\n`).join(''),{flag:'wx'});
  return{status:'PASS',directory:dist,sourceCommit:portable.sourceCommit,workingTreeDirty:portable.workingTreeDirty,files};
 }finally{fs.rmSync(staging,{recursive:true,force:true});}
}
module.exports={buildInstaller};
if(require.main===module){try{const args=process.argv.slice(2);if(args.length&&!(args.length===1&&args[0]==='--zip'))throw Error('usage: node scripts/installer.js [--zip]');console.log(JSON.stringify(buildInstaller({zipOnly:args[0]==='--zip'}),null,2));}catch(error){console.error(error.stack||error);process.exitCode=1;}}
