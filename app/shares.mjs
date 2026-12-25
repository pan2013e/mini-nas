import { persist } from "./state.mjs";
import fs from "node:fs";
const file = "/data/shares.json";
export const load = () =>
  fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8"))
    : { revision: 0, shares: [] };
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
// Before folder types were introduced every saved row was an SMB draft.
export const folderType = (row) => (row.kind === undefined ? "smb" : row.kind);
export function validate(rows, limit = 32) {
  const volumeNames = new Set();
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
    const kind = folderType(r);
    check(["private", "appdata", "smb"].includes(kind), "请指定目录用途。");
    const volumes = r.volumes === undefined ? [] : r.volumes;
    check(
      Array.isArray(volumes) &&
        volumes.length <= 80 &&
        (kind === "appdata" || !volumes.length),
      "仅 Docker 专用目录可规划卷。",
    );
    for (const vol of volumes) {
      check(
        typeof vol === "string" &&
          /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(vol),
        "无效的 Docker 卷名。",
      );
      check(!volumeNames.has(vol.toLowerCase()), "同一卷不能分配给多个目录。");
      volumeNames.add(vol.toLowerCase());
    }
    check(
      kind !== "appdata" || mode !== "stage",
      "Docker 运行目录不能定时搬移。",
    );
    const rw = users(r.rw ?? ""),
      ro = users(r.ro ?? "");
    if (kind === "smb")
      check(
        (rw.length || ro.length) && !rw.some((x) => ro.includes(x)),
        "SMB 共享至少需要一个账号，同一账号不能同时读写和只读。",
      );
    else check(!rw.length && !ro.length, "内部目录禁止分配 SMB 权限。");
    check(["direct", "ssd", "stage"].includes(mode), "缓存模式无效");
    const size = mode === "direct" ? 0 : Number(r.size);
    check(
      Number.isInteger(size) &&
        size >= (mode === "direct" ? 0 : 1) &&
        size <= limit,
      `缓存预算为 1 至 ${limit} GiB 的整数`,
    );
    sum += size;
    check(sum <= limit, `合计缓存预算超过 ${limit} GiB`);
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
      kind,
      volumes,
      rw: rw.join(", "),
      ro: ro.join(", "),
      mode,
      size,
      hour,
    };
  });
}
export function update(data, limit = 32, members = [], available = []) {
  const obj = load(),
    rows = obj.shares;
  check(obj.revision === data.revision, "策略已在其他页面更新，请刷新页面");
  const i = data.index;
  check(Number.isInteger(i) && i >= -1 && i < rows.length, "编号无效");
  if (data.remove !== true) {
    check(data.kind !== undefined, "页面版本过旧，请刷新后再试。");
    if (i >= 0 && folderType(rows[i]) === "appdata")
      check(
        data.kind === "appdata",
        "Docker 专用目录不可转成共享。请另建目录。",
      );
    if (i >= 0 && folderType(rows[i]) !== "smb")
      check(data.kind !== "smb", "内部目录不能直接改为 SMB 共享。");
    if (data.kind === "appdata") {
      check(
        Array.isArray(data.volumes) &&
          data.volumes.every(
            (v) => available.includes(v) || rows[i]?.volumes?.includes(v),
          ),
        "卷不存在或属于进程通信。",
      );
    }
  }
  if (data.remove === true) {
    check(i >= 0, "请选择已有策略");
    rows.splice(i, 1);
  } else rows[i === -1 ? rows.length : i] = data;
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
  persist(file, next);
  return next;
}
// Preview only. Never mount storage, create accounts or activate smbd from this process.
export function render(rows, limit = 32) {
  return (
    "[global]\n  server role = standalone server\n  server min protocol = SMB3_00\n  server signing = mandatory\n  map to guest = Never\n  invalid users = root\n  restrict anonymous = 2\n  load printers = no\n  usershare allow guests = no\n" +
    validate(rows, limit)
      .filter((r) => r.kind === "smb")
      .map((r) => {
        const ids = [r.rw, r.ro].filter(Boolean).join(", ");
        return (
          "\n[" +
          r.name +
          "]\n  path = /shares/" +
          r.name +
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
