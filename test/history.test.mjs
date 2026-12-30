import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { History } from "../app/history.mjs";
import { Operations, rules, healthItems } from "../app/operations.mjs";
function temp(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "mini-history-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}
test("31 days of samples remain bounded and preserve spikes, gaps, nulls and restart", (t) => {
  const path = temp(t);
  const first = Date.UTC(2026, 0, 1);
  const n = 31 * 1440,
    end = first + (n - 1) * 60000;
  const db = new History(path);
  db.transaction(() => {
    for (let i = 0; i < n; i++)
      db.append({
        at: first + i * 60000,
        cpu: i === n - 3 ? 100 : 10,
        rx: i === n - 2 ? 9 : null,
        temp: i % 2 === 0 ? 60 : 80,
      });
  });
  for (const [hours, count, step] of [
    [1, 60, 1],
    [6, 360, 1],
    [24, 1440, 1],
    [168, 1008, 10],
    [720, 720, 60],
  ]) {
    const result = db.query(hours, end);
    assert.equal(result.step, step);
    assert.equal(result.points.length, count);
    if (step !== 1) {
      const p = result.points.at(-1);
      assert.equal(p.peak.cpu, 100);
      assert.equal(p.cpu, 10 + 90 / step);
      assert.equal(p.temp, 70);
      assert.equal(p.rx, 9);
      assert.equal(p.n, step);
    }
  }
  assert.equal(db.db.prepare("SELECT count(*) n FROM stats").get().n, 3168);
  assert.throws(() => db.query(8760));
  db.close();
  const reopened = new History(path);
  assert.equal(reopened.query(720, end).points.at(-1).peak.cpu, 100);
  assert.equal(reopened.query(720, end + 31 * 86400000).points.length, 0);
  reopened.close();
});
test("Migrate legacy JSON once and never connect missing intervals", (t) => {
  const dir = temp(t),
    file = join(dir, "history.json"),
    now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify([
      { at: now - 7200000, cpu: 1 },
      { at: now, cpu: 20 },
    ]),
  );
  for (let i = 0; i < 2; i++) {
    const store = new History(dir);
    const a = store.query(24, now).points;
    assert.equal(a.length, 2);
    assert.equal(a.at(-1).n, 1);
    store.close();
  }
  assert.ok(fs.existsSync(file));
});
test("Severity boundaries, independent incidents, recovery, and policy validation", (t) => {
  const dir = temp(t);
  const policy = rules({
    healthIssues: { sync: "info", offline: "critical" },
    containers: { redis: "critical" },
  });
  const op = new Operations(dir, policy);
  const state = {
    health: { status: "degraded", issues: ["sync", "offline"] },
    disks: [],
    shortcuts: [],
    containers: [],
    host: { cpuTemp: 91 },
  };
  assert.equal(healthItems(state.health, policy)[0].level, "critical");
  op.collect(state);
  op.collect(state);
  assert.deepEqual(op.summary().counts, { critical: 1, warning: 1, info: 1 });
  assert.equal(op.notices.length, 3);
  state.health.issues = ["sync"];
  state.host.cpuTemp = 95;
  op.collect(state);
  assert.equal(op.active.get("temp").level, "critical");
  assert.equal(op.active.has("health/offline"), false);
  assert.ok(op.notices.some((n) => n.state === "escalated"));
  state.host.cpuTemp = 90;
  op.collect(state);
  assert.equal(op.notices[0].state, "reduced");
  op.read();
  assert.equal(op.summary().unread, 0);
  op.series.close();
  const copy = new Operations(dir, policy);
  assert.deepEqual(copy.summary().counts, { critical: 0, warning: 1, info: 1 });
  copy.collect({
    ...state,
    health: { status: "ok", issues: [] },
    host: { cpuTemp: 60 },
  });
  assert.equal(copy.active.size, 0);
  assert.equal(copy.overview("notifications").notices[0].state, "resolved");
  copy.series.close();
  assert.throws(() => rules({ healthIssues: { x: "quiet" } }));
  assert.throws(() => rules({ temperature: [95, 90] }));
  assert.throws(() => rules({ storage: [98, 102] }));
});

test("preserve small network rates until display conversion", t => {
  const history = new History(temp(t));
  const at = Date.now();
  history.add({at,rx:125/1048576,tx:125000/1048576});
  const [sample]=history.query(1,at).points;
  assert.equal(sample.rx*1048576/125,1);
  assert.equal(sample.tx*1048576/125000,1);
  history.close();
});
