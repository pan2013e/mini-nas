// Standalone Samba worker. No web endpoint, Docker
// socket, implicit exports, host paths from the browser or disk creation.
import { nameHints, checkLease, readGuard, view, beginScan, confirmViews, unmountViews } from "./views.mjs";
import fs from "node:fs";
import { networkInterfaces } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { render, validate } from "../app/shares.mjs";

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

export function volume(root, id) {
  check(/^[a-f0-9]{32}$/.test(id), "invalid volume token");
  const dir = fs.lstatSync(root);
  check(dir.isDirectory() && fs.realpathSync(root) === root, "unsafe mount");
  const marker = root + "/.mini-nas-volume";
  const stat = fs.lstatSync(marker);
  check(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size <= 64 &&
      fs.readFileSync(marker, "utf8").trim() === id,
    "wrong mounted volume",
  );
  return dir.dev + ":" + dir.ino;
}

function directory(root, name) {
  const path = resolve(root, name);
  const stat = fs.lstatSync(path);
  check(
    path.startsWith(root + "/") &&
      stat.isDirectory() &&
      fs.realpathSync(path) === path &&
      stat.dev === fs.statSync(root).dev,
    "unsafe folder",
  );
  return path;
}

// Require both a valid Samba identity and an explicit, stable UID mapping.
function identities() {
  const text = execFileSync("pdbedit", ["-Lv"], {
    encoding: "utf8",
    timeout: 5000,
  });
  const passwd = fs
    .readFileSync("/etc/passwd", "utf8")
    .split("\n")
    .map((s) => s.split(":"));
  const enabled = new Set();
  for (const block of text.split(/^Unix username:\s*/m).slice(1)) {
    const name = block.split("\n")[0].trim();
    const flags = block.match(/Account Flags:\s*\[([^\]]+)\]/);
    const entry = passwd.find((line) => line[0] === name);
    if (
      flags &&
      !flags[1].includes("D") &&
      entry &&
      Number(entry[2]) >= 20000 &&
      Number(entry[2]) < 60000 &&
      entry[6] === "/sbin/nologin"
    )
      enabled.add(name);
  }
  return enabled;
}

export function compile(
  plan,
  bindings,
  members,
  base = "/volumes",
  options = {},
) {
  check(
    Number.isSafeInteger(plan.revision) &&
      plan.revision >= 0 &&
      bindings.approvedRevision === plan.revision,
    "unapproved policy revision",
  );
  check(
    Number.isInteger(bindings.cacheGiB) && bindings.cacheGiB > 0,
    "invalid budget",
  );
  const rows = validate(plan.shares, bindings.cacheGiB);
  const active = [];
  const paths = new Map(),
    seen = new Set(),
    fingerprints = new Map();
  for (const row of rows.filter((r) => r.exportSMB)) {
    if (options.excluded?.has(row.name)) continue;
    const filter = (value) =>
      value
        .split(", ")
        .filter((u) => members.has(u))
        .join(", ");
    const rw = filter(row.rw),
      ro = filter(row.ro);
    if (!rw && !ro) continue;
    // Do not publish half the namespace while the merged view is unverified.
    check(
      row.mode !== "stage" || options.union,
      "staged SMB requires a verified unified view",
    );
    const root = base + "/" + row.target;
    const id = bindings.volumes[row.target];
    if (!fingerprints.has(row.target)) {
      check(!seen.has(id), "duplicate volume");
      seen.add(id);
      fingerprints.set(row.target, volume(root, id));
    }
    let path = directory(root, row.name);
    if (row.mode === "stage") {
      const cache = base + "/cache";
      if (!fingerprints.has("cache")) {
        check(!seen.has(bindings.volumes.cache), "duplicate cache");
        seen.add(bindings.volumes.cache);
        fingerprints.set("cache", volume(cache, bindings.volumes.cache));
      }
      const hot = directory(cache, row.name);
      fingerprints.set("stage:" + row.name, [
        fs.statSync(hot).ino,
        fs.statSync(path).ino,
      ]);
      path = view(row.name, hot, path, options.create, row.minFreeGiB * 2**30,
        [bindings.volumes.cache, id], bindings);
    } else if (options.live && (row.dockerAccess || fs.statSync(path).gid !== 100)) {
      // OrbStack may map APFS ownership to 0:0 even after chown. Project
      // *only* the exported folder as group users, retaining its mode bits.
      fingerprints.set("direct:" + row.name, fs.statSync(path).ino);
      path = view(row.name, path, null, options.create, 0, [id], bindings);
    }
    if (path === null && options.create === "preflight") {
      options.excluded.add(row.name);
      console.error("SMB namespace quarantined", JSON.stringify(row.name));
      continue;
    }
    const inode = fs.statSync(path);
    const key = inode.dev + ":" + inode.ino;
    check(
      ![...paths.values()].some((folder) => folder.key === key),
      "aliased folder",
    );
    paths.set(row.name, { key, path });
    active.push({ ...row, rw, ro });
  }
  check(active.length > 0, "no authorized shares");
  const config = render(active, bindings.cacheGiB)
    .replace(
      "[global]",
      `[global]
  netbios name = MININAS
  smb ports = 445
  bind interfaces only = yes
  interfaces = ${options.live ? "lo eth0" : "lo"}
  disable netbios = yes
  disable spoolss = yes
  passdb backend = tdbsam
  private dir = /var/lib/samba/private
  state directory = /var/lib/samba
  wide links = no
  usershare max shares = 0
  unix password sync = no`,
    )
    .replace(
      /^  path = \/shares\/(.+)$/gm,
      (_, name) =>
        "  path = " +
        paths.get(name).path +
        (nameHints && paths.get(name).path.startsWith("/run/samba/tier-")
          ? "\n  vfs objects = tiernames\n  smbd:sharedelay = 18000" : "") +
        "\n  force group = users\n  force create mode = 0660\n  force directory mode = 0770",
    );
  return { config, published: active.map(r=>r.name), signature: JSON.stringify([[...fingerprints], [...paths]]) };
}

