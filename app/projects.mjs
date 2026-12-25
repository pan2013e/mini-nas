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
