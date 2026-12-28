const fs = require('node:fs');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const action = process.argv[2];
if (action === 'guard') {
  const lines = fs.readFileSync('/proc/self/mountinfo','utf8').trim().split('\n');
  for (const [path,dev,mode] of [['/data',process.env.PHOTOS,'rw'],['/external',process.env.DOCS,'ro']]) {
    const mounts = lines.map(l=>l.split(' ')).filter(r=>r[4]===path);
    assert.equal(mounts.length,1);
    const [row] = mounts;
    assert.equal(row[2],dev);
    assert.equal(row[3],'/');
    assert(row[5].split(',').includes(mode));
    assert(row.join(' ').includes(' - fuse.tierfs TierFS '));
    fs.statfsSync(path);
  }
  process.exit(0);
}
const sharp = require('/usr/src/app/server/node_modules/sharp');
const digest = b=>crypto.createHash('sha256').update(b).digest('hex');
const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const host='http://127.0.0.1:2283/api';
const login={email:'fixture@example.com',password:process.env.LAB_PASSWORD};
let headers={};
async function api(path,method='GET',body) {
  const json=body && !(body instanceof FormData);
  const res = await fetch(host+path,{headers:{...headers,...(json?{'content-type':'application/json'}:{})},
      method,body:json?JSON.stringify(body):body,signal:AbortSignal.timeout(20000)});
  if(!res.ok) throw Error(path+' HTTP '+res.status+' '+(await res.text()).slice(0,170));
  if (res.status === 204) return;
  if (res.headers.get('content-type')?.includes('application/json'))return res.json();
  return Buffer.from(await res.arrayBuffer());
}
async function image(i) {
  return sharp({create:{width:1440,height:920,channels:3,background:{r:11+i,g:60,b:75}}})
    .composite([{input:Buffer.from('<svg width="720" height="480"><circle cx="300" cy="200" r="'+(40+i)+'" fill="orange"/></svg>')}])
    .jpeg().toBuffer();
}
async function upload(i) {
  const raw=await image(i), name='试验-'+i+'.jpg';
  const body=new FormData();
  for (const field of ['fileCreatedAt','fileModifiedAt'])body.set(field,'2026-01-01T00:00:00.000Z');
  body.set('assetData',new Blob([raw],{type:'image/jpeg'}),name);
  const {id}=await api('/assets','POST',body);
  const info=await api('/assets/'+id);
  const restored=await api('/assets/'+id+'/original');
  assert.equal(digest(raw),digest(restored));
  return {id,sha:digest(raw),path:info.originalPath};
}
async function verify(row){
  const base='/assets/'+row.id;
  assert.equal(digest(await api(base+'/original')),row.sha);
  for(let j=0;j<40;j++){
    try {
      const thumb=await api(base+'/thumbnail?size=thumbnail');
      assert((await sharp(thumb).metadata()).width>0);
      return;
    } catch(e) { if(j===39)throw e;await wait(500); }
  }
}
async function main(){
  if(action==='seed')return process.stdout.write(await image(55));
  if(action==='init')await api('/auth/admin-sign-up','POST',{...login,name:'Experiment'});
  const user=await api('/auth/login','POST',login);
  headers={Authorization:'Bearer '+user.accessToken};
  if(action==='library'){
    assert.throws(()=>fs.writeFileSync('/external/forbidden','test'),e=>e.code==='EROFS');
    let lib=(await api('/libraries')).find(l=>l.name==='Inspection');
    lib??=await api('/libraries','POST',{ownerId:user.userId,name:'Inspection',importPaths:['/external']});
    await api('/libraries/'+lib.id+'/scan','POST',{});
    for(let i=0;i<35;i++){
      const {assets}=await api('/search/metadata','POST',{libraryId:lib.id});
      const hit=assets.items.find(item=>item.originalPath.endsWith('外部照片.jpg'));
      if(hit){await verify({id:hit.id,sha:digest(await image(55))});return console.log('external OK',assets.items.length)}
      await wait(700);
    }
    throw Error('external scan failed');
  }
  if(action==='verify'){
    const rows=JSON.parse(fs.readFileSync(0,'utf8'));
    await Promise.all(rows.map(verify));
    return console.log('verified originals + thumbnails',rows.length);
  }
  const rows=[];
  for(let j=0;j<12;j+=3)rows.push(...await Promise.all([j,j+1,j+2].map(upload)));
  assert.equal(new Set(rows.map(r=>r.id)).size,12);
  await Promise.all(rows.map(verify));
  console.log(JSON.stringify(rows));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
