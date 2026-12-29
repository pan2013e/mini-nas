import fs from "node:fs";

// OrbStack can briefly report ENOENT across an atomic host rename. Only
// reopen this single file. Never reuse an earlier lease or retry invalid data.
export function readGuard(read = fs.readFileSync) {
  for (let i = 0; ; ++i) {
    try {
      return JSON.parse(read("/guard/check.json", "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT" || i >= 3) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function checkLease(bindings, guard, now = Date.now() / 1000) {
  if (
    !Number.isInteger(guard.at) ||
    now - guard.at > 95 ||
    now < guard.at - 5 ||
    !bindings.planHash ||
    bindings.planHash !== guard.planHash ||
    !Object.keys(bindings.volumes).length
  )
    throw Error("expired or changed host approval");
  const ids = new Set();
  for (const key of Object.keys(bindings.volumes)) {
    const uuid = bindings.uuids[key];
    if (!uuid || ids.has(uuid) || guard.volumes[key] !== uuid)
      throw Error("volume offline or replaced");
    ids.add(uuid);
  }
}
