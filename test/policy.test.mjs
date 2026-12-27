import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { config, canManage, mayRequest } from "../app/policy.mjs";
import { byProject } from "../app/projects.mjs";
const defaults = config(
  JSON.parse(
    fs.readFileSync(new URL("../console.example.json", import.meta.url)),
  ),
);
const rule = {
  name: "demo-worker-1",
  project: "demo",
  service: "worker",
  image: "example/worker:1",
  imageId:"sha256:"+"1".repeat(64),
};
const policy = config({ ...defaults, allow: [rule] });
function sample(r) {
  return {
    Names: ["/" + r.name],
    Image: r.image,
    ImageID:r.imageId,
    Labels: {
      "com.docker.compose.project": r.project,
      "com.docker.compose.service": r.service,
    },
  };
}
test("default deployment is read only", () => {
  assert.equal(canManage(defaults, sample(rule)), false);
  assert.equal(mayRequest(defaults, rule.name, "stop"), false);
  assert.equal(defaults.desktop, false);
});
test("exact metadata required for lifecycle changes", () => {
  assert.equal(canManage(policy, sample(rule)), true);
  assert.equal(canManage(policy, sample({...rule,imageId:"sha256:"+"2".repeat(64)})),false);
  assert.equal(canManage({...policy,allow:[{...rule,imageId:undefined}]},sample(rule)),false);
  for (const field of Object.keys(rule))
    assert.equal(
      canManage(policy, sample({ ...rule, [field]: "different" })),
      false,
    );
  for (const a of ["start", "stop", "restart"])
    assert.equal(mayRequest(policy, rule.name, a), true);
  assert.equal(mayRequest(policy, rule.name, "delete"), false);
  assert.equal(mayRequest(policy, "demo-worker-1/other", "stop"), false);
  assert.throws(() => config({ ...defaults, allow: [{ ...rule, name: "*" }] }));
});
test("self protection, protected projects and explicit lock labels win", () => {
  const self = { ...rule, project: "mini-console" };
  assert.equal(canManage({ ...defaults, allow: [self] }, sample(self)), false);
  assert.equal(
    canManage({ ...policy, protectedProjects: ["demo"] }, sample(rule)),
    false,
  );
  const locked = sample(rule);
  locked.Labels["mini-nas.protected"] = "true";
  assert.equal(canManage(policy, locked), false);
});
test("group by Compose project and keep standalone containers", () => {
  const rows = [
    rule,
    { ...rule, name: "demo-worker-2" },
    { name: "solo", image: "local", project: "—" },
  ];
  assert.deepEqual(
    byProject(rows).map(([p, c]) => [p, c.length]),
    [
      ["demo", 2],
      ["独立容器", 1],
    ],
  );
  assert.equal(byProject(rows, "WORKER")[0][1].length, 2);
  assert.equal(byProject(rows, "solo")[0][1].length, 1);
});
