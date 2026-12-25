import { validate, render } from "../app/shares.mjs";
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
const out = validate(rows);
assert.deepEqual(
  out.map((x) => x.size),
  [20, 12, 0],
);
assert.match(render(out), /write list = editor/);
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
const disk = { name: "archive", kind: "private", mode: "direct" };
const local = {
  name: "appdata",
  kind: "appdata",
  mode: "ssd",
  size: 7,
  volumes: ["worker_data"],
};
const mix = [disk, local, rows[0]];
assert.equal(validate(mix)[1].hour, null);
assert.equal(validate(mix)[0].size, 0);
assert.doesNotMatch(render(mix), /appdata|archive|worker_data/);
assert.match(render(mix), /\[家人\]/);
for (const patch of [
  { rw: "alice" },
  { mode: "stage", hour: 2 },
  { kind: "smb", rw: "alice" },
  { volumes: ["../foo"] },
  { kind: "typo" },
])
  assert.throws(() => validate([{ ...local, ...patch }]));
assert.throws(() => validate([local, { ...local, name: "other" }]));
assert.throws(() => validate(mix, 26));