const live = process.env.STORAGE_PROFILE === "approved";
const excluded = new Set();

// A local-only addition never changes Samba's namespace. The host may be
// between atomic writes to the plan, binding and lease. Select a complete
// generation by its exact approved hash. Never overlook missing volumes.
function readPolicy(read, create) {
  if (!live || create)
    return { b: read("/policy/bindings.json"), plan: read("/policy/shares.json") };
  for (let i = 0; i < 2; i++) {
    const guard = readGuard();
    let versions;
    try {
      versions = read("/policy/local-add.json").versions;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      versions = [{ b: read("/policy/bindings.json"), plan: read("/policy/shares.json") }];
    }
    const current = versions.find(({ b, plan }) =>
      b.planHash === guard.planHash && b.approvedRevision === plan.revision);
    if (current) {
      checkLease(current.b, guard);
      return current;
    }
  }
  throw Error("no matching approved policy");
}
function load(create = false) {
  beginScan();
  const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  const { b, plan } = readPolicy(read, create);
  if (live) {
    if (create) checkLease(b, readGuard());
    if (create) {
      const passwd = fs
        .readFileSync("/etc/passwd", "utf8")
        .split("\n")
        .map((l) => l.split(":"));
      for (const { login, uid } of read("/var/lib/samba/identities.json")
        .users) {
        check(
          /^[a-z][a-z0-9_-]{0,30}$/.test(login) &&
            Number.isInteger(uid) &&
            uid >= 20000 &&
            uid < 60000,
          "invalid principal",
        );
        const match = passwd.find(
          (r) => r[0] === login || r[2] === String(uid),
        );
        if (match)
          check(
            match[0] === login &&
              match[2] === String(uid) &&
              match[6] === "/sbin/nologin",
            "identity conflict",
          );
        else {
          const line = login + ":!:" + uid + ":100::/nonexistent:/sbin/nologin";
          fs.appendFileSync("/etc/passwd", line + "\n");
          passwd.push(line.split(":"));
        }
      }
    }
  }
  const members = identities();
  const options = {live, create, excluded, union: process.env.UNIFIED_VIEW === "1"};
  if (create && b.stageDriver === "tierfs") {
    // Finish all slow tree scans before arming the first short daemon lease.
    compile(plan, b, members, "/volumes", {...options,create:"preflight"});
    fs.writeFileSync("/run/samba/quarantine.json", JSON.stringify([...excluded]),
      {mode:0o600,flag:"wx"});
    options.create = "mount";
  }
  return compile(plan, b, members, "/volumes", options);
}

