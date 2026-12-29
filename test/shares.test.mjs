import { validate, render, exported } from "../app/shares.mjs";
import assert from "node:assert/strict";
const rows = [
  {
    name: "家人",
    ro: "family",
    rw: "editor",
    mode: "stage",
    hour: 2,
    size: 20,
  },
  { name: "Documents", rw: "family", ro: "", mode: "ssd", size: 12 },
  { name: "Video", rw: "", ro: "guest2", mode: "direct" },
];
for (const row of rows) row.exportSMB = true;
const out = validate(rows);
assert.deepEqual(
  out.map((x) => x.size),
  [20, 12, 0],
);
assert.match(render(out), /write list = editor/);
// Share names remain exact. Short aliases are labels only, and cannot
// split a surrogate pair or interfere with path rewriting at startup.
for (const [name, expected] of [
  ["A", null], ["NAS", null], ["资料", null], ["Test", "Tes"],
  ["视频文件", "视频文"], ["AB 123", "AB"], ["𠀀𠀁数据", "𠀀"], ["A𠀀B", "A𠀀"],
]) {
  const text = render([{ ...rows[2], name }]);
  assert.ok(text.includes("[" + name + "]\n  path = /shares/" + name + "\n"));
  const volume = text.match(/^  volume = (.+)$/m)?.[1] ?? null;
  assert.equal(volume, expected);
  assert.ok((volume ?? name).length <= 3);
}
for (let extra of [
  { size: 21 },
  { name: "../foo" },
  { name: "video" },
  { ro: "editor" },
  { rw: "root" },
  { name: "homes" },
  { mode: "move" },
  { hour: 24 },
])
  assert.throws(() => validate([{ ...rows[0], ...extra }, ...rows.slice(1)]));
console.log("Policy checks passed");
assert.throws(() => validate(rows, 16));
assert.equal(validate(rows, 64).length, 3);
assert.match(render(rows), /invalid users = root/);
for (const name of ["ROOT", "root", "Root"])
  for (const field of ["rw", "ro"])
    assert.throws(() => validate([{ ...rows[0], [field]: name }]));
for (const mode of ["direct", "ssd", "stage"]) {
  const local = {
    name: "Local",
    mode,
    exportSMB: false,
    rw: "alice",
    size: 6,
    hour: 10,
  };
  const shared = { ...local, name: "Shared", exportSMB: true };
  const config = render([local, shared]);
  assert.doesNotMatch(config, /\[Local\]/);
  assert.match(config, /\[Shared\]/);
  assert.equal(validate([local])[0].rw, "");
  assert.throws(() => validate([{ ...shared, rw: "" }]));
  assert.throws(() => validate([{ ...shared, exportSMB: "true" }]));
}
assert.ok(!exported({}));
assert.ok(!exported({ kind: "appdata" }));
assert.ok(!exported({ kind: "smb", exportSMB: false }));
assert.ok(exported({ kind: "smb" }));
assert.equal(validate([rows[2]])[0].target, "disk1");
assert.equal(validate([{ ...rows[2], target: "disk2" }])[0].target, "disk2");
assert.equal(validate([{ ...rows[1], target: "disk1" }])[0].target, "cache");
assert.equal(validate([{ ...rows[0], target: "disk2" }])[0].target, "disk2");
for (const target of ["cache", "/Volumes/Evil", "../disk2", "disk3", true, 1]) {
  assert.throws(() => validate([{ ...rows[2], target }]));
}
const protectedRow = { ...rows[2], replica: true, target: "auto" };
assert.equal(validate([protectedRow])[0].replica, true);
assert.equal(validate([protectedRow])[0].target, "auto");
assert.throws(() => validate([{ ...protectedRow, replica: "true" }]));
const { checkLease, readGuard } = await import("../storage/views.mjs");
const approved = {
  planHash: "approved",
  volumes: { disk1: "token" },
  uuids: { disk1: "sample" },
};
const lease = { at: 50, planHash: "approved", volumes: { disk1: "sample" } };
checkLease(approved, lease, 100);
let attempts = 0;
const missing = Object.assign(new Error("fixture"), {code:"ENOENT"});
assert.deepEqual(readGuard(() => {
  if (++attempts === 1) throw missing;
  return JSON.stringify(lease);
}), lease);
assert.equal(attempts, 2);
attempts = 0;
assert.throws(() => readGuard(() => { attempts++; throw missing; }), {code:"ENOENT"});
assert.equal(attempts, 4);
attempts = 0;
assert.throws(() => readGuard(() => { attempts++; return "{"; }), SyntaxError);
assert.equal(attempts, 1);
attempts = 0;
assert.throws(() => readGuard(() => {
  attempts++;
  throw Object.assign(new Error("storage error"), {code:"EIO"});
}), {code:"EIO"});
assert.equal(attempts, 1);
for (const bad of [
  { at: 1 },
  { at: 130 },
  { planHash: "old" },
  { volumes: { disk1: "other" } },
]) {
  assert.throws(() => checkLease(approved, { ...lease, ...bad }, 100));
}
testThresholds();
function testThresholds(){
  assert.equal(validate([rows[0]])[0].minFreeGiB,0);
  assert.equal(validate([{...rows[0],minFreeGiB:4}])[0].minFreeGiB,4);
  for(const minFreeGiB of [32,1.5,-1,"2",true])assert.throws(()=>validate([{...rows[0],minFreeGiB}]));
  for(const row of [rows[1],rows[2],{...rows[0],exportSMB:false}])
    assert.equal(validate([{...row,minFreeGiB:4}])[0].minFreeGiB,0);
}
