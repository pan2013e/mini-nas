import { test } from "node:test";
import assert from "node:assert/strict";
import { DesktopLogin } from "../app/desktop-login.mjs";
function handshake(scheme, success = true,client="008",peer="889") {
  const login = new DesktopLogin();
  login.server(Buffer.from("RFB 003."+peer+"\n"));
  login.client(Buffer.from("RFB 003."+client+"\n"));
  login.server(Buffer.from([2, 30, 2]));
  login.client(Buffer.from([scheme]));
  const challenge =
    scheme === 30
      ? Buffer.concat([Buffer.from([0, 2, 0, 128]), Buffer.alloc(256)])
      : Buffer.alloc(16);
  for (const v of challenge) login.server(Buffer.from([v]));
  login.client(Buffer.alloc(128));
  assert.equal(login.authenticated, false);
  login.server(Buffer.from([0, 0, 0, success ? 0 : 1]));
  assert.equal(login.authenticated, false);
  login.server(Buffer.from([10, 0, 5, 160, 32]));
  return login;
}
test("Mac desktop approval reuse requires a successful RFB result and initialized screen", () => {
  for (const scheme of [30, 2]) {
    assert.ok(handshake(scheme).authenticated);
    assert.equal(handshake(scheme, false).authenticated, false);
  }
  assert.equal(handshake(1).authenticated, false);
  assert.equal(handshake(99).authenticated, false);
});

import { orderedInput } from "../app/desktop-login.mjs";
import { LoginQueue } from "../app/login-queue.mjs";

test("Ordered input requires this socket's live Mac login before and after IPC", async () => {
  const ws = {readyState:1, desktopLogin:new DesktopLogin()};
  let called = 0, active = true;
  const send = (op, fn = async () => ++called) =>
    orderedInput(ws, () => active, fn, {op, text:"x"});
  for (const login of [new DesktopLogin(), handshake(30,false), handshake(2,false)]) {
    ws.desktopLogin = login;
    for (const op of ["type","punctuation"]) await assert.rejects(send(op), /login required/);
  }
  assert.equal(called, 0);
  ws.desktopLogin = handshake(30);
  assert.equal(await send("type"),1);
  await assert.rejects(send("punctuation", async () => {
    active = false;
    return {chinese:false};
  }),/expired/);
  active = true;
  await assert.rejects(send("type", async () => {
    ws.readyState = 3;
    throw Error("helper unavailable");
  }),/expired/);
});

test("A shared proxy is paced after failures, not locked for a minute", async () => {
  let now = 0;
  const delays = [];
  const queue = new LoginQueue(() => now, async ms => { delays.push(ms); now += ms; });
  for (let i=0;i<10;i++) assert.equal(await queue.run("proxy", () => false),false);
  assert.equal(await queue.run("proxy", () => true),true);
  assert.equal(delays.at(-1),6000);
  const after = now;
  assert.deepEqual(await Promise.all([true,true].map(ok => queue.run("proxy",()=>ok))), [true,true]);
  assert.equal(now,after);
});

test("Parallel independent sources queue only the expensive check", async () => {
  const q = new LoginQueue();
  let running = 0;
  const verify = async () => {
    assert.equal(++running,1);
    await new Promise(resolve => setImmediate(resolve));
    running--;
    return true;
  };
  assert.deepEqual(await Promise.all(["a","b","a"].map(k => q.run(k,verify))), [true,true,true]);
});

test("Apple extension requires an exact server offer and accepted Mac login",()=>{
  assert(handshake(30,true,"889").authenticated);
  assert(!handshake(30,false,"889").authenticated);
  assert(!handshake(30,true,"889","008").authenticated);
  assert(!handshake(30,true,"809").authenticated);
  assert(!handshake(1,true,"889").authenticated);
});
