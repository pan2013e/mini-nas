import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import {
  credential,
  match,
  options,
  defaults,
  passwordCheck,
} from "../app/state.mjs";
const base = JSON.parse(
  fs.readFileSync(new URL("../console.example.json", import.meta.url)),
);
test("Password check and salted scrypt verification", async () => {
  const pass = "01234567";
  const record = await credential(pass);
  assert.equal(JSON.stringify(record).includes(pass), false);
  assert.ok(await match(pass, record));
  assert.equal(await match("different", record), false);
  assert.throws(() => passwordCheck("0123456"), /至少 8 个字符/);
  assert.doesNotThrow(() => passwordCheck("abcdefgh"));
  assert.doesNotThrow(() => passwordCheck("a12345678"));
  assert.throws(() => passwordCheck("        "));
  assert.throws(() => passwordCheck("x".repeat(129)));
  assert.throws(() => passwordCheck("Contains a newline\n"));
});
test("Web preferences cannot change Docker ceilings or exceed storage budget", () => {
  const source = defaults(base);
  const next = options(
    base,
    { ...source, allow: [{ name: "x" }], protectedProjects: [], cacheGiB: 8 },
    8,
  );
  assert.equal(next.cacheGiB, 8);
  assert.equal(next.allow, undefined);
  assert.equal(next.protectedProjects, undefined);
  for (const bad of [
    { cacheGiB: 33 },
    { cacheGiB: 7 },
    { desktop: true },
    { timeZone: "../fake" },
    { sessionHours: 100 },
    { shortcuts: [{ name: "X", port: 99999 }] },
  ])
    assert.throws(() => options(base, { ...source, ...bad }, 8));
});
test("console snapshots are opt-in including pre-option settings", () => {
  const ui = defaults(base);
  assert.equal(ui.autoConsoleBackup, false);
  delete ui.autoConsoleBackup;
  assert.equal(options(base, ui).autoConsoleBackup, false);
  assert.equal(
    options(base, { ...ui, autoConsoleBackup: true }).autoConsoleBackup,
    true,
  );
  assert.throws(() => options(base, { ...ui, autoConsoleBackup: "false" }));
});

test("routine reauthentication remains on unless explicitly disabled", () => {
  const ui=defaults(base);
  assert.equal(ui.skipRoutineReauth,false);
  delete ui.skipRoutineReauth;
  assert.equal(options(base,ui).skipRoutineReauth,false);
  assert.equal(options(base,{...ui,skipRoutineReauth:true}).skipRoutineReauth,true);
  for(const invalid of [1,"true",null,{},[]])
    assert.throws(()=>options(base,{...ui,skipRoutineReauth:invalid}));
});
