import { test } from "node:test";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { strict as assert } from "node:assert";
import {
  realpath,
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  link,
  rm,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeFiles, maxFile } from "../app/transfers.mjs";
test("Desktop files require an authenticated Mac, stay confined, and publish atomically", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "mini-transfer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const d of ["received", "outgoing"]) await mkdir(join(root, d));
  const run = exchangeFiles(root);
  const ws = new EventEmitter();
  ws.desktopLogin = { authenticated: false };
  const outgoing = join(root, "outgoing");
  const invoke = async (name, op = "upload", allowed = () => true, len = 3) => {
    const req = Readable.from([Buffer.from("abc")]);
    req.complete = true;
    req.headers = {
      "x-file-name": encodeURIComponent(name),
      "x-transfer": op,
      "content-length": String(len),
    };
    let reply;
    await run(
      req,
      new EventEmitter(),
      (status, data) => {
        reply = { status, data };
      },
      ws,
      allowed,
    );
    return reply;
  };
  assert.equal((await invoke("a")).status, 403);
  ws.desktopLogin.authenticated = true;
  for (const name of [
    "../a",
    "..",
    ".config",
    "a/b",
    "\\bad",
    "a\u0000.txt",
    "a\u202efile",
    "x".repeat(300),
  ]) {
    assert.equal((await invoke(name)).status, 400);
  }
  assert.equal(
    (await invoke("too-large", "upload", () => true, maxFile + 1)).status,
    413,
  );
  assert.equal((await invoke("partial", "upload", () => true, 6)).status, 400);
  let attempts = 0;
  assert.equal(
    (await invoke("expired", "upload", () => ++attempts < 3)).status,
    400,
  );
  assert.deepEqual(await readdir(join(root, "received")), []);
  for (const saved of ["说明.txt", "说明 (1).txt"]) {
    const result = await invoke("说明.txt");
    assert.equal(result.data.saved, saved);
    assert.equal(await readFile(join(root, "received", saved), "utf8"), "abc");
  }
  await writeFile(join(root, "other"), "secret");
  await symlink(join(root, "other"), join(outgoing, "symbolic"));
  await link(join(root, "other"), join(outgoing, "hard"));
  for (const n of ["symbolic", "hard"])
    assert.equal((await invoke(n, "download")).status, 404);
  assert.deepEqual((await invoke("", "list")).data.files, []);
  assert.equal(ws.listenerCount("close"), 0);
});
