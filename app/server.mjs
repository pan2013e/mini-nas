import {dashboardDefault,dashboardLayout,displayNotice,issueName} from "./operations.mjs";
import {control as volumeControl} from "./mount-control.mjs";
import { LoginQueue } from "./login-queue.mjs";
import { DesktopLogin, orderedInput } from "./desktop-login.mjs";
import { bridge, mediaBridge, maxImage } from "./clipboard.mjs";
const clipboard = bridge(),
  media = mediaBridge();
import { readConfig, mayRequest } from "./policy.mjs";
import fs from "node:fs";
import { load, propose, update } from "./shares.mjs";
import * as deployment from "./share-apply.mjs";
import net from "node:net";
import { Writable } from "node:stream";
import os from "node:os";
import http from "node:http";
import {
  defaults,
  options,
  persist,
  credential,
  passwordCheck,
  match,
} from "./state.mjs";
import crypto from "node:crypto";

import { WebSocketServer, createWebSocketStream } from "ws";
import { Trust, browserKey } from "./trust.mjs";
const trust = new Trust();
import {
  Operations,
  healthItems,
  severityLabel,
  rules,
} from "./operations.mjs";
const settings = readConfig();
const userFile = "/data/root.json",
  settingsFile = "/data/settings.json";
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
let root = readJson(userFile);
const configured = fs.existsSync(settingsFile) ? readJson(settingsFile) : null;
const approvedProbe = x => settings.shortcuts.some(s => x.port===s.port &&
  (x.healthPath||"")===(s.healthPath||""));
let ui = configured ? options(settings,{
  ...configured,
  desktop:settings.desktop && configured.desktop,
  shortcuts:configured.shortcuts.filter(approvedProbe),
}) : defaults(settings);
const monitorFile = "/settings/monitoring.json";
try {
  ui.monitoring=rules(configured?.monitoring ??
    (fs.existsSync(monitorFile) ? readJson(monitorFile) : {}));
} catch {
  console.error("Monitoring settings invalid. Using defaults.");
  ui.monitoring=rules({});
}
const ops = new Operations("/data", ui.monitoring);
const publicSettings = () => ({
  ...ui,
});
let checking = false;
const hosts = (process.env.CONSOLE_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
if (!hosts.length || hosts.some((h) => !/^([a-z0-9.-]+)(:\d{1,5})?$/.test(h)))
  throw Error("Invalid console configuration");
const network = { hosts, lan: process.env.LAN_IP, tail: process.env.TAIL_IP };
function health() {
  let report = null;
  try {
    const raw = readJson("/snapshots/health.json");
    const at = Date.parse(raw.generated_at);
    const ttl = Number.isFinite(raw.stale_after_seconds)
      ? Math.min(3600, Math.max(30, raw.stale_after_seconds))
      : 120;
    const stale =
      !Number.isFinite(at) ||
      Date.now() - at > ttl * 1000 ||
      at > Date.now() + 30000;
    const issues = Array.isArray(raw.issues)
      ? raw.issues
          .filter((k) => typeof k === "string" && k.length <= 128)
          .slice(0, 100)
      : [];
    const probe = raw.surge?.probe_summary || raw.probe_summary;
    const summary =
      probe &&
      ["total", "failed", "threshold"].every(
        (k) => Number.isSafeInteger(probe[k]) && probe[k] >= 0,
      )
        ? {
            total: probe.total,
            failed: probe.failed,
            threshold: probe.threshold,
          }
        : null;
    report = {
      at,
      status: stale ? "stale" : raw.status,
      issues,
      probe: summary,
    };
  } catch {}
  if (!report && !ui.monitoring.expectedHealth) return null;
  const planned=volumeControl.planned(volumeControl.state());
  if(planned&&report?.status==="degraded"&&report.issues.length){
    report.issues=report.issues.filter(k=>!planned.checks.includes(k));
    if(!report.issues.length)report.status="ok";
  }
  const items = healthItems(report, ui.monitoring);
  const level = items[0]?.level;
  return {
    ...(report || { at: null, status: "missing", issues: [] }),
    level: level || "ok",
    label: severityLabel[level] || "正常",
    details: items.map(
      (v) =>
        severityLabel[v.level] +
        " · " +
        ({ stale: "数据过期", missing: "未找到快照" }[v.key] || issueName(v.key,ui.icons)),
    ),
  };
}
let dashboard=dashboardDefault;
try { dashboard=dashboardLayout(readJson("/data/dashboard.json")); } catch {}
let trendAt=0,trend=[];
function homeData(){
  if(Date.now()-trendAt>15000){
    try {trend=ops.series?.query(1).points||[]}catch{trend=[]}
    trendAt=Date.now();
  }
  return {layout:dashboard,trend,
    alerts:dashboard.includes("alerts")?ops.overview("notifications").active.slice(0,4).map(e=>displayNotice(e,ui.icons,hostMetrics()?.storage)):[],
    recent:dashboard.includes("recent")?ops.events.slice(0,5):[]};
}
function recentLinks() {
  try {
    const value=readJson("/stats/host/links.json");
    const age=Date.now()/1000-value.at;
    if(age>=-2 && age<=10 && Array.isArray(value.interfaces)) return value;
  }catch{}
  return null;
}
function sizeReport() {
  const read=f=>{try{return readJson(f)}catch{return null}};
  const q=read("/data/size-request.json"), report=read("/stats/host/usage.json");
  if(!q)return null;
  const age=Date.now()/1000-q.at;
  if(report?.id===q.id && (report.status!=="running"||age<3680))return report;
  return {...q,status:age<90?"queued":"failed"};
}
function hostMetrics() {
  try {
    const data = readJson("/stats/host/host.json");
    const age = Date.now() / 1000 - data.at;
    return age >= -5 && age <= 95 ? data : null;
  } catch {
    return null;
  }
}
const token = () => crypto.randomBytes(32).toString("hex");
const sessions = new Map(),
  tickets = new Map(),
  logins = new LoginQueue();
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 ** 21,
  perMessageDeflate: false,
});
const compactWss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 ** 21,
  perMessageDeflate: {
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    threshold: 8192,
    zlibDeflateOptions: { level: 1 },
    concurrencyLimit: 4,
  },
});
function* viewers() {
  yield* wss.clients;
  yield* compactWss.clients;
}
// Only try compressing large, repetitive blocks. Skip small input, handshakes
// and already-dense image payloads. No screen or credential logging.
function repetitive(chunk) {
  if (chunk.length < 8192) return false;
  let repeats = 0;
  for (let i = 4; i < chunk.length; i += 127)
    if (chunk[i] === chunk[i - 4]) repeats++;
  return repeats * 127 > chunk.length / 5;
}
function site(req) {
  const host = req.headers.host?.toLowerCase();
  if (!hosts.includes(host)) return false;
  return req.headers.origin === "https://" + host;
}
const authCookie = "__Host-mini-login";
function cookieSession(req) {
  return (req.headers.cookie || "")
    .split(/;\s*/)
    .find((x) => x.startsWith(authCookie + "="))
    ?.slice(authCookie.length + 1);
}
function sessionId(req) {
  const bearer = req.headers.authorization?.split(" ")[1];
  return bearer === "cookie" ? cookieSession(req) : bearer;
}
function setLoginCookie(res, id, seconds) {
  res.setHeader(
    "Set-Cookie",
    authCookie +
      "=" +
      id +
      "; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
      seconds,
  );
}
function active(id, req) {
  const s = sessions.get(id);
  return (
    s &&
    s.user === "root" &&
    s.host === req.headers.host?.toLowerCase() &&
    s.until > Date.now()
  );
}
function expire() {
  const t = Date.now();
  logins.expire();
  for (const map of [sessions, tickets])
    for (const [k, v] of map) if (v.until < t) map.delete(k);
  for (const ws of viewers()) if (!sessions.has(ws.session)) ws.terminate();
}
setInterval(expire, 15000).unref();
const samples = [];
let cpu = null,
  last = [],
  sampler;
