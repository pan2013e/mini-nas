import { readConfig, mayRequest } from "./policy.mjs";
import fs from "node:fs";
import { load, update, render } from "./shares.mjs";
import net from "node:net";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";

import { WebSocketServer, createWebSocketStream } from "ws";
const settings = readConfig();
const { name, desktop, cacheGiB, cacheName, timeZone, icons } = settings;
const ui = {
  name,
  desktop,
  cacheGiB,
  cacheName,
  timeZone,
  icons,
  cacheMounted: process.env.CACHE_STATS_ENABLED !== "./stats",
};
process.chdir(import.meta.dirname);
const read = (f) => fs.readFileSync(f),
  key = read("/secrets/access.txt").toString().trim();
const hosts = (process.env.CONSOLE_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
if (
  !hosts.length ||
  hosts.some((h) => !/^([a-z0-9.-]+)(:\d{1,5})?$/.test(h)) ||
  key.length < 24
)
  throw Error("Invalid console configuration");
const network = { hosts, lan: process.env.LAN_IP, tail: process.env.TAIL_IP };
function hostMetrics() {
  try {
    const data = JSON.parse(read("/stats/host/host.json"));
    const age = Date.now() / 1000 - data.at;
    return age >= -5 && age <= 95 ? data : null;
  } catch {
    return null;
  }
}
const token = () => crypto.randomBytes(32).toString("hex");
const sessions = new Map(),
  tickets = new Map(),
  limits = new Map();
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 ** 21,
  perMessageDeflate: false,
});
function site(req) {
  const host = req.headers.host?.toLowerCase();
  if (!hosts.includes(host)) return false;
  return req.headers.origin === "https://" + host;
}
function active(id, req) {
  const s = sessions.get(id);
  return s && s.host === req.headers.host && s.until > Date.now();
}
function expire() {
  const t = Date.now();
  for (const map of [sessions, tickets, limits])
    for (const [k, v] of map) if (v.until < t) map.delete(k);
  for (const ws of wss.clients) if (!sessions.has(ws.session)) ws.terminate();
}
setInterval(expire, 15000).unref();
const samples = [];
let cpu = 0,
  last = os.cpus();
