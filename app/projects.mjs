export const restartNames = {
  always: "始终自动重启",
  "unless-stopped": "除手动停止外自动重启",
  "on-failure": "失败时重试",
  "on-failure:3": "失败时重试 3 次",
  no: "不自动重启",
};
export function byProject(rows, filter = "") {
  const projects = new Map(),
    key = filter.trim().toLowerCase();
  for (const c of rows) {
    const project = c.project && c.project !== "—" ? c.project : "独立容器";
    if (
      ![project, c.service, c.name, c.image]
        .join(" ")
        .toLowerCase()
        .includes(key)
    )
      continue;
    if (!projects.has(project)) projects.set(project, []);
    projects.get(project).push(c);
  }
  for (const rows of projects.values())
    rows.sort((a, b) => a.name.localeCompare(b.name));
  return [...projects].sort(
    ([a, aa], [b, bb]) => bb.length - aa.length || a.localeCompare(b),
  );
}

// Compose gives service names, not container IDs. Unknown or filtered-out
// dependencies are deliberately not drawn. Cycles share a level.
export function layers(rows) {
  const parents = new Map(
    rows.map((r) => [
      r,
      rows.filter((x) => x !== r && r.depends?.includes(x.service)),
    ]),
  );
  const depth = new Map(),
    rest = new Set(rows);
  while (rest.size) {
    const leaves = [...rest].filter((r) =>
      parents.get(r).every((x) => depth.has(x)),
    );
    if (!leaves.length) {
      for (const r of rest) depth.set(r, 0);
      break;
    }
    for (const r of leaves) {
      rest.delete(r);
      depth.set(r, Math.max(0, ...parents.get(r).map((x) => depth.get(x) + 1)));
    }
  }
  const ranks = [];
  for (const r of rows)
    (ranks[depth.get(r)] ??= []).push({
      row: r,
      from: parents.get(r).filter((x) => depth.get(x) < depth.get(r)),
    });
  return ranks;
}