// Sixty pairs only. A fresh browser can see the preceding two minutes.
function watch() {
  if (!sampler) {
    last = os.cpus();
    sampler = setInterval(sample, 2000);
    sampler.unref();
  }
}
watch();
function sample() {
  const cpus = os.cpus();
  if (!last.length) {
    last = cpus;
    return;
  }
  let all = 0,
    idle = 0;
  cpus.forEach(({ times }, i) => {
    for (let k in times) {
      let d = times[k] - (last[i]?.times[k] ?? times[k]);
      all += d;
      if (k === "idle") idle += d;
    }
  });
  cpu = Math.round(100 * (1 - idle / (all || 1)));
  last = cpus;
  samples.push([cpu, Math.round((1 - os.freemem() / os.totalmem()) * 100)]);
  if (samples.length > 60) samples.shift();
}
const probe = (port,host="host.docker.internal") =>
  new Promise((resolve) => {
    const c = net.createConnection({
      host,
      port,
      timeout: 1000,
    });
    const done = (b) => {
      c.destroy();
      resolve(b);
    };
    c.on("connect", () => done(true))
      .on("error", () => done(false))
      .on("timeout", () => done(false));
  });

let snapshotUntil = 0;
let pending = null,
  busy = false;
import { ipc } from "./ipc.mjs";
function broker(path, body = undefined, vault = false) {
  const socket = vault
    ? "/vault-ipc/vault.sock"
    : body && path !== "/apps"
      ? "/users/accounts.sock"
      : "/ipc/broker.sock";
  const query =
    path === "/list" ||
    path.startsWith("/logs/") ||
    path.startsWith("/inspect/") ||
    (path === "/apps" && ["inventory", "preview"].includes(body?.op));
  const deadline =
    path === "/list" ? (body || vault ? 9500 : 2400) : vault ? 36000 : query ? 6500 : path === "/apps" ? 57000 : 36000;
  return ipc(socket, path, body, deadline);
}
async function smbReady(){
  // A listener restricted to private host addresses need not answer on
  // the VM's gateway address. Use only the deployment's configured endpoints.
  try{
    const f="/settings/storage.json";
    if(!fs.existsSync(f))return probe(445);
    const ips=readJson(f).addresses;
    if(!Array.isArray(ips)||!ips.length)return probe(445);
    if(!ips.every(ip=>net.isIPv4(ip)&&/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|127\.)/.test(ip)))return false;
    return (await Promise.all(ips.map(ip=>probe(445,ip.startsWith("127.")?"host.docker.internal":ip)))).every(Boolean);
  }catch{return false;}
}
let checkUntil = 0,
  checks;
function localChecks() {
  // Service checks are independent of the faster VM chart.
  if (!checks || Date.now() >= checkUntil) {
    checkUntil = Date.now() + 15000;
    checks = Promise.all([
      smbReady(),
      Promise.all(
        ui.shortcuts.map(async ({ name, icon, port, healthPath }) => {
          const up = healthPath
            ? await fetch("http://host.docker.internal:" + port + healthPath, {
                redirect: "error",
                signal: AbortSignal.timeout(1800),
              })
                .then((r) => {
                  r.body?.cancel().catch(() => {});
                  return r.ok;
                })
                .catch(() => false)
            : await probe(port);
          return { name, icon, port, up };
        }),
      ),
    ]);
  }
  return checks;
}
async function status() {
  const [containers, [smb, shortcuts]] = await Promise.all([
    broker("/list").catch(() => null),
    localChecks(),
  ]);
  const disks = [];
  try {
    const m = fs.statfsSync("/stats/host");
    disks.push({kind:"system",name:"内置 SSD",total:m.blocks*m.bsize,free:m.bavail*m.bsize});
  } catch {}
  const mount=volumeControl.state();
  const maintenance=volumeControl.planned(mount);
  return {
    samples,
    notifications: ops.summary(),
    network,
    host: hostMetrics(),
    links: recentLinks(),
    dashboard:homeData(),
    mount,maintenance,
    health: health(),
    plan: (() => {
      try {
        return load();
      } catch {
        return { revision: 0, shares: [], unavailable: true };
      }
    })(),
    cpu,
    memory: os.totalmem() - os.freemem(),
    ram: os.totalmem(),
    up: os.uptime(),
    disks,
    smb,
    ui: publicSettings(),
    shortcuts,
    containers:
      containers?.map((c) => ({
        ...c,
        manage: c.manage && !ui.locked.includes(c.name),
      })) ?? null,
  };
}
function preferences() {
  return {
    uid: process.getuid(),
    health: health(),
    ui: publicSettings(),
    approvedProbes:settings.shortcuts,
    desktopAllowed: settings.desktop,
    network,
    initial: root.initial,
    protectedProjects: settings.protectedProjects,
  };
}
import { exchangeFiles } from "./transfers.mjs";
const transfer = exchangeFiles();
const filesEnabled =
  !!media &&
  fs.existsSync("/clip-ipc/files/received") &&
  fs.existsSync("/clip-ipc/files/outgoing");
