import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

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

export function view(name, hot, cold, create, minBytes=0, volumeKeys=[]) {
  const id = createHash("sha256").update(name).digest("hex");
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
  if (
    !fs
      .readFileSync("/proc/mounts", "utf8")
      .includes(" " + path + " fuse.unionfs ")
  )
    throw Error("view unavailable");
  if (cold && !create) {
    const gate=fs.statSync("/run/samba/gate-"+id);
    if(gate.size>=32 && Date.now()-gate.mtimeMs>15000)
      throw Error("interrupted publication needs recovery");
  }
  return path;
}
