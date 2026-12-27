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
function scaffold(hot, cold, depth = 0) {
  if (depth > 64) throw Error("directory depth");
  const names = new Map();
  for (const root of [hot, cold]) {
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
    if (!fs.existsSync(dst)) {
      const info = fs.lstatSync(src);
      fs.mkdirSync(dst, { mode: 0o700 });
      fs.chownSync(dst, info.uid, info.gid);
      fs.chmodSync(dst, info.mode & 0o770);
    }
    scaffold(dst, src, depth + 1);
  }
}

export function view(name, hot, cold, create) {
  const id = createHash("sha256").update(name).digest("hex");
  const path = "/run/samba/union-" + id;
  if (create) {
    if (cold) scaffold(hot, cold);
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
        env: { ...process.env, MINI_CACHE: hot, MINI_COLD: cold || "", MINI_GATE: "/run/samba/gate-" + id },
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
