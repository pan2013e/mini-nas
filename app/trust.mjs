// The browser token is an opaque capability only after *both* normal logins.
// Persistent grants are deliberately excluded from backups.
import crypto from "node:crypto";
import fs from "node:fs";
import { persist } from "./state.mjs";
const duration = 30 * 24 * 3600000;
const cookie = "__Host-mini-media";
const scopes = ["screen", "sound", "mic", "desktop"];
function fingerprint(token, host) {
  return crypto
    .createHash("sha256")
    .update(host + "\n" + token)
    .digest("hex");
}
export function browserKey(req, res) {
  const raw = (req.headers.cookie || "")
    .split(/;\s*/)
    .find((x) => x.startsWith(cookie + "="))
    ?.slice(cookie.length + 1);
  if (/^[0-9a-f]{64}$/.test(raw || ""))
    return fingerprint(raw, req.headers.host);
  if (!res) return null;
  const token = crypto.randomBytes(32).toString("hex");
  res.setHeader(
    "Set-Cookie",
    cookie +
      "=" +
      token +
      "; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict",
  );
  return fingerprint(token, req.headers.host);
}
export class Trust {
  constructor(file = "/data/trusted-browsers.json") {
    this.file = file;
    this.list=[];
    if(fs.existsSync(file)){
      try {
        const rows=JSON.parse(fs.readFileSync(file,"utf8"));
        if(!Array.isArray(rows)||!rows.every(r=>r?.until && typeof r.key==="string" && typeof r.id==="string"))throw Error();
        this.list=rows;
      } catch {
        console.error("Browser trust store invalid. All grants disabled.");
        fs.renameSync(file,file+".invalid-"+Date.now());
      }
    }
    this.epoch = 0;
  }
  valid(row, scope) {
    return row.until[scope] > Date.now();
  }
  prune() {
    this.list = this.list.filter((row) =>
      scopes.some((s) => this.valid(row, s)),
    );
  }
  allowed(key, scope, login) {
    if (!key || !scopes.includes(scope)) return false;
    return (
      login?.once?.[scope] === key ||
      this.list.some((r) => r.key === key && this.valid(r, scope))
    );
  }
  grant(key, scope, login, reply, req, epoch) {
    if (
      !key ||
      !scopes.includes(scope) ||
      epoch !== this.epoch ||
      reply.approved !== true ||
      !reply.sdp ||
      !reply.ok
    )
      return;
    if (reply.remember !== true) {
      (login.once ??= {})[scope] = key;
      return;
    }
    this.prune();
    let row = this.list.find((r) => r.key === key);
    if (!row) {
      const ua = req.headers["user-agent"] || "";
      const browser = /Edg\//.test(ua)
        ? "Edge"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Firefox\//.test(ua)
            ? "Firefox"
            : /Safari\//.test(ua)
              ? "Safari"
              : "浏览器";
      const os = /Windows/.test(ua)
        ? "Windows"
        : /Android/.test(ua)
          ? "Android"
          : /iPhone|iPad/.test(ua)
            ? "iOS"
            : /Macintosh/.test(ua)
              ? "macOS"
              : "其他";
      row = {
        key,
        id: crypto.randomUUID(),
        label: browser + " · " + os,
        host: req.headers.host,
        until: {},
      };
      this.list.unshift(row);
      this.list.length = Math.min(this.list.length, 32);
    }
    row.until[scope] = Date.now() + duration;
    persist(this.file, this.list);
  }
  enroll(key, req) {
    if (!key) throw Error("Missing browser identity");
    this.grant(
      key,
      "desktop",
      {},
      { approved: true, remember: true, ok: true, sdp: "verified" },
      req,
      this.epoch,
    );
    const row = this.list.find((r) => r.key === key);
    row.wrap = crypto.randomBytes(32).toString("base64");
    persist(this.file, this.list);
    return this.unlock(key);
  }
  unlock(key) {
    const row = this.list.find(
      (r) => key && r.key === key && this.valid(r, "desktop"),
    );
    return row?.wrap
      ? { id: row.id, wrap: row.wrap, until: row.until.desktop }
      : null;
  }
  view(current) {
    this.prune();
    return this.list.map((r) => ({
      id: r.id,
      label: r.label,
      host: r.host,
      current: r.key === current,
      until: Object.fromEntries(
        scopes.filter((s) => this.valid(r, s)).map((s) => [s, r.until[s]]),
      ),
    }));
  }
  revoke(id) {
    const row = this.list.find((r) => r.id === id);
    if (!row) return null;
    const next = this.list.filter((r) => r !== row);
    persist(this.file, next);
    this.list = next;
    this.epoch++;
    return row.key;
  }
  reset() {
    persist(this.file, []);
    this.list = [];
    this.epoch++;
  }
}
