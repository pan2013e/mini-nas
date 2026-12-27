// Private, offline Samba administration. No smbd, TCP listener or data disks.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { persist, passwordCheck } from "./state.mjs";
import { render, exported } from "./shares.mjs";
const home = "/var/lib/samba",
  file = home + "/identities.json",
  socket = "/ipc/accounts.sock";
process.umask(0o077);
fs.mkdirSync(home + "/private", { recursive: true, mode: 0o700 });
function run(cmd, args, input = "") {
  return execFileSync("/usr/bin/" + cmd, args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 7000,
  });
}
const state = fs.existsSync(file)
  ? JSON.parse(fs.readFileSync(file, "utf8"))
  : { next: 20000, users: [] };
const check = (ok, msg) => {
  if (!ok) throw Object.assign(Error(msg), { public: true });
};
function valid(login) {
  return (
    typeof login === "string" &&
    /^[a-z][a-z0-9_-]{0,30}$/.test(login) &&
    ![
      "root",
      "nobody",
      "guest",
      "admin",
      "daemon",
      "administrator",
      "smbguest",
    ].includes(login)
  );
}
function unix({ login, uid }) {
  check(
    valid(login) && Number.isInteger(uid) && uid >= 20000 && uid < 60000,
    "账号映射无效",
  );
  const entries = fs
    .readFileSync("/etc/passwd", "utf8")
    .split("\n")
    .map((l) => l.split(":"));
  const old = entries.find((r) => r[0] === login || r[2] === String(uid));
  if (old) {
    check(
      old[0] === login && old[2] === String(uid) && old[6] === "/sbin/nologin",
      "账号名与系统用户冲突",
    );
    return;
  }
  fs.appendFileSync(
    "/etc/passwd",
    login + ":!:" + uid + ":100::/nonexistent:/sbin/nologin\n",
  );
}
// Never offer the console principal to SMB. Also quarantine any root
// entry in a restored, foreign passdb before accepting management requests.
function enforceRootIsolation() {
  for (const entry of run("pdbedit", ["-L"]).split("\n")) {
    const [name, uid] = entry.split(":");
    if (name && (name.toLowerCase() === "root" || uid === "0")) {
      run("smbpasswd", ["-d", name]);
      const meta = run("pdbedit", ["-Lv", name]);
      if (!/Account Flags:\s*\[[^\]]*D/.test(meta))
        throw Error("Unsafe SMB account");
    }
  }
}
for (const u of state.users) unix(u);
enforceRootIsolation();
function list() {
  const text = run("pdbedit", ["-L", "-v"]);
  const flags = new Map();
  for (const block of text.split(/^Unix username:\s*/m).slice(1)) {
    const login = block.split("\n")[0].trim(),
      f = block.match(/Account Flags:\s*\[([^\]]+)\]/);
    if (f) flags.set(login, !f[1].includes("D"));
  }
  return state.users
    .filter((u) => flags.has(u.login))
    .map(({login,uid,label}) => ({ login,uid,label, enabled: flags.get(login) }));
}
// Only the vault and the accounts process share this socket. Return the list
// of locked files, never TDB contents. A broken handshake aborts the backup.
let snapshotActive = false;
if (process.env.TDB_BARRIER === "1") {
  const endpoint = "/tdb-ipc/read.sock";
  const databases = () => ["", "private/"].flatMap(prefix =>
    fs.readdirSync(home + "/" + prefix)
      .filter(name => name.endsWith(".tdb"))
      .map(name => prefix + name)).sort();
  fs.rmSync(endpoint, { force: true });
  net.createServer(socket => {
    socket.on("error", () => socket.destroy());
    if (snapshotActive) return socket.destroy();
    try {
      const names = databases(), manifest = JSON.stringify(names);
      if (!names.includes("private/passdb.tdb") || names.length > 64 ||
          names.some(name => !/^((private\/)?[a-z0-9_.-]+\.tdb)$/i.test(name)))
        return socket.destroy();
      const guard = spawn("/usr/bin/tdb-lock", names, {stdio:["pipe","pipe","ignore"]});
      snapshotActive = true;
      let collecting = false, released = false;
      const abort = () => socket.destroy();
      guard.on("error", abort);
      guard.stdin.on("error", abort);
      socket.setTimeout(4500, abort);
      socket.once("close", () => guard.stdin.destroy());
      guard.stdout.once("data", data => {
        if (data.toString() !== "R" || socket.destroyed) return guard.stdin.destroy();
        collecting = true;
        socket.write(manifest + "\n");
      });
      socket.once("data", ack => {
        if (!collecting || ack.toString() !== "Y") return abort();
        released = true;
        guard.stdin.end("Y");
      });
      guard.once("close", code => {
        snapshotActive = false;
        try {
          if (released && code === 0 && manifest === JSON.stringify(databases()))
            return socket.end("OK\n");
        } catch {}
        abort();
      });
    } catch { socket.destroy(); }
  }).listen(endpoint, () => fs.chmodSync(endpoint, 0o600));
}

