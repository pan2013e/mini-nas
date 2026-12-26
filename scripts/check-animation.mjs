import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import zlib from "node:zlib";
import assert from "node:assert/strict";
import crypto from "node:crypto";
// Load the same worker decoder under Node with local noVNC dependencies.
// All test rectangles are generated in memory and use a continuous zlib stream.
const root = path.resolve("app/node_modules/@novnc/novnc");
globalThis.document = {};
const code =
  fs
    .readFileSync("app/zrle.mjs", "utf8")
    .replaceAll('"/novnc/', '"' + pathToFileURL(root).href + "/") +
  "\nexport {Inflate}";
const mod = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const arena = mod.simdArena();
assert.ok(arena, "SIMD unavailable");
for (const bad of [
  [0, 1, 2],
  [1, 10],
  [17],
  [129],
  [128, 1, 2, 3, 1],
  [130, 0, 0, 0, 0, 0, 0, 2],
  [3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 192],
  [1, 0, 0, 0, 0],
]) {
  const bytes = arena.input(bad.length);
  bytes.set(bad);
  assert.throws(() => arena.draw(bytes, 1, 1, () => {}), /Invalid ZRLE/);
}
const def = zlib.createDeflate({ level: 1 });
let out = [];
const samples = [];
def.on("data", (b) => out.push(b));
for (let n = 0; n < 15; n++) {
  const w = 2560 - 91 * n,
    h = 1580 - 67 * n;
  const blocks = [];
  for (let y = 0; y < h; y += 64)
    for (let x = 0; x < w; x += 64) {
      const cols = Math.min(w - x, 64),
        rows = Math.min(h - y, 64);
      if ((x + y + n) % 7 === 0) blocks.push(Buffer.from([1, 50, 240, 127]));
      else if ((x + y + n) % 5 === 1)
        blocks.push(
          Buffer.concat([
            Buffer.from([2, 240, 0, 18, 30, 200, 201]),
            Buffer.alloc(Math.ceil(cols / 8) * rows, 0x5c),
          ]),
        );
      else {
        const b = Buffer.alloc(cols * rows * 3 + 1);
        for (let i = 1; i < b.length; i++)
          b[i] = ((i >> 2) + x * y + 32 * n + (i % 3) * 11) & 255;
        blocks.push(b);
      }
    }
  const data = Buffer.concat(blocks);
  def.write(data);
  await new Promise((resolve) =>
    def.flush(zlib.constants.Z_SYNC_FLUSH, resolve),
  );
  samples.push({ w, h, buf: Buffer.concat(out) });
  out = [];
}
def.destroy();
const expected = [];
for (const mode of ["pako", "native", "simd"]) {
  const useNative = mode !== "pako";
  const inflator = mod.nativeStream(mode === "simd" ? arena : null);
  const d = mod.fastZRLE({ _inflator: new mod.Inflate() });
  let totalMs = 0;
  for (const [idx, { w, h, buf }] of samples.entries()) {
    const hash = crypto.createHash("sha256");
    const start = performance.now();
    const bytes = useNative
      ? await inflator(buf, 128 * 1024 * 1024, w, h)
      : null;
    let digestMs = 0;
    if (mode === "simd") {
      arena.draw(bytes, w, h, (x, y, w, h, rgba) => {
        const t = performance.now();
        hash.update(rgba);
        digestMs += performance.now() - t;
      });
    } else
      d.decodeRect(
        0,
        0,
        w,
        h,
        {
          inflated: bytes,
          rQwait: () => false,
          rQshift32: () => buf.length,
          rQshiftBytes: () => buf,
        },
        {
          blitImage(x, y, w, h, rgba) {
            const t = performance.now();
            hash.update(rgba);
            digestMs += performance.now() - t;
          },
        },
        24,
      );
    totalMs += performance.now() - start - digestMs;
    const value = hash.digest("hex");
    if (useNative) assert.equal(value, expected[idx]);
    else expected.push(value);
  }
  console.log(mode, totalMs.toFixed(1), "ms", samples.length, "frames");
}
console.log("all frame digests matched");