setInterval(() => {
  const cpus = os.cpus();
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
}, 2000);
const probe = (port) =>
  new Promise((resolve) => {
    const c = net.createConnection({
      host: "host.docker.internal",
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

let pending = null,
  busy = false;
function broker(path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: "/ipc/broker.sock", path, method: "POST", timeout: 36000 },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            if (res.statusCode !== 200)
              throw Object.assign(Error("broker"), { code: res.statusCode });
            resolve(JSON.parse(body));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req
      .on("timeout", () => req.destroy())
      .on("error", reject)
      .end();
  });
}
async function status() {
  const [containers, smb, shortcuts] = await Promise.all([
    broker("/list").catch(() => null),
    probe(445),
    Promise.all(
      settings.shortcuts.map(async ({ name, icon, port, healthPath }) => {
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
  const disks = [];
  for (const [path, name] of [
    ["/stats/host", "内置 SSD"],
    ["/stats/cache", cacheName],
  ]) {
    try {
      const m = fs.statfsSync(path);
      if (
        path.endsWith("cache") &&
        (process.env.CACHE_STATS_ENABLED === "./stats" ||
          m.blocks * m.bsize !== cacheGiB * 1073741824)
      )
        continue;
      disks.push({ name, total: m.blocks * m.bsize, free: m.bavail * m.bsize });
    } catch {}
  }
  return {
    samples,
    network,
    host: hostMetrics(),
    plan: load(),
    cpu,
    memory: os.totalmem() - os.freemem(),
    ram: os.totalmem(),
    up: os.uptime(),
    disks,
    smb,
    ui,
    shortcuts,
    containers,
  };
}
const assets = {
  "/projects.mjs": "projects.mjs",
  "/": "index.html",
  "/app.js": "app.js",
  "/style.css": "style.css",
};
async function handle(req, res) {
  const send = (code, data) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' " +
      (hosts.includes(req.headers.host) ? "wss://" + req.headers.host : "") +
      "; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
  );
  const url = req.url;
  if (req.method === "GET") {
    let f = Object.hasOwn(assets, url)
      ? assets[url]
      : /^\/novnc\/(core|vendor)\/[a-zA-Z0-9_\/-]+\.js$/.test(url)
        ? "node_modules/@novnc" + url
        : null;
    if (!f || !fs.existsSync(f)) return send(404, {});
    res.setHeader(
      "Content-Type",
      (/\.m?js$/.test(f)
        ? "text/javascript"
        : f.endsWith(".css")
          ? "text/css"
          : "text/html") + "; charset=utf-8",
    );
    return res.end(read(f));
  }
  if (
    req.method !== "POST" ||
    !site(req) ||
    req.headers["content-type"] !== "application/json"
  )
    return send(403, {});
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 4096) return send(413, {});
  }
  let data;
  try {
    data = JSON.parse(raw);
    if (!data || typeof data !== "object") return send(400, {});
  } catch {
    return send(400, {});
  }
  if (url === "/login") {
    const ip = req.socket.remoteAddress,
      lim = limits.get(ip) ?? { until: Date.now() + 60000, count: 0 };
    if (lim.count >= 10) return send(429, {});
    lim.count++;
    limits.set(ip, lim);
    const input = Buffer.from(String(data.key));
    if (
      input.length !== key.length ||
      !crypto.timingSafeEqual(input, Buffer.from(key))
    )
      return send(401, {});
    limits.delete(ip);
    const id = token();
    sessions.set(id, {
      until: Date.now() + 8 * 3600000,
      host: req.headers.host,
    });
    return send(200, { id });
  }
  const id = req.headers.authorization?.split(" ")[1];
  if (!active(id, req)) return send(401, {});
  if (url === "/logout") {
    sessions.delete(id);
    expire();
    return send(200, {});
  }
  if (url === "/shares") return send(200, load());
  if (url === "/preview")
    return send(200, { text: render(load().shares, cacheGiB) });
  if (url === "/save") {
    try {
      return send(200, update(data, cacheGiB));
    } catch (e) {
      return send(400, { error: e.message });
    }
  }
  if (url === "/status") {
    if (!pending) pending = status().finally(() => (pending = null));
    return send(200, await pending);
  }
  if (desktop && url === "/ticket") {
    const t = token();
    tickets.set(t, { id, until: Date.now() + 20000 });
    return send(200, { t });
  }
  if (url === "/manage" && mayRequest(settings, data.name, data.action)) {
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
      busy = false;
    }
  }
  send(403, {});
}
function attach(s) {
  s.on("request", (req, res) =>
    handle(req, res).catch(() => {
      res.writeHead(500);
      res.end();
    }),
  );
  s.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const ticket = tickets.get(req.url.slice(5));
    if (
      !desktop ||
      !req.url.startsWith("/vnc/") ||
      !site(req) ||
      !ticket ||
      ticket.until < Date.now() ||
      !active(ticket.id, req) ||
      wss.clients.size >= 4
    )
      return socket.destroy();
    tickets.delete(req.url.slice(5));
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.session = ticket.id;
      const rfb = net.connect(5900, "host.docker.internal"),
        pipe = createWebSocketStream(ws);
      socket.setNoDelay(true);
      rfb.setNoDelay(true);
      const close = () => {
        rfb.destroy();
        ws.terminate();
      };
      rfb.on("error", close).on("close", close);
      pipe.on("error", close).on("close", close);
      ws.on("close", close);
      pipe.pipe(rfb).pipe(pipe);
    });
  });
  return s;
}
attach(
  https.createServer({
    key: read("/secrets/lan.key"),
    cert: read("/secrets/lan.crt"),
    minVersion: "TLSv1.2",
  }),
).listen(10443, "0.0.0.0");
