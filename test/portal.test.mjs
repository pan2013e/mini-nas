import test from "node:test";
import assert from "node:assert/strict";
import { defaults, options, portalLinks } from "../app/state.mjs";
import fs from "node:fs";
const base = JSON.parse(fs.readFileSync(new URL("../console.example.json", import.meta.url)));
const first={name:"Pictures",url:"https://pictures.example.test",container:"photos-server",icon:"immich"};
const second={name:"Queue",url:"https://queue.example.test/web/",scope:"tailnet"};
test("portal URLs do not become host probes or modify Docker authorization",()=>{
  const prior=defaults(base);
  assert.deepEqual(prior.portal,[]);
  const ui=options(base,{...prior,portal:[second,first]});
  assert.equal(ui.portal[0].scope,"tailnet");
  assert.equal(ui.portal[1].url,first.url+"/");
  assert.deepEqual(ui.shortcuts,prior.shortcuts);
  assert.equal(ui.allow,undefined);
  assert.deepEqual(options(base,ui).portal,ui.portal);
});
test("invalid and duplicate targets are rejected",()=>{
  for (const url of ['javascript:alert(1)','data:text/html,hi','https://u:pw@example.test','//example.test','file:///tmp/a','https://x.test/\na','/desktop','http://','https://a.test\\foo']) {
    assert.throws(()=>portalLinks([{...first,url}]));
  }
  assert.throws(()=>portalLinks([first,{...first,url:first.url+'/'}]));
  for(const extra of [{name:' '},{name:'x'.repeat(49)},{scope:'bad'},{container:'../bad'},{icon:'"><a>'}])
    assert.throws(()=>portalLinks([{...first,...extra}]));
  assert.throws(()=>portalLinks(Array.from({length:33},(_,i)=>({...first,url:first.url+'/'+i}))));
});
