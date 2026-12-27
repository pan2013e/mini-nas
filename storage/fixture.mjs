import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import fs from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";
import { networkInterfaces } from "node:os";
import { compile } from "./storage.mjs";

assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
for (const dir of [
  "/policy",
  "/var/lib/samba",
  "/volumes/cache",
  "/volumes/disk1",
  "/volumes/disk2",
]) {
  if (dir === "/volumes/cache" && process.env.APFS_FIXTURE) {
    assert.deepEqual(fs.readdirSync(dir), [".fixture"]);
    assert.equal(
      fs.readFileSync(dir + "/.fixture", "utf8"),
      process.env.APFS_FIXTURE,
    );
    fs.unlinkSync(dir + "/.fixture");
  } else assert.equal(fs.statfsSync(dir).type, 0x01021994);
  assert.deepEqual(fs.readdirSync(dir), []);
}
const members = ["writer", "reader", "denied", "disabled"];
const password = randomBytes(15).toString("hex");
const socketPath = "/ipc/accounts.sock";
const admin = spawn("node", ["/app/accounts.mjs"], { stdio: "inherit" });
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await wait(100);
  }
  throw Error("timed out waiting for Samba");
}
function account(login, enabled, create = true, next = "") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: "/change", method: "POST" },
      (res) => {
        let data = "";
        res.on("data", (s) => (data += s));
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end(
      JSON.stringify({
        login,
        enabled,
        create,
        password: create ? password : next,
      }),
    );
  });
}
function client(name, user, command, allowed, pass=password) {
  const res = spawnSync(
    "smbclient",
    [
      "//mininas/" + name,
      "-I",
      "127.0.0.1",
      "-U",
      user,
      "-p",
      "445",
      "-m",
      "SMB3",
      "-c",
      command,
    ],
    {
      env: { ...process.env, PASSWD: pass },
      timeout: 4000,
      encoding: "utf8",
    },
  );
  const msg = res.stdout + res.stderr;
  if (allowed === undefined) {
    if (res.error) throw res.error;
    return res.status === 0;
  }
  if (allowed) {
    assert.equal(res.status, 0, msg);
    assert.doesNotMatch(msg, /NT_STATUS_/, msg);
  } else {
    assert(!res.error, "client error");
    assert.match(
      msg,
      /NT_STATUS_(ACCESS_DENIED|LOGON_FAILURE|ACCOUNT_DISABLED|BAD_NETWORK_NAME|OBJECT_NAME_NOT_FOUND|NO_SUCH_USER|STOPPED_ON_SYMLINK|OBJECT_PATH_NOT_FOUND)/,
      msg,
    );
  }
}
let runner;
try {
  await until(() => fs.existsSync(socketPath));
  for (const login of members)
    assert.equal(await account(login, login !== "disabled"), 200);
  assert.equal(await account("root", true), 400);
  const bindings = { stageDriver: process.env.TEST_DRIVER || "tierfs", approvedRevision: 4, cacheGiB: 32, volumes: {} };
  const shares = [];
  for (const [target, name] of [
    ["disk1", "Files"],
    ["disk2", "电影"],
    ["cache", "Hot"],
  ]) {
    const folder = "/volumes/" + target;
    bindings.volumes[target] = randomBytes(16).toString("hex");
    fs.writeFileSync(folder + "/.mini-nas-volume", bindings.volumes[target]);
    fs.mkdirSync(folder + "/" + name);
    fs.chownSync(folder + "/" + name, 0, 100);
    fs.chmodSync(folder + "/" + name, 0o770);
    shares.push({
      name,
      target,
      exportSMB: true,
      mode: target === "cache" ? "ssd" : "direct",
      rw: "writer, disabled",
      ro: "reader",
      size: 4,
    });
  }
  fs.mkdirSync("/volumes/disk1/Hidden");
  shares.push({
    name: "Hidden",
    target: "disk1",
    exportSMB: false,
    mode: "direct",
  });
  fs.writeFileSync("/volumes/disk1/Hidden/secret", "private");
  fs.symlinkSync("../Hidden/secret", "/volumes/disk1/Files/link");
  const authorized = new Set(["writer", "reader"]);
  const plan = { revision: 4, shares };
  assert.throws(
    () => compile(plan, { ...bindings, approvedRevision: 3 }, authorized),
    /unapproved/,
  );
  assert.throws(
    () =>
      compile(
        plan,
        {
          ...bindings,
          volumes: { ...bindings.volumes, disk1: "0".repeat(32) },
        },
        authorized,
      ),
    /wrong mounted/,
  );
  assert.throws(
    () =>
      compile(
        { revision: 4, shares: [{ ...shares[0], mode: "stage", hour: 3 }] },
        bindings,
        authorized,
      ),
    /unified/,
  );
  assert.throws(() => compile(plan, bindings, new Set()), /no authorized/);
  if (process.env.UNIFIED_VIEW === "1") {
    for (const branch of ["cache", "disk1"]) {
      const path = "/volumes/" + branch + "/Stage";
      fs.mkdirSync(path);
      fs.chownSync(path, 0, 100);
      fs.chmodSync(path, 0o770);
    }
    fs.mkdirSync("/volumes/disk1/Stage/Nested");
    fs.chownSync("/volumes/disk1/Stage/Nested", 0, 100);
    fs.chmodSync("/volumes/disk1/Stage/Nested", 0o770);
    fs.writeFileSync("/volumes/disk1/Stage/Nested/original", "archived");
    shares.push({ ...shares[0], name: "Stage", mode: "stage", hour: 3, minFreeGiB: 1 });
  }
  fs.writeFileSync("/policy/bindings.json", JSON.stringify(bindings));
  fs.writeFileSync(
    "/policy/shares.json",
    JSON.stringify({ revision: 4, shares }),
  );
  runner = spawn("node", ["/storage/storage.mjs"], {
    stdio: "inherit",
    detached: true,
  });
  await until(() => client("Files", "writer", "ls"));
  fs.writeFileSync("/tmp/data", "disk-test-" + randomBytes(4).toString("hex"));
  for (const [target, name] of [
    ["disk1", "Files"],
    ["disk2", "电影"],
    ["cache", "Hot"],
  ]) {
    client(name, "writer", "put /tmp/data test", true);
    assert.deepEqual(
      fs.readFileSync("/volumes/" + target + "/" + name + "/test"),
      fs.readFileSync("/tmp/data"),
    );
    client(name, "reader", "get test /tmp/download", true);
    assert.deepEqual(
      fs.readFileSync("/tmp/download"),
      fs.readFileSync("/tmp/data"),
    );
    client(name, "reader", "put /tmp/data test", false);
    client(name, "reader", "del test", false);
    assert.deepEqual(
      fs.readFileSync("/volumes/" + target + "/" + name + "/test"),
      fs.readFileSync("/tmp/data"),
    );
    client(name, "writer", "rename test ok", true);
    client(name, "writer", "del ok", true);
    assert(!fs.existsSync("/volumes/" + target + "/" + name + "/ok"));
    for (const u of ["denied", "root", "guest", "disabled"])
      client(name, u, "ls", false);
    console.log("SMB3 access matrix passed:", name, target);
  }
  if (process.env.UNIFIED_VIEW === "1") {
    client("Stage", "reader", "get Nested/original /tmp/original", true);
    assert.equal(fs.readFileSync("/tmp/original", "utf8"), "archived");
    client("Stage", "writer", "put /tmp/data Nested/new", true);
    assert.deepEqual(
      fs.readFileSync("/volumes/cache/Stage/Nested/new"),
      fs.readFileSync("/tmp/data"),
    );
    assert(!fs.existsSync("/volumes/disk1/Stage/Nested/new"));
    client("Stage", "reader", "del Nested/new", false);
    client("Stage","writer","rename Nested Archive",true);
    for(const dir of ["cache","disk1"]){
      assert(!fs.existsSync("/volumes/"+dir+"/Stage/Nested"));
      assert(fs.statSync("/volumes/"+dir+"/Stage/Archive").isDirectory());
    }
    client("Stage","reader","get Archive/original /tmp/download",true);
    assert.equal(fs.readFileSync("/tmp/download","utf8"),"archived");
    client("Stage","reader","get Archive/new /tmp/download",true);
    assert.deepEqual(fs.readFileSync("/tmp/download"),fs.readFileSync("/tmp/data"));
    if(bindings.stageDriver==="tierfs"){
      fs.writeFileSync("/tmp/edited","from editor");
      client("Stage","writer","put /tmp/edited Archive/editor.tmp",true);
      client("Stage","writer","rename Archive/editor.tmp Archive/original -f",true);
      client("Stage","reader","get Archive/original /tmp/reopened",true);
      assert.equal(fs.readFileSync("/tmp/reopened","utf8"),"from editor");
      assert(!fs.existsSync("/volumes/disk1/Stage/Archive/original"));
      assert(!fs.existsSync("/volumes/cache/Stage/Archive/editor.tmp"));
      console.log("SMB editor save and reader reopen across layers PASS");
    }
    if(!process.env.APFS_FIXTURE){
      const p="/volumes/cache/ballast";
      fs.writeFileSync(p,Buffer.alloc(30*1024*1024));
      client("Stage","writer","put /tmp/data Archive/spill",true);
      assert.deepEqual(fs.readFileSync("/volumes/disk1/Stage/Archive/spill"),fs.readFileSync("/tmp/data"));
      assert(!fs.existsSync("/volumes/cache/Stage/Archive/spill"));
      client("Stage","reader","get Archive/spill /tmp/download",true);
      client("Stage","reader","del Archive/spill",false);
      if(bindings.stageDriver==="tierfs"){
        client("Stage","writer","rename Archive/spill Archive/original -f",true);
        client("Stage","reader","get Archive/original /tmp/reverse",true);
        assert.deepEqual(fs.readFileSync("/tmp/reverse"),fs.readFileSync("/tmp/data"));
        assert(!fs.existsSync("/volumes/cache/Stage/Archive/original"));
        console.log("SMB low-space reverse replacement PASS");
      }
      fs.unlinkSync(p);
      console.log("SMB threshold bypass passed");
    }
    console.log(
      "Dual-layer SMB path, nested cache placement and read-only ACL passed",
    );
  }
  client("Hidden", "writer", "ls", false);
  const statuses = () => Object.values(JSON.parse(spawnSync("smbstatus",
    ["-s","/run/samba/verified.conf","--json"],{encoding:"utf8"}).stdout).sessions);
  const hold = user => {
    const c=spawn("smbclient",["//mininas/Files","-I","127.0.0.1","-U",user,"-p","445","-m","SMB3"],
      {env:{...process.env,PASSWD:password}});
    c.stdin.on("error",()=>{});
    c.stdin.write("ls\n");
    return c;
  };
  const one=hold("writer"),two=hold("reader");
  try {
    await until(()=>statuses().length===2);
    const before=statuses();
    const reader=before.find(s=>s.username==="reader").session_id;
    assert.ok(before.some(s=>s.username==="writer"));
    const newPassword=randomBytes(18).toString("hex");
    assert.equal(await account("writer",true,false,newPassword),200);
    await until(()=>!statuses().some(s=>s.username==="writer"));
    assert.ok(statuses().some(s=>s.session_id===reader));
    client("Files","writer","ls",false);
    client("Files","writer","ls",true,newPassword);
    assert.equal(await account("writer",true,false,password),200);
    console.log("SMB password rotation, old session closed and unrelated session retained PASS");
  } finally {
    one.kill();two.kill();
  }

  client("Files", "reader", "get link /tmp/link", false);
  if (process.env.APFS_FIXTURE) {
    assert.equal(await account("reader", false, false), 200);
    client("Hot", "reader", "ls", false);
  } else fs.unlinkSync("/volumes/disk2/.mini-nas-volume");
  await until(() => runner.exitCode !== null || runner.signalCode !== null);
  assert.equal(client("Files", "writer", "ls"), false);
  console.log("Local-only, symlink and fail-closed checks passed");
} finally {
  if (runner && runner.exitCode === null) runner.kill();
  admin.kill();
}
