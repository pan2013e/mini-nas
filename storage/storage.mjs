// Standalone Samba worker. No web endpoint, Docker
// socket, implicit exports, host paths from the browser or disk creation.
import { checkLease, readGuard } from "./views.mjs";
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

// VirtioFS can forget an idle lookup and assign a new guest inode number.
// Pin each approved directory, including online additions, for the lifetime
// of this server. A different object at the same pathname still fails.
export class DirectoryPins {
  handles = new Map();
  identity(path) {
    let fd=this.handles.get(path);
    if (fd===undefined) {
      fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
      this.handles.set(path,fd);
    }
    const held=fs.fstatSync(fd,{bigint:true});
    const current=fs.lstatSync(path,{bigint:true});
    check(current.isDirectory() && current.dev===held.dev && current.ino===held.ino,
          "approved directory replaced");
    return held.dev+":"+held.ino;
  }
  close() {
    for(const fd of this.handles.values())fs.closeSync(fd);
    this.handles.clear();
  }
}
const pins = new DirectoryPins();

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
  const rows = validate(plan.shares);
  const active = [];
  const paths = new Map(),
    seen = new Set(),
    fingerprints = new Map();
  for (const row of rows.filter((r) => r.exportSMB)) {
    const filter = (value) =>
      value
        .split(", ")
        .filter((u) => members.has(u))
        .join(", ");
    const rw = filter(row.rw),
      ro = filter(row.ro);
    if (!rw && !ro) continue;
    const root = base + "/" + row.target;
    const id = bindings.volumes[row.target];
    if (!fingerprints.has(row.target)) {
      check(!seen.has(id), "duplicate volume");
      seen.add(id);
      const verified=volume(root,id);
      fingerprints.set(row.target,options.pins?.identity(root) ?? verified);
    }
    const path = directory(root, row.name);
    const key=options.pins ? options.pins.identity(path) : (() => {
      const st=fs.statSync(path,{bigint:true});
      return st.dev+":"+st.ino;
    })();
    check(
      ![...paths.values()].some((folder) => folder.key === key),
      "aliased folder",
    );
    paths.set(row.name, { key, path });
    active.push({ ...row, rw, ro });
  }
  check(active.length > 0, "no authorized shares");
  const config = render(active)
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
        "\n  vfs objects = tiernames\n  smbd:sharedelay = 18000" +
        "\n  force group = users\n  force create mode = 0660\n  force directory mode = 0770",
    );
  return { config, published: active.map(r=>r.name), signature: JSON.stringify([[...fingerprints], [...paths]]) };
}

const live = process.env.STORAGE_PROFILE === "approved";

// A single-directory addition can keep Samba online. The host may be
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
      return {...current,adding:versions.length===2 && current===versions[1]};
    }
  }
  throw Error("no matching approved policy");
}
function load(create = false) {
  const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  const { b, plan, adding } = readPolicy(read, create);
  if (live) {
    if (create) checkLease(b, readGuard());
    if (create || adding) {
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
  return {...compile(plan, b, members, "/volumes", {live,pins}), adding, plan};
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
  let { config, signature, published, plan } = load(true);
  if (live && signature !== load().signature) throw Error("storage changed during admission");
  const file = "/run/samba/verified.conf";
  fs.writeFileSync(file, config, { mode: 0o600, flag: "wx" });
  execFileSync("testparm", ["-s", file], { timeout: 5000, stdio: "pipe" });
  if(live){
    checkLease(JSON.parse(fs.readFileSync("/policy/bindings.json","utf8")),
      readGuard());
    fs.writeFileSync("/run/samba/local-add-v2", "2", {mode:0o600,flag:"wx"});
    fs.writeFileSync("/run/samba/published.json", JSON.stringify(published),
      {mode:0o600,flag:"wx"});
  }
  const child = spawn("smbd", ["-F", "--no-process-group", "-s", file], {stdio:"inherit"});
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
      if (config === next.config && signature === next.signature) {
        plan=next.plan;
        return;
      }
      if (live && next.adding && next.plan.revision===plan.revision+1 &&
          next.plan.shares.length===plan.shares.length+1 &&
          JSON.stringify(next.plan.shares.slice(0,-1))===JSON.stringify(plan.shares) &&
          next.published.length===published.length+1 &&
          next.published.at(-1)===next.plan.shares.at(-1).name &&
          next.config.startsWith(config)) {
        // A new section cannot change the identity of any previously served path.
        const [volumes,paths]=JSON.parse(signature);
        const [newVolumes,newPaths]=JSON.parse(next.signature);
        check(JSON.stringify(volumes)===JSON.stringify(newVolumes) &&
              JSON.stringify(paths)===JSON.stringify(newPaths.slice(0,-1)), "changed disk or directory");
        const tmp=file+".next";
        fs.writeFileSync(tmp,next.config,{mode:0o600,flag:"wx"});
        const opts={timeout:5000,stdio:"pipe"};
        execFileSync("testparm",["-s",tmp],opts);
        const confirmed=load();
        check(confirmed.adding && confirmed.config===next.config &&
              confirmed.signature===next.signature,"changed while validating");
        fs.renameSync(tmp,file);
        execFileSync("smbcontrol",["-s",file,"smbd","reload-config"],opts);
        execFileSync("smbcontrol",["-s",file,"smbd","ping"],opts);
        ({config,signature,published,plan}=next);
        fs.writeFileSync("/run/samba/published.next",JSON.stringify(published),{mode:0o600,flag:"wx"});
        fs.renameSync("/run/samba/published.next","/run/samba/published.json");
        return;
      }
      console.error(config !== next.config ? "SMB access policy changed. Closing SMB." : "SMB directory identity changed. Closing SMB.");
    } catch (error) {
      const reason = error.path === "/guard/check.json" ? "host approval" :
        error.code === "ENOENT" ? "missing storage input" :
        error.message === "approved directory replaced" ? "approved directory replaced" : "storage validation";
      console.error("Closing SMB after failed %s (%s).", reason, error.code ?? "invalid");
    }
    clearInterval(watch);
    stop();
  }, 2000);
  child.once("exit", (code) => {
    clearInterval(watch);
    clearInterval(credentials);
    pins.close();
    process.exitCode = code ?? 0;
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  serve();
}