function change(d) {
  check(!snapshotActive, "正在备份账号，请稍后重试。");
  const { login, label = "", password = "", enabled, create } = d;
  check(
    valid(login),
    "请使用小写字母开头的专用账号，不能使用 root 或保留名称。",
  );
  check(
    typeof label === "string" &&
      label.length <= 60 &&
      !/[\x00-\x1f]/.test(label) &&
      typeof enabled === "boolean" &&
      typeof create === "boolean",
    "用户资料无效",
  );
  const current = list().find((u) => u.login === login);
  check(
    create ? !current : !!current,
    create ? "该账号已存在。" : "该账号不存在。",
  );
  if (create || password) {
    try {
      passwordCheck(password);
    } catch (error) {
      check(false, error.message);
    }
  }
  let user = state.users.find((u) => u.login === login);
  if (!user) {
    check(state.users.length < 256, "已达到账号上限");
    user = { login, uid: state.next, label: "" };
    unix(user);
    state.next++;
    state.users.push(user);
    // Persist the stable UID first. If adding to passdb fails a retry reuses it.
    persist(file, state);
  }
  // Persist an intent before changing the passdb. A crash between the two
  // writes must not leave an old authenticated session usable indefinitely.
  if (!create && password) {
    user.reauth = (user.reauth ?? 0) + 1;
    user.changing = true;
    persist(file, state);
  }
  if (!enabled && current?.enabled) run("smbpasswd", ["-d", login]);
  if (password)
    run(
      "smbpasswd",
      create ? ["-s", "-a", login] : ["-s", login],
      password + "\n" + password + "\n",
    );
  if (!enabled || !current?.enabled)
    run("smbpasswd", [enabled ? "-e" : "-d", login]);
  if (password) delete user.changing;
  user.label = label.trim();
  persist(file, state);
  const result = list();
  check(
    result.some((u) => u.login === login && u.enabled === enabled),
    "Samba 账号状态异常，请刷新核对。",
  );
  return result;
}
function preview({ shares, limit }) {
  const users = list();
  const rows = shares
    .filter(exported)
    .map((r) => {
      const active = (names) =>
        names
          .split(/[,，\s]+/)
          .filter((n) => users.some((u) => u.enabled && u.login === n))
          .join(", ");
      return { ...r, rw: active(r.rw), ro: active(r.ro) };
    });
  const omitted = rows.filter((r) => !r.ro && !r.rw).map((r) => r.name);
  const text = render(
    rows.filter((r) => r.ro || r.rw),
    limit,
  );
  const tmp = "/tmp/preview.conf";
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    run("testparm", ["-s", tmp]);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { text, omitted };
}
fs.rmSync(socket, { force: true });
http
  .createServer(async (req, res) => {
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        body += part;
        if (body.length > 300000) throw Error();
      }
      const d = JSON.parse(body);
      check(req.method === "POST", "请求无效");
      if (req.url === "/preview") return res.end(JSON.stringify(preview(d)));
      check(["/list", "/change"].includes(req.url), "请求无效");
      const users = req.url === "/list" ? list() : change(d);
      res.end(JSON.stringify({ users }));
    } catch (e) {
      res.writeHead(400);
      res.end(
        JSON.stringify({
          error: e.public
            ? e.message
            : "Samba 操作未完成，请刷新核对账号状态。",
        }),
      );
    }
  })
  .listen(socket, () => fs.chmodSync(socket, 0o660));
