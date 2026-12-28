// Only the storage controller can publish a source. A browser can request a
// logical directory and access mode, never a host path, device or volume.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
const sha = s => createHash('sha256').update(s).digest('hex');
const slotName = /^[a-z][a-z0-9-]{0,30}$/;
function requireMount(ok, reason="挂载配置无效") {
  if (!ok) throw Object.assign(Error(reason),{safe:true});
}

export function registry(containers, project, path='/host-stats/app-storage') {
  const result=[];
  if (!project) return result;
  for (const c of containers) {
    const labels=c.Labels||{}, key=labels["mini-nas.view"];
    if (!/^[0-9a-f]{64}$/.test(key) || labels["mini-nas.protected"]!=="true" ||
        labels["com.docker.compose.project"]!==project ||
        labels["com.docker.compose.service"]!=="storage-"+key.slice(0,20) ||
        c.State!=="running" || !/\(healthy\)/.test(c.Status)) continue;
    try {
      const file=join(path,key,"status.json");
      const stat=fs.lstatSync(file), age=Date.now()-stat.mtimeMs;
      if(!stat.isFile()||stat.size>2048||age < -2000||age>6500)continue;
      const r=JSON.parse(fs.readFileSync(file,"utf8"));
      const base=c.Mounts.find(m=>m.Destination==="/publish"&&m.Type==="bind"&&m.Propagation==="rshared")?.Source;
      const report=c.Mounts.find(m=>m.Destination==="/report"&&m.Type==="bind")?.Source;
      if(!base?.startsWith("/")||!base.endsWith("/storage-runtime/views/"+key)||
         /[\0\r\n$,]/.test(base)||report!==join(base,"../../..","stats/app-storage",key)||
         !r.ready||sha(r.name)!==key||r.key!==key||!["ro","rw","apps"].includes(r.access)||
         !/^[0-9a-f]{24}$/.test(r.epoch)||!/^\d+:\d+$/.test(r.device)||
         !/^[a-f0-9]{64}$/.test(r.binding))continue;
      result.push({...r,base,cid:c.Id});
    } catch { /* Missing or stale publishers are never offered to an app. */ }
  }
  return result;
}

export function choices(t) {
  // Slots are template-owned. The default secondary target stays below /mnt.
  const main=t.allowShare===true && t.volume ? [{slot:'data',target:t.volume,readonly:!!t.readonly}] : [];
  requireMount(Array.isArray(t.mountTargets??[]));
  const slots=[...main,...(t.mountTargets??[])];
  for(const s of slots){
    requireMount(s && typeof s.slot==="string" && typeof s.target==="string" && s.target.length<=180 && slotName.test(s.slot) && /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(s.target)
      && !/^\/(dev|run|tmp|proc|sys|etc|boot|bin|lib|sbin|nas-entry)(\/|$)/.test(s.target));
  }
  requireMount(new Set(slots.map(s=>s.slot)).size===slots.length);
  return slots;
}

export function bindings(t,s,views) {
  const mounts=s.mounts??[];
  requireMount(Array.isArray(mounts)&&mounts.length<=8);
  const seen=new Set(), slots=choices(t);
  return mounts.map(m=>{
    requireMount(m && typeof m==="object" && !Array.isArray(m) &&
       Object.keys(m).length===3 && Object.keys(m).every(k=>["share","slot","access"].includes(k))
       && ["ro","rw"].includes(m.access) && typeof m.share==="string" && typeof m.slot==="string" && slotName.test(m.slot));
    requireMount(!seen.has(m.slot),"挂载位置重复");
    seen.add(m.slot);
    const slot=slots.find(v=>v.slot===m.slot) ||
       (m.slot!=="data"?{target:"/mnt/"+m.slot}:null);
    requireMount(slot, "此模板必须使用独立数据卷");
    const matches=views.filter(v=>v.name===m.share);
    requireMount(matches.length===1,"共享未就绪或尚未授权 Docker");
    const view=matches[0];
    requireMount(m.access==="ro"||(!slot.readonly&&view.access!=="ro"),"该目录或模板仅允许只读");
    return {...m,target:slot.target,view};
  });
}

export function attach(doc,t,s,views) {
  const list=bindings(t,s,views);
  if (!list.length) return doc;
  const svc=doc.services.app;
  const args=svc.entrypoint||svc.command;
  requireMount(Array.isArray(args)&&args.length>0,"该模板未声明可用的启动命令");
  const guard=["/nas-entry"], volumes=[...(svc.volumes||[])];
  const mount=(source,target,ro)=>{
    requireMount(!volumes.some(x=>x.target===target||x.target.startsWith(target+"/")||
       target.startsWith(x.target+"/")),"挂载路径重叠");
    volumes.push({type:"bind",source,target,read_only:ro,bind:{create_host_path:false,propagation:"rprivate"}});
  };
  mount(list[0].view.base+"/entry","/nas-entry",true);
  for(const {view,slot,target,access} of list) {
    const child=view.access==="apps"?"/"+doc.name+"/"+slot:"";
    mount(view.base+"/view"+child,target,access==="ro");
    guard.push(target,view.device,access);
  }
  svc.entrypoint=[...guard,"--",...args];
  if (!t.nginx)delete svc.command;
  svc.group_add=["100"];
  svc.volumes=volumes;
  // Compose must not restart a failed consumer on an empty or stale mount.
  // The broker reconciles a new generation only after provider readiness.
  // The original Compose labels object is shared by the container,
  // network and volume. Never attach a transient epoch to durable resources.
  svc.labels={...svc.labels};
  svc.labels["mini-nas.views"]=list.map(({view})=>view.key+"."+view.epoch).join(",");
  svc.labels["mini-nas.bindings"]=list.map(({view})=>view.binding+"."+view.access).join(",");
  return doc;
}

// A revision can be reconciled on a new device, but never on a new source.
// The short-lived preview ticket still hashes the *entire* concrete document.
export function stable(doc) {
  if (!doc.services.app.labels["mini-nas.views"])return doc;
  const copy=structuredClone(doc), svc=copy.services.app;
  delete svc.labels["mini-nas.views"];
  for(let i=2;i<svc.entrypoint.indexOf("--");i+=3)svc.entrypoint[i]="<device>";
  return copy;
}

export function volumes(vols,all) {
  return vols.map(v=>{
    const native=v.Driver==="local"&&!Object.keys(v.Options||{}).length;
    const users=all.flatMap(c=>(c.Mounts||[]).filter(m=>m.Type==="volume"&&m.Name===v.Name)
      .map(m=>({container:c.Names[0].slice(1),target:m.Destination,access:m.RW?"rw":"ro"})));
    return {name:v.Name,driver:v.Driver,native,location:native?v.Mountpoint:null,users};
  });
}
