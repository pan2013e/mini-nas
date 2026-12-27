// Encrypted, size-bounded console snapshots. No Docker socket, network, shell
// commands or plaintext temporary archives. Never restore over a live tree.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { gzipSync, gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { spawnSync } from "node:child_process";
const magic = Buffer.from("MININAS1");
const cap = 32 * 1024 * 1024;
const archive = /^console-\d{8}-\d{6}-[a-f0-9]{8}\.nasbak$/;
const check = (b, m = "Invalid backup") => {
  if (!b) throw Error(m);
};
const home =
  process.env.MINI_VAULT_HOME ||
  path.join(os.homedir(), "Library/Application Support/Mini NAS");
const keyFile = path.join(home, "Recovery/console.key");
const allowed = (p) =>
  /^(?:\.env|compose\.override\.yaml|data\/(?:root|settings|shares)\.json|(?:local|secrets|samba)\/.+)$/.test(
    p,
  ) &&
  p
    .split("/")
    .every(
      (n) => n !== "" && n !== "." && n !== ".." && !/[\\:\0-\x1f]/.test(n),
    );
function read(p, limit = cap) {
  const fd = fs.openSync(
    p,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.size <= limit);
    const data = fs.readFileSync(fd);
    check(data.length === stat.size);
    return data;
  } finally {
    fs.closeSync(fd);
  }
}
function keyAt(p) {
  const key = read(p, 32);
  check(key.length === 32, "Invalid recovery key");
  return key;
}
export function collect(base) {
  const files = {},
    walk = (name) => {
      // Existing archives stay readable. Never add independent IPC keys,
      // replica passwords, bootstrap credentials or provider tokens to new ones.
      if (name.startsWith("secrets/") && !["secrets/lan.crt","secrets/lan.key"].includes(name)) return;
      const file = path.join(base, name);
      const info = fs.lstatSync(file);
      if (info.isDirectory()) {
        // smbd stores ephemeral per-process IPC here. Never archive live
        // sockets or PID locks. Unknown special entries elsewhere fail closed.
        if (name === "samba/private/msg.sock" || name === "samba/private/msg.lock") return;
        for (const part of fs.readdirSync(file).sort()) {
          if (part === ".DS_Store") continue;
          walk(name + "/" + part);
        }
      } else {
        check(
          allowed(name) &&
            info.isFile() &&
            info.nlink === 1 &&
            info.size <= cap - bytes &&
            Object.keys(files).length < 2048,
        );
        const bytesIn = read(file, cap - bytes);
        bytes += bytesIn.length;
        files[name] = bytesIn.toString("base64");
      }
    };
  let bytes = 0;
  for (const dir of ["local", "secrets", "samba", ".env", "data/root.json"])
    walk(dir);
  for (const name of [
    "data/shares.json",
    "data/settings.json",
    "compose.override.yaml",
  ])
    if (fs.existsSync(path.join(base, name))) walk(name);
  return files;
}
export function seal(files, key) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(magic);
  const packed = gzipSync(
    JSON.stringify({ version: 1, created: new Date().toISOString(), files }),
  );
  return Buffer.concat([
    magic,
    nonce,
    cipher.update(packed),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
export function decode(data, key) {
  check(
    data.length > 36 &&
      data.length <= 2 * cap &&
      data.subarray(0, 8).equals(magic),
  );
  const dec = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(8, 20));
  dec.setAAD(magic);
  dec.setAuthTag(data.subarray(-16));
  const packed = Buffer.concat([
    dec.update(data.subarray(20, -16)),
    dec.final(),
  ]);
  const result = JSON.parse(
    gunzipSync(packed, { maxOutputLength: 2 * cap }).toString(),
  );
  check(
    result.version === 1 &&
      result.files &&
      Number.isFinite(Date.parse(result.created)),
  );
  let size = 0;
  for (const [name, raw] of Object.entries(result.files)) {
    check(allowed(name) && typeof raw === "string");
    size += Buffer.byteLength(raw, "base64");
    check(size <= cap);
  }
  for (const name of [
    ".env",
    "local/console.json",
    "data/root.json",
    "samba/private/passdb.tdb",
  ])
    check(name in result.files, "Incomplete snapshot");
  for (const name of [
    "local/console.json",
    "data/root.json",
    "data/shares.json",
    "data/settings.json",
    "samba/identities.json",
  ]) {
    if (name in result.files)
      JSON.parse(Buffer.from(result.files[name], "base64").toString());
  }
  return result;
}
export function unpack(snapshot, target) {
  // mkdir without recursive is the no-overwrite boundary.
  fs.mkdirSync(target, { mode: 0o700 });
  for (const [name, body] of Object.entries(snapshot.files)) {
    check(allowed(name));
    const out = path.join(target, ...name.split("/"));
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    fs.writeFileSync(out, Buffer.from(body, "base64"), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
  }
}
// Production cannot silently fall back to an unlocked copy. No archive may
// be published until the peer confirms the same live locks covered both reads.
function sameFiles(a,b) {
  const names=Object.keys(a);
  return names.length===Object.keys(b).length && names.every(k=>a[k]===b[k]);
}
export async function lockedCollect(base, endpoint="/tdb-ipc/read.sock") {
  const socket = net.createConnection(endpoint);
  const timeout = setTimeout(() => socket.destroy(Error("TDB lock timeout")), 5000);
  try {
    let files, message = "";
    for await (const chunk of socket) {
      message += chunk.toString();
      check(message.length <= 16384, "Invalid TDB handshake");
      if (!message.endsWith("\n")) continue;
      if (files) {
        check(message === "OK\n", "TDB lock lost");
        return files;
      }
      files = collect(base);
      const dbs = Object.keys(files).filter(n => n.startsWith("samba/") && n.endsWith(".tdb"))
        .map(n => n.slice(6)).sort();
      check(dbs.includes("private/passdb.tdb") && JSON.stringify(dbs)+"\n" === message,
        "Incomplete TDB manifest");
      check(sameFiles(files,collect(base)), "Configuration changed");
      message = "";
      socket.write("Y");
    }
    throw Error("TDB barrier unavailable");
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

function start() {
  const dir = "/archives",
    key = keyAt("/recovery.key"),
    uid = Number(process.env.MAC_UID);
  check(Number.isSafeInteger(uid) && uid > 0);
  const list = () =>
    fs
      .readdirSync(dir)
      .filter((x) => archive.test(x))
      .sort()
      .reverse();
  async function create() {
    const files = await lockedCollect("/snapshot");
    const body = seal(files, key);
    const stamp = new Date()
      .toISOString()
      .replaceAll(/[-:]/g, "")
      .slice(0, 15)
      .replace("T", "-");
    const name =
      "console-" +
      stamp +
      "-" +
      crypto.randomBytes(4).toString("hex") +
      ".nasbak";
    const file = path.join(dir, name),
      tmp = file + ".part";
    try {
      fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx", flush: true });
      const verified = decode(read(tmp, cap * 2), key);
      check(sameFiles(files,verified.files));
      fs.chownSync(tmp, uid, 0);
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return name;
  }
  const socket = "/vault-ipc/vault.sock";
  fs.rmSync(socket, { force: true });
  http
    .createServer(async (req, res) => {
      try {
        check(req.method === "POST");
        if (req.url === "/export-key") return res.end(key);
        if (req.url.startsWith("/download/")) {
          const name = req.url.slice(10);
          check(archive.test(name));
          const body = read(path.join(dir, name), cap * 2);
          decode(body, key);
          return res.end(body);
        }
        const names = list();
        const latest =
          names[0] && fs.lstatSync(path.join(dir, names[0])).mtimeMs;
        let checked = null;
        if (
          req.url === "/create" ||
          (req.url === "/daily" && (!latest || Date.now() - latest >= 86400000))
        ) {
          check(names.length < 366, "Archive limit");
          checked = await create();
        } else if (req.url.startsWith("/verify/")) {
          const name = req.url.slice(8);
          check(archive.test(name));
          decode(read(path.join(dir, name), 2 * cap), key);
          checked = name;
        } else check(["/list", "/daily"].includes(req.url));
        const all = list();
        res.end(
          JSON.stringify({
            checked,
            count: all.length,
            items: all.slice(0, 30).map((name) => {
              const st = fs.lstatSync(path.join(dir, name));
              check(st.isFile());
              return { name, bytes: st.size, at: st.mtimeMs };
            }),
          }),
        );
      } catch {
        res.writeHead(400);
        res.end(
          JSON.stringify({
            error:
              "备份或校验失败，请检查密钥、数据状态、磁盘空间及 366 份上限。",
          }),
        );
      }
    })
    .listen(socket, () => {
      fs.chmodSync(socket, 0o600);
      fs.chownSync(socket, uid, 0);
    });
}
function init() {
  for (const d of [
    home,
    path.join(home, "Recovery"),
    path.join(home, "Archives"),
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(d);
    check(
      st.isDirectory() && st.uid === process.getuid(),
      "Unsafe vault directory",
    );
    fs.chmodSync(d, 0o700);
  }
  if (!fs.existsSync(keyFile)) {
    check(
      !fs.readdirSync(path.join(home, "Archives")).some((f) => archive.test(f)),
      "Missing key for existing backups",
    );
    fs.writeFileSync(keyFile, crypto.randomBytes(32), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  }
  keyAt(keyFile);
  check(!(fs.statSync(keyFile).mode & 0o077), "Key must be private");
  console.log("Recovery key path", keyFile);
}
function docker(args, body) {
  const r = spawnSync("docker", args, {
    input: body,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 2 * cap,
  });
  check(r.status === 0, "Docker volume restore failed");
  return r.stdout.toString().trim();
}
function restoreVolume(files) {
  const name = "mini-restore-" + crypto.randomUUID();
  const image =
    "node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f";
  const code = `const fs=require("fs"),path=require("path")
 if(fs.readdirSync("/db").length)process.exit(1)
 const files=JSON.parse(fs.readFileSync(0))
 for(const [n,v]of Object.entries(files)){
  const p=path.resolve("/db",n.slice(6))
  if(!p.startsWith("/db/"))process.exit(1)
  fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o700})
  fs.writeFileSync(p,Buffer.from(v,"base64"),{mode:0o600,flag:"wx",flush:true})
  if(fs.readFileSync(p).toString("base64")!==v)process.exit(1)
 }`;
  const samba = Object.fromEntries(
    Object.entries(files).filter(([p]) => p.startsWith("samba/")),
  );
  check(docker(["volume", "create", name]) === name);
  console.log("New Samba volume", name);
  docker(
    [
      "run",
      "--pull=never",
      "--network=none",
      "--cap-drop=ALL",
      "--read-only",
      "--rm",
      "-i",
      "-v",
      name + ":/db",
      image,
      "node",
      "-e",
      code,
    ],
    JSON.stringify(samba),
  );
}
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  process.umask(0o077);
  const [, , op, file, out] = process.argv;
  try {
    if (op === "serve") start();
    else if (op === "init") init();
    else if (["verify", "restore"].includes(op) && file) {
      const snapshot = decode(
        read(file, cap * 2),
        keyAt(process.env.MINI_RECOVERY_KEY || keyFile),
      );
      console.log(
        "Authenticated snapshot",
        snapshot.created,
        Object.keys(snapshot.files).length,
        "files",
      );
      if (op === "restore") {
        check(out, "Use a new destination");
        unpack(snapshot, out);
        if (process.argv[5] === "--new-volume") restoreVolume(snapshot.files);
        console.log("Restored to new directory. Running deployment unchanged.");
      }
    } else
      throw Error(
        "Use init, verify FILE, restore FILE NEW_DIRECTORY [--new-volume]",
      );
  } catch (e) {
    console.error("Backup operation failed:", e.code || e.message);
    process.exitCode = 1;
  }
}