// A password change alone leaves Samba's existing sessions authenticated.
// Scope revocation to the worker(s) serving this UID, never a client IP.
// If workers cannot be identified or revoked, close this SMB service.
function credentialWatch(child, file) {
  const read = () => {
    const users=JSON.parse(fs.readFileSync("/var/lib/samba/identities.json","utf8")).users;
    return new Map(users.map(u => [u.uid,u]));
  };
  const sessions = () => {
    const status = JSON.parse(execFileSync("smbstatus",["-s",file,"--json"],
      {encoding:"utf8", timeout:2500, maxBuffer:8*1024*1024}));
    check(status.sessions && typeof status.sessions === "object","unknown session format");
    return Object.values(status.sessions);
  };
  let previous = read();
  const pending = new Map();
  return () => {
    const latest = read();
    const changed = new Map();
    for (const [uid,user] of latest) {
      if (user.changing) {
        if (!pending.has(uid)) pending.set(uid, Date.now());
        check(Date.now()-pending.get(uid)<8000, "incomplete password change");
      } else pending.delete(uid);
      const old = previous.get(uid);
      if (old && (old.reauth !== user.reauth || old.changing || user.changing))
        changed.set(uid,user.login);
    }
    if (changed.size) {
      const list=sessions(), workers=new Set();
      for (const session of list) {
        check(Number.isSafeInteger(session.uid),"unknown session UID");
        if (!changed.has(session.uid)) continue;
        const pid=String(session.server_id?.pid);
        check(session.username === changed.get(session.uid) &&
          /^[1-9][0-9]*$/.test(pid) && Number(pid)>1 && Number(pid)!==child.pid,
          "ambiguous Samba worker");
        workers.add(pid);
      }
      for (const pid of workers) {
        check(!list.some(s=>String(s.server_id?.pid)===pid && !changed.has(s.uid)),
          "worker shared between users");
        // A disconnect can race the status query. Verify disappearance below.
        try {
          execFileSync("smbcontrol",["-s",file,"-t","1",pid,"shutdown"],
            {timeout:1500,stdio:"ignore"});
        } catch {}
      }
      if (workers.size) {
        for (let n=0;n<6;n++) {
          if (!sessions().some(s=>workers.has(String(s.server_id?.pid)))) break;
          check(n<5,"unable to revoke old Samba session");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60);
        }
      }
    }
    previous=latest;
  };
}

function serve() {
  check(
    live || Object.keys(networkInterfaces()).every((name) => name === "lo"),
    "validation requires network_mode: none",
  );
  const { config, signature, published } = load(true);
  if (live && signature !== load().signature) throw Error("storage changed during admission");
  const file = "/run/samba/verified.conf";
  fs.writeFileSync(file, config, { mode: 0o600, flag: "wx" });
  execFileSync("testparm", ["-s", file], { timeout: 5000, stdio: "pipe" });
  if(live){
    checkLease(JSON.parse(fs.readFileSync("/policy/bindings.json","utf8")),
      readGuard());
    confirmViews();
    fs.writeFileSync("/run/samba/local-add-v1", "1", {mode:0o600,flag:"wx"});
    fs.writeFileSync("/run/samba/published.json", JSON.stringify(published),
      {mode:0o600,flag:"wx"});
  }
  const child = spawn(
    "capsh",
    [
      "--drop=cap_sys_admin",
      "--shell=/bin/sh",
      "--",
      "-c",
      "exec smbd -F --no-process-group -s /run/samba/verified.conf",
    ],
    {
      stdio: "inherit",
    },
  );
  const stop = () => {
    clearInterval(credentials);
    clearInterval(watch);
    child.kill("SIGTERM");
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const reauth = credentialWatch(child,file);
  const credentials = setInterval(() => {
    try { reauth(); }
    catch {
      console.error("Unable to confirm session revocation. Closing SMB.");
      clearInterval(credentials);
      stop();
    }
  },500);
  const watch = setInterval(() => {
    try {
      const next = load();
      if (config === next.config && signature === next.signature) return confirmViews();
      console.error("Storage or account signature changed. Closing SMB.");
    } catch (error) {
      const reason = error.path === "/guard/check.json" ? "host approval" :
        error.code === "ENOENT" ? "missing storage input" : "storage validation";
      console.error("Closing SMB after failed %s (%s).", reason, error.code ?? "invalid");
    }
    clearInterval(watch);
    stop();
  }, 2000);
  child.once("exit", async (code) => {
    clearInterval(watch);
    clearInterval(credentials);
    try {
      if(!await unmountViews())throw Error("view shutdown timed out");
      console.log("File views unmounted and drained");
      process.exitCode = code ?? 0;
    } catch { console.error("Incomplete view shutdown"); process.exitCode = 1; }
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try { serve(); } catch(e) { await unmountViews(); throw e; }
}