let imageBusy = false;
function mediaViewer(id, req, session) {
  if (!media || !ui.desktop || !active(id, req)) return;
  return Array.from(viewers()).find(
    (ws) => ws.session === id && ws.readyState === 1 && ws.mediaID === session,
  );
}
async function uploadImage(req, send) {
  const id = sessionId(req),
    session = req.headers["x-desktop"];
  if (
    !site(req) ||
    req.headers["content-type"] !== "image/png" ||
    !mediaViewer(id, req, session)?.desktopLogin.authenticated
  )
    return send(403, {});
  if (imageBusy) return send(429, { error: "另一张图片正在传输。" });
  imageBusy = true;
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxImage) return send(413, {});
      chunks.push(chunk);
    }
    if (!mediaViewer(id, req, session)?.desktopLogin.authenticated)
      return send(403, {});
    const result = await media({
      op: "image",
      image: Buffer.concat(chunks),
      session,
    });
    return send(result.error ? 400 : 200, result);
  } catch (e) {
    return send(400, { error: e.message });
  } finally {
    imageBusy = false;
  }
}
const vaultEnabled = process.env.CONSOLE_VAULT === "1";
let lastSnapshot = 0;
async function snapshotJob(action) {
  if (!vaultEnabled) throw Error("未启用备份组件。");
  if (action === "daily" && ui.autoConsoleBackup !== true)
    return { skipped: true };
  if(action==="list"||action.startsWith("verify/")) return broker("/"+action,undefined,true);
  if (editing) throw Error("配置正在更新，请稍后重试。");
  if (action === "create" && Date.now() - lastSnapshot < 60000)
    throw Error("上次备份不足一分钟。");
  editing = true;
  try {
    const result = await broker("/" + action, undefined, true);
    if (result.checked && !action.startsWith("verify/"))
      lastSnapshot = Date.now();
    if (action === "daily" && result.checked) ops.record("auto-backup");
    if (action === "daily" || action === "create")
      ops.alert("backup", "自动备份未完成", false);
    return result;
  } catch (e) {
    if (action === "daily") ops.alert("backup", "自动备份未完成", true);
    throw e;
  } finally {
    editing = false;
  }
}
if (vaultEnabled) {
  const daily = () =>
    snapshotJob("daily").catch(() => console.error("Daily snapshot deferred"));
  setTimeout(daily, 30000).unref();
  setInterval(daily, 3600000).unref();
}
let sampling = false;
async function sampleOps() {
  if (sampling) return;
  sampling = true;
  try {
    ops.collect(await status());
  } catch {
    console.error("Monitor snapshot unavailable");
  } finally {
    sampling = false;
  }
}
setTimeout(sampleOps, 2500).unref();
setInterval(sampleOps, 60000).unref();
let editing = false;
let recheck = { attempts: 0, until: 0 };
async function verifyRoot(req, id, password) {
  if (checking) throw Object.assign(Error("正在验证管理员身份，请稍后重试。"),{status:409});
  if(typeof password!=="string")return false;
  if (Date.now() >= recheck.until)
    recheck = { attempts: 0, until: Date.now() + 60000 };
  if (recheck.attempts >= 5) throw Object.assign(Error("验证次数过多，请稍后重试。"),{status:429});
  recheck.attempts++;
  checking = true;
  try {
    const ok = await match(password, root);
    if (ok) recheck.attempts = 0;
    return !!ok && active(id, req);
  } finally {
    checking = false;
  }
}
function serveDownload(req, res, id, name, send) {
  const isKey = name === "console.key";
  const task = http.request(
    {
      socketPath: "/vault-ipc/vault.sock",
      method: "POST",
      path: isKey ? "/export-key" : "/download/" + name,
      timeout: 30000,
    },
    (source) => {
      if (source.statusCode !== 200 || !active(id, req)) {
        source.resume();
        send(400, { error: "备份不可用或校验失败。" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "Content-Disposition": 'attachment; filename="' + name + '"',
        "X-Content-Type-Options": "nosniff",
      });
      source.on("aborted",()=>res.destroy());
      source.on("error", () => res.destroy());
      res.once("close",()=>source.destroy());
      source.pipe(res);
    },
  );
  res.once("close",()=>task.destroy());
  task.on("timeout", () => task.destroy());
  task.on("error", () => {
    if (!res.headersSent) send(502, { error: "备份组件未响应。" });
  });
  task.end();
}
async function handle(req, res) {
  const send = (code, data) => {
    if(res.destroyed||res.writableEnded)return;
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  const url = req.url;
  if (req.method === "GET" && url === "/health") return send(200, { ok: true });
  if (req.method !== "POST") return send(404, {});
  if (url === "/desktop-file") {
    const login = sessionId(req),
      session = req.headers["x-desktop"];
    if (
      !filesEnabled ||
      !site(req) ||
      !session ||
      req.headers["content-type"] !== "application/octet-stream"
    )
      return send(403, {});
    const viewer = mediaViewer(login, req, session);
    return transfer(
      req,
      res,
      send,
      viewer,
      () => !!viewer && mediaViewer(login, req, session) === viewer,
    );
  }
  if (url === "/clipboard/image") return uploadImage(req, send);
  req.setEncoding("utf8");
  if (
    req.method !== "POST" ||
    !site(req) ||
    req.headers["content-type"] !== "application/json"
  )
    return send(403, {});
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 128 * 1024) return send(413, {});
  }
  let data;
  try {
    data = JSON.parse(raw);
    if (!data || typeof data !== "object") return send(400, {});
  } catch {
    return send(400, {});
  }
  if (url === "/session") {
    const id = cookieSession(req);
    return send(
      200,
      active(id, req) ? { id: "cookie", until: sessions.get(id).until } : {},
    );
  }
  const changes = new Map([
    ["/login", "login"],
    ["/logout", "logout"],
    ["/password", "password"],
    ["/settings/save", "settings"],
    ["/dashboard/layout","layout"],
    ["/save", "shares"],
    ["/files/backup", "fileBackup"],
    ["/files/mount", data.action==="pause"?"pauseVolumes":data.action==="resume"?"resumeVolumes":null],
    ["/files/apply", "shareApply"],
    ["/files/cancel", "shareCancel"],
    ["/users/save", "users"],
    ["/desktop/enroll", "enroll"],
    ["/trust/revoke", "revoke"],
    ["/manage", "manage"],
    ["/backup/download", data.name === "console.key" ? "key" : "download"],
    [
      "/backup",
      data.op === "create" ? "backup" : data.op === "verify" ? "verify" : null,
    ],
    ["/docker/logs", "logs"],
    ["/notifications/read", "seen"],
    ["/video", data.op === "start" ? "screen" : null],
    [
      "/desktop-tools",
      data.op === "audioStart" && ["mic", "sound"].includes(data.channel)
        ? data.channel
        : null,
    ],
  ]);
  const action = changes.get(url);
  if (action && (action === "login" || active(sessionId(req), req))) {
    const target =
      action === "manage" && mayRequest(settings, data.name, data.action)
        ? data.name + " · " + data.action
        : "";
    res.once("finish", () =>
      ops.record(action, res.statusCode === 200, target),
    );
  }
  if (url === "/login") {
    const ip = req.headers["x-real-ip"] || "local";
    // nginx overwrites this value. Never fall back to a caller-supplied XFF.
    let verified;
    const valid = await logins.run(ip, async () => {
      if (checking || res.destroyed) return null;
      checking = true;
      try {
        verified = root;
        return data.username === "root" && await match(data.password, verified);
      } finally {
        checking = false;
      }
    });
    if (valid === null) return send(429, {});
    if (!valid || verified !== root) return send(401, {});
    const id = token();
    expire();
    if(sessions.size>=128)return send(429,{});
    sessions.set(id, {
      user: "root",
      until: Date.now() + ui.sessionHours * 3600000,
      host: req.headers.host.toLowerCase(),
    });
    if (data.browser === true) {
      const old = cookieSession(req);
      if (active(old, req)) {
        sessions.delete(old);
        expire();
      }
      setLoginCookie(res, id, ui.sessionHours * 3600);
      return send(200, { id: "cookie" });
    }
    return send(200, { id });
  }
  const id = sessionId(req);
  if (!active(id, req)) return send(401, {});
  const webShares=(url==="/save"||url==="/files/apply") && deployment.enabled();
  const routineAllowed=ui.skipRoutineReauth===true && root.initial===false;
  const changeReauth=url==="/settings/save" && data.skipRoutineReauth!==undefined &&
    data.skipRoutineReauth!==ui.skipRoutineReauth;
  const elevated = (url==="/files/mount"&&data.action!=="preview") || changeReauth || url==="/manage" || url==="/users/save" ||
    url==="/files/apply" || url==="/files/cancel" ||
    (url==="/save" && (webShares || data.exportSMB || data.remove || load().shares[data.index]?.exportSMB)) ||
    (url==="/settings/save" && ((!ui.desktop && data.desktop) ||
      (ui.autoConsoleBackup && !data.autoConsoleBackup) ||
      ui.locked.some(n=>!data.locked?.includes(n)) ||
      (data.portal!==undefined && JSON.stringify(ui.portal)!==JSON.stringify(data.portal)) ||
      JSON.stringify(ui.shortcuts.map(s=>[s.port,s.healthPath||""]))!==JSON.stringify(data.shortcuts?.map?.(s=>[s.port,s.healthPath||""]))));
  if(elevated){
    if(root.initial)return send(403,{error:"请先修改初始管理密码。"});
    if(changeReauth||!routineAllowed){
      if(!data.confirmation)return send(428,{error:"请验证 root 密码。"});
      if(!(await verifyRoot(req,id,data.confirmation)))return send(403,{error:"密码错误或登录已过期。"});
    }
    delete data.confirmation;
  }
  if(url==="/files/mount/status")return send(200,{mount:volumeControl.state()});
  if(url==="/files/mount"){
    if(!deployment.enabled()||!volumeControl.state())return send(403,{error:"主机未启用挂载维护"});
    if(busy||checking||editing||deployment.application()?.pending||
        ["running","queued"].includes(sizeReport()?.status)||
        ["running","pending"].includes(hostMetrics()?.storage?.tasks?.backup))
      return send(409,{error:"有其他任务正在执行，请稍后再试"});
    try{
      const mount=volumeControl.submit(data,load().revision);
      return send(200,{mount});
    }catch(e){return send(409,{error:e.message})}
  }
  if(["/files/backup","/files/apply","/files/measure","/save","/users/save","/docker/apps","/manage"].includes(url)){
    const m=volumeControl.state();
    const related=(m?.affected||[]).includes(data.name||data.project);
    const storageWrite=url==="/docker/apps"?
      !["inventory","preview","pull","stop","lock"].includes(data.op)&&(related||data.spec?.dirs?.length||data.spec?.mounts?.length||["restore","rollback","start","restart"].includes(data.op)):
      url==="/manage"?related||m?.pending:true;
    if((m?.held||m?.pending&&m.action!=="preview")&&storageWrite)return send(409,{error:"数据盘维护中，请先恢复挂载"});
  }
  if (url === "/docker/apps") {
    const { current, ...payload } = data;
    const mutate = !["inventory", "preview"].includes(data.op);
    if (mutate) {
      const verb = [
        "pull",
        "create",
        "update",
        "restore",
        "remove",
        "lock",
        "unlock",
        "rollback",
        "start",
        "stop",
        "restart",
      ].includes(data.op)
        ? data.op
        : "invalid";
      const subject = data.project || data.spec?.name;
      res.once("finish", () =>
        ops.record(
          "deploy",
          res.statusCode === 200,
          verb +
            (typeof subject === "string" &&
            /^[a-z][a-z0-9-]{0,62}$/.test(subject)
              ? " · " + subject
              : ""),
        ),
      );
      if (
        root.initial ||
        ui.locked.includes(data.project) ||
        (!routineAllowed && !(await verifyRoot(req, id, current)))
      )
        return send(403, {
          error: "请核对 root 密码、初始密码状态与服务保护设置",
        });
      if (busy || editing) return send(409, { error: "另一个操作正在执行" });
      busy = true;
    }
    try {
      const result = await broker("/apps", payload);
      return active(id, req) ? send(200, result) : send(401, {});
    } catch (e) {
      return send(e.code === 409 ? 409 : 502, {
        error:
          e.code === 409
            ? e.message
            : "容器服务不可用或请求超时，请刷新状态后再操作",
      });
    } finally {
      if (mutate) {
        pending = null;
        checkUntil = 0;
        busy = false;
      }
    }
  }
  if(url==="/dashboard/layout"){
    try{
      const next=dashboardLayout(data.layout);
      persist("/data/dashboard.json",next);
      dashboard=next;
      return send(200,homeData());
    }catch{return send(400,{error:"布局无效或无法保存，请检查选择。"})}
  }
  if (url === "/operations") {
    const view = data.view ?? "monitor",
      hours = data.hours ?? 24;
    if (
      !["monitor", "notifications", "audit"].includes(view) ||
      ![1, 6, 24, 168, 720].includes(hours)
    )
      return send(400, {});
    if (data.revision === ops.rev)
      return send(200, { unchanged: true, summary: ops.summary() });
    const result=ops.overview(view,hours);
    if(view==="notifications"){
      const storage=hostMetrics()?.storage;
      for(const key of ["active","notices"])result[key]=result[key].map(n=>displayNotice(n,ui.icons,storage));
    }
    return send(200,result);
  }
  if (url === "/notifications/read") {
    ops.read();
    return send(200, ops.summary());
  }
  if (url === "/docker/inspect" || url === "/docker/logs") {
    if (
      typeof data.name !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(data.name)
    )
      return send(400, {});
    if (
      url === "/docker/logs" &&
      (ui.locked.includes(data.name) ||
        (!routineAllowed && !(await verifyRoot(req, id, data.current))))
    )
      return send(403, { error: "仅可查看已授权容器，需验证 root 密码。" });
    try {
      const value = await broker(
        (url.endsWith("/logs") ? "/logs/" : "/inspect/") + data.name,
      );
      return active(id, req) ? send(200, value) : send(401, {});
    } catch {
      return send(403, { error: "容器已变化、受保护或数据暂不可用。" });
    }
  }
  if (url === "/logout") {
    setLoginCookie(res, "", 0);
    sessions.delete(id);
    expire();
    return send(200, {});
  }
  if (url === "/password") {
    if (checking || editing) return send(409,{error:"配置更新中，请稍后重试。"});
    if (!(await verifyRoot(req,id,data.current))) {
      ops.record("login",false);
      return send(400, { error: "当前密码不正确或尝试过于频繁。" });
    }
    if(checking||editing)return send(409,{error:"配置更新中，请稍后重试。"});
    checking = true;
    editing = true;
    try {
      if (data.password === data.current)
        return send(400, { error: "请使用不同的新密码。" });
      passwordCheck(data.password);
      const next = { ...(await credential(data.password)), initial: false };
      if (!active(id, req)) return send(401, {});
      trust.reset();
      persist(userFile, next);
      root = next;
      setLoginCookie(res, "", 0);
      sessions.clear();
      tickets.clear();
      expire();
      return send(200, {});
    } catch (e) {
      return send(400, { error: e.message });
    } finally {
      checking = false;
      editing = false;
    }
  }
  if (url === "/backup/download" && vaultEnabled) {
    const name = data.name;
    if (
      typeof name !== "string" ||
      !(
        name === "console.key" ||
        /^console-\d{8}-\d{6}-[0-9a-f]{8}\.nasbak$/.test(name)
      )
    )
      return send(400, {});
    if ((name==="console.key" || !routineAllowed) && !(await verifyRoot(req, id, data.current)))
      return send(403, { error: "密码不正确或尝试过于频繁，请稍后再试。" });
    return serveDownload(req, res, id, name, send);
  }
  if (url === "/desktop/enroll") {
    const viewer = mediaViewer(id, req, data.session);
    const key = browserKey(req),
      epoch = trust.epoch;
    if (
      !key ||
      !viewer?.desktopLogin.authenticated ||
      viewer.browser !== key ||
      !(await verifyRoot(req, id, data.current)) ||
      mediaViewer(id, req, data.session) !== viewer ||
      epoch !== trust.epoch
    )
      return send(403, {
        error: "未完成登录验证或密码错误，无法授权自动登录。",
      });
    return send(200, trust.enroll(key, req));
  }
  if (url === "/backup") {
    if (!vaultEnabled) return send(200, { enabled: false });
    if (!["list", "create", "verify"].includes(data.op)) return send(400, {});
    if (
      data.op === "verify" &&
      !/^console-\d{8}-\d{6}-[0-9a-f]{8}\.nasbak$/.test(data.name)
    )
      return send(400, {});
    try {
      const result = await snapshotJob(
        data.op === "verify" ? "verify/" + data.name : data.op,
      );
      return send(200, { enabled: true, ...result });
    } catch (e) {
      return send(409, {
        error:
          e.code === 400
            ? e.message
            : "备份组件暂不可用或操作频繁，请稍后重试。",
      });
    }
  }
  if (url === "/trust/list")
    return send(200, { browsers: trust.view(browserKey(req)) });
  if (url === "/trust/revoke") {
    const key = trust.revoke(data.id);
    if (!key) return send(404, { error: "信任记录不存在或已过期。" });
    for (const login of sessions.values())
      if (login.once)
        for (const k of Object.keys(login.once))
          if (login.once[k] === key) delete login.once[k];
    for(const [token,t] of tickets)if(t.browser===key)tickets.delete(token);
    for (const ws of viewers())
      if (ws.browser === key) {
        ws.revoked = true;
        ws.close(4003, "revoked");
        ws.cleanup?.();
        setTimeout(()=>ws.terminate(),150).unref();
      }
    return send(200, { browsers: trust.view(browserKey(req)) });
  }
  if (url === "/settings")
    return send(200, {
      ...preferences(),
      containers: await broker("/list").catch(() => []),
    });
  if (url === "/settings/save") {
    if (editing || busy || checking)
      return send(409, { error: "有操作正在进行，请稍后重试。" });
    if (data.revision !== ui.revision)
      return send(409, { error: "设置已更新，请刷新后再试。" });
    try {
      const next = options(
        settings,
        { skipRoutineReauth:ui.skipRoutineReauth, portal:ui.portal, ...data, revision: ui.revision + 1 },
      );
      next.monitoring = rules(data.monitoring ?? ui.monitoring);
      if (!next.desktop) trust.reset();
      persist(settingsFile, next);
      ui = next;
      ops.config = ui.monitoring;
      if (!ui.autoConsoleBackup) ops.alert("backup", "自动备份已关闭", false);
      setImmediate(sampleOps);
      checkUntil = 0;
      pending = null;
      if (!ui.desktop) {
        tickets.clear();
        for (const login of sessions.values()) delete login.once;
        for (const ws of viewers()) ws.terminate();
      }
      return send(200, preferences());
    } catch (e) {
      return send(400, { error: e.message });
    }
  }
  if (url === "/files/backup") {
    if(deployment.application()?.pending)return send(409,{error:"请等待目录策略应用完成。"});
    if (!routineAllowed && !(await verifyRoot(req, id, data.current)))
      return send(403, { error: "请重新验证 root 密码。" });
    const plan = load(),
      status = hostMetrics()?.storage?.tasks;
    if (
      !status?.ready ||
      status.revision !== plan.revision ||
      plan.revision !== data.revision ||
      !plan.shares.some((row) => row.replica)
    )
      return send(409, {
        error: "暂时无法备份，请检查备份目录、硬盘和 Mac 上的后台服务。",
      });
    const path = "/data/files-request.json";
    const now = Math.floor(Date.now() / 1000);
    if (
      ["pending", "running"].includes(status.backup) ||
      (fs.existsSync(path) && now - readJson(path).time < 600)
    )
      return send(409, { error: "已有请求或距上次请求不足十分钟。" });
    persist(path, {
      time: now,
      id: crypto.randomBytes(16).toString("hex"),
      revision: plan.revision,
    });
    return send(200, { queued: true });
  }
  if (url === "/files/usage") {
    let rows=[];
    try { rows=readJson("/stats/host/share-sizes.json").rows; } catch {}
    return send(200,{report:sizeReport(),rows});
  }
  if (url === "/files/measure") {
    const plan=deployment.shareView();
    if(!recentLinks()) return send(409,{error:"主机统计服务暂不可用"});
    if(plan.apply?.pending || data.revision!==plan.revision || !plan.shares.some(r=>r.name===data.name))
      return send(409,{error:"目录策略已变更，请刷新后再试"});
    const previous=sizeReport();
    if(["queued","running"].includes(previous?.status))return send(409,{error:"已有统计任务在进行"});
    const q={id:crypto.randomBytes(16).toString("hex"),at:Math.floor(Date.now()/1000),revision:plan.revision,name:data.name};
    persist("/data/size-request.json",q);
    return send(200,{report:{...q,status:"queued"}});
  }
  if (url === "/shares") return send(200, deployment.shareView());
  if (["/users", "/users/save", "/preview", "/save", "/files/apply", "/files/cancel"].includes(url)) {
    const write = url.endsWith("/save") || url.startsWith("/files/");
    if (write && (editing || checking))
      return send(409, { error: "有操作正在进行，请稍后重试。" });
    if (write) editing = true;
    try {
      if (url==="/files/cancel")return send(200,deployment.cancel(data.id));
      if (url==="/files/apply"&&!webShares)return send(403,{error:"尚未启用在网页中应用目录策略。"});
      if (url === "/users") return send(200, await broker("/list", {}));
      if (
        url === "/users/save" &&
        String(data.login).trim().toLowerCase() === "root"
      )
        return send(403, {
          error: "root 仅用于管理中心，不允许作为 SMB 账号。",
        });
      if (url === "/users/save"){
        const result=await broker("/change",data);
        return active(id,req)?send(200,result):send(401,{});
      }
      if (url === "/preview")
        return send(
          200,
          await broker("/preview", {
            shares: load().shares.filter((r) => r.exportSMB),
          }),
        );
      const web=webShares;
      const { users } = web || (data.exportSMB === true && !data.remove)
          ? await broker("/list", {}) : { users: [] };
      if (!active(id, req)) return send(401, {});
      const members=users.map(u=>u.login);
      pending = null;
      if(web!==deployment.enabled())throw Error("存储配置已变更，请刷新后重试。");
      if(!web)return send(200,update(data,members));
      if(url==="/save"&&!data.remove&&data.index>=0&&load().shares[data.index]?.name!==data.name)
        throw Error("现有目录不能通过编辑策略重命名。");
      if (url==="/save" && !data.remove && data.index===-1 && web) {
        const online=Object.entries(hostMetrics()?.storage?.slots??{}).filter(([,s])=>s.online).map(([k])=>k);
        if(!online.length || (data.target!=="auto"&&!online.includes(data.target??"disk1")))throw Error("请选择已上线的数据盘。");
        if(data.replica && online.length<2)throw Error("手动备份需要另一块在线数据盘。");
      }
      const next=url==="/files/apply"?deployment.retry(data):propose(data,members);
      const shares=next.shares.filter(r=>r.exportSMB);
      if(shares.length){
        const preview=await broker("/preview",{shares});
        if(preview.omitted.length)throw Error("以下目录没有可用账号，请修改授权或关闭共享："+preview.omitted.join("、"));
      }
      if(!active(id,req))return send(401,{});
      return send(200,deployment.enqueue(next));
    } catch (e) {
      return send(400, {
        error:
          typeof e.code === "string"
            ? "账号服务不可用，未能确认变更，请刷新重试。"
            : e.message,
      });
    } finally {
      if (write) editing = false;
    }
  }
  if (url === "/status") {
    watch();
    if (!pending || Date.now() >= snapshotUntil) {
      snapshotUntil = Infinity;
      const request = status().finally(() => {
        if (pending === request) snapshotUntil = Date.now() + 1500;
      });
      pending = request;
    }
    return send(200, await pending);
  }
  if (url === "/clipboard/desktop") {
    const { op, session, change, text } = data;
    const viewer = mediaViewer(id, req, session);
    if (
      !viewer?.desktopLogin.authenticated ||
      !["clipStamp", "clipRead", "clipPoll", "clipPush"].includes(op)
    )
      return send(403, { error: "请先完成 Mac 桌面登录。" });
    const manual = op === "clipRead";
    if (manual && imageBusy)
      return send(429, { error: "另一张图片正在传输。" });
    if (manual) imageBusy = true;
    try {
      const reply = await media({ op, session, change, text });
      if (mediaViewer(id, req, session) !== viewer) return send(403, {});
      if (!reply.ok) return send(400, { error: reply.error });
      if (reply.image !== undefined) {
        if (!manual || typeof reply.image !== "string") return send(400, {});
        const png = Buffer.from(reply.image, "base64");
        if (
          png.length > maxImage ||
          png.length < 33 ||
          !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
        )
          return send(400, { error: "图片无效或过大。" });
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": png.length,
          "Cache-Control": "no-store",
        });
        return res.end(png);
      }
      return send(200, reply);
    } catch (e) {
      return send(400, { error: e.message });
    } finally {
      if (manual) imageBusy = false;
    }
  }
  if (url === "/display") {
    const { op, session, viewWidth, viewHeight } = data;
    const viewer = mediaViewer(id, req, session);
    if (
      !viewer?.desktopLogin.authenticated ||
      !["displayFit", "displayRestore"].includes(op)
    )
      return send(403, {});
    if (op === "displayFit" && !viewer.fit) ops.record("display");
    viewer.fit = op === "displayFit";
    const result = await media({ op, session, viewWidth, viewHeight });
    if (mediaViewer(id, req, session) !== viewer) {
      if (viewer.fit) media({ session, op: "displayRestore" }).catch(() => {});
      return send(403, {});
    }
    return send(result.ok ? 200 : 400, result);
  }
  if (url === "/desktop-tools") {
    const { op, channel, sdp, session } = data;
    const viewer = mediaViewer(id, req, session);
    if (!viewer?.desktopLogin.authenticated)
      return send(403, { error: "需要已登录的 Mac 桌面。" });
    if (op === "activity") {
      if (
        !media ||
        viewer.activityBusy ||
        Date.now() < (viewer.nextActivity || 0)
      )
        return send(429, {});
      viewer.activityBusy = true;
      viewer.nextActivity = Date.now() + 1200;
      try {
        const state = await media({ op, session });
        if (
          !active(id, req) ||
          mediaViewer(id, req, session) !== viewer ||
          !viewer.desktopLogin.authenticated
        )
          return send(403, {});
        if (
          typeof state?.inputActive !== "boolean" ||
          typeof state?.outputActive !== "boolean"
        )
          return send(200, { available: false });
        return send(200, { mic: state.inputActive, sound: state.outputActive });
      } catch {
        return send(200, { available: false });
      } finally {
        viewer.activityBusy = false;
      }
    }
    if (
      op === "folder"
        ? !filesEnabled
        : !["audioStart", "audioAlive", "audioStop"].includes(op) ||
          !["mic", "sound"].includes(channel)
    )
      return send(403, {});
    if (op === "audioStart") {
      if (viewer.voices.has(channel))
        return send(409, { error: "声音连接已启动。" });
      viewer.voices.add(channel);
    }
    try {
      const login = sessions.get(id),
        epoch = trust.epoch;
      const key = viewer.browser === browserKey(req) ? viewer.browser : null;
      const prior = op === "audioStart" && trust.allowed(key, channel, login);
      const reply = await media({ op, session, channel, sdp, prior });
      if (mediaViewer(id, req, session) !== viewer) {
        if (op === "audioStart")
          media({ op: "audioStop", channel, session }).catch(() => {});
        return send(403, {});
      }
      if (op === "audioStart" && viewer.voices.has(channel))
        trust.grant(key, channel, login, reply, req, epoch);
      if (op === "audioStop" || (op === "audioStart" && !reply.ok))
        viewer.voices.delete(channel);
      return send(reply.ok ? 200 : 400, reply);
    } catch (e) {
      if (op === "audioStart") {
        viewer.voices.delete(channel);
        media({ op: "audioStop", channel, session }).catch(() => {});
      }
      return send(400, { error: e.message });
    }
  }
  if (url === "/video") {
    const { op, session, sdp, height, fps } = data;
    const viewer = mediaViewer(id, req, session);
    if (!viewer?.desktopLogin.authenticated || !["start", "alive", "stop"].includes(op))
      return send(403, {});
    if (height !== undefined && ![720, 1080, 1440, 2160].includes(height))
      return send(400, { error: "不支持该画质。" });
    if (fps !== undefined && ![15, 30, 60].includes(fps))
      return send(400, { error: "不支持该帧率。" });
    if (op === "start" && viewer.video)
      return send(409, { error: "视频已启动。" });
    if (op === "start") viewer.video = true;
    if (op === "stop") viewer.video = false;
    try {
      const login = sessions.get(id),
        epoch = trust.epoch;
      const key =
        viewer.desktopLogin.authenticated && viewer.browser === browserKey(req)
          ? viewer.browser
          : null;
      const prior = trust.allowed(key, "screen", login);
      const result = await media({ op, session, sdp, prior, height, fps });
      if (mediaViewer(id, req, session) !== viewer || (op==="start" && !viewer.video)) {
        if(op==="start") media({op:"stop",session}).catch(()=>{});
        return send(403,{});
      }
      if (result.error) viewer.video = false;
      if (op === "start" && viewer.video)
        trust.grant(key, "screen", login, result, req, epoch);
      return send(result.error ? 400 : 200, result);
    } catch (e) {
      if (op === "start") {viewer.video=false;media({op:"stop",session}).catch(()=>{});}
      return send(400, { error: e.message });
    }
  }
  if (url === "/clipboard") {
    if(data.op==="scroll")return send(400,{});
    if (
      !ui.desktop ||
      !clipboard ||
      !Array.from(viewers()).some(
        (ws) =>
          ws.session === id &&
          ws.readyState === 1 &&
          ws.desktopLogin.authenticated &&
          (!ws.mediaID || data.session === ws.mediaID),
      )
    )
      return send(403, { error: "请先连接远程桌面并启用本机助手。" });
    try {
      const result = await clipboard(data);
      if (!active(id, req)) return send(401, {});
      return send(result.error ? 400 : 200, result);
    } catch (e) {
      return send(400, { error: e.message });
    }
  }
  if (ui.desktop && url === "/ticket") {
    const t = token();
    const mediaID = media ? token() : null;
    const browser = media ? browserKey(req, res) : null;
    expire();
    if(tickets.size>=128)return send(429,{});
    tickets.set(t, {
      mediaID,
      browser,
      id,
      compact: data.compact === true,
      until: Date.now() + 20000,
    });
    return send(200, {
      t,
      clipboard: !!clipboard,
      mediaID,
      orderedInput: !!clipboard,
      filesEnabled,
      audioEnabled: !!media,
      screenApproved: trust.allowed(browser, "screen", sessions.get(id)),
      unlock: trust.unlock(browser),
    });
  }
  if (
    url === "/manage" &&
    !ui.locked.includes(data.name) &&
    mayRequest(settings, data.name, data.action)
  ) {
    if (busy) return send(409, {});
    busy = true;
    try {
      await broker("/" + data.name + "/" + data.action);
      return send(200, {});
    } catch (e) {
      return send(e.code === 403 ? 403 : 502, {
        error: "操作被拒绝或 Docker 不可用",
      });
    } finally {
      pending = null;
      checkUntil = 0;
      busy = false;
    }
  }
  send(403, {});
}
// Hold only after the RFB server has authenticated this viewer. The browser
// cannot request a speaker lease directly. API failure is bounded by the Mac TTL.
const quietDesktop =
  !!media && fs.existsSync("/settings/mute-built-in-speaker");
