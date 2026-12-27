import fs from "node:fs";
const safeName = (x) =>
  typeof x === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(x);
export function config(c) {
  if (
    !c ||
    typeof c.name !== "string" ||
    !c.name.trim() ||
    typeof c.desktop !== "boolean" ||
    !Number.isInteger(c.cacheGiB) ||
    c.cacheGiB < 1 ||
    !safeName(c.cacheName)
  )
    throw Error("Check console name, desktop and cache settings");
  new Intl.DateTimeFormat("en", { timeZone: c.timeZone });
  if (
    !Array.isArray(c.allow) ||
    !Array.isArray(c.protectedProjects) ||
    !c.protectedProjects.every(safeName)
  )
    throw Error("Invalid container policy");
  if (
    !Array.isArray(c.shortcuts) ||
    c.shortcuts.length > 12 ||
    c.shortcuts.some(
      (s) =>
        !s.name ||
        !Number.isInteger(s.port) ||
        s.port < 1 ||
        s.port > 65535 ||
        (s.healthPath && !/^\/[a-zA-Z0-9/._-]*$/.test(s.healthPath)),
    )
  )
    throw Error("Invalid local shortcut");
  for (const item of c.allow) {
    if (
      ![item.name, item.service, item.project].every(safeName) ||
      typeof item.image !== "string" ||
      !item.image ||
      (item.imageId!==undefined && !/^sha256:[0-9a-f]{64}$/.test(item.imageId)) ||
      item.image.includes("*")
    )
      throw Error(
        "Allow rules need an exact container name, service, project and image",
      );
  }
  for (const value of Object.values(c.icons || {}))
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      !value.every((x) => typeof x === "string") ||
      !safeName(value[1]) ||
      !/^#[a-f0-9]{6}$/i.test(value[2])
    )
      throw Error("Invalid icon settings");
  return c;
}
export function readConfig() {
  return config(JSON.parse(fs.readFileSync("/settings/console.json", "utf8")));
}
export function mayRequest(c, name, action) {
  return (
    ["start", "stop", "restart"].includes(action) &&
    safeName(name) &&
    c.allow.some((r) => r.name === name)
  );
}
// Only trust fresh Docker metadata. Denials override even an exact allow rule.
export function canManage(c, container) {
  const name = container.Names[0].slice(1),
    labels = container.Labels || {};
  const project = labels["com.docker.compose.project"],
    service = labels["com.docker.compose.service"];
  if (
    !project ||
    !service ||
    project === "mini-console" ||
    project === process.env.CONSOLE_PROJECT ||
    c.protectedProjects.includes(project) ||
    labels["mini-nas.protected"] === "true"
  )
    return false;
  return c.allow.some(
    (r) =>
      r.name === name &&
      r.project === project &&
      r.service === service &&
      r.image === container.Image && !!r.imageId && r.imageId === container.ImageID,
  );
}
