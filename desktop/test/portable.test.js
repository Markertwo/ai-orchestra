'use strict';
require('../scripts/test-sandbox').root();
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const library=path.resolve(__dirname,'../scripts/portable.js');
function api(){assert.ok(fs.existsSync(library),'portable directory builder must exist');return require(library);}
function fixture(){
 const root=fs.mkdtempSync(path.join(require('../scripts/test-sandbox').fixturePath('fixtures'),'portable-')),repo=path.join(root,'source'),desktop=path.join(repo,'desktop'),electron=path.join(root,'electron'),out=path.join(root,'distribution');
 const put=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);};
 const pkg={name:'ai-orchestra-desktop',version:'0.2.0',main:'src/main.js',dependencies:{'@fixture/main':'1.0.0'},devDependencies:{electron:'44.8.0'}};
 put('source/desktop/package.json',JSON.stringify(pkg));
 const modules={
  '@fixture/main':{name:'@fixture/main',version:'1.0.0',dependencies:{'@fixture/child':'1.0.0'},optionalDependencies:{'@fixture/native':'1.0.0','@fixture/absent':'1.0.0'}},
  '@fixture/child':{name:'@fixture/child',version:'1.0.0'},'@fixture/native':{name:'@fixture/native',version:'1.0.0'}
 };
 const packages={'':pkg,'node_modules/electron':{version:'44.8.0',dev:true}};for(const [name,value]of Object.entries(modules)){put('source/desktop/node_modules/'+name+'/package.json',JSON.stringify(value));put('source/desktop/node_modules/'+name+'/index.js','module.exports=1;');packages['node_modules/'+name]={version:'1.0.0'};}
 put('source/desktop/node_modules/electron/package.json',JSON.stringify({name:'electron',version:'44.8.0'}));
 put('package.json',JSON.stringify({name:'electron',version:'44.8.0'}));
 put('source/desktop/package-lock.json',JSON.stringify({lockfileVersion:3,packages}));
 put('source/desktop/src/main.js',"require('@fixture/main');");put('source/desktop/src/renderer/index.html','<main>AI Orchestra</main>');
 for(const location of ['skills','.claude/skills','.agents/skills'])put('source/'+location+'/orchestra-iterate/SKILL.md','authorized physical skill copy');
 put('source/desktop/assets/icon.png','synthetic icon');put('source/desktop/assets/icon.ico','synthetic icon');put('source/LICENSE','synthetic project license');
 put('source/.claude/auth.json','SYNTHETIC TEST SENTINEL ONLY');put('source/desktop/test/fake-agent.js','must not ship');
 put('electron/electron.exe','synthetic electron binary');put('electron/electron_wer.dll','synthetic crash helper');put('electron/LICENSE','synthetic license');put('electron/resources/default_app.asar','must not ship');
 return{root,repo,desktop,electron,out,put};
}
test('M-L3-01 portable builder preserves resources/app/desktop layout and locked production/optional closure only',()=>{
 const {buildPortable,verifyPortable}=api(),f=fixture(),result=buildPortable({desktopRoot:f.desktop,electronDirectory:f.electron,destination:f.out});
 const app=path.join(f.out,'resources/app'),pkg=JSON.parse(fs.readFileSync(path.join(app,'package.json'),'utf8'));
 assert.equal(pkg.main,'desktop/src/main.js');assert.ok(fs.existsSync(path.join(f.out,'AIOrchestra.exe')));assert.ok(fs.existsSync(path.join(f.out,'AIOrchestra_wer.dll')));
 for(const name of ['@fixture/main','@fixture/child','@fixture/native'])assert.ok(fs.existsSync(path.join(app,'desktop/node_modules',name,'package.json')),name);
 assert.equal(fs.existsSync(path.join(app,'desktop/node_modules/electron')),false,'development Electron package is not a runtime dependency');
 assert.equal(fs.existsSync(path.join(f.out,'resources/default_app.asar')),false);
 assert.equal(fs.existsSync(path.join(app,'desktop/test')),false);assert.equal(fs.existsSync(path.join(app,'.claude/auth.json')),false);
 for(const location of ['skills','.claude/skills','.agents/skills'])assert.ok(fs.existsSync(path.join(app,location,'orchestra-iterate/SKILL.md')));
 assert.ok(result.dependencies.some(x=>x.name==='@fixture/native'));assert.equal(verifyPortable(f.out).status,'PASS');
});
test('packaged app carries its icons and license, and its manifest names no path of the build machine',()=>{
 const {buildPortable,verifyPortable}=api(),f=fixture();let stamped=null;
 buildPortable({desktopRoot:f.desktop,electronDirectory:f.electron,destination:f.out,stamp:(file,info)=>{stamped=info;fs.appendFileSync(file,' stamped');}});
 for(const name of ['icon.png','icon.ico'])assert.ok(fs.existsSync(path.join(f.out,'resources/app/desktop/assets',name)),name);
 assert.equal(fs.readFileSync(path.join(f.out,'LICENSE.AIOrchestra.txt'),'utf8'),'synthetic project license');
 assert.equal(fs.readFileSync(path.join(f.out,'LICENSE'),'utf8'),'synthetic license','Electron keeps its own license');
 const text=fs.readFileSync(path.join(f.out,'package-manifest.json'),'utf8'),manifest=JSON.parse(text);
 assert.equal('root' in manifest,false);assert.equal('sourceRoot' in manifest,false);
 assert.equal(text.includes(JSON.stringify(f.root).slice(1,-1)),false,'no absolute build path is published');
 assert.equal(stamped.version,'0.2.0');assert.equal(verifyPortable(f.out).status,'PASS','the inventory hashes the stamped executable');
});
test('M-L3-01 portable payload verification detects changed and additional bytes',()=>{
 const {buildPortable,verifyPortable}=api(),f=fixture();buildPortable({desktopRoot:f.desktop,electronDirectory:f.electron,destination:f.out});
 const file=path.join(f.out,'resources/app/desktop/src/main.js');fs.writeFileSync(file,'changed');
 assert.throws(()=>verifyPortable(f.out),/mismatch/);
 fs.writeFileSync(file,"require('@fixture/main');");fs.writeFileSync(path.join(f.out,'extra.txt'),'unexpected');assert.throws(()=>verifyPortable(f.out),/unexpected/);
});
test('M-L3-01 missing or unlocked runtime dependencies refuse packaging and preserve existing destinations',()=>{
 const {buildPortable}=api(),f=fixture();
 const file=path.join(f.desktop,'node_modules/@fixture/main/package.json'),pkg=JSON.parse(fs.readFileSync(file,'utf8'));pkg.dependencies.missing='1.0.0';fs.writeFileSync(file,JSON.stringify(pkg));
 assert.throws(()=>buildPortable({desktopRoot:f.desktop,electronDirectory:f.electron,destination:f.out}),/missing.*dependency|dependency.*missing/i);
 assert.equal(fs.existsSync(f.out),false,'admission fails before making a partial distribution');
 const g=fixture();fs.mkdirSync(g.out);fs.writeFileSync(path.join(g.out,'prior-failure.txt'),'preserve');
 assert.throws(()=>buildPortable({desktopRoot:g.desktop,electronDirectory:g.electron,destination:g.out}),/already exists/);
 assert.equal(fs.readFileSync(path.join(g.out,'prior-failure.txt'),'utf8'),'preserve');
});
test('M-L3-01 portable destination cannot write into its source repository',()=>{
 const {buildPortable}=api(),f=fixture();assert.throws(()=>buildPortable({desktopRoot:f.desktop,electronDirectory:f.electron,destination:path.join(f.repo,'package')}),/outside.*source|source.*outside/i);
});
test('M-L3-01 portable admission refuses an Electron runtime different from the dependency lock',()=>{
 const {buildPortable}=api(),f=fixture();f.put('package.json',JSON.stringify({name:'electron',version:'44.7.0'}));
 assert.throws(()=>buildPortable({desktopRoot:f.desktop,electronDirectory:f.electron,destination:f.out}),/Electron.*lock|lock.*Electron/i);
 assert.equal(fs.existsSync(f.out),false,'wrong native runtime is rejected before output exists');
});
test('M-L3-01 portable provenance distinguishes committed source from an uncommitted working tree',()=>{
 const {buildPortable}=api(),f=fixture(),cp=require('node:child_process');
 const run=args=>cp.execFileSync('git',args,{cwd:f.repo,windowsHide:true,encoding:'utf8'});
 run(['init','-b','main']);fs.writeFileSync(path.join(f.repo,'README.md'),'baseline');run(['add','README.md']);
 run(['-c','user.name=Orchestra Fixture','-c','user.email=fixture@localhost','-c','commit.gpgsign=false','-c','core.hooksPath='+path.join(f.root,'empty-hooks'),'commit','-m','fixture baseline']);
 const result=buildPortable({desktopRoot:f.desktop,electronDirectory:f.electron,destination:f.out});
 assert.equal(result.sourceCommit,run(['rev-parse','HEAD']).trim());assert.equal(result.workingTreeDirty,true,'HEAD alone must not label uncommitted build inputs as a committed candidate');
});