function protectSpeaker(ws, req) {
  let pending = false,
    last;
  const session = ws.mediaID;
  const valid = () =>
    ws.readyState === 1 && ui.desktop && active(ws.session, req);
  const renew = async () => {
    if (pending || !valid()) return;
    pending = true;
    try {
      const result = await media({ op: "speakerHold", session }).catch(
        () => null,
      );
      const muted = result?.speakerMuted === true;
      if (valid() && last !== muted) {
        last = muted;
        ws.send(muted ? "speaker-muted" : "speaker-unknown", {
          binary: false,
          compress: false,
        });
      }
    } finally {
      pending = false;
    }
  };
  const timer = setInterval(renew, 5000);
  ws.once("close", () => {
    clearInterval(timer);
    media({ op: "speakerRelease", session }).catch(() => {});
  });
  void renew();
}
function attach(s) {
  s.on("request", (req, res) =>
    handle(req, res).catch(e => {
      if (res.destroyed||res.writableEnded)return;
      if (res.headersSent) return res.destroy();
      const known=e.status===429||e.status===409;
      res.writeHead(known?e.status:500,{"Content-Type":"application/json"});
      res.end(JSON.stringify({error:known?e.message:"服务未完成请求，请刷新状态。"}));
    }),
  );
  s.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const ticket = tickets.get(req.url.slice(5));
    if (
      !ui.desktop ||
      !req.url.startsWith("/vnc/") ||
      !site(req) ||
      !ticket ||
      ticket.until < Date.now() ||
      !active(ticket.id, req) ||
      wss.clients.size + compactWss.clients.size >= 4
    )
      return socket.destroy();
    tickets.delete(req.url.slice(5));
    const server = ticket.compact ? compactWss : wss;
    server.handleUpgrade(req, socket, head, (ws) => {
      ws.session = ticket.id;
      ws.mediaID = ticket.mediaID;
      ws.browser = ticket.browser === browserKey(req) ? ticket.browser : null;
      ws.desktopLogin = new DesktopLogin();
      ws.voices = new Set();
      // Browser WebSockets respond to protocol pings even for idle desktops.
      let pong = Date.now();
      ws.on("pong", () => (pong = Date.now()));
      const heartbeat = setInterval(() => {
        if (ws.readyState !== 1 || Date.now() - pong > 30000) ws.terminate();
        else ws.ping();
      }, 10000);
      ws.once("close", () => clearInterval(heartbeat));
      let cleaned=false;
      ws.cleanup = () => {
        if(cleaned)return;
        cleaned=true;
        rfb.destroy();
        if (ws.fit)
          media({ op: "displayRestore", session: ws.mediaID }).catch(() => {});
        for (const channel of ws.voices)
          media({ op: "audioStop", channel, session: ws.mediaID }).catch(
            () => {},
          );
        if (ws.video && media)
          media({ op: "stop", session: ws.mediaID }).catch(() => {});
      };
      ws.once("close",ws.cleanup);
      const rfb = net.connect(5900, "host.docker.internal"),
        pipe = createWebSocketStream(ws, {
          readableObjectMode: true,
          readableHighWaterMark: 8,
        });
      socket.setNoDelay(true);
      rfb.setNoDelay(true);
      const close = () => {
        rfb.destroy();
        ws.terminate();
      };
      rfb.on("error", close).on("close", close);
      pipe.on("error", close).on("close", close);
      ws.on("close", close);
      // The socket remains a byte stream. Never discard RFB rectangles.
      // Apply backpressure before more than a few chunks accumulate.
      const output = new Writable({
        highWaterMark: 128 * 1024,
        write(chunk, enc, done) {
          if(ws.revoked || !ui.desktop || !active(ws.session,req))return done(Error("expired"));
          const loggedIn = ws.desktopLogin.authenticated;
          ws.desktopLogin.server(chunk);
          if (!loggedIn && ws.desktopLogin.authenticated) ops.record("mac");
          if (quietDesktop && !loggedIn && ws.desktopLogin.authenticated)
            protectSpeaker(ws, req);
          ws.send(
            chunk,
            { binary: true, compress: ticket.compact && repetitive(chunk) },
            done,
          );
        },
      });
      output.on("error", close);
      // Binary messages remain RFB. Ordered text controls share this socket
      // so later keystrokes only wait for the local agent, never a WAN reply.
      const input = new Writable({
        objectMode: true,
        highWaterMark: 8,
        write(chunk, _, done) {
          if (ws.readyState !== 1 || !active(ws.session, req))
            return done(Error("closed"));
          if (Buffer.isBuffer(chunk)) {
            ws.desktopLogin.client(chunk);
            return rfb.write(chunk, done);
          }
          let cmd;
          try {
            if (!clipboard || chunk.length > 512) throw Error();
            cmd = JSON.parse(chunk);
            if(cmd.op==="scroll"){
              if(![cmd.dx,cmd.dy].every(n=>Number.isInteger(n)&&Math.abs(n)<=512))throw Error();
              // Coalesced browser updates only. Bound the local IPC rate per viewer.
              const now=performance.now();
              if(now-(ws.lastScroll??-100)<10)return done();
              ws.lastScroll=now;
            }else if (
              !["type", "punctuation"].includes(cmd.op) ||
              typeof cmd.text !== "string" ||
              cmd.text.length > 8 ||
              !Number.isInteger(cmd.original) ||
              cmd.original < 32 ||
              cmd.original > 126
            )
              throw Error();
          } catch {
            return done(Error("invalid input"));
          }
          const warn = () => {
            if (ws.readyState === 1)
              ws.send(cmd.op==="scroll"?"scroll-unavailable":"input-failed", { binary: false, compress: false });
            done();
          };
          const current = () => ui.desktop && active(ws.session, req);
          orderedInput(ws, current, clipboard, cmd).then((result) => {
            if (ws.readyState !== 1 || !current() || !ws.desktopLogin.authenticated)
              return done(Error("closed"));
            if (!result) return warn();
            if (cmd.op === "punctuation" && result.chinese === false) {
              const pair = Buffer.alloc(16);
              pair[0] = pair[8] = 4;
              pair[1] = 1;
              pair.writeUInt32BE(cmd.original, 4);
              pair.writeUInt32BE(cmd.original, 12);
              rfb.write(pair, done);
            } else if (result.authorized) done();
            else warn();
          }, done);
        },
      });
      input.on("error", close);
      pipe.pipe(input);
      rfb.pipe(output);
    });
  });
  return s;
}
const socket = "/ipc-api/api.sock";
fs.rmSync(socket, { force: true });
attach(http.createServer()).listen(socket, () => fs.chmodSync(socket, 0o660));
