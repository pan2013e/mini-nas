#!/bin/sh
# Runs only with disposable tmpfs accounts. No real secrets, host IPC or listener.
set -eu
cd "$(dirname "$0")/.."
docker run --network none --rm --init --pull never -i --tmpfs /data --tmpfs /settings \
  --tmpfs /stats --tmpfs /ipc --tmpfs /ipc-api --tmpfs /var/lib/samba \
  -v "$PWD/app:/app:ro" -v "$PWD/console.example.json:/template.json:ro" \
  -v "$PWD/accounts/accounts.mjs:/fixture.mjs:ro" -v "$PWD/accounts/smb.conf:/etc/samba/smb.conf:ro" \
  -w /app -e LAN_IP=127.0.0.1 -e CONSOLE_HOSTS=console.test -e CONSOLE_VAULT=1 \
  "${TEST_RUNTIME:-mini-nas-storage:runtime-names}" sh -ec '
  ln -s /ipc /users
  mkdir -p /tmp/identity /data/share-apply /stats/host
  cp /app/state.mjs /app/policy.mjs /app/shares.mjs /tmp/identity/
  cp /fixture.mjs /tmp/identity/accounts.mjs
  cp /template.json /settings/console.json
  echo "{\"webApply\":true}" > /settings/storage.json
  exec node --input-type=module
' <<'JS'
import { credential, persist } from "./state.mjs";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
const secret=randomBytes(24).toString("hex");
persist("/data/root.json",{...await credential(secret),initial:false});
const agents=["/tmp/identity/accounts.mjs","/app/server.mjs"].map(f=>spawn(process.execPath,[f],{stdio:"inherit"}));
let token="";
const post=(path,data={})=>new Promise((resolve,reject)=>{
 const req=http.request({socketPath:"/ipc-api/api.sock",method:"POST",path,headers:{
  Origin:"https://console.test",Host:"console.test","Content-Type":"application/json",Authorization:"Bearer "+token
 }},res=>{
  let raw="";res.on("data",c=>raw+=c);
  res.on("end",()=>resolve({code:res.statusCode,...JSON.parse(raw)}));
 });req.on("error",reject);req.end(JSON.stringify(data));
});
try {
 for(let i=0;i<100&&(!fs.existsSync("/ipc/accounts.sock")||!fs.existsSync("/ipc-api/api.sock"));i++)await sleep(50);
 token=(await post("/login",{username:"root",password:secret})).id;
 assert.ok(token);
 const member=await post("/users/save",{login:"editor",label:"Test",create:true,enabled:true,password:"fixture-only-9916",confirmation:secret});
 assert.equal(member.code,200,member.error);
 assert.equal((await post("/shares")).apply.state,"idle");
 const row={revision:0,index:-1,name:"照片",mode:"stage",target:"disk1",size:4,hour:2,minFreeGiB:1,exportSMB:true,rw:"editor",ro:""};
 assert.equal((await post("/save",row)).code,428);
 assert.equal((await post("/save",{...row,confirmation:"incorrect"})).code,403);
 assert(!fs.existsSync("/data/share-apply/request.json"));
 const result=await post("/save",{...row,confirmation:secret});
 assert.equal(result.code,200,result.error);
 assert.equal(result.apply.state,"queued");
 const raw=fs.readFileSync("/data/share-apply/request.json","utf8"),q=JSON.parse(raw);
 assert(!raw.includes(secret)&&!fs.existsSync("/data/shares.json"));
 assert.equal(q.plan.shares[0].rw,"editor");
 assert.equal((await post("/save",{...row,confirmation:secret})).code,400);
 assert.equal((await post("/files/cancel",{id:q.id})).code,428);
 assert.equal((await post("/files/cancel",{id:q.id,confirmation:secret})).code,200);
 persist("/stats/host/share-apply.json",{id:q.id,state:"failed",message:"fixture"});
 assert.equal((await post("/files/apply",{revision:0,retry:q.id,confirmation:secret})).code,200);
 assert.notEqual(JSON.parse(fs.readFileSync("/data/share-apply/request.json")).id,q.id);
 console.log("PASS root recheck, Samba preview, queue without credentials, duplicate, cancel and retry");
 const first=await post("/settings");
 assert.equal(first.ui.skipRoutineReauth,false);
 const enable={...first.ui,skipRoutineReauth:true};
 assert.equal((await post("/settings/save",enable)).code,428);
 assert.equal((await post("/settings/save",{...enable,confirmation:"wrong"})).code,403);
 const changed=await post("/settings/save",{...enable,confirmation:secret});
 assert.equal(changed.code,200,changed.error);
 assert.equal(changed.ui.skipRoutineReauth,true);
 assert.equal(JSON.parse(fs.readFileSync("/data/settings.json")).skipRoutineReauth,true);
 const active=JSON.parse(fs.readFileSync("/data/share-apply/request.json"));
 assert.equal((await post("/files/cancel",{id:active.id})).code,200);
 persist("/stats/host/share-apply.json",{id:active.id,state:"cancelled"});
 assert.equal((await post("/users/save",{login:"editor",enabled:true,label:"Editor",create:false})).code,200);
 assert.equal((await post("/save",row)).code,200);
 assert.equal((await post("/backup/download",{name:"console.key"})).code,403);
 assert.equal((await post("/password",{password:"example-only-2"})).code,400);
 assert.equal((await post("/desktop/enroll",{})).code,403);
 const disable={...changed.ui,skipRoutineReauth:false};
 assert.equal((await post("/settings/save",disable)).code,428);
 assert.equal((await post("/settings/save",{...disable,confirmation:secret})).code,200);
 assert.equal((await post("/save",{...row,skipRoutineReauth:true})).code,428);
 console.log("PASS optional routine approval, protected toggle, password and key, restore defaults");
}finally{for(const agent of agents)agent.kill()}
JS
