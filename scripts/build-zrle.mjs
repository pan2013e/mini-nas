// This single freestanding function needs neither a runtime nor a linker.
// Clang emits a complete module with export_name and imported linear memory.
// Keep the small module inline so existing offline installs need no new mounts.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import assert from "node:assert/strict";

const binary = execFileSync(process.env.CLANG || "clang", [
  "-target",
  "wasm32",
  "-O3",
  "-Wall",
  "-Werror",
  "-fno-builtin",
  "-msimd128",
  "-c",
  "wasm/unpack.c",
  "-o",
  "-",
]);
const module = new WebAssembly.Module(binary);
assert.deepEqual(WebAssembly.Module.exports(module), [
  { name: "unpack", kind: "function" },
]);
for (const entry of WebAssembly.Module.imports(module)) {
  assert.equal(entry.module, "env");
  assert.ok(
    ["__linear_memory", "__indirect_function_table"].includes(entry.name),
  );
}
const file = "app/zrle.mjs";
const source = fs.readFileSync(file, "utf8");
const pattern = /const simdBinary =\s*"[A-Za-z0-9+/=]*";/;
assert.match(source, pattern);
const next = source.replace(
  pattern,
  'const simdBinary =\n  "' + binary.toString("base64") + '";',
);
if (process.argv.includes("--check"))
  assert.ok(
    next === source,
    "Rebuild the WASM module with the same Clang version",
  );
else fs.writeFileSync(file, next);
console.log("ZRLE SIMD", binary.length, "bytes");
