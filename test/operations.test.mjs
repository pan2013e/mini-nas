import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Operations } from "../app/operations.mjs";
import { Trust } from "../app/trust.mjs";

test("bounded telemetry, incident deduplication and recovery survive restarts", (t) => {
  const base = fs.mkdtempSync(join(tmpdir(), "mini-test-ops-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ops = new Operations(base);
  const value = {
    host: { at: 100, used: 2, ram: 8, cpu: 0.2, rx: 0, cpuTemp: 92 },
    disks: [],
    shortcuts: [],
    containers: [],
  };
  ops.collect(value);
  value.host = { ...value.host, at: 160, rx: 60 * 1048576 };
  ops.collect(value);
  assert.equal(ops.history.at(-1).rx, 1);
  assert.equal(ops.history.at(-1).ram, 25);
  assert.equal(ops.summary().active, 1);
  assert.equal(ops.summary().unread, 1);
  const reload = new Operations(base);
  reload.collect({ ...value, host: { ...value.host, cpuTemp: 65 } });
  assert.equal(reload.summary().active, 0);
  assert.equal(reload.notices[0].state, "resolved");
  reload.read();
  assert.equal(reload.summary().unread, 0);
  for (let i = 0; i < 5; i++) reload.record("login", false);
  assert.equal(reload.summary().active, 1);
  assert.equal(reload.events[0].times, 5);
});
test("Mac unlock factor independent of screen permission and never in browser list", (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "mini-test-trust-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tdb = new Trust(join(dir, "records"));
  const a = tdb.enroll("this-browser", { headers: { host: "test.local" } });
  assert.ok(a.wrap);
  assert.equal(tdb.unlock("different"), null);
  assert.equal(tdb.allowed("this-browser", "screen", {}), false);
  assert.ok(!JSON.stringify(tdb.view("this-browser")).includes(a.wrap));
  tdb.revoke(a.id);
  assert.equal(tdb.unlock("this-browser"), null);
});

test("drive incidents, stale verification and completion deduplicate", (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "drives-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ops = new Operations(dir);
  const storage = {
    slots: { cache: { online: false } },
    disks: [{ id: "disk7", smart: { level: "critical", issues: ["待处理"] } }],
    check: { state: "stale", at: 50 },
  };
  const value = {
    host: { at: 100, storage },
    containers: [],
    disks: [],
    shortcuts: [],
  };
  ops.collect(value);
  ops.collect(value);
  assert.equal(ops.summary().active, 3);
  assert.equal(ops.notices.length, 3);
  storage.slots.cache.online = true;
  storage.disks[0].smart = { level: "ok", issues: [] };
  storage.check.state = "passed";
  ops.collect(value);
  ops.collect(value);
  assert.equal(ops.summary().active, 0);
  assert.equal(ops.notices.filter((n) => n.state === "completed").length, 1);
});

test("dashboard retains selected order, rejects empty or repeated cards",async()=>{
  const {dashboardLayout}=await import("../app/operations.mjs");
  assert.deepEqual(dashboardLayout(["net","cpu","alerts"]),["net","cpu","alerts"]);
  for(const v of [null,[],["cpu","cpu"],["future"]])assert.throws(()=>dashboardLayout(v));
});

test("planned disk stops do not suppress unrelated alerts",t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),"mini-planned-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const ops=new Operations(dir);
  const value={
    host:{at:100,storage:{slots:{disk3:{online:false}}}},disks:[],
    shortcuts:[{name:"photos",port:1234,up:false}],
    containers:["photos","unrelated"].map(name=>({name,status:"exited",state:"exited"})),
    maintenance:{checks:["photos"],ports:[1234]},mount:{held:true,state:"paused"}
  };
  ops.collect(value);
  assert.deepEqual([...ops.active.keys()],["container/unrelated"]);
  ops.collect({...value,maintenance:null,mount:{held:true,state:"failed"}});
  assert(ops.active.has("mount-control"));
  assert(ops.active.has("container/photos"));
});
