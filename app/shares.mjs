import { persist } from "./state.mjs";
import fs from "node:fs";
const file = "/data/shares.json";
// Only an explicit checkbox exports a folder. Preserve explicit SMB choices
// from the previous UI. Untyped and local folders default to private.
export const exported = (r) =>
  r.exportSMB === true || (r.exportSMB === undefined && r.kind === "smb");
export function load() {
  const obj = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8"))
    : { revision: 0, shares: [] };
  obj.diskTargets = true;
  obj.shares = obj.shares.map((r) => {
    const exportSMB = exported(r);
    return {
      name: r.name,
      ...(r.dockerAccess ? {dockerAccess:r.dockerAccess} : {}),
      mode: r.mode,
      replica: r.replica === true,
      target: r.mode === "ssd" ? "cache" : (r.target ?? "disk1"),
      size: r.size,
      minFreeGiB: r.mode === "stage" ? r.minFreeGiB ?? 0 : 0,
      hour: r.hour,
      exportSMB,
      rw: exportSMB ? r.rw : "",
      ro: exportSMB ? r.ro : "",
    };
  });
  return obj;
}
function check(ok, msg) {
  if (!ok) throw new Error(msg);
}
function users(raw) {
  check(typeof raw === "string", "请输入账号");
  const list = raw
    .trim()
    .split(/[，,\s]+/)
    .filter(Boolean);
  check(
    list.length <= 32 &&
      list.every(
        (s) =>
          /^[a-z][a-z0-9_-]{0,30}$/.test(s) &&
          !["root", "guest", "nobody", "daemon"].includes(s),
      ),
    "账号请用小写英文字母开头，只用小写字母、数字、下划线和短横线。不能使用系统账号或访客。",
  );
  return [...new Set(list)];
}
export function validate(rows, limit = 32) {
  const names = new Set([
    "global",
    "homes",
    "printers",
    "ipc",
    "admin",
    "public",
    "print",
    "smb-cache",
    "lost+found",
  ]);
  let sum = 0;
  check(rows.length <= 80, "共享数量过多");
  return rows.map((r) => {
    const name = String(r.name ?? "")
        .trim()
        .normalize("NFC"),
      mode = r.mode;
    check(
      /^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,47}$/u.test(name) &&
        Buffer.byteLength(name) <= 80 &&
        !names.has(name.toLowerCase()),
      "名称重复、过长或保留。请用中英文、数字、空格、下划线和短横线。",
    );
    names.add(name.toLowerCase());
    check(typeof r.exportSMB === "boolean", "请确认 SMB 共享设置。");
    const exportSMB = r.exportSMB;
    const rw = exportSMB ? users(r.rw ?? "") : [],
      ro = exportSMB ? users(r.ro ?? "") : [];
    check(["","apps","ro","rw"].includes(r.dockerAccess ?? ""), "不支持的容器授权");
    check(!(r.dockerAccess==="apps" && exportSMB), "按应用隔离的目录不能同时通过 SMB 共享");
    if (exportSMB)
      check(
        (rw.length || ro.length) && !rw.some((u) => ro.includes(u)),
        "共享时至少授权一个账号，同一账号不能同时读写和只读。",
      );
    check(["direct", "ssd", "stage"].includes(mode), "缓存模式无效");
    const target = mode === "ssd" ? "cache" : (r.target ?? "disk1");
    check(
      mode === "ssd" || ["disk1", "disk2", "auto"].includes(target),
      "目标数据盘无效",
    );
    check(
      r.replica === undefined || typeof r.replica === "boolean",
      "副本设置无效",
    );
    const size = mode === "direct" ? 0 : Number(r.size);
    check(
      Number.isInteger(size) &&
        size >= (mode === "direct" ? 0 : 1) &&
        size <= limit,
      `缓存预算为 1 至 ${limit} GiB 的整数`,
    );
    sum += size;
    check(sum <= limit, `合计缓存预算超过 ${limit} GiB`);
    const minFreeGiB = mode === "stage" && (exportSMB || r.dockerAccess) ? r.minFreeGiB ?? 0 : 0;
    check(Number.isSafeInteger(minFreeGiB) && minFreeGiB>=0 && minFreeGiB<limit,
      `缓存直写阈值应为 0 到 ${limit-1} GiB 的整数，0 表示关闭。`);
    const hour = mode === "stage" ? Number(r.hour) : null;
    check(
      mode !== "stage" ||
        (r.hour !== null &&
          r.hour !== "" &&
          Number.isInteger(hour) &&
          hour >= 0 &&
          hour <= 23),
      "转存时间无效",
    );
    return {
      name,
      ...(r.dockerAccess ? {dockerAccess:r.dockerAccess} : {}),
      exportSMB,
      rw: rw.join(", "),
      ro: ro.join(", "),
      mode,
      target,
      replica: r.replica === true,
      size,
      minFreeGiB,
      hour,
    };
  });
}
export function propose(data, limit = 32, members = []) {
  const obj = load(),
    rows = obj.shares;
  check(obj.revision === data.revision, "策略已在其他页面更新，请刷新页面");
  const i = data.index;
  check(Number.isInteger(i) && i >= -1 && i < rows.length, "编号无效");
  if (data.remove === true) {
    check(i >= 0, "请选择已有策略");
    rows.splice(i, 1);
  } else {
    // Preserve placement for a browser still using an older cached editor.
    rows[i === -1 ? rows.length : i] = {
      ...data,
      target:
        data.target ??
        (["auto", "disk2"].includes(rows[i]?.target)
          ? rows[i].target
          : "disk1"),
      dockerAccess: data.dockerAccess ?? rows[i]?.dockerAccess ?? "",
      replica: data.replica ?? rows[i]?.replica ?? false,
      minFreeGiB: data.minFreeGiB ?? rows[i]?.minFreeGiB ?? 0,
    };
  }
  const next = { revision: obj.revision + 1, shares: validate(rows, limit) };
  for (const row of next.shares) {
    if (
      data.remove === true ||
      row !== next.shares[i < 0 ? next.shares.length - 1 : i]
    )
      continue;
    for (const user of users(row.rw + " " + row.ro))
      check(members.includes(user), "请先创建 SMB 账号，再为它分配共享权限。");
  }
  return next;
}
export function update(data, limit = 32, members = []) {
  const next=propose(data,limit,members);
  persist(file, next);
  return { ...next, diskTargets: true };
}
// Keep the volume query on a Windows overlapped watch handle within the
// three UTF-16 units used by GetFileInformationByHandle. A longer label can
// leave ERROR_MORE_DATA for ReadDirectoryChangesW (libuv/libuv#5523).
// The validated share name, path and permissions remain unchanged.
function watchVolume(name) {
  if (name.length <= 3) return "";
  let label = "";
  for (const ch of name) {
    if (label.length + ch.length > 3) break;
    label += ch;
  }
  return "\n  volume = " + label.trimEnd();
}

// Used both for validation and by the isolated SMB runtime.
export function render(rows, limit = 32) {
  return (
    "[global]\n  server role = standalone server\n  server min protocol = SMB3_00\n  server signing = mandatory\n  map to guest = Never\n  invalid users = root\n  restrict anonymous = 2\n  load printers = no\n  usershare allow guests = no\n" +
    validate(rows, limit)
      .filter(exported)
      .map((r) => {
        const ids = [r.rw, r.ro].filter(Boolean).join(", ");
        return (
          "\n[" +
          r.name +
          "]\n  path = /shares/" +
          r.name +
          watchVolume(r.name) +
          "\n  guest ok = no\n  access based share enum = yes\n  read only = yes\n  valid users = " +
          ids +
          "\n" +
          (r.rw ? "  write list = " + r.rw + "\n" : "") +
          "  follow symlinks = no\n  create mask = 0660\n  directory mask = 0770\n"
        );
      })
      .join("")
  );
}
