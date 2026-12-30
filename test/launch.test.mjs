import test from "node:test";
import assert from "node:assert/strict";
import { catalog, compile } from "../app/launch.mjs";
import { layers } from "../app/projects.mjs";
const id = "f".repeat(24),
  base = {
    name: "test",
    template: "static",
    scope: "local",
    port: 22001,
    cpu: 0.5,
    memory: 256,
    restart: "unless-stopped",
    timezone: "UTC",
  };
test("fixed shape and registered images, never user Compose", () => {
  const c = catalog({ enabled: true }, {});
  const doc = compile(c, base, id),
    a = doc.services.app;
  assert.equal(a.ports[0].host_ip, "127.0.0.1");
  assert.equal(a.read_only, true);
  assert.deepEqual(a.cap_drop, ["ALL"]);
  assert.equal(a.volumes[0].type, "volume");
  assert.equal(a.volumes[0].read_only, true);
  assert.equal(a.labels["mini-nas.instance"], id);
  for (const prop of [
    { scope: "lan" },
    { scope: "all" },
    { name: "../test" },
    { name: "$abc" },
    { name: "test\n" },
    { cpu: 22 },
    { memory: 16384 },
    { port: 445 },
    { port: "22002" },
    { timezone: "$USER" },
    { template: "other" },
    { privileged: true },
    { network_mode: "host" },
    { ports: [] },
    { environment: {} },
    { image: "other" },
    { command: "whoami" },
    { volumes: ["/:/mnt"] },
    { devices: [] },
    { labels: {} },
    { restart: "always" },
  ])
    assert.throws(
      () => compile(c, { ...base, ...prop }, id),
      JSON.stringify(prop),
    );
});
test("only opt-in private bindings, local-only templates cannot publish", () => {
  const c = catalog(
    { expose: ["lan", "tail"] },
    { LAN_IP: "192.168.1.7", TAIL_IP: "0.0.0.0" },
  );
  assert.equal(
    compile(c, { ...base, scope: "lan" }, id).services.app.ports[0].host_ip,
    "192.168.1.7",
  );
  assert.throws(() => compile(c, { ...base, scope: "tail" }, id));
  assert.throws(() =>
    compile(c, { ...base, scope: "lan", template: "valkey" }, id),
  );
});
test("dependency levels survive missing services, cycles and repeated service names", () => {
  const a = { service: "db" },
    b = { service: "db" },
    c = { service: "api", depends: ["db", "gone"] },
    d = { service: "web", depends: ["api"] };
  const l = layers([d, c, a, b]);
  assert.deepEqual(
    l.map((g) => g.length),
    [2, 1, 1],
  );
  assert.deepEqual(l[1][0].from, [a, b]);
  assert.equal(
    layers([
      { service: "a", depends: ["b"] },
      { service: "b", depends: ["a"] },
    ])[0].length,
    2,
  );
});

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {deployer} from "../app/deployer.mjs";

test("preview rejects foreign resources, unavailable ports, stale ticket and lock bypass",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"broker-policy-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const cfg=path.join(root,"cfg.json");
  fs.writeFileSync(cfg,JSON.stringify({enabled:true}));
  const cat=catalog({enabled:true},{});
  const images=cat.templates.map(t=>({RepoDigests:[t.image]}));
  const responses={"/images/json":images,"/networks":[],"/volumes":{Volumes:[]},"/containers/json?all=true":[]};
  const api=async(method,key)=>{assert.equal(method,"GET");return responses[key]};
  const d=deployer(api,{protectedProjects:["nas"],allow:[]},root,cfg);
  const preview=spec=>d.handle({op:"preview",spec});
  const r=await preview(base);
  assert.equal(r.compose.name,"console-app-test");
  await assert.rejects(preview({...base,name:"nas"}),/保护/);
  await assert.rejects(d.handle({op:"create",spec:{...base,port:22222},proof:r.proof}),/预览/);
  await assert.rejects(d.handle({op:"unlock",project:"nas",revision:1}),/更新/);
  responses["/networks"]=[{Name:"console-app-test-net"}];
  await assert.rejects(preview(base),/非托管/);
  responses["/networks"]=[];
  responses["/containers/json?all=true"]=[{Names:["/foo"],Id:"unrelated",Ports:[{PublicPort:22001}]}];
  await assert.rejects(preview(base),/占用/);
  responses["/containers/json?all=true"]=[{Names:["/console-app-test"],Id:"external",Labels:{}}];
  await assert.rejects(preview(base),/接管/);
});

test("custom deployment is opt-in, pinned, unprivileged and uses scoped folders", () => {
  const cat=catalog({custom:true,appData:{slot:"disk3",path:"/Volumes/External/MiniNAS/AppData"}},{});
  const spec={...base,template:"custom",image:"example/server@sha256:"+"b".repeat(64),
    protocol:"tcp",target:8080,user:"1001:1001",extraPorts:[{protocol:"udp",port:22002,target:5001}],
    variables:[{key:"GREETING",value:"$HOME"}],dirs:[{slot:"data",target:"/data",access:"rw"}]};
  const svc=compile(cat,spec,id).services.app;
  assert.equal(svc.environment.GREETING,"$$HOME");
  assert.equal(svc.ports[1].protocol,"udp");
  assert.equal(svc.volumes[0].source,cat.appData.path+"/console-app-test/data");
  assert.equal(svc.volumes[0].bind.create_host_path,false);
  assert.deepEqual(svc.cap_drop,["ALL"]);
  assert.throws(()=>compile(catalog({},{}),spec,id));
  for(const change of [{image:"demo:latest"},{image:"localhost/"+spec.image},{user:"0:0"},{memory:5000},
      {extraPorts:[{protocol:"udp",port:22001,target:5001}]},{variables:[{key:"PASSWORD",value:"demo"}]},
      {dirs:[{...spec.dirs[0],slot:"../"}]},{dirs:[{...spec.dirs[0],target:"/var/run"}]},
      {dirs:[...spec.dirs,{slot:"nested",target:"/data/nested",access:"ro"}]},{privileged:true}])
    assert.throws(()=>compile(cat,{...spec,...change},id));
});
