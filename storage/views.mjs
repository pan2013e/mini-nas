import fs from "node:fs";
import { execFileSync, execFile } from "node:child_process";
import { createHash } from "node:crypto";

const mounts = new Map();
// One private lease per container. No SMB listener exists during preflight.
// The first full signature check arms the live deadline for all views together.
const lease = "/run/samba/tier.lease";
let created=false,armed=false;
export function confirmViews(){
  if(!created)return;
  if(!armed){
    fs.writeFileSync(lease,"1",{flag:"a"});
    armed=true;
  }else {
    const now=new Date();
    fs.utimesSync(lease,now,now);
  }
}
let mountTable;
export function beginScan(){ mountTable=undefined; }
function mounted(path,type,create){
  if(create || !mountTable) mountTable=fs.readFileSync("/proc/mounts","utf8");
  if(!mountTable.includes(" "+path+" fuse."+type+" ")) throw Error("view unavailable");
  if(create)mounts.set(path,type);
}
export async function unmountViews(){
  const deadline=Date.now()+30000;
  const pending = [...mounts.keys()];
  const delay=()=>new Promise(r=>setTimeout(r,100));
  const unmount=path=>new Promise(resolve=>execFile("/bin/umount",[path],
    {timeout:3000},err=>resolve(!err)));
  while(Date.now()<deadline){
    const table=fs.readFileSync("/proc/mounts","utf8");
    const active=pending.filter(p=>table.includes(" "+p+" fuse."));
    await Promise.all(active.slice(0,8).map(unmount));
    const remaining=fs.readdirSync("/proc").some(pid=>{
      if(!/^\d+$/.test(pid))return false;
      try{
        const cmd=fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\0");
        return ["/usr/bin/tierfs","/usr/bin/unionfs"].includes(cmd[0]) &&
          cmd.some(a=>mounts.has(a));
      }catch{return false;}
    });
    if(!active.length&&!remaining){mounts.clear();return true;}
    await delay();
  }
  return false;
}
// OrbStack can briefly report ENOENT across an atomic host rename. Only
// reopen this single file. Never reuse an earlier lease or retry invalid data.
export function readGuard(read = fs.readFileSync) {
  for (let i = 0; ; ++i) {
    try {
      return JSON.parse(read("/guard/check.json", "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT" || i >= 3) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function checkLease(bindings, guard, now = Date.now() / 1000) {
  if (
    !Number.isInteger(guard.at) ||
    now - guard.at > 95 ||
    now < guard.at - 5 ||
    !bindings.planHash ||
    bindings.planHash !== guard.planHash ||
    !Object.keys(bindings.volumes).length
  )
    throw Error("expired or changed host approval");
  const ids = new Set();
  for (const key of Object.keys(bindings.volumes)) {
    const uuid = bindings.uuids[key];
    if (!uuid || ids.has(uuid) || guard.volumes[key] !== uuid)
      throw Error("volume offline or replaced");
    ids.add(uuid);
  }
}

// Run only at mount, before admitting clients. Make sure a disk-only parent
// cannot make unionfs direct subsequent creates to the slower branch.
function scaffold(hot, cold, lazy, depth = 0) {
  if (depth > 64) throw Error("directory depth");
  const names = new Map();
  for (const root of [hot, cold].filter(Boolean)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const id = entry.name.normalize("NFC").toLowerCase();
      if (!entry.isDirectory() && !entry.isFile())
        throw Error("unsupported file type");
      const prior = names.get(id);
      if (
        prior &&
        (prior.name !== entry.name ||
          !entry.isDirectory() ||
          !prior.isDirectory())
      )
        throw Error("layer conflict");
      names.set(id, entry);
    }
  }
  for (const entry of names.values()) {
    if (!entry.isDirectory()) continue;
    const { name } = entry;
    const src = cold + "/" + name,
      dst = hot + "/" + name;
    if (!fs.existsSync(src) || !fs.lstatSync(src).isDirectory()) continue;
    if (!hot || !fs.existsSync(dst)) {
      if (lazy) { scaffold(null,src,lazy,depth+1); continue; }
      const info = fs.lstatSync(src);
      fs.mkdirSync(dst, { mode: 0o700 });
      fs.chownSync(dst, info.uid, info.gid);
      fs.chmodSync(dst, info.mode & 0o770);
    }
    scaffold(dst, src, lazy, depth + 1);
  }
}

// Only the separately built, version-matched runtime contains this module.
export const nameHints = fs.existsSync("/usr/lib/samba/vfs/tiernames.so");

export function view(name, hot, cold, create, minBytes=0, volumeKeys=[], bindings={}) {
  const id = createHash("sha256").update(name).digest("hex");
  const state = "/work/tierfs-" + id;
  if (bindings.stageDriver === "tierfs") {
    const path = "/run/samba/tier-" + id;
    if (bindings.appViews?.[id]) {
      // The publisher owns recovery, leases, locks and unmount. Never open
      // a second TierFS writer for this directory.
      mounted(path, "tierfs", false);
      fs.statfsSync(path);
      return path;
    }
    if (create) {
      if (fs.existsSync("/work/rename-" + id) ||
          fs.readdirSync("/work").some(n => n.startsWith("incomplete-")))
        throw Error("resolve legacy transaction or partial write first");
      if (!Number.isSafeInteger(minBytes) || minBytes < 0 || minBytes % 1048576)
        throw Error("invalid free space threshold");
      const second = cold || "/run/samba/empty-" + id;
      if (!cold && create !== "mount") fs.mkdirSync(second, { mode: 0o700 });
      const managed=process.env.STORAGE_PROFILE==="approved";
      if (!managed) fs.mkdirSync(state, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(state).isDirectory()) throw Error("unsafe TierFS state");
      if (create !== "mount") fs.mkdirSync(path, {mode: 0o700});
      const env = { PATH: "/usr/bin:/bin", TIER_CACHE_ID: volumeKeys[0],
        TIER_TELEMETRY: bindings.tierTelemetry === true ? "1" : "0",
        TIER_PASSTHROUGH: "read" };
      if (nameHints) env.TIER_NAME_HINTS = "1";
      env.TIER_SMB_CASE = "1";
      if (cold) env.TIER_DATA_ID = volumeKeys[1];
      else env.TIER_SINGLE = "1";
      const key = createHash("sha256").update(JSON.stringify([name,hot,cold,volumeKeys])).digest("hex");
      if (managed) {
        const record=fs.lstatSync(state+"/binding");
        if (!record.isFile() || record.nlink!==1 || record.size!==64 ||
            fs.readFileSync(state+"/binding","utf8")!==key)
          throw Error("missing or changed TierFS binding");
        env.TIER_REQUIRE_BINDING="1";
      }
      const args = [hot,second,state,path,key,String(minBytes/1048576),
        String(bindings.settleSeconds ?? 600),"0",String(bindings.moveMiB ?? 64),"100"];
      const idle=bindings.settleSeconds ?? 600;
      if (!Number.isInteger(idle) || idle<1 || idle>86400) throw Error("invalid idle time");
      if (create !== "mount") {
        if (["rename","publish","replace"].some(f => fs.existsSync(state+"/"+f)))
          execFileSync("/usr/bin/tierfs", args, {env:{...env,TIER_RECOVER_ONLY:"1"},timeout:120000});
        try {
          execFileSync("python3", ["-B","/storage/tiercheck.py",hot,second], {timeout:120000});
        } catch (e) {
          // Only a recognized namespace conflict can be scoped to one share.
          if (e.status === 42 && create === "preflight") return null;
          throw e;
        }
        if (create === "preflight") return hot;
      }
      if (process.env.STORAGE_PROFILE === "approved") {
        checkLease(bindings,readGuard());
        if(!created){
          fs.writeFileSync(lease,"",{mode:0o600,flag:"wx"});
          created=true;
        }
        env.TIER_HOST_LEASE=lease;
        env.TIER_STARTING="1";
      }
      execFileSync("/usr/bin/tierfs", args, {env:{...env,TIER_BACKGROUND:"1"},timeout:120000,stdio:"inherit"});
    }
    mounted(path,"tierfs",create);
    return path;
  }
  if (bindings.stageDriver !== undefined && bindings.stageDriver !== "unionfs")
    throw Error("unknown storage driver");
  if (create && fs.existsSync(state) && fs.readdirSync(state).some(f =>
      f === "rename" || f === "publish" || f === "replace" || f.startsWith("incomplete-")))
    throw Error("resolve TierFS state before rollback");
  const path = "/run/samba/union-" + id;
  if (create) {
    if(!Number.isSafeInteger(minBytes)||minBytes<0)throw Error("invalid free space threshold");
    const env = { ...process.env, MINI_CACHE: hot, MINI_COLD: cold || "",
      MINI_GATE: "/run/samba/gate-"+id, MINI_JOURNAL:"/work/rename-"+id,
      MINI_LOW_BYTES:String(minBytes), MINI_COLD_TOKEN:volumeKeys[1] ?? "",
      MINI_BINDING:createHash("sha256").update(JSON.stringify([name,hot,cold,volumeKeys])).digest("hex") };
    if (cold) {
      // Verify the two branches before any scaffolding can obscure an intent.
      execFileSync("/usr/bin/mini-replay",[],{env,timeout:15000,stdio:"ignore"});
      scaffold(hot,cold,minBytes>0);
    }
    fs.mkdirSync(path, { mode: 0o700 });
    execFileSync(
      "/usr/bin/unionfs",
      [
        "-o",
        (cold ? "modules=nasgate,direct_io," : "") +
          "allow_other,default_permissions,gid=100,preserve_branch,hide_meta_files,attr_timeout=0,entry_timeout=0",
        hot + "=RW" + (cold ? ":" + cold + "=RW" : ""),
        path,
      ],
      {
        timeout: 10000,
        stdio: "ignore",
        env,
      },
    );
  }
  mounted(path,"unionfs",create);
  if (cold && !create) {
    const gate=fs.statSync("/run/samba/gate-"+id);
    if(gate.size>=32 && Date.now()-gate.mtimeMs>15000)
      throw Error("interrupted publication needs recovery");
  }
  return path;
}
