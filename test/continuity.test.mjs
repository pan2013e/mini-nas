import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Trust, browserKey } from "../app/trust.mjs";
import { collect, seal, decode, unpack } from "../scripts/vault.mjs";
function temp(t) {
  const d = mkdtempSync(join(tmpdir(), "mini-continuity-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
test("Browser approvals are host and scope bound; expiration, revocation and late replies", (t) => {
  const file = join(temp(t), "approved");
  const req = { headers: { host: "desk.example.test" } };
  const res = {
    setHeader(k, v) {
      assert.equal(k, "Set-Cookie");
      assert.match(v, /HttpOnly; Secure; SameSite=Strict/);
      req.headers.cookie = v.split(";")[0];
    },
  };
  const key = browserKey(req, res),
    once = {},
    reply = { ok: true, sdp: "fixture", approved: true, remember: true };
  const trust = new Trust(file);
  trust.grant(key, "screen", once, { ...reply, remember: false }, req, 0);
  assert.equal(trust.allowed(key, "screen", once), true);
  assert.equal(trust.allowed(key, "screen", {}), false);
  trust.grant(key, "sound", once, reply, req, 0);
  const fresh = new Trust(file);
  assert.ok(fresh.allowed(browserKey(req), "sound", {}));
  assert.ok(!fresh.allowed(key, "mic", {}));
  assert.ok(
    !fresh.allowed(
      browserKey({ headers: { ...req.headers, host: "other.example.test" } }),
      "sound",
      {},
    ),
  );
  const [row] = fresh.view(key);
  assert.equal(fresh.revoke(row.id), key);
  fresh.grant(key, "sound", {}, reply, req, 0);
  assert.equal(fresh.allowed(key, "sound", {}), false);
  fresh.grant(key, "mic", {}, reply, req, fresh.epoch);
  fresh.list[0].until.mic = Date.now() - 100;
  assert.equal(fresh.allowed(key, "mic", {}), false);
  fresh.reset();
  assert.deepEqual(new Trust(file).view(key), []);
});
test("Recovery rejects tampering, wrong keys, unsafe paths and overwrites", (t) => {
  const root = temp(t);
  for (const f of ["data", "local", "samba/private", "secrets"])
    mkdirSync(join(root, f), { recursive: true });
  for (const f of [
    "data/root.json",
    "data/trusted-browsers.json",
    "local/console.json",
    "samba/private/passdb.tdb",
    ".env",
  ])
    writeFileSync(join(root, f), "{}");
  for (const sub of ["msg.sock","msg.lock"]) {
    mkdirSync(join(root,"samba/private",sub));
    writeFileSync(join(root,"samba/private",sub,"123"),"transient");
  }
  for(const key of ["clip.key","replica.key","access.txt","cloudflare","lan.crt"])
    writeFileSync(join(root,"secrets",key),"fixture");
  const files = collect(root);
  assert.deepEqual(Object.keys(files).filter(k=>k.startsWith("secrets/")),["secrets/lan.crt"]);
  assert.ok(!Object.keys(files).some(k => k.includes("/msg.")));
  assert.ok(files["samba/private/passdb.tdb"]);
  assert.ok(!("data/trusted-browsers.json" in files));
  const key = randomBytes(32),
    archive = seal(files, key);
  const dest = join(root, "recovered");
  assert.throws(() => decode(archive, randomBytes(32)));
  assert.throws(() =>
    decode(seal({ ...files, "samba/../oops": "YQ==" }, key), key),
  );
  unpack(decode(archive, key), dest);
  assert.equal(readFileSync(join(dest, "data/root.json"), "utf8"), "{}");
  assert.ok(!existsSync(join(dest, "data/trusted-browsers.json")));
  assert.throws(() => unpack(decode(archive, key), dest));
  archive[25] ^= 4;
  assert.throws(() => decode(archive, key));
});

import net from "node:net";
import { lockedCollect } from "../scripts/vault.mjs";

test("A missing, incomplete or lost TDB barrier cannot produce a snapshot", async t => {
  const base = temp(t);
  for (const d of ["data","local","secrets","samba/private"])
    mkdirSync(join(base,d),{recursive:true});
  for (const f of ["data/root.json",".env","samba/private/passdb.tdb"])
    writeFileSync(join(base,f),"{}");
  const path = join(base,"read.sock");
  await assert.rejects(lockedCollect(base,path));
  for (const manifest of [[],["private/passdb.tdb"]]) {
    const server = net.createServer(s => {
      s.on("error",()=>{});
      s.write(JSON.stringify(manifest)+"\n");
      // Simulate the native lock holder exiting before confirmation.
      s.once("data",()=>s.end());
    });
    await new Promise((resolve,reject)=>server.on("error",reject).listen(path,resolve));
    try { await assert.rejects(lockedCollect(base,path)); }
    finally { await new Promise(resolve=>server.close(resolve)); }
  }
});
