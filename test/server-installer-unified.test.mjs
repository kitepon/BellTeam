import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, readdir, stat, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const exec = promisify(execFile), repo = fileURLToPath(new URL('../', import.meta.url))
const currentImage='sha256:'+'a'.repeat(64),oldImage='sha256:'+'b'.repeat(64),cid='c'.repeat(64)
const fakeDocker=String.raw`#!/usr/bin/env node
import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';
const a=process.argv.slice(2), e=process.env, root=e.TEST_ROOT,repo=e.TEST_REPO;
fs.appendFileSync(root+'/calls',JSON.stringify({args:a,compose:e.COMPOSE_FILE??null,project:e.COMPOSE_PROJECT_NAME??null,image:e.BELLTEAM_SERVER_IMAGE??null})+'\n');
const load=n=>JSON.parse(fs.readFileSync(root+'/'+n,'utf8'));
const state=()=>fs.existsSync(root+'/runtime.json')?load('runtime.json'):null;
const emit=v=>console.log(typeof v==='string'?v:JSON.stringify(v));
const select=()=>{
 const i=a.indexOf('-f'),file=i>=0?a[i+1]:e.COMPOSE_FILE;
 if(file==='-')return JSON.parse(fs.readFileSync(0));
 if(file?.endsWith('previous-compose.yaml'))return load('old.json');
 if(file&&fs.existsSync(file)&&file.endsWith('.json'))return JSON.parse(fs.readFileSync(file));
 return load('normal.json');
};
if(a[0]==='version')emit(e.TEST_ENGINE_API??'1.45');
else if(a[0]==='image'&&a[1]==='inspect'){
 if(e.TEST_INSPECT_FAIL)process.exit(57);
 const image=a.at(-1);let resolved=image.startsWith('sha256:')?image:'sha256:'+'a'.repeat(64);
 if(e.TEST_TAG_MOVES&&image==='fixture:new'){
  if(fs.existsSync(root+'/tag-resolved'))resolved='sha256:'+'e'.repeat(64);
  fs.writeFileSync(root+'/tag-resolved','');
 }
 emit(a.includes('--format')?resolved:[{Id:image}]);
}else if(a[0]==='container'&&a[1]==='inspect'){
 const s=state();if(!s)process.exit(1);
 if(!a.includes('--format'))emit([s]);else{
  const f=a[a.indexOf('--format')+1];
  if(f==='{{.Image}}')emit(s.Image);
  else if(f==='{{.Config.Image}}')emit(s.Config.Image);
  else if(f==='{{.State.Running}} {{.State.Restarting}}')emit(s.State.Running+' '+s.State.Restarting);
  else if(f.startsWith('{{index .Config.Labels'))emit(s.Config.Labels[f.match(/"([^"]+)"/)[1]]??'<no value>');
  else if(f.includes('range .Mounts')){const p=s.Mounts.find(v=>v.Destination==='/app/src/distribution-profile.mjs');emit(p?p.Type+' '+p.RW:'');}
  else process.exit(97);
 }
}else if(a[0]==='exec'&&a.at(-1)==='/app/src/distribution-profile.mjs'){
 process.stdout.write(fs.readFileSync(state().Mounts.find(v=>v.Destination===a.at(-1)).Source));
}else if(a[0]==='exec'&&a.at(-1)==='/app/scripts/body-quiesce-helper.mjs'){
 const request=fs.readFileSync(0,'utf8');fs.writeFileSync(root+'/quiesce-request.json',request);
 if(e.TEST_QUIESCE_FAIL)process.exit(75);
 emit({requestId:JSON.parse(request).requestId,result:e.TEST_QUIESCE_RESULT??'unsupported'});
}else if(a[0]==='stop'){
 if(e.TEST_STOP_FAIL)process.exit(59);
 const s=state();s.State.Running=!!e.TEST_STILL_RUNNING;s.State.Restarting=!!e.TEST_STILL_RESTARTING;fs.writeFileSync(root+'/runtime.json',JSON.stringify(s));emit(s.Id);
}else if(a[0]==='update')emit(a.at(-1));
else if(a[0]==='rm'){if(a.at(-1)!=='9'.repeat(64))fs.rmSync(root+'/runtime.json',{force:true});emit(a.at(-1));}
else if(a[0]==='ps'){
 const service=a.find(v=>v.startsWith('label=com.docker.compose.service='))?.split('=').at(-1);
 if(service==='state-maintenance'){if(e.TEST_LEFTOVER_MAINTENANCE)emit('9'.repeat(64));}
 else if(service==='module-installer'){}
 else if(state())emit(state().Id);if(e.TEST_OTHER_VOLUME_USER&&a.includes('--filter'))emit('f'.repeat(64));}
else if(a[0]==='inspect'){
 const s=state();emit({id:s.Id,running:s.State.Running,restarting:false,restartPolicy:'unless-stopped',mounts:[]});
}else if(a[0]==='volume'){
 if(e.TEST_WEB_UPDATE_SAVED&&a[1]==='inspect'&&a.at(-1)==='selected-project-container-updater'){
  emit({Name:a.at(-1),Driver:'local',Options:{},Mountpoint:'/vm/selected-project-container-updater/_data',
   Labels:{'com.docker.compose.project':e.TEST_OLD_UPDATER_FOREIGN?'foreign':'selected-project','com.docker.compose.volume':'container-updater'}});process.exit(0);
 }
 const resume=a.at(-1).startsWith('bellteam-aiterm-state'),resumeFile=root+'/resume-volumes.json',resumes=()=>fs.existsSync(resumeFile)?load('resume-volumes.json'):{};
 if(e.TEST_H1&&resume){
  const name=a.at(-1),all=resumes();
  if(a[1]==='inspect'){const v=all[name];if(!v)process.exit(1);
   const f=a[a.indexOf('--format')+1];
   emit(!a.includes('--format')?[v]:f.includes('.CreatedAt')?[name,'local',v.Mountpoint,e.TEST_RECREATED&&!state()?'recreated':v.CreatedAt].join(' '):f.startsWith('{{.Name}}')?name+' local 0 selected-project aiterm-state':{name,driver:'local',mountpoint:'/vm/'+name+'/_data',optionCount:0,type:null,device:null,options:null});
  }else if(a[1]==='create'){all[name]={Name:name,Driver:'local',Labels:{'com.docker.compose.project':'selected-project','bellteam.role':'aiterm-state'},Options:{},Mountpoint:'/vm/'+name+'/_data',CreatedAt:'created-'+name};fs.writeFileSync(resumeFile,JSON.stringify(all));fs.mkdirSync(root+'/'+name);emit(name);}
  else process.exit(90);process.exit(0);
 }
 const filename=root+'/volume.json',existing=()=>fs.existsSync(filename)?JSON.parse(fs.readFileSync(filename)):
  e.TEST_EXISTING_VOLUME?{Name:'fixture_state',Driver:'local',Labels:{'com.docker.compose.project':e.TEST_VOLUME_FOREIGN?'foreign':'selected-project'},Options:{}}:null;
 if(a[1]==='ls'){if(existing())emit(existing().Name);}
 else if(a[1]==='inspect'){const v=existing();if(!v)process.exit(1);emit(a.includes('--format')?{name:v.Name,driver:v.Driver,mountpoint:'/vm/'+v.Name+'/_data',optionCount:Object.keys(v.Options).length,type:v.Options.type??null,device:v.Options.device??null,options:v.Options.o??null}:[v]);}
 else if(a[1]==='create'){
  const opts={};for(let i=0;i<a.length;i++)if(a[i]==='--opt'){const [k,...v]=a[++i].split('=');opts[k]=v.join('=');}
  fs.writeFileSync(filename,JSON.stringify({Name:a.at(-1),Driver:'local',Labels:{'com.docker.compose.project':a[a.indexOf('--label')+1].split('=')[1]},Options:opts}));emit(a.at(-1));
 }else process.exit(91);
}
else if(a[0]==='run'){
 const entry=a[a.indexOf('--entrypoint')+1];
 if(entry==='/bin/cat'){
  const name=a.at(-1).replace('/app/','');
  if(e.TEST_EXTRACT_FAIL===name)process.exit(54);
  const source=['install-resume-state.sh','compose.aiterm-checkpoint.yaml'].includes(name)?'distribution/server/'+name:name;
  process.stdout.write(name==='compose.yaml'?'synthetic old compose\n':fs.readFileSync(path.join(repo,source)));
 }else if(entry==='/usr/local/bin/node'){
  if(a.some(v=>v.endsWith('target=/probe'))){if(a.includes('1000:1000'))process.exit(Number(e.TEST_PROBE_RESULT??75));process.exit(0);}
  if(e.TEST_H1&&a.includes('/app/src/resume-install-plan.mjs')){const r=spawnSync(process.execPath,[repo+'/src/resume-install-plan.mjs',...a.slice(a.indexOf('/app/src/resume-install-plan.mjs')+1)],{stdio:'inherit'});process.exit(r.status??98);}
  if(a.includes('/app/scripts/module-update-compose.mjs')){const r=spawnSync(process.execPath,[repo+'/scripts/module-update-compose.mjs',...a.slice(a.indexOf('/app/scripts/module-update-compose.mjs')+1)],{stdio:'inherit'});process.exit(r.status??98);}
  if(a.includes('/app/scripts/container-update-compose.mjs')){const r=spawnSync(process.execPath,[repo+'/scripts/container-update-compose.mjs'],{stdio:'inherit'});process.exit(r.status??98);}
  if(a.includes('/app/scripts/read-container-update-normal.mjs')){
   const {containerUpdateSavedPath}=await import(pathToFileURL(repo+'/scripts/read-container-update-normal.mjs'));
   try{containerUpdateSavedPath(JSON.parse(fs.readFileSync(0)),...a.slice(a.indexOf('/app/scripts/read-container-update-normal.mjs')+1));}
   catch{console.error('SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED');process.exit(1);}
   process.stdout.write(fs.readFileSync(root+'/web-normal.json'));process.exit(0);
  }
  const compat=a.indexOf('/app/src/aiterm-state-compat.mjs');
  if(e.TEST_H1&&compat>=0){
   const rest=a.slice(compat+1),src=k=>a.find(v=>v.endsWith(k))?.match(/source=([^,]+)/)[1];
   if(rest[0]==='apply'){rest[1]=root+'/'+src(',target=/resume-state,volume-nocopy');if(!a.includes('-i')||a.some(v=>v.includes('/aiterm-compat.json')))process.exit(97);}
   const r=spawnSync(process.execPath,[repo+'/src/aiterm-state-compat.mjs',...rest],{stdio:'inherit'});process.exit(r.status??98);
  }
  let j=a.indexOf('-e');
  if(j>=0&&a[j+1].includes('mkdirSync("/runtime/server-only"')){
   const source=a[a.indexOf('--mount')+1].match(/^type=bind,source=(.*),target=\/runtime$/)[1];
   fs.mkdirSync(source+'/server-only',{recursive:true});process.exit(0);
  }
  if(j>=0&&a[j+1].includes('lstatSync("/runtime/data"')){
   const source=a[a.indexOf('--mount')+1].match(/^type=bind,source=(.*),target=\/runtime,readonly$/)[1];
   process.exit(fs.lstatSync(source+'/data',{throwIfNoEntry:false})?.isDirectory()?0:75);
  }
  if(e.TEST_H1&&j>=0&&a[j+1].includes('aiterm-resume-state'))process.exit(0);
  if(e.TEST_H1&&j>=0&&a[j+1].includes('r="/usr/local/lib/node_modules/aiterm-mcp"')){
   const code=a[j+1].replace('r="/usr/local/lib/node_modules/aiterm-mcp"','r='+JSON.stringify(root+'/reader/'+a[j-1].slice(7)+'/aiterm-mcp'));
   const r=spawnSync(process.execPath,['-e',code],{stdio:'inherit'});process.exit(r.status??98);
  }
  if(e.TEST_H1&&j>=0&&a[j+1].includes('fs.chownSync')){
   const name=a[a.indexOf('--mount')+1].match(/source=([^,]+)/)[1];
   const code=a[j+1].replace('p="/resume-state"','p='+JSON.stringify(root+'/'+name));
   const r=spawnSync(process.execPath,['-e','require("fs").chownSync=(p,u,g)=>{if(u!==1000||g!==1000)process.exit(89)};'+code],{stdio:'inherit'});process.exit(r.status??98);
  }
  if(j>=0&&a[j+1].includes('existsSync("/app/scripts/module-worker-termination.py")'))process.exit(e.TEST_NO_TERMINATION?75:0);
  if(j>=0&&a[j+1].includes('existsSync("/app/scripts/module-update-compose.mjs")'))process.exit(e.TEST_NOT_BUNDLED?75:0);
  if(j>=0&&a[j+1].includes('existsSync("/app/scripts/container-update-compose.mjs")'))process.exit(e.TEST_CONTAINER_UPDATER?0:75);
  if(j>=0){const r=spawnSync(process.execPath,a.slice(j),{stdio:'inherit'});process.exit(r.status??98);}
  const script=a.find(x=>x==='/app/src/server-state-writers.mjs'),phase=a.at(-1);
  if(script&&phase==='plan'){
   const r=spawnSync(process.execPath,[repo+'/src/server-state-writers.mjs','plan'],{stdio:'inherit'});process.exit(r.status??98);
  }
  const mount=a[a.indexOf('--mount')+1],check=mount?.match(/^type=bind,source=(.*),target=\/check,readonly$/)?.[1];
  if(script&&check){
   const m=await import(pathToFileURL(repo+'/src/server-state-writers.mjs').href);
   const p=JSON.parse(fs.readFileSync(check+'/plan.json'));
   const resume=fs.readFileSync(check+'/resume-source-volume.txt','utf8').trim();if(resume)p.resumeVolumes=[...new Set([...(p.resumeVolumes??[]),resume])];
   const stopped=fs.readFileSync(check+'/stopped-container.txt','utf8').trim();if(stopped)p.stoppedContainer=stopped;
   const rows=n=>fs.readFileSync(check+'/'+n,'utf8').split('\n').filter(Boolean).map(x=>JSON.parse(x));
   const c=rows('containers.jsonl'),v=phase==='volumes'?[]:rows('volumes.jsonl');
   if(phase==='volumes')for(const name of m.stateWriterVolumes(p,c))emit(name);
   else if(phase==='sources')for(const source of m.stateWriterSources(p,c,v)){emit(p.roots.includes(source)?'planned':source.startsWith('/vm/')?'volume':'observed');emit(source);}
   else if(phase==='verify'){
    if(e.TEST_WRITER_FAIL)process.exit(56);
    const lines=fs.readFileSync(check+'/canonical.txt','utf8').trimEnd().split('\n'),canonical=[];
    for(let i=0;i<lines.length;i+=2)canonical.push({source:lines[i],canonical:lines[i+1]});
    emit(m.assertStateWritersStopped(p,c,canonical,v));
   }else if(phase==='canonical'){
    process.stdout.write(await m.canonicalStateWriterSources(fs.readFileSync(check+'/sources.txt','utf8'),'/'));
   }else process.exit(96);
  }else process.exit(95);
 }else process.exit(94);
}else if(a[0]==='compose'){
 if(a.includes('module-installer')&&(a.includes('stop')||a.includes('rm')))process.exit(0);
 else if(a.includes('config')){
  const model=select();
  if(e.TEST_CONFIG_FAIL&&!e.COMPOSE_FILE&&!a.includes('-f'))process.exit(53);
  if(a.includes('--services'))emit(Object.keys(model.services).join('\n'));
  else if(a.includes('--images'))emit(model.services.bellteam.image);
  else if(a.includes('--hash'))emit('bellteam '+(e.TEST_HASH_MISMATCH?'wrong':'old-hash'));
  else if(a[a.indexOf('--format')+1]==='yaml')emit('name: selected-project\nservices:\n  bellteam:\n    image: '+model.services.bellteam.image+'\n  sidecar:\n    image: fixture:other\nvolumes:\n  cursor-cli:\n    name: fixture_cursor');
  else {
   emit(model);
   if(e.TEST_CHANGE_INPUT&&!e.COMPOSE_FILE?.endsWith('.json')&&!a.includes('-f')){
    model.name='changed-after-render';model.services.bellteam.environment.SECRET='changed-after-render';
    fs.writeFileSync(root+'/normal.json',JSON.stringify(model));
   }
  }
 }else if(a.includes('bellteam-browser')){if(e.TEST_BROWSER_FAIL&&(a.includes('up')||a.includes('pull')))process.exit(61);}
 else if(a.includes('port'))emit(e.TEST_ENDPOINT??'127.0.0.1:18891');
 else if(a.includes('ps')){if(state())emit(state().Id);}
 else if(a.includes('run')){
  if(a.includes('module-worker-termination')){if(e.TEST_TERMINATION_FAIL){console.error('HOST_MODULE_TERMINATION_UNCONFIRMED');process.exit(67);}emit({code:'MODULE_WORKER_SWITCH',stage:'removed'});process.exit(0);}
  if(a.includes('container-updater')&&a.includes('--configure')){
   fs.writeFileSync(root+'/configured-container-normal.json',fs.readFileSync(0));
   process.exit(e.TEST_CONTAINER_CONFIG_FAIL?65:0);
  }
  if(a.includes('state-maintenance')){
   const bind=select().services['state-maintenance'].volumes.find(v=>v.target==='/srv/bellteam-runtime');
   try{if(!fs.statSync(bind.source).isDirectory())process.exit(77);}catch{process.exit(77);}
  }
  const phase=a.at(-1);if(phase===e.TEST_FAIL_PHASE)process.exit(55);
 }else if(a.includes('up')){
  if(select().services['module-installer'])process.exit(e.TEST_MODULE_UP_FAIL?64:0);
  if(select().services['container-updater'])process.exit(e.TEST_CONTAINER_UP_FAIL?66:0);
  if(e.TEST_UP_FAIL||Number(e.TEST_HEALTH_READY_AFTER??0)>Number(a[a.indexOf('--wait-timeout')+1]))process.exit(58);
  const model=select(),previous=state(),counter=fs.existsSync(root+'/starts')?Number(fs.readFileSync(root+'/starts'))+1:1;
  fs.writeFileSync(root+'/starts',String(counter));
  // Compose restarts an unchanged container and retains its immutable labels.
  const s=e.TEST_REUSE_CID&&previous?.Image===model.services.bellteam.image?previous:
   {Id:'d'.repeat(64),Image:model.services.bellteam.image,Config:{Image:model.services.bellteam.image,Labels:{'com.docker.compose.project':model.name,'com.docker.compose.service':'bellteam','com.docker.compose.project.config_files':e.COMPOSE_FILE,'com.docker.compose.project.working_dir':a[a.indexOf('--project-directory')+1],'com.docker.compose.config-hash':'old-hash'}},
   Mounts:model.volumes?.['aiterm-state']?[{Type:'volume',Name:model.volumes['aiterm-state'].name,Source:'/vm/'+model.volumes['aiterm-state'].name+'/_data',Destination:'/srv/bellteam-aiterm',Driver:'local',RW:true}]:[]};
  s.State={Running:true,Restarting:false,StartedAt:'after-'+counter};fs.writeFileSync(root+'/runtime.json',JSON.stringify(s));
 }else if(!a.includes('pull')&&!a.includes('build'))process.exit(93);
}else process.exit(92);
function pathToFileURL(p){return new URL('file://'+p);}
`
async function fixture(t,{legacy=false,server=false,h1=false}={}) {
 const root=await mkdtemp(join(tmpdir(),'unified-installer-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const install=join(root,'install'),bin=join(root,'bin');await mkdir(install);await mkdir(bin)
 const base=[{type:'bind',source:join(install,'runtime/home'),target:'/home/bell'},
 {type:'bind',source:join(install,'runtime/data'),target:'/srv/bellteam'},
 {type:'volume',source:'cursor-cli',target:'/home/bell/.local'}]
 const normal={name:'selected-project',services:{bellteam:{image:'fixture:new',environment:{SECRET:'private-value',VALUE:'literal $$KEEP'},labels:{'fixture.$$key':'literal $$KEEP'},volumes:[...base,
 ...['state','rooms','owner','logs','shared/tools/bellteam-settings','shared/tools/apns'].map(n=>({type:'volume',source:'server-state',target:'/srv/bellteam/'+n,volume:{nocopy:true,subpath:n.split('/').at(-1)}})),
 {type:'volume',source:'server-state',target:'/run/bellteam-maintenance',read_only:true,volume:{nocopy:true}}]}},volumes:{'cursor-cli':{name:'fixture_cursor'},'server-state':{name:'fixture_state',external:true}}}
 if(h1){normal.services.bellteam.environment.AITERM_STATE_BASE='/srv/bellteam-aiterm';normal.services.bellteam.volumes.push({type:'volume',source:'aiterm-state',target:'/srv/bellteam-aiterm',volume:{nocopy:true}});normal.volumes['aiterm-state']={name:'bellteam-aiterm-state',external:true};}
 const old=structuredClone(normal);old.services.bellteam.image='fixture:old';old.services.bellteam.environment.SECRET='old-private';
 if(!server)old.services.bellteam.volumes=base;
 await writeFile(root+'/normal.json',JSON.stringify(normal));await writeFile(root+'/old.json',JSON.stringify(old))
 await writeFile(bin+'/docker',fakeDocker);await chmod(bin+'/docker',0o700)
 if(legacy||server)await writeFile(root+'/runtime.json',JSON.stringify({Id:cid,Image:oldImage,State:{Running:true,Restarting:false,StartedAt:'before'},Config:{Image:'fixture:old',Labels:{'com.docker.compose.project':'selected-project','com.docker.compose.service':'bellteam','com.docker.compose.project.config_files':install+'/compose.yaml','com.docker.compose.project.working_dir':install,'com.docker.compose.config-hash':'old-hash'}},Mounts:[]}))
 const env={...process.env,PATH:bin+':'+process.env.PATH,BELLTEAM_INSTALL_DIR:install,TEST_ROOT:root,TEST_REPO:repo,...(h1?{TEST_H1:'1'}:{})}
 delete env.COMPOSE_FILE;delete env.COMPOSE_PROJECT_NAME
 return {root,install,normal,writeModel:()=>writeFile(root+'/normal.json',JSON.stringify(normal)),run:(args=[],extra={})=>exec('sh',[...(extra.TEST_TRACE?['-x']:[]),(h1?install+'/install.sh':repo+'/distribution/server/install.sh'),...args],{env:{...env,...extra}}),
 calls:async()=> (await readFile(root+'/calls','utf8')).trim().split('\n').map(JSON.parse),
 saved:async()=>join(install,(await readdir(install)).find(n=>n.startsWith('.bellteam-compose.')&&n!=='.bellteam-compose.existing'))}
}

test('公開installerはprivate変数なしで単一runtime serviceを固定しprepare→transfer→Cursor→通常upへ進む',async t=>{
 const f=await fixture(t),{stdout}=await f.run();const calls=await f.calls();
 const saved=await f.saved(),maintenance=JSON.parse(await readFile(saved+'/compose.state-maintenance.json'));
 assert.equal(maintenance.services['state-maintenance'].image,currentImage)
 assert.deepEqual(maintenance.services['state-maintenance'].volumes,[{type:'bind',source:f.install+'/runtime',target:'/srv/bellteam-runtime',bind:{create_host_path:false}},{type:'volume',source:'server-state',target:'/srv/bellteam-private',volume:{nocopy:true}}]);assert.deepEqual(maintenance.volumes,{'server-state':{name:'fixture_state',external:true}})
 const index=tail=>calls.findIndex(c=>c.args.slice(-tail.length).join('|')===tail.join('|'))
 assert.ok(index(['state-maintenance','prepare'])<index(['state-maintenance','to-server']))
 assert.ok(index(['state-maintenance','to-server'])<index(['--no-deps','cursor-update']))
 assert.ok(index(['--no-deps','cursor-update'])<index(['--pull','never']))
 assert.equal(calls.some(c=>c.args[0]==='stop'),false)
 const maintenanceRuns=calls.filter(c=>c.args.includes('state-maintenance'));
 assert.equal(maintenanceRuns.length,2);assert.ok(maintenanceRuns.every(c=>c.args.includes('--no-deps')&&c.args.includes('-T')))
 assert.equal(calls.some(c=>c.args[0]==='compose'&&c.args[1]==='run'),false)
 assert.deepEqual(calls.find(c=>c.args.includes('up')).args.slice(0,3),['compose','--project-directory',f.install])
 assert.doesNotMatch(stdout,/private-value/)
})

test('公開2fileのみの初回はruntime bind元を作ってからprepare→to-server→upへ進む',async t=>{
 const f=await fixture(t);
 for(const name of ['install.sh','compose.yaml'])await copyFile(repo+'/distribution/server/'+name,f.install+'/'+name)
 assert.deepEqual((await readdir(f.install)).sort(),['compose.yaml','install.sh'])
 await assert.rejects(stat(f.install+'/runtime'),{code:'ENOENT'})
 await f.run();assert.ok((await stat(f.install+'/runtime')).isDirectory())
 const calls=await f.calls(),prepare=calls.findIndex(c=>c.args.at(-1)==='prepare'),transfer=calls.findIndex(c=>c.args.at(-1)==='to-server'),up=calls.findIndex(c=>c.args.includes('up'));
 assert.ok(prepare>=0&&transfer>prepare&&up>transfer)
 assert.equal(calls.some(c=>c.args[0]==='stop'),false)
})

test('内蔵ブラウザの取得・起動の失敗は設置の成否を変えず、digestは実際の参照から入り、復旧は追加分を消す',async t=>{
 const f=await fixture(t,{server:true}),digest='sha256:'+'7'.repeat(64)
 f.normal.services['bellteam-browser']={image:'ghcr.io/kitepon/bellteam-browser@'+digest};await f.writeModel()
 const result=await f.run([],{TEST_BROWSER_FAIL:'1'}),saved=await f.saved()
 assert.match(result.stderr,/内蔵ブラウザを起動できませんでした/)
 const ups=(await f.calls()).filter(c=>c.args.includes('up'));assert.equal(ups[0].args.at(-1),'bellteam-browser');assert.ok(!ups[1].args.includes('bellteam-browser'))
 const normal=JSON.parse(await readFile(saved+'/normal.json'));assert.equal(normal.services['bellteam-browser'].environment.BELLTEAM_BROWSER_IMAGE_DIGEST,digest)
 await f.run(['--recover',saved])
 assert.ok((await f.calls()).some(c=>c.args.includes('rm')&&c.args.at(-1)==='bellteam-browser'))
 const g=await fixture(t);g.normal.services['bellteam-browser']={image:'ghcr.io/kitepon/bellteam-browser:latest',environment:{BELLTEAM_BROWSER_IMAGE_DIGEST:digest}};await g.writeModel();await g.run()
 assert.deepEqual(JSON.parse(await readFile(await g.saved()+'/normal.json')).services['bellteam-browser'].environment,{})
})
test('legacy原本をhash確認後raw imageへ固定し、明示復旧は同CID削除→逆移行→旧設定upを行う',async t=>{
 const f=await fixture(t,{legacy:true});await f.run();const saved=await f.saved();
 const original=JSON.parse(await readFile(saved+'/previous-normal.json'))
 assert.equal(original.services.bellteam.image,oldImage)
 assert.equal(original.services.bellteam.environment.SECRET,'old-private')
 await f.run(['--recover',saved]);const calls=await f.calls();
 const rm=calls.findIndex(c=>c.args[0]==='rm'),inverse=calls.findIndex(c=>c.args.at(-1)==='to-legacy')
 assert.ok(rm>0&&inverse>rm)
 const up=calls.findLast(c=>c.args.includes('up'));assert.equal(up.compose,saved+'/previous-normal.json')
 assert.deepEqual(up.args.slice(0,3),['compose','--project-directory',f.install])
 const state=JSON.parse(await readFile(f.root+'/runtime.json'));assert.equal(state.Image,oldImage)
})

test('保守失敗ではCursor/通常upへ進まず、保存世代を保持する',async t=>{
 const f=await fixture(t)
 await assert.rejects(f.run([],{TEST_FAIL_PHASE:'to-server'}),{code:55})
 const calls=await f.calls();assert.equal(calls.filter(c=>c.args.at(-1)==='to-server').length,1)
 assert.equal(calls.some(c=>c.args.includes('up')||c.args.at(-1)==='cursor-update'),false)
 assert.ok(await readFile((await f.saved())+'/normal.json'))
})

test('ローカルimage欠測と未知引数は停止・保守より前に拒否し、通常案内を保つ',async t=>{
 const f=await fixture(t)
 await assert.rejects(f.run(['--unknown']),{code:2})
 await assert.rejects(readFile(f.root+'/calls'),{code:'ENOENT'})
 await assert.rejects(f.run(['--no-pull'],{TEST_INSPECT_FAIL:'1'}),e=>e.code===1&&e.stderr.includes('先にビルド'))
 assert.equal((await f.calls()).some(c=>['stop','up','run'].includes(c.args[0])),false)
 const g=await fixture(t),result=await g.run(['--no-pull'],{TEST_ENDPOINT:'[::]:18891'})
 assert.match(result.stdout,/http:\/\/localhost:18891/);assert.match(result.stdout,/公式サイトで認証/)
 assert.equal((await g.calls()).some(c=>c.args.includes('pull')),false)
})

test('writer拒否は本体を止める前に終わり、本体と設置先を変えない',async t=>{
 const f=await fixture(t,{server:true})
 await assert.rejects(f.run([],{TEST_WRITER_FAIL:'1'}),e=>e.code===1&&e.stdout.includes('writer-preflight=failed')&&!e.stdout.includes('saved-compose='))
 assert.equal((await f.calls()).some(c=>c.args[0]==='stop'||c.args[0]==='rm'||c.args.includes('up')||c.args.includes('state-maintenance')),false)
 assert.equal(JSON.parse(await readFile(f.root+'/runtime.json')).State.Running,true)
 assert.deepEqual((await readdir(f.install)).filter(n=>n.startsWith('.bellteam-compose.')),[])
})

test('2026-12-29の停止: 復旧はwriter検査が失敗しても保守を飛ばして前の本体を起こし、残った保守containerを先に消す',async t=>{
 const f=await fixture(t,{server:true});await assert.rejects(f.run([],{TEST_FAIL_PHASE:'prepare'}),{code:55})
 const saved=await f.saved(),before=(await f.calls()).length
 await mkdir(join(f.install,'runtime/data'),{recursive:true})
 await f.run(['--recover',saved],{TEST_WRITER_FAIL:'1',TEST_LEFTOVER_MAINTENANCE:'1'})
 const calls=(await f.calls()).slice(before)
 assert.ok(calls.some(c=>c.args[0]==='rm'&&c.args.includes('-f')&&c.args.at(-1)==='9'.repeat(64)))
 assert.equal(calls.some(c=>c.args.includes('state-maintenance')&&c.args.includes('run')),false)
 assert.equal(calls.findLast(c=>c.args.includes('up')).compose,saved+'/previous-normal.json')
 assert.equal(JSON.parse(await readFile(f.root+'/runtime.json')).Image,oldImage)
})

test('dataを戻す復旧はwriter検査が失敗したら進めず、封じられたdataでも同じ',async t=>{
 const f=await fixture(t,{legacy:true});await f.run();const saved=await f.saved()
 await assert.rejects(f.run(['--recover',saved],{TEST_WRITER_FAIL:'1'}),{code:56})
 const g=await fixture(t,{server:true});await assert.rejects(g.run([],{TEST_FAIL_PHASE:'prepare'}),{code:55})
 await mkdir(join(g.install,'runtime'),{recursive:true});await rm(join(g.install,'runtime/data'),{recursive:true,force:true});await writeFile(join(g.install,'runtime/data'),'{}')
 await assert.rejects(g.run(['--recover',await g.saved()],{TEST_WRITER_FAIL:'1'}),{code:56})
})

test('prepare失敗で移行・Cursor・通常upを開始しない',async t=>{
 for(const extra of [{TEST_FAIL_PHASE:'prepare'}]){
  const f=await fixture(t)
  await assert.rejects(f.run([],extra),{code:55})
  const calls=await f.calls()
  assert.equal(calls.some(c=>c.args.at(-1)==='to-server'||c.args.at(-1)==='cursor-update'||c.args.includes('up')),false)
  for(const name of ['normal.json','compose.state-maintenance.json'])assert.ok(await readFile((await f.saved())+'/'+name))
 }
})

test('証明できない旧modelは合成せず原本を保持し、旧本体を停止しない',async t=>{
 const f=await fixture(t,{legacy:true})
 await assert.rejects(f.run([],{TEST_HASH_MISMATCH:'1'}),e=>e.code===1&&e.stderr.includes('SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED'))
 const saved=await f.saved()
 await assert.rejects(readFile(saved+'/previous-normal.json'),{code:'ENOENT'})
 assert.equal(JSON.parse(await readFile(saved+'/previous-runtime.json'))[0].Id,cid)
 assert.equal((await f.calls()).some(c=>c.args[0]==='stop'),false)
 const before=(await f.calls()).length
 await assert.rejects(f.run(['--recover',saved]),e=>e.code===1&&e.stderr.includes('PREVIOUS_MODEL_UNVERIFIED'))
 assert.equal((await f.calls()).length,before)
 assert.ok(await readFile(saved+'/normal.json'))
})

test('別設置dirの旧normalを実labels/hashで採用し追加env/mount/port/serviceを保存する',async t=>{
 const f=await fixture(t,{server:true}),previous=join(f.root,'previous','.bellteam-compose.original')
 await mkdir(previous,{recursive:true})
 const old=JSON.parse(await readFile(f.root+'/old.json'))
 const profile={type:'bind',source:join(f.root,'trusted-profile.mjs'),target:'/app/src/distribution-profile.mjs',read_only:true,bind:{create_host_path:false}}
 const profileCode='export const developerAccessAllowed = true;\n'
 await writeFile(profile.source,profileCode)
 old.services.bellteam.volumes.push(profile)
 await writeFile(previous+'/normal.json',JSON.stringify(old))
 const runtime=JSON.parse(await readFile(f.root+'/runtime.json'))
 runtime.Config.Labels['com.docker.compose.project.config_files']=previous+'/normal.json'
 runtime.Config.Labels['com.docker.compose.project.working_dir']=dirname(previous)
 runtime.Mounts.push({Type:'bind',Source:profile.source,Destination:profile.target,RW:false})
 await writeFile(f.root+'/runtime.json',JSON.stringify(runtime))
 Object.assign(f.normal.services.bellteam,{ports:[{target:4180,published:'18893',protocol:'tcp'}],restart:'always',mem_limit:'4g'})
 f.normal.services.bellteam.environment.CUSTOM_SETTING='retained'
 f.normal.services.bellteam.volumes.push({type:'bind',source:join(f.root,'custom'),target:'/custom',read_only:true})
 f.normal.services.bellteam.volumes.push(profile,{type:'bind',source:join(f.root,'throughline'),target:'/home/bell/.throughline'})
 f.normal.services.sidecar={image:'fixture:other',environment:{SIDE:'separate'}}
 f.normal.services.bellteam.depends_on={sidecar:{condition:'service_started',required:true}}
 await f.writeModel();await f.run()
 const saved=await f.saved(),normal=JSON.parse(await readFile(saved+'/normal.json'))
 assert.equal(JSON.parse(await readFile(saved+'/previous-normal.json')).services.bellteam.image,oldImage)
 assert.deepEqual(normal.services.sidecar,f.normal.services.sidecar)
 for(const key of ['ports','restart','mem_limit'])assert.deepEqual(normal.services.bellteam[key],f.normal.services.bellteam[key])
 assert.equal(normal.services.bellteam.environment.CUSTOM_SETTING,'retained')
 assert.equal(normal.services.bellteam.volumes.find(v=>v.target==='/custom').read_only,true)
 assert.deepEqual(normal.services.bellteam.volumes.find(v=>v.target===profile.target),profile)
 assert.equal(normal.services.bellteam.volumes.find(v=>v.target==='/home/bell/.throughline').source,join(f.root,'throughline'))
 const oldNormal=JSON.parse(await readFile(saved+'/previous-normal.json'))
 assert.equal(oldNormal.services.bellteam.volumes.find(v=>v.target===profile.target).source,saved+'/previous-profile.mjs')
 assert.equal(await readFile(saved+'/previous-profile.mjs','utf8'),profileCode)
 assert.equal((await f.calls()).some(c=>c.args.includes('--images')),false)
 const backend=JSON.parse(await readFile(saved+'/module-installer.json'))
 assert.doesNotMatch(JSON.stringify(backend),/CUSTOM_SETTING|SIDE|fixture:other|\/custom/)
})

test('旧専用stateが異なる場合は旧本体stop前に拒否する',async t=>{
 const f=await fixture(t,{server:true})
 const old=JSON.parse(await readFile(f.root+'/old.json'));old.volumes['server-state'].name='old_state'
 await writeFile(f.root+'/old.json',JSON.stringify(old))
 await assert.rejects(f.run(),e=>e.code===1&&e.stderr.includes('SERVER_STATE_GENERATION_CHANGED'))
 assert.equal((await f.calls()).some(c=>c.args[0]==='stop'),false)
})

test('最初のimage解決後はmutable tagが移っても全consumerへ同じraw IDを渡す',async t=>{
 const f=await fixture(t);await f.run([],{TEST_TAG_MOVES:'1'});const calls=await f.calls();
 assert.equal(calls.filter(c=>c.args[0]==='image'&&c.args.includes('--format')&&c.args.at(-1)==='fixture:new').length,1)
 const extracts=calls.filter(c=>c.args.includes('/bin/cat'));
 assert.equal(extracts.length,4);assert.ok(extracts.every(c=>c.args.includes(currentImage)))
 const readers=calls.filter(c=>c.args.includes('/app/src/server-state-writers.mjs'));
 assert.ok(readers.length>0&&readers.every(c=>c.args.includes(currentImage)))
 for(const phase of ['prepare','to-server','cursor-update']){
  const call=calls.find(c=>c.args.at(-1)===phase);assert.ok(call);assert.equal(call.image,currentImage)
 }
 const saved=await f.saved();
 for(const [name,service] of [['normal.json','bellteam'],['compose.state-maintenance.json','state-maintenance']])
  assert.equal(JSON.parse(await readFile(saved+'/'+name)).services[service].image,currentImage)
 assert.equal(calls.find(c=>c.args.includes('up')).image,currentImage)
 assert.ok(!JSON.stringify(calls).includes('sha256:'+'e'.repeat(64)))
})

test('解決済みnormalは元入力の変更後もproject・secret・dollarを保持し、他世代を変更しない',async t=>{
 const f=await fixture(t),previous=f.install+'/.bellteam-compose.existing';
 await mkdir(previous,{mode:0o700});await writeFile(previous+'/sentinel','keep');
 await f.run([],{TEST_CHANGE_INPUT:'1',COMPOSE_FILE:'selected-base.yaml;selected-overlay.yaml',COMPOSE_PATH_SEPARATOR:';'})
 const saved=await f.saved(),model=JSON.parse(await readFile(saved+'/normal.json'));
 assert.equal(JSON.parse(await readFile(f.root+'/normal.json')).name,'changed-after-render')
 assert.equal(model.name,'selected-project');assert.equal(model.services.bellteam.environment.SECRET,'private-value')
 assert.equal(model.services.bellteam.environment.VALUE,'literal $$KEEP');
 assert.equal(model.services.bellteam.labels['fixture.$key'],'literal $$KEEP')
 assert.equal((await stat(saved)).mode&0o777,0o700)
 for(const name of ['normal.json','compose.state-maintenance.json'])assert.equal((await stat(saved+'/'+name)).mode&0o777,0o600)
 assert.equal(await readFile(previous+'/sentinel','utf8'),'keep')
 const maintenance=JSON.parse(await readFile(saved+'/compose.state-maintenance.json'));
 assert.doesNotMatch(JSON.stringify(maintenance),/SECRET|private-value/)
 const calls=await f.calls(),up=calls.find(c=>c.args.includes('up'));
 assert.equal(calls[0].compose,'selected-base.yaml;selected-overlay.yaml')
 assert.equal(up.compose,saved+'/normal.json');assert.equal(up.project,'selected-project')
})

test('immutable配布refだけをraw imageと併記し、mutable tagやraw IDをrefへ補完しない',async t=>{
 for(const selected of ['fixture:new',currentImage,'ghcr.io/fixture/server@sha256:'+'f'.repeat(64)]){
  const f=await fixture(t);f.normal.services.bellteam.image=selected;await f.writeModel();await f.run();
  const model=JSON.parse(await readFile((await f.saved())+'/normal.json'));
  assert.equal(model.services.bellteam.image,currentImage)
  assert.equal(model['x-bellteam-image-ref'],selected.includes('@sha256:')?selected:undefined)
 }
})

test('初期config・image解決・image file抽出失敗は旧本体stop前に終了する',async t=>{
 for(const extra of [{TEST_CONFIG_FAIL:'1'},{TEST_INSPECT_FAIL:'1'},
  ...['compose.cursor-update.yaml','compose.state-maintenance.json','scripts/update-cursor.sh','scripts/assert-state-writers-stopped.sh'].map(name=>({TEST_EXTRACT_FAIL:name}))]){
  const f=await fixture(t,{legacy:true});await assert.rejects(f.run([],extra));
  const calls=await f.calls();
  assert.equal(calls.some(c=>c.args[0]==='stop'||c.args.includes('up')||c.args.includes('state-maintenance')||c.args.at(-1)==='cursor-update'),false)
  assert.equal(JSON.parse(await readFile(f.root+'/runtime.json')).State.Running,true)
  assert.deepEqual((await readdir(f.install)).filter(n=>n.startsWith('.bellteam-compose.')),[])
 }
})

test('共通親・project・6対応・control RO・世代のbind露出が不正ならstop前に拒否する',async t=>{
 const changes=[
  f=>delete f.normal.name,
  f=>f.normal.services.bellteam.volumes.find(v=>v.target==='/home/bell').source=f.install+'/different/home',
  f=>f.normal.services.bellteam.volumes.splice(f.normal.services.bellteam.volumes.findIndex(v=>v.target==='/srv/bellteam/owner'),1),
  f=>f.normal.services.bellteam.volumes.find(v=>v.target==='/srv/bellteam/state').source=f.install+'/different/state',
  f=>f.normal.services.bellteam.volumes.find(v=>v.target==='/run/bellteam-maintenance').read_only=false,
  f=>f.normal.volumes['server-state'].name='fixture_cursor',
  f=>f.normal.services.bellteam.volumes.push({type:'bind',source:f.install,target:'/exposed'}),
  f=>f.normal.services.bellteam.volumes.push({type:'bind',source:f.install+'/profile.mjs',target:'/app/src/distribution-profile.mjs',bind:{create_host_path:false}}),
 ];
 for(const change of changes){
  const f=await fixture(t,{legacy:true});change(f);await f.writeModel();
  await assert.rejects(f.run(),e=>e.code===1&&e.stderr.includes('SERVER_STATE_CONFIG_UNAVAILABLE'))
  assert.equal((await f.calls()).some(c=>c.args[0]==='stop'),false)
  assert.deepEqual((await readdir(f.install)).filter(n=>n.startsWith('.bellteam-compose.')),[])
 }
})

test('model保存の失敗は未公開世代だけを除去し、旧本体と既存世代を保持する',async t=>{
 for(const command of ['sed','cp']){
  const f=await fixture(t,{legacy:true}),previous=f.install+'/.bellteam-compose.existing';
  await mkdir(previous,{mode:0o700});await writeFile(previous+'/sentinel','keep')
  await writeFile(f.root+'/bin/'+command,'#!/bin/sh\nexit 71\n');await chmod(f.root+'/bin/'+command,0o700)
  await assert.rejects(f.run(),{code:71})
  assert.equal((await f.calls()).some(c=>c.args[0]==='stop'||c.args.includes('up')),false)
  assert.deepEqual((await readdir(f.install)).filter(n=>n.startsWith('.bellteam-compose.')),['.bellteam-compose.existing'])
  assert.equal(await readFile(previous+'/sentinel','utf8'),'keep')
  assert.equal(JSON.parse(await readFile(f.root+'/runtime.json')).State.Running,true)
 }
})

test('exact CIDのstop失敗とRunning/Restarting欠測は保守より前に拒否する',async t=>{
 for(const extra of [{TEST_STOP_FAIL:'1'},{TEST_STILL_RUNNING:'1'},{TEST_STILL_RESTARTING:'1'}]){
  const f=await fixture(t,{legacy:true});
  await assert.rejects(f.run([],extra),e=>extra.TEST_STOP_FAIL?e.code===59:e.code===1&&e.stderr.includes('SERVER_STATE_STOP_UNCONFIRMED'))
  const calls=await f.calls();assert.deepEqual(calls.filter(c=>c.args[0]==='stop').map(c=>c.args),[['stop','--time','30',cid]])
  assert.equal(calls.some(c=>c.args.includes('state-maintenance')||c.args.at(-1)==='cursor-update'||c.args.includes('up')),false)
  assert.equal(JSON.parse(await readFile((await f.saved())+'/previous-runtime.json'))[0].Id,cid)
 }
})

test('stop直前に同じexact CIDへ固定helperで一度だけquiesceし、結果に関わらず--time 30で同CIDを止める',async t=>{
 for(const [extra,expected] of [[{},'unsupported'],[{TEST_QUIESCE_RESULT:'drained'},'drained'],[{TEST_QUIESCE_RESULT:'deadline'},'deadline'],[{TEST_QUIESCE_FAIL:'1'},'unconfirmed']]){
  const f=await fixture(t,{legacy:true}),started=Date.now();const {stdout}=await f.run([],extra);const calls=await f.calls(),saved=await f.saved();
  const helper=calls.findIndex(c=>c.args[0]==='exec'&&c.args.at(-1)==='/app/scripts/body-quiesce-helper.mjs'),stop=calls.findIndex(c=>c.args[0]==='stop');
  assert.deepEqual(calls[helper].args,['exec','-i','--user','1001:1001',cid,'/usr/local/bin/node','/app/scripts/body-quiesce-helper.mjs'])
  assert.equal(calls.filter(c=>c.args.at(-1)==='/app/scripts/body-quiesce-helper.mjs').length,1)
  assert.ok(helper>=0&&stop===helper+1)
  assert.deepEqual(calls[stop].args,['stop','--time','30',cid])
  const request=JSON.parse(await readFile(f.root+'/quiesce-request.json','utf8'));
  assert.deepEqual(Object.keys(request),['requestId','containerId','deadline'])
  assert.equal(request.requestId,saved.split('/').at(-1));assert.equal(request.containerId,cid)
  assert.ok(request.deadline>=Math.floor(started/1000)*1000+300_000&&request.deadline<=Date.now()+300_000)
  assert.match(stdout,new RegExp('^quiesce='+expected+'$','m'))
  assert.ok(calls.findIndex(c=>c.args.at(-1)==='to-legacy'||c.args.at(-1)==='to-server')>stop)
 }
})

test('recoverはquiesceせず、現在のexact CIDを--time 30で止める',async t=>{
 const f=await fixture(t,{server:true});await f.run();const saved=await f.saved(),before=(await f.calls()).length;
 const {stdout}=await f.run(['--recover',saved]);const calls=(await f.calls()).slice(before);
 assert.equal(calls.some(c=>c.args[0]==='exec'&&c.args.at(-1)==='/app/scripts/body-quiesce-helper.mjs'),false)
 assert.deepEqual(calls.filter(c=>c.args[0]==='stop').map(c=>c.args),[['stop','--time','30','d'.repeat(64)]])
 assert.doesNotMatch(stdout,/^quiesce=/m)
})

test('Cursorと通常upの失敗はそのterminalを一度返し、現在と旧設定をprivate世代へ保持する',async t=>{
 for(const extra of [{TEST_FAIL_PHASE:'cursor-update'},{TEST_UP_FAIL:'1'}]){
  const f=await fixture(t,{legacy:true});
  await assert.rejects(f.run([],extra),e=>e.code===(extra.TEST_UP_FAIL?58:55))
  const saved=await f.saved(),calls=await f.calls();
  assert.equal(calls.filter(c=>c.args.at(-1)==='cursor-update').length,1)
  assert.equal(calls.filter(c=>c.args.includes('up')).length,extra.TEST_UP_FAIL?1:0)
  assert.equal((await stat(saved)).mode&0o777,0o700)
  for(const name of ['normal.json','compose.state-maintenance.json','previous-normal.json','previous-runtime.json'])
   assert.equal((await stat(saved+'/'+name)).mode&0o777,0o600)
  assert.equal(JSON.parse(await readFile(saved+'/normal.json')).services.bellteam.image,currentImage)
  assert.equal(JSON.parse(await readFile(saved+'/previous-normal.json')).services.bellteam.image,oldImage)
 }
})

test('server layoutの旧世代へ復旧するときも同じ保守入口を通り、逆移行やCID削除を行わない',async t=>{
 const f=await fixture(t,{server:true});await f.run();const saved=await f.saved(),before=(await f.calls()).length;
 await f.run(['--recover',saved]);const calls=(await f.calls()).slice(before);
 assert.equal(calls.filter(c=>c.args.at(-1)==='to-server').length,1)
 assert.equal(calls.some(c=>c.args.at(-1)==='to-legacy'||c.args[0]==='rm'||c.args.at(-1)==='cursor-update'),false)
 assert.equal(calls.find(c=>c.args.includes('up')).compose,saved+'/previous-normal.json')
 assert.equal(JSON.parse(await readFile(f.root+'/runtime.json')).Image,oldImage)
})

test('旧公開保存世代のworking_dirからno-op更新してもraw image・設定のexact原本を保存する',async t=>{
 for(const name of ['normal.json','previous-normal.json']){
  const f=await fixture(t,{server:true}),previous=f.install+'/.bellteam-compose.existing';await mkdir(previous,{mode:0o700})
  const model=structuredClone(f.normal);model.services.bellteam.image=currentImage;
  await writeFile(previous+'/'+name,JSON.stringify(model),{mode:0o600})
  const current=JSON.parse(await readFile(f.root+'/runtime.json'));
  current.Image=currentImage;current.Config.Image=currentImage;
  current.Config.Labels['com.docker.compose.project.config_files']=previous+'/'+name;
  current.Config.Labels['com.docker.compose.project.working_dir']=previous;
  await writeFile(f.root+'/runtime.json',JSON.stringify(current))
  const result=await f.run(),saved=await f.saved();assert.doesNotMatch(result.stderr,/旧設定を証明できません/)
  const original=JSON.parse(await readFile(saved+'/previous-normal.json'));
  assert.equal(original.services.bellteam.image,currentImage)
  assert.equal(original.services.bellteam.environment.SECRET,'private-value')
  assert.equal(original.services.bellteam.environment.VALUE,'literal $$KEEP')
  assert.deepEqual(original.services.bellteam.volumes,model.services.bellteam.volumes)
  assert.deepEqual(JSON.parse(await readFile(saved+'/previous-runtime.json')),[current])
  assert.deepEqual(JSON.parse(await readFile(previous+'/'+name)),model)
  const calls=await f.calls(),render=calls.find(c=>c.args.includes('--env-file')&&c.args.includes(previous+'/'+name));
  assert.ok(render);assert.equal(render.args[render.args.indexOf('--project-directory')+1],previous)
  assert.deepEqual(calls.find(c=>c.args.includes('up')).args.slice(0,3),['compose','--project-directory',f.install])
 }
})

test('公開修理手順の.bellteam-repair世代から更新しても旧設定を証明して保存する',async t=>{
 const f=await fixture(t,{server:true}),previous=f.install+'/.bellteam-repair.8muHzp';await mkdir(previous,{mode:0o700})
 const model=structuredClone(f.normal);model.services.bellteam.image=currentImage;
 await writeFile(previous+'/normal.json',JSON.stringify(model),{mode:0o600})
 const current=JSON.parse(await readFile(f.root+'/runtime.json'));
 current.Image=currentImage;current.Config.Image=currentImage;
 current.Config.Labels['com.docker.compose.project.config_files']=previous+'/normal.json';
 current.Config.Labels['com.docker.compose.project.working_dir']=f.install;
 await writeFile(f.root+'/runtime.json',JSON.stringify(current))
 const result=await f.run(),saved=await f.saved();assert.doesNotMatch(result.stderr,/PREVIOUS_MODEL_UNVERIFIED/)
 assert.equal(JSON.parse(await readFile(saved+'/previous-normal.json')).services.bellteam.image,currentImage)
 assert.deepEqual(JSON.parse(await readFile(previous+'/normal.json')),model)
 const render=(await f.calls()).find(c=>c.args.includes('--env-file')&&c.args.includes(previous+'/normal.json'))
 assert.ok(render);assert.equal(render.args[render.args.indexOf('--project-directory')+1],f.install)
})

test('forwardは原本保存後に旧container objectを除去し、server世代への復旧は保持する',async t=>{
 const f=await fixture(t),extra={TEST_REUSE_CID:'1'};
 await f.run([],extra);const first=JSON.parse(await readFile(f.root+'/runtime.json'));
 const before=(await f.calls()).length,updated=await f.run([],extra),saved=updated.stdout.match(/^saved-compose=(.*)$/m)[1];
 const second=JSON.parse(await readFile(f.root+'/runtime.json')),calls=(await f.calls()).slice(before);
 const stop=calls.findIndex(c=>c.args[0]==='stop'),disable=calls.findIndex(c=>c.args[0]==='update'),remove=calls.findIndex(c=>c.args[0]==='rm');
 assert.ok(stop>=0&&disable>stop&&remove>disable)
 assert.equal(calls.find(c=>c.args[0]==='update').args[2],'no')
 assert.equal(second.Config.Labels['com.docker.compose.project.config_files'],saved+'/normal.json')
 const original=JSON.parse(await readFile(saved+'/previous-runtime.json'));assert.deepEqual(original,[first]);
 const offset=(await f.calls()).length;await f.run(['--recover',saved],extra);
 const recover=(await f.calls()).slice(offset);
 assert.equal(recover.some(c=>c.args[0]==='rm'),false)
 assert.equal(recover.filter(c=>c.args.at(-1)==='to-server').length,1)
 assert.deepEqual(JSON.parse(await readFile(saved+'/previous-runtime.json')),original)
})

test('内部handoff後にcurrent CIDが変わった場合は、元raw原本を保持してstop前に拒否する',async t=>{
 const f=await fixture(t,{legacy:true}),handoff=f.root+'/handoff';await mkdir(handoff,{mode:0o700})
 const original=await readFile(f.root+'/runtime.json','utf8'),old=JSON.parse(await readFile(f.root+'/old.json'));
 old.services.bellteam.image=oldImage;
 await writeFile(handoff+'/previous-normal.json',JSON.stringify(old),{mode:0o600})
 await writeFile(handoff+'/previous-runtime.json',original,{mode:0o600})
 const current=JSON.parse(original);current.Id='f'.repeat(64);await writeFile(f.root+'/runtime.json',JSON.stringify(current))
 await assert.rejects(f.run([],{BELLTEAM_PREVIOUS_COMPOSE:handoff+'/previous-normal.json'}),e=>e.code===1&&e.stderr.includes('SERVER_STATE_GENERATION_CHANGED'))
 const calls=await f.calls();assert.equal(calls.some(c=>c.args[0]==='stop'||c.args.includes('state-maintenance')||c.args.at(-1)==='cursor-update'||c.args.includes('up')),false)
 assert.equal(await readFile(handoff+'/previous-runtime.json','utf8'),original)
 assert.equal(JSON.parse(await readFile(f.root+'/runtime.json')).Id,current.Id)
})

test('接続案内は公開bindとLAN endpointを区別し、認証案内に秘密を含めない',async t=>{
 for(const [endpoint,url] of [['0.0.0.0:18891','http://localhost:18891'],['[::]:18891','http://localhost:18891'],['192.168.1.25:18891','http://192.168.1.25:18891']]){
  const f=await fixture(t),result=await f.run([],{TEST_ENDPOINT:endpoint});
  assert.ok(result.stdout.includes(url));assert.match(result.stdout,/公式サイトで認証/);assert.doesNotMatch(result.stdout,/private-value/)
 }
})


test('API1.45未満・欠測・foreign volumeは旧本体停止と保守より前に拒否する',async t=>{
 for(const extra of [{TEST_ENGINE_API:'1.44'},{TEST_ENGINE_API:'unknown'},{TEST_EXISTING_VOLUME:'1',TEST_VOLUME_FOREIGN:'1'}]){
  const f=await fixture(t,{legacy:true});
  await assert.rejects(f.run([],extra),e=>e.code===1&&/SERVER_STATE_(ENGINE_API_UNSUPPORTED|VOLUME_FOREIGN)/.test(e.stderr))
  const calls=await f.calls();assert.equal(calls.some(c=>c.args[0]==='stop'||c.args.includes('state-maintenance')||c.args.includes('up')),false)
  assert.equal(JSON.parse(await readFile(f.root+'/runtime.json')).State.Running,true)
 }
})

test('初回behavior probeの実拒否だけでbind/nativeを選び、更新は同volumeをprobeせず保持する',async t=>{
 for(const [result,bound] of [['75',true],['0',false]]){
  const f=await fixture(t);await f.run([],{TEST_PROBE_RESULT:result});const calls=await f.calls();
  const create=calls.filter(c=>c.args[0]==='volume'&&c.args[1]==='create');assert.equal(create.length,1)
  assert.equal(create[0].args.includes('device='+f.install+'/runtime/server-only/state-data'),bound)
  const probes=calls.filter(c=>c.args.some(a=>a.endsWith('target=/probe')))
  assert.equal(probes.length,3);assert.ok(probes.some(c=>c.args.includes('1000:1000')))
  assert.equal((await readdir(f.install+'/runtime/server-only')).some(n=>n.startsWith('.probe-')),false)
  const before=calls.length;await f.run([],{TEST_PROBE_RESULT:bound?'0':'75'});
  const after=(await f.calls()).slice(before)
  assert.equal(after.some(c=>c.args.some(a=>a.endsWith('target=/probe'))||c.args[0]==='volume'&&c.args[1]==='create'),false)
 }
})

test('probeの不明エラーを非強制Macへ補完せず、stop前に終了してprobeを除去する',async t=>{
 const f=await fixture(t,{legacy:true});
 await assert.rejects(f.run([],{TEST_PROBE_RESULT:'1'}),e=>e.code===1&&/PERMISSION_PROBE_FAILED/.test(e.stderr))
 assert.equal((await f.calls()).some(c=>c.args[0]==='stop'||c.args[0]==='volume'&&c.args[1]==='create'),false)
 assert.equal((await readdir(f.install+'/runtime/server-only')).some(n=>n.startsWith('.probe-')),false)
})


test('既存volumeのdriver/options/device欠測や別実体を停止前に拒否する',async t=>{
 const original={Name:'fixture_state',Driver:'local',Labels:{'com.docker.compose.project':'selected-project'},Options:{}}
 for(const patch of [{Driver:'remote'},{Options:{type:'none',o:'bind',device:'/different/state-data'}},{Options:{type:'none',o:'bind'}},{Labels:{}},{Options:undefined},{Options:[]}]){
  const f=await fixture(t,{legacy:true});await writeFile(f.root+'/volume.json',JSON.stringify({...original,...patch}))
  await assert.rejects(f.run(),e=>e.code===1&&/SERVER_STATE_VOLUME_FOREIGN/.test(e.stderr))
  assert.equal((await f.calls()).some(c=>c.args[0]==='stop'||c.args.some(a=>a.endsWith('target=/probe'))),false)
 }
})

test('recoverは世代固定volumeが失われたら空volumeを再作成せずstop前に拒否する',async t=>{
 const f=await fixture(t,{legacy:true});await f.run();const saved=await f.saved(),before=(await f.calls()).length
 await rm(f.root+'/volume.json')
 await assert.rejects(f.run(['--recover',saved]),e=>e.code===1&&/SERVER_STATE_VOLUME_MISSING/.test(e.stderr))
 assert.equal((await f.calls()).slice(before).some(c=>c.args[0]==='stop'||c.args[0]==='volume'&&c.args[1]==='create'),false)
})


test('H1公開2fileの通常reset導入をvolume未指定で繰り返し、保存世代ごとの別backingを固定する',async t=>{
 const f=await fixture(t,{h1:true});
 for(const name of ['install.sh','compose.yaml'])await copyFile(repo+'/distribution/server/'+name,f.install+'/'+name)
 assert.deepEqual((await readdir(f.install)).sort(),['compose.yaml','install.sh'])
 const volumes=[],generations=[];
 for(let i=0;i<3;i++){
  const {stdout,stderr}=await f.run();assert.doesNotMatch(stderr,/旧設定を証明できません/)
  const saved=stdout.match(/^saved-compose=(.*)$/m)[1],normal=JSON.parse(await readFile(saved+'/normal.json'));
  const plan=JSON.parse(await readFile(saved+'/resume-plan.json')),name=normal.volumes['aiterm-state'].name;
  assert.equal(normal.services.bellteam.environment.BELLTEAM_AITERM_STATE_VOLUME,name)
  assert.equal(normal.services.bellteam.environment.BELLTEAM_RESUME_GENERATION,undefined)
  assert.deepEqual(plan.targets,[]);assert.equal(plan.state_volume,name)
  assert.equal(JSON.parse(await readFile(f.root+'/normal.json')).volumes['aiterm-state'].name,'bellteam-aiterm-state')
  if(i){
   assert.equal(plan.source_volume,volumes[i-1]);assert.notEqual(name,plan.source_volume)
   const old=JSON.parse(await readFile(saved+'/previous-normal.json'));assert.equal(old.volumes['aiterm-state'].name,volumes[i-1])
   assert.equal(await readFile(f.root+'/'+volumes[i-1]+'/retained','utf8'),'old-state-'+(i-1))
   assert.deepEqual(JSON.parse(await readFile(generations[i-1]+'/normal.json')),JSON.parse(await readFile(saved+'/previous-normal.json')))
  }
  await writeFile(f.root+'/'+name+'/retained','old-state-'+i);volumes.push(name);generations.push(saved)
 }
 assert.equal(new Set(volumes).size,3)
 volumes.forEach((name,i)=>assert.ok(name.endsWith(generations[i].split('/').at(-1).slice(1))))
 assert.equal(await readFile(f.root+'/starts','utf8'),'3')
 const before=(await f.calls()).length;await f.run(['--recover',generations[2]])
 const recovery=(await f.calls()).slice(before)
 assert.ok(recovery.some(c=>c.args[0]==='volume'&&c.args[1]==='inspect'&&c.args.at(-1)===volumes[1]),'rollback destination is also in the writer inventory')
 assert.equal(recovery.some(c=>c.args[0]==='volume'&&c.args[1]==='create'),false)
 assert.equal(recovery.find(c=>c.args.includes('up')).compose,generations[2]+'/previous-normal.json')
 assert.equal(await readFile(f.root+'/'+volumes[1]+'/retained','utf8'),'old-state-1')
 const calls=await f.calls();assert.equal(calls.some(c=>c.args.includes('aiterm-checkpoint')),false)
})


test('bundled updater body swap keeps the exact Aiterm backing across Aiterm releases; resets only declared stores; recover remounts it; pre-stop mismatch resets visibly',async t=>{
 const targetImage='sha256:'+'e'.repeat(64)
 const setup=async()=>{
  const f=await fixture(t,{h1:true});
  for(const name of ['install.sh','compose.yaml'])await copyFile(repo+'/distribution/server/'+name,f.install+'/'+name)
  const first=(await f.run()).stdout.match(/^saved-compose=(.*)$/m)[1],normal=JSON.parse(await readFile(first+'/normal.json'))
  const volume=normal.volumes['aiterm-state'].name;await writeFile(f.root+'/'+volume+'/retained','native-state')
  // Same handoff as execute_installer: frozen normal with only the image replaced, plus the expected old body.
  const handoff=f.root+'/handoff';await mkdir(handoff)
  await writeFile(handoff+'/previous-normal.json',JSON.stringify(normal))
  await writeFile(handoff+'/previous-runtime.json',JSON.stringify({Id:'d'.repeat(64),Image:currentImage}))
  normal.services.bellteam.image=targetImage;await writeFile(handoff+'/input-normal.json',JSON.stringify(normal))
  // Different Aiterm releases in the old and target bodies (0.64.2 -> 0.67.0, swap fb923ca4): no declaration keeps state.
  for(const [image,version] of [[currentImage,'0.64.2'],[targetImage,'0.67.0']]){
   const mcp=f.root+'/reader/'+image.slice(7)+'/aiterm-mcp';await mkdir(mcp+'/dist',{recursive:true});await writeFile(mcp+'/dist/index.js','reader '+version)
   await writeFile(mcp+'/package.json',JSON.stringify({name:'aiterm-mcp',version}))
  }
  const worker={BELLTEAM_CONTAINER_UPDATE_WORKER:'1',BELLTEAM_PREVIOUS_COMPOSE:handoff+'/previous-normal.json',
   COMPOSE_FILE:handoff+'/input-normal.json',COMPOSE_PROJECT_NAME:'selected-project'}
  return {f,volume,worker,offset:(await f.calls()).length}
 }
 const initialized=c=>c.args.some(v=>String(v).includes('fs.chownSync'))
 const log=volume=>readFile(f.root+'/'+volume+'/.bellteam-reset/aiterm-state.log','utf8')
 const {f,volume,worker,offset}=await setup()
 const kept=await f.run(['--no-pull'],worker),saved=kept.stdout.match(/^saved-compose=(.*)$/m)[1],calls=(await f.calls()).slice(offset)
 assert.match(kept.stdout,/^aiterm=preserved note=TARGET_UNDECLARED$/m)
 assert.match(await log(volume),/ aiterm=preserved note=TARGET_UNDECLARED\n$/)
 assert.equal(JSON.parse(await readFile(saved+'/normal.json')).volumes['aiterm-state'].name,volume)
 const plan=JSON.parse(await readFile(saved+'/resume-plan.json'));assert.equal(plan.state_volume,volume);assert.equal(plan.source_volume,volume)
 assert.ok(calls.some(c=>c.args[0]==='stop'))
 assert.equal(calls.some(c=>c.args[0]==='volume'&&c.args[1]==='create'||initialized(c)),false,'retained backing is neither created nor initialized')
 assert.equal(await readFile(f.root+'/'+volume+'/retained','utf8'),'native-state')
 const body=JSON.parse(await readFile(f.root+'/runtime.json'));assert.equal(body.Image,targetImage);assert.equal(body.Mounts[0].Name,volume)
 const before=(await f.calls()).length;await f.run(['--recover',saved],worker);const recovery=(await f.calls()).slice(before)
 assert.equal(recovery.find(c=>c.args.includes('up')).compose,saved+'/previous-normal.json')
 assert.equal(JSON.parse(await readFile(saved+'/previous-normal.json')).volumes['aiterm-state'].name,volume)
 assert.equal(recovery.some(c=>c.args[0]==='volume'&&c.args[1]==='create'||initialized(c)),false)
 assert.equal(await readFile(f.root+'/'+volume+'/retained','utf8'),'native-state')
 // The target declares one legacy store format unreadable: only that store moves aside inside the same volume.
 {
  const d=await setup(),mcp=d.f.root+'/reader/'+targetImage.slice(7)+'/aiterm-mcp'
  await writeFile(mcp+'/state-compat.json',JSON.stringify({schema:'aiterm.state-compat.v1',stores:{
   sessions:{path:'aiterm-mcp-{uid}/sessions',writes:'sessions.v2',reads:['sessions.v2'],resets:['sessions.v1'],legacy:[{from:'0.60.0',through:'0.66.9',format:'sessions.v1'}]},
   hooks:{path:'aiterm-mcp-{uid}/hooks',writes:'hooks.v1',reads:['hooks.v1'],legacy:[{from:'0.60.0',through:'0.66.9',format:'hooks.v1'}]}}}))
  for(const n of ['sessions','hooks']){await mkdir(d.f.root+'/'+d.volume+'/aiterm-mcp-'+process.getuid()+'/'+n,{recursive:true});await writeFile(d.f.root+'/'+d.volume+'/aiterm-mcp-'+process.getuid()+'/'+n+'/x',n)}
  const {stdout}=await d.f.run(['--no-pull'],d.worker),calls=(await d.f.calls()).slice(d.offset)
  assert.match(stdout,/^aiterm=preserved reset=sessions$/m)
  assert.equal(calls.some(c=>c.args[0]==='volume'&&c.args[1]==='create'||initialized(c)),false)
  const root=d.f.root+'/'+d.volume
  assert.equal(await readFile(root+'/aiterm-mcp-'+process.getuid()+'/hooks/x','utf8'),'hooks')
  await assert.rejects(stat(root+'/aiterm-mcp-'+process.getuid()+'/sessions'))
  const [stamp]=(await readdir(root+'/.bellteam-reset')).filter(n=>n!=='aiterm-state.log')
  assert.equal(await readFile(root+'/.bellteam-reset/'+stamp+'/aiterm-mcp-'+process.getuid()+'/sessions/x','utf8'),'sessions')
  assert.match(await readFile(root+'/.bellteam-reset/aiterm-state.log','utf8'),/ aiterm=preserved reset=sessions\n$/)
 }
 // Before the stop a binding mismatch takes today's reset: new generation, normal initialization, old backing untouched.
 for(const failure of ['writer','mount']){
  const {f,volume,worker,offset}=await setup(),extra={...worker}
  if(failure==='writer')extra.TEST_OTHER_VOLUME_USER='1'
  if(failure==='mount'){const r=JSON.parse(await readFile(f.root+'/runtime.json'));r.Mounts[0].Source='/vm/other/_data';await writeFile(f.root+'/runtime.json',JSON.stringify(r))}
  const {stdout}=await f.run(['--no-pull'],extra),saved=stdout.match(/^saved-compose=(.*)$/m)[1]
  assert.match(stdout,/^aiterm=reset reason=RESUME_PRESERVE_UNCONFIRMED$/m,failure)
  const plan=JSON.parse(await readFile(saved+'/resume-plan.json')),calls=(await f.calls()).slice(offset)
  assert.equal(plan.source_volume,volume);assert.notEqual(plan.state_volume,volume)
  assert.equal(JSON.parse(await readFile(saved+'/normal.json')).volumes['aiterm-state'].name,plan.state_volume)
  assert.ok(calls.some(c=>c.args[0]==='volume'&&c.args[1]==='create'&&c.args.at(-1)===plan.state_volume),failure)
  assert.ok(calls.some(initialized),failure)
  assert.equal(await readFile(f.root+'/'+volume+'/retained','utf8'),'native-state')
  assert.match(await readFile(f.root+'/'+plan.state_volume+'/.bellteam-reset/aiterm-state.log','utf8'),/ aiterm=reset reason=RESUME_PRESERVE_UNCONFIRMED\n$/,failure)
 }
 // After the stop a changed backing still refuses; the worker's existing --recover restarts the previous body on it.
 const late=await setup()
 await assert.rejects(late.f.run(['--no-pull'],{...late.worker,TEST_RECREATED:'1'}),e=>e.code===1&&/RESUME_PRESERVE_UNCONFIRMED/.test(e.stderr)&&/^aiterm=preserved /m.test(e.stdout))
 const lateCalls=(await late.f.calls()).slice(late.offset)
 assert.ok(lateCalls.some(c=>c.args[0]==='stop'))
 assert.equal(lateCalls.some(c=>c.args[0]==='volume'&&c.args[1]==='create'||initialized(c)||c.args.includes('up')),false)
 assert.equal(await readFile(late.f.root+'/'+late.volume+'/retained','utf8'),'native-state')
})


test('起動猶予後のhealthyを有限待機し、期限超過の失敗と保存世代を保持する',async t=>{
 const ready=await fixture(t);await ready.run([],{TEST_HEALTH_READY_AFTER:'180'});
 const up=(await ready.calls()).filter(c=>c.args.includes('up')&&!c.args.includes('-f')); // the module-installer service has its own up (-f module-installer.json)
 assert.equal(up.length,1);
 assert.equal(up[0].args[up[0].args.indexOf('--wait-timeout')+1],'300');
 const late=await fixture(t);await assert.rejects(late.run([],{TEST_HEALTH_READY_AFTER:'301'}),{code:58});
 assert.equal((await late.calls()).filter(c=>c.args.includes('up')).length,1);
 assert.ok(await readFile((await late.saved())+'/normal.json'));
})


test('bundled installer freezes the socket and starts the same image service after normal health',async t=>{
 const f=await fixture(t)
 await f.run()
 const saved=await f.saved(),normal=JSON.parse(await readFile(saved+'/normal.json')),backend=JSON.parse(await readFile(saved+'/module-installer.json'))
 const service=backend.services['module-installer']
 assert.equal(service.image,currentImage)
 assert.equal(backend.volumes.private.name,'fixture_state')
 assert.equal(normal.services.bellteam.volumes.find(v=>v.target==='/run/bellteam-updater').read_only,true)
 assert.equal(service.volumes.some(v=>v.type==='bind'),false)
 const calls=await f.calls(),ups=calls.filter(c=>c.args.includes('up'))
 assert.equal(ups.length,2)
 assert.equal(ups[0].compose,saved+'/normal.json')
 assert.equal(ups[1].args[ups[1].args.indexOf('-f')+1],saved+'/module-installer.json')
 const stop=calls.findIndex(c=>c.args.includes('run')&&c.args.includes('module-worker-termination'))
 const maintenance=calls.findIndex(c=>c.args.includes('state-maintenance')&&c.args.at(-1)==='prepare')
 assert.ok(stop>=0&&maintenance>stop)
 const failed=await fixture(t)
 await assert.rejects(failed.run([],{TEST_MODULE_UP_FAIL:'1'}),e=>e.code===1&&/MODULE_INSTALLER_START_FAILED/.test(e.stderr)&&!/BellTeamを起動しました/.test(e.stdout))
})

test('recover starts the previous module-installer that the forward run removed',async t=>{
 const f=await fixture(t,{server:true});await f.run();const saved=await f.saved(),before=(await f.calls()).length
 await f.run(['--recover',saved]);const ups=(await f.calls()).slice(before).filter(c=>c.args.includes('up'))
 assert.equal(ups.length,2)
 assert.equal(ups[0].compose,saved+'/previous-normal.json')
 assert.equal(ups[1].args[ups[1].args.indexOf('-f')+1],saved+'/previous-module-installer.json')
 assert.equal(JSON.parse(await readFile(saved+'/previous-module-installer.json')).services['module-installer'].image,oldImage)
})

test('container updater configures the final normal after health and survives independently; startup failure remains nonzero',async t=>{
 const f=await fixture(t);await f.run([],{TEST_CONTAINER_UPDATER:'1'})
 const saved=await f.saved(),normal=JSON.parse(await readFile(saved+'/normal.json'))
 const configured=JSON.parse(await readFile(f.root+'/configured-container-normal.json'))
 assert.deepEqual(configured,normal)
 const backend=JSON.parse(await readFile(saved+'/container-updater.json'))
 assert.equal(backend.services['container-updater'].image,currentImage)
 assert.equal(normal.services.bellteam.volumes.find(m=>m.target==='/run/bellteam-container-updater').read_only,true)
 const calls=await f.calls(),configuredAt=calls.findIndex(c=>c.args.includes('--configure'))
 const normalUp=calls.findIndex(c=>c.args.includes('up')&&c.compose===saved+'/normal.json')
 const containerUp=calls.findIndex(c=>c.args.includes('up')&&c.args.includes(saved+'/container-updater.json'))
 assert.ok(normalUp>=0&&configuredAt>normalUp&&containerUp>configuredAt)
 assert.ok(calls[containerUp].args.includes('--force-recreate'))
 assert.equal(calls.some(c=>c.args.includes('container-updater')&&(c.args.includes('stop')||c.args.includes('rm')&&!c.args.includes('run'))),false)
 const failed=await fixture(t)
 await assert.rejects(failed.run([],{TEST_CONTAINER_UPDATER:'1',TEST_CONTAINER_CONFIG_FAIL:'1'}),
  e=>e.code===1&&/CONTAINER_UPDATER_START_FAILED/.test(e.stderr)&&!/BellTeamを起動しました/.test(e.stdout))
 const failureCalls=await failed.calls(),failureSaved=await failed.saved()
 assert.ok(await readFile(failureSaved+'/normal.json'))
 assert.equal(failureCalls.some(c=>c.args.includes('up')&&c.args.includes(failureSaved+'/container-updater.json')),false)
})

test('public installer reads a previous Web-update generation from its selected root volume; foreign volume fails before stop',async t=>{
 for(const foreign of [false,true]){
  const f=await fixture(t,{server:true}),runtime=JSON.parse(await readFile(f.root+'/runtime.json'))
  const old=JSON.parse(await readFile(f.root+'/old.json'));old.services.bellteam.image=oldImage
  await writeFile(f.root+'/web-normal.json',JSON.stringify(old))
  runtime.Config.Image=oldImage
  runtime.Config.Labels['com.docker.compose.project.working_dir']='/vm/selected-project-container-updater/_data/installation/work'
  runtime.Config.Labels['com.docker.compose.project.config_files']=runtime.Config.Labels['com.docker.compose.project.working_dir']+'/.bellteam-compose.ABC123/normal.json'
  await writeFile(f.root+'/runtime.json',JSON.stringify(runtime))
  const env={TEST_WEB_UPDATE_SAVED:'1',...(foreign?{TEST_OLD_UPDATER_FOREIGN:'1'}:{})}
  if(foreign){
   await assert.rejects(f.run([],env),e=>e.code===1&&/SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED/.test(e.stderr))
   assert.equal((await f.calls()).some(c=>c.args[0]==='stop'),false)
  }else{
   await f.run([],env)
   const saved=await f.saved(),expected=structuredClone(old)
   expected.services.bellteam.labels={'fixture.$key':'literal $$KEEP'}
   assert.deepEqual(JSON.parse(await readFile(saved+'/previous-normal.json')),expected)
   const call=(await f.calls()).find(c=>c.args.includes('/app/scripts/read-container-update-normal.mjs'))
   assert.ok(call.args.includes('type=volume,source=selected-project-container-updater,target=/updater,readonly,volume-nocopy'))
  }
 }
})

test('container worker delegates runtime directory and canonical path access to fixed Docker helpers without writer bypass',async t=>{
 const f=await fixture(t);await mkdir(f.install+'/runtime')
 await f.run([],{TEST_CONTAINER_UPDATER:'1',BELLTEAM_CONTAINER_UPDATE_WORKER:'1'})
 const calls=await f.calls()
 assert.ok(calls.some(c=>c.args.some(a=>a==='type=bind,source='+f.install+'/runtime,target=/runtime')))
 const canonical=calls.find(c=>c.args.includes('/app/src/server-state-writers.mjs')&&c.args.at(-1)==='canonical')
 assert.ok(canonical?.args.includes('type=bind,source=/,target=/host,readonly'))
 assert.ok(calls.some(c=>c.args.includes('/app/src/server-state-writers.mjs')&&c.args.at(-1)==='verify'))
})


test('termination bridge installer runs fixed helper before maintenance and refuses uncertain proof before further stop',async t=>{
 const f=await fixture(t);await f.run([],{TEST_TERMINATION:'1'})
 const calls=await f.calls(),saved=await f.saved()
 const helper=calls.findIndex(c=>c.args.includes('run')&&c.args.includes('module-worker-termination'))
 const maintenance=calls.findIndex(c=>c.args.includes('state-maintenance')&&c.args.at(-1)==='prepare')
 assert.ok(helper>=0&&maintenance>helper)
 assert.equal(calls.some(c=>(c.args.includes('stop')||c.args.includes('rm'))&&c.args.includes('module-installer')),false)
 const model=JSON.parse(await readFile(saved+'/module-worker-termination.json'))
 const terminationCommand=model.services['module-worker-termination'].command // module-update-compose adds the private state-data path as the fourth argument
 assert.deepEqual(terminationCommand.slice(0,3),['selected-project',currentImage,'fixture_state'])
 assert.match(terminationCommand[3],/\/runtime\/server-only\/state-data$/u)
 assert.equal(model.services['module-worker-termination'].volumes.some(m=>m.target==='/var/run/docker.sock'),true)
 const failed=await fixture(t)
 await assert.rejects(failed.run([],{TEST_TERMINATION:'1',TEST_TERMINATION_FAIL:'1'}),e=>e.code===67&&/HOST_MODULE_TERMINATION_UNCONFIRMED/.test(e.stderr))
 const failedCalls=await failed.calls()
 assert.equal(failedCalls.some(c=>c.args.includes('state-maintenance')||c.args.includes('up')||c.args[0]==='stop'),false)
})


test('termination helper missing in selected image refuses without legacy stop fallback',async t=>{
 const f=await fixture(t)
 await assert.rejects(f.run([],{TEST_NO_TERMINATION:'1'}),e=>e.code===1&&/MODULE_WORKER_TERMINATION_UNAVAILABLE/.test(e.stderr))
 const calls=await f.calls()
 assert.equal(calls.some(c=>c.args.includes('state-maintenance')||c.args.includes('up')||c.args.includes('stop')||c.args[0]==='rm'),false)
})

test('旧installerがroot所有で作ったruntime/でも、server-onlyだけをDocker経由で作りこのユーザーへ渡して進む',async t=>{
 const f=await fixture(t);await mkdir(f.install+'/runtime')
 await writeFile(f.root+'/bin/mkdir','#!/bin/sh\nfor a; do case "$a" in */runtime/server-only) [ -d "$a" ] || exit 1;; esac; done\nexec /bin/mkdir "$@"\n',{mode:0o755})
 await f.run()
 const call=(await f.calls()).find(c=>c.args[0]==='run'&&c.args.some(a=>a.includes('chownSync("/runtime/server-only"')))
 assert.ok(call,'root fallback ran');assert.deepEqual(call.args.slice(-2),[String(process.getuid()),String(process.getgid())])
 assert.ok(call.args.includes('type=bind,source='+f.install+'/runtime,target=/runtime'))
})

test('COMPOSE_FILEで複数fileを使う旧設置は、配布compose.yamlを入れ替え、残りのfileと一緒に旧設定を証明する',async t=>{
 const f=await fixture(t,{server:true}),override=f.install+'/compose.override.yaml';await writeFile(override,'services: {}\n')
 const current=JSON.parse(await readFile(f.root+'/runtime.json'));
 current.Config.Labels['com.docker.compose.project.config_files']=f.install+'/compose.yaml,'+override
 await writeFile(f.root+'/runtime.json',JSON.stringify(current))
 const result=await f.run();assert.doesNotMatch(result.stderr,/PREVIOUS_MODEL_UNVERIFIED/)
 const render=(await f.calls()).find(c=>c.args.includes('--env-file')&&c.args.includes(override));assert.ok(render)
 assert.equal(render.args.filter(a=>a==='-f').length,2);assert.match(render.args[render.args.indexOf('-f')+1],/previous-compose\.yaml$/)
 // an override that is gone is refused before anything stops, and says what to do
 await rm(override);await writeFile(f.root+'/runtime.json',JSON.stringify(current))
 const before=(await f.calls()).length
 await assert.rejects(f.run(),e=>e.code===1&&e.stderr.includes('SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED')&&e.stderr.includes('まだ何も止めていません'))
 assert.equal((await f.calls()).slice(before).some(c=>c.args[0]==='stop'),false)
})

test('表示するportは、実際に公開されたport番号に合わせる',async t=>{
 const f=await fixture(t),result=await f.run(['--no-pull'],{TEST_ENDPOINT:'0.0.0.0:18893'})
 assert.match(result.stdout,/http:\/\/localhost:18893/);assert.match(result.stdout,/LANアドレスの18893番/);assert.doesNotMatch(result.stdout,/18891/)
})
