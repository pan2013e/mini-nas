import fs from "node:fs";
import path from "node:path";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { config } from "./policy.mjs";

export function persist(file, value) {
  const tmp = file + "." + randomBytes(8).toString("hex") + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  fs.renameSync(tmp, file);
  // Some macOS file sharing drivers do not support fsync on directories.
  const fd = fs.openSync(path.dirname(file), "r");
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    if (!["EINVAL", "ENOTSUP"].includes(e.code)) throw e;
  } finally {
    fs.closeSync(fd);
  }
}
const derive = promisify(scrypt);
function hash(pass, salt) {
  return derive(pass, salt, 32, {
    N: 131072,
    r: 8,
    p: 1,
    maxmem: 160 * 1024 * 1024,
  });
}
export function passwordCheck(p) {
  if (
    typeof p !== "string" ||
    Array.from(p).length < 8 ||
    Buffer.byteLength(p) > 128 ||
    /[\x00-\x1f\x7f]/.test(p) ||
    !p.trim()
  )
    throw Error("密码至少 8 个字符，最多 128 字节，不可包含控制字符。");
}
export async function credential(pass) {
  passwordCheck(pass);
  const salt = randomBytes(16).toString("hex");
  return {
    algorithm: "scrypt-v1",
    salt,
    hash: (await hash(pass, salt)).toString("hex"),
  };
}
export async function match(pass, record) {
  if (
    typeof pass !== "string" ||
    Buffer.byteLength(pass) > 128 ||
    record.algorithm !== "scrypt-v1"
  )
    return false;
  return timingSafeEqual(
    await hash(pass, record.salt),
    Buffer.from(record.hash, "hex"),
  );
}
// Navigation only. Links never become health checks or server-side fetches.
export function portalLinks(rows = []) {
  if (!Array.isArray(rows) || rows.length > 32) throw Error("门户最多可添加 32 个网页。");
  const seen = new Set();
  return rows.map((item) => {
    const {name, url, note = "", icon = "globe", container = "", scope = "any"} = item ?? {};
    if (typeof name !== "string" || !name.trim() || name.length > 48 ||
        typeof note !== "string" || note.length > 96 ||
        typeof icon !== "string" || !/^[a-z0-9-]{1,50}$/.test(icon) ||
        typeof container !== "string" || !/^[a-zA-Z0-9_.-]{0,128}$/.test(container) ||
        !["any", "tailnet", "lan"].includes(scope)) throw Error("请检查门户网页名称、说明和访问范围。");
    if (typeof url !== "string" || url.length > 1024 || !/^https?:\/\//i.test(url) ||
        /[\u0000-\u0020\\]/.test(url) || !URL.canParse(url))
      throw Error("请输入完整的 HTTP 或 HTTPS 网页地址。");
    const target = new URL(url);
    if (target.username || target.password || !target.hostname)
      throw Error("网页地址中不能包含账号或密码。");
    if (seen.has(target.href)) throw Error("门户中已有该网页地址。");
    seen.add(target.href);
    return {name:name.trim(),url:target.href,note:note.trim(),icon,container,scope};
  });
}

export function defaults(base) {
  const {
    name,
    desktop,
    timeZone,
    icons = {},
    shortcuts,
  } = base;
  return {
    name,
    desktop,
    timeZone,
    icons,
    shortcuts,
    portal: [],
    autoConsoleBackup: false,
    skipRoutineReauth: false,
    revision: 0,
    locked: [],
    sessionHours: 8,
    refreshSeconds: 4,
  };
}
export function options(base, source) {
  const {
    name,
    desktop,
    timeZone,
    icons,
    shortcuts,
    locked,
    sessionHours,
    refreshSeconds,
    revision,
  } = source;
  const check = (ok, msg) => {
    if (!ok) throw Error(msg);
  };
  check(
    typeof name === "string" && name.trim().length > 0 && name.length <= 48,
    "设备名称为 1 至 48 个字符。",
  );
  check(!desktop || base.desktop, "此设备未开放远程桌面。");
  check(Number.isInteger(revision) && revision >= 0, "版本无效");
  check(typeof timeZone === "string" && timeZone.length > 0, "请选择时区");
  check(
    Number.isInteger(refreshSeconds) &&
      refreshSeconds >= 3 &&
      refreshSeconds <= 300 &&
      Number.isInteger(sessionHours) &&
      sessionHours >= 1 &&
      sessionHours <= 24,
    "刷新间隔或会话时间无效。",
  );
  check(
    Array.isArray(locked) &&
      locked.every(
        (n) => typeof n === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(n),
      ),
    "保护规则无效",
  );
  check(
    icons &&
      typeof icons === "object" &&
      !Array.isArray(icons) &&
      Object.keys(icons).length <= 200 &&
      Object.entries(icons).every(
        ([n, v]) =>
          /^[a-zA-Z0-9_.-]{1,128}$/.test(n) &&
          Array.isArray(v) &&
          typeof v[0] === "string" &&
          v[0].length <= 48,
      ),
    "容器显示设置无效",
  );
  check(
    Array.isArray(shortcuts) &&
      shortcuts.every(
        (s) =>
          typeof s?.name === "string" &&
          s.name.length <= 48 &&
          /^[a-z0-9-]{1,50}$/.test(s.icon || "box") &&
          (!s.healthPath ||
            (typeof s.healthPath === "string" && s.healthPath.length <= 128)),
      ),
    "请检查服务入口名称、图标及路径。",
  );
  check(
    source.autoConsoleBackup === undefined ||
      typeof source.autoConsoleBackup === "boolean",
    "配置备份设置无效",
  );
  check(shortcuts.every(x=>base.shortcuts.some(s=>s.port===x.port &&
    (s.healthPath||"")===(x.healthPath||""))),"只能添加已在 Mac 上配置的服务检查。");
  check(source.skipRoutineReauth === undefined || typeof source.skipRoutineReauth === "boolean",
        "二次验证设置无效。");
  const result = {
    skipRoutineReauth: source.skipRoutineReauth === true,
    autoConsoleBackup: source.autoConsoleBackup === true,
    name: name.trim(),
    desktop,
    timeZone,
    icons,
    shortcuts,
    portal: portalLinks(source.portal),
    locked: [...new Set(locked)],
    sessionHours,
    refreshSeconds,
    revision,
  };
  try {
    config({ ...base, ...result });
  } catch {
    throw Error("请检查时区、服务端口、健康检查路径与图标。");
  }
  return result;
}
