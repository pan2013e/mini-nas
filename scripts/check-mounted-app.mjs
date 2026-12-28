import http from 'node:http';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {deployer} from '/app/deployer.mjs';
import {setTimeout as pause} from 'node:timers/promises';
const Z='/lab';
const [,project]=readFileSync(Z+'/ready','utf8').split('\n');
assert.match(project,/^lab-web-[a-f0-9]{12}$/);
process.env.CONSOLE_PROJECT=project;
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
const state=Z+'/integration-'+project;
mkdirSync(state,{recursive:true});
const prefix='labapp-'+project.slice(-10);
const cfg=state+'/catalog.json';
writeFileSync(cfg,JSON.stringify({enabled:true,prefix}));
const api=(method,path)=>new Promise((resolve,reject)=>{
 if(method!=='GET'){
  const id=path.split('/')[2];
  assert.match(id,/^[a-f0-9]{64}$/);
  assert([prefix+'-app',prefix+'-cache'].includes(docker('inspect',id,'--format','{{index .Config.Labels "com.docker.compose.project"}}')));
 }
 const req=http.request({socketPath:'/var/run/docker.sock',path:'/v1.47'+path,method},res=>{
  let out='';res.on('data',b=>out+=b);res.on('end',()=>res.statusCode<300?resolve(out?JSON.parse(out):null):reject(new Error('Docker '+res.statusCode)));
 });req.on('error',reject);req.end();
});
const app=deployer(api,{protectedProjects:[],allow:[]},state,cfg,'/host-stats/app-storage');
const list=()=>app.handle({op:'inventory'});
const inv=await list();
console.log('shares',inv.shares);
assert.equal(inv.shares.length,2);
const name=prefix+'-app';
const port=26100+parseInt(project.slice(-3),16)%2000;
const spec={template:'static',name:'app',port,scope:'local',cpu:0.5,memory:128,restart:'unless-stopped',timezone:'UTC',
 mounts:[{share:'AppData',slot:'cache',access:'rw'},{share:'Photos',slot:'data',access:'ro'}]};
const row=async()=>(await list()).records.find(x=>x.project===name);
const action=async(op,other={})=>{
 const r=await row();
 const opts=r?{project:name,revision:r.rev}:{};
 return app.handle({op,...opts,...other});
};
const exec=cmd=>docker('exec',name,'sh','-ec',cmd);
const pv=await action('preview',{spec});
assert(pv.compose.services.app.volumes.every(m=>m.type==='bind'&&m.bind.create_host_path===false));
if(!await row())console.log(await action('create',{spec,proof:pv.proof}));

console.log(exec('id; ls -l /mnt/cache; ls -ld /usr/share/nginx/html;umask 007;echo hello >/mnt/cache/bar; cat /mnt/cache/bar;! touch /usr/share/nginx/html/impossible'));
assert.equal(exec('test -s /usr/share/nginx/html/index.html;cat /mnt/cache/bar'),'hello');
console.log('PASS app access, public file uploaded by isolated SMB3');
const changeMode=async(access)=>{
 await action('unlock');
 const changed=structuredClone(spec);
 changed.mounts[0].access=access;
 const {proof}=await action('preview',{spec:changed});
 await action('update',{spec:changed,proof});
 assert.equal((await row()).locked,true);
};
await changeMode('ro');
assert.equal(exec('! touch /mnt/cache/denied; cat /mnt/cache/bar'),'hello');
await changeMode('rw');
assert.equal(exec('echo again >>/mnt/cache/bar;cat /mnt/cache/bar'),'hello\nagain');
console.log('PASS broker permission changes, no data loss');
const cache={...spec,name:"cache",port:port+1,template:"valkey",mounts:[{...spec.mounts[0],slot:"backup"}]};
const db=prefix+"-cache";
const dbTicket=await app.handle({op:"preview",spec:cache});
assert.equal(dbTicket.compose.services.app.volumes[0].type,"volume");
await app.handle({op:"create",spec:cache,proof:dbTicket.proof});
const actual=(await list()).volumes.find(v=>v.name===db+"-data");
const volumeTime=docker("volume","inspect",db+"-data","--format","{{.CreatedAt}}");
assert(actual.native && actual.users.some(x=>x.container===db&&x.target==="/data") && actual.location.startsWith("/"));
assert.equal(docker("exec",db,"valkey-cli","SET","key","value"),"OK");
console.log("PASS actual independent Valkey native volume plus private backup");
const {Name:storage}=JSON.parse(docker('inspect',project+'-storage-0f51ad6a69cbfd63dd0f-1'))[0];
const original=docker('inspect',name,'--format','{{.Id}}');
const files=docker('inspect',project+'-files-1','--format','{{.Id}}');
const provider=storage.slice(1);
assert.equal(provider,project+'-storage-0f51ad6a69cbfd63dd0f-1');
await pause(1700);
let transfer;
for (let i=0;i<6;i++) {
  transfer=JSON.parse(docker("exec",provider,"python3","-B","/storage/online.py","now"));
  console.log("mover",transfer);
  if(transfer.AppData.moved===1 || !transfer.AppData.recent)break;
  await pause(600);
}
assert.equal(transfer.AppData.moved,1);
assert.equal(exec("cat /mnt/cache/bar"),"hello\nagain");
console.log('crash appdata only');
docker('exec',provider,'sh','-ec','kill -KILL $(pidof tierfs)');
await pause(500);
await app.reconcile();
console.log('initial pause sample',(await row()).paused);
for(let n=0;n<50;n++){
 await pause(600);await app.reconcile();
 if((await row()).pending)throw Error('rebuild pending');
 if((await list()).records.every(r=>!r.paused&&!r.pending)&&docker('inspect',name,'--format','{{.Id}}')!==original)break;
}
assert.notEqual(docker('inspect',name,'--format','{{.Id}}'),original);
assert.equal(exec('cat /mnt/cache/bar'),'hello\nagain');
assert.equal(files,docker('inspect',project+'-files-1','--format','{{.Id}}'));
console.log('PASS crash recovery and isolated SMB container');

assert.equal(docker("exec",db,"valkey-cli","GET","key"),"value");
assert.equal(volumeTime,docker("volume","inspect",db+"-data","--format","{{.CreatedAt}}"));
console.log('PASS persisted Valkey data and fresh grants after remount');
