import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { join } from "node:path";

const minute = 60000;
const tiers = [
  [1, 24],
  [10, 168],
  [60, 720],
];
const metrics = [
  "cpu",
  "gpu",
  "temp",
  "gpuTemp",
  "watts",
  "ram",
  "swap",
  "fan",
  "rx",
  "tx",
  "reads",
  "writes",
  "disk",
  "running",
];
const rounded = (n) => Math.round(n * 100) / 100;
// A row per UTC-aligned bucket. Each measurement has its own denominator,
// so offline sensors never count as zeros. All three tiers commit together.
export class History {
  constructor(dir) {
    this.db = new DatabaseSync(join(dir, "metrics.sqlite"));
    this.db.exec(
      "PRAGMA busy_timeout=200; CREATE TABLE IF NOT EXISTS stats(step INTEGER NOT NULL, bucket INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(step,bucket)) WITHOUT ROWID",
    );
    this.upsert = this.db.prepare("INSERT OR REPLACE INTO stats VALUES(?,?,?)");
    this.get = this.db.prepare(
      "SELECT data FROM stats WHERE step=? AND bucket=?",
    );
    this.range = this.db.prepare(
      "SELECT bucket,data FROM stats WHERE step=? AND bucket>=? AND bucket<=? ORDER BY bucket",
    );
    this.trim = this.db.prepare("DELETE FROM stats WHERE step=? AND bucket<?");
    // Keep the original JSON available for rollback. Never import it twice.
    const legacy = join(dir, "history.json");
    if (!this.db.prepare("PRAGMA user_version").get().user_version) {
      const rows = fs.existsSync(legacy)
        ? JSON.parse(fs.readFileSync(legacy, "utf8"))
        : [];
      this.transaction(() => {
        for (const row of rows)
          if (Number.isSafeInteger(row?.at)) this.append(row);
        this.db.exec("PRAGMA user_version=1");
      });
    }
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  append(sample) {
    for (const [step, hours] of tiers) {
      const bucket = Math.floor(sample.at / (minute * step)) * minute * step;
      const prior = this.get.get(step, bucket);
      const b = prior ? JSON.parse(prior.data) : { n: 0, values: {} };
      b.n++;
      b.last = sample.at;
      for (const key of metrics) {
        const v = sample[key];
        if (!Number.isFinite(v)) continue;
        const entry = (b.values[key] ??= [0, 0, v]);
        entry[0] += v;
        entry[1]++;
        entry[2] = Math.max(entry[2], v);
      }
      this.upsert.run(step, bucket, JSON.stringify(b));
      this.trim.run(step, bucket - hours * 3600000 + minute * step);
    }
  }
  add(sample) {
    this.transaction(() => this.append(sample));
  }
  query(hours = 24, now = Date.now()) {
    if (![1, 6, 24, 168, 720].includes(hours)) throw Error("不支持的时间范围");
    const step = tiers.find(([, max]) => hours <= max)[0];
    const width = minute * step;
    const end = Math.floor(now / width) * width;
    const points = this.range
      .all(step, end - hours * 3600000 + width, end)
      .map((row) => {
        const b = JSON.parse(row.data);
        const p = { at: row.bucket, last: b.last, n: b.n };
        const peak = {};
        for (const [k, [sum, count, max]] of Object.entries(b.values)) {
          // Keep network samples precise until the client chooses Kbps or Mbps.
          p[k] = k==="rx" || k==="tx" ? sum/count : rounded(sum / count);
          peak[k] = max;
        }
        if (step > 1 || b.n > 1) p.peak = peak;
        return p;
      });
    return { step, points };
  }
  close() {
    this.db.close();
  }
}
