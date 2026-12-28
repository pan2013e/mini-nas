import test from 'node:test';
import assert from 'node:assert/strict';
import {compile,catalog} from '../app/launch.mjs';
import {stable,volumes} from '../app/mounts.mjs';
import {validate} from '../app/shares.mjs';
const cat=catalog({enabled:true},{}), id='a'.repeat(24);
const app={template:'static',name:'demo',scope:'local',cpu:1,memory:256,timezone:'UTC',port:22000,restart:'no'};
const slot={slot:'config',access:'rw',share:'AppData'};
const primary={slot:'data',access:'ro',share:'Photos'};
const source={name:'AppData',key:'a',binding:'1',base:'/approved',device:'0:1',epoch:'a',access:'apps'};
const views=[source,{...source,key:'b',name:'Photos',access:'ro',base:'/photos'}];
const make=(mounts,extra={},v=views)=>compile(cat,{...app,...extra,mounts},id,v);
test('private folders, fixed binds, runtime native volumes and read-only roles',()=>{
 const doc=make([slot,primary]), svc=doc.services.app;
 assert(!doc.volumes);
 assert.equal(svc.volumes[1].source,'/approved/view/console-app-demo/config');
 assert.equal(svc.volumes[2].target,'/usr/share/nginx/html');
 assert(svc.volumes[2].read_only);
 assert(svc.volumes.every(x=>x.bind.create_host_path===false&&x.bind.propagation==='rprivate'));
 assert.equal(svc.entrypoint[0],'/nas-entry');
 const cache=make([slot],{template:'valkey'});
 assert.equal(cache.services.app.volumes[0].type,'volume');
 assert.deepEqual(cache.volumes,make([],{template:'valkey'}).volumes);
 assert.deepEqual(cache.networks,make([],{template:'valkey'}).networks);
 assert.equal(make([]).services.app.volumes[0].type,'volume');
 for (const mounts of [[slot,slot],[{...slot,slot:'../etc'}],[{...slot,slot:['config']}],[{...slot,source:'/etc'}],
    [{...slot,share:'Other'}],[{...slot,access:'owner'}],[{...primary,access:'rw'}],
    [{...slot,slot:'data'}],[{...slot,slot:'x\ny'}]])assert.throws(()=>make(mounts));
 assert.throws(()=>make([primary],{template:'valkey'}));
 assert.throws(()=>make([slot],{},[]));
});
test('only fresh generation and device number can change during reattachment',()=>{
 const doc=make([slot]), again=make([slot],{},[{...source,device:'0:2',epoch:'b'}]);
 assert.notDeepEqual(doc,again);
 assert.deepEqual(stable(doc),stable(again));
 for(const change of [{binding:'b'},{access:'rw'},{base:'/redirected'}])
   assert.notDeepEqual(stable(doc),stable(make([slot],{},[{...source,...change}])));
});
test('runtime grouping is display only, use actual volume and engine mountpoint',()=>{
 const volume={Driver:'local',Name:'dbvol',Mountpoint:'/docker/dbvol/_data'};
 const c={Names:['/db'],Mounts:[{Name:'dbvol',Type:'volume',Destination:'/var/lib/db',RW:true}]};
 const [r]=volumes([volume],[c]);
 assert.equal(r.location,volume.Mountpoint);
 assert.equal(r.users[0].container,'db');
 assert.equal(volumes([{...volume,Options:{type:'bind'}}],[c])[0].native,false);
});
test('SMB permissions and Docker grants are independent and private app data cannot be exported',()=>{
 const a={name:'AppData',mode:'ssd',size:2,exportSMB:false,rw:'',ro:'',dockerAccess:'apps'};
 assert.equal(validate([a])[0].dockerAccess,'apps');
 assert.throws(()=>validate([{...a,exportSMB:true,rw:'test'}]));
 assert.throws(()=>validate([{...a,dockerAccess:'bogus'}]));
 assert.equal(validate([{...a,mode:'stage',hour:6,minFreeGiB:2}])[0].minFreeGiB,2);
});
