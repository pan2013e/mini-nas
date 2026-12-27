// Standalone Samba runner for isolated validation. No web endpoint, Docker
// socket, implicit exports, host paths from the browser or disk creation.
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

export function compile(plan, bindings, members, base = "/volumes") {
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
    const filter = (value) =>
      value
        .split(", ")
        .filter((u) => members.has(u))
        .join(", ");
    const rw = filter(row.rw),
      ro = filter(row.ro);
    if (!rw && !ro) continue;
    // Do not publish half the namespace while the merged view is unverified.
    check(row.mode !== "stage", "staged SMB requires a verified unified view");
    const root = base + "/" + row.target;
    const id = bindings.volumes[row.target];
    if (!fingerprints.has(row.target)) {
      check(!seen.has(id), "duplicate volume");
      seen.add(id);
      fingerprints.set(row.target, volume(root, id));
    }
    const path = directory(root, row.name);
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
  interfaces = lo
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
        "\n  force group = users\n  force create mode = 0660\n  force directory mode = 0770",
    );
  return { config, signature: JSON.stringify([[...fingerprints], [...paths]]) };
}

function load() {
  const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  return compile(
    read("/policy/shares.json"),
    read("/policy/bindings.json"),
    identities(),
  );
}

function serve() {
  check(
    Object.keys(networkInterfaces()).every((name) => name === "lo"),
    "validation requires network_mode: none",
  );
  const { config, signature } = load();
  const file = "/run/samba/verified.conf";
  fs.writeFileSync(file, config, { mode: 0o600, flag: "wx" });
  execFileSync("testparm", ["-s", file], { timeout: 5000, stdio: "pipe" });
  const child = spawn("smbd", ["-F", "--no-process-group", "-s", file], {
    stdio: "inherit",
  });
  const stop = () => child.kill("SIGTERM");
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const watch = setInterval(() => {
    try {
      const next = load();
      if (config === next.config && signature === next.signature) return;
    } catch {}
    console.error("Storage, accounts or approvals changed. Closing SMB.");
    clearInterval(watch);
    stop();
  }, 2000);
  child.once("exit", (code) => {
    clearInterval(watch);
    process.exitCode = code ?? 1;
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  serve();
}
