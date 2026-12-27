#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker run --rm -i --network none --read-only --tmpfs /data \
  --mount "type=bind,src=$PWD/app,dst=/app,readonly" -w /app node:24-alpine node --input-type=module <<'JS'
import {load,update} from './shares.mjs';
import assert from 'node:assert/strict';
const data={index:-1,name:'家庭',mode:'stage',minFreeGiB:4,target:'disk2',size:'8',hour:'3',revision:0,exportSMB:true,rw:'owner',ro:'reader'};
const members=['owner','reader'];
assert.throws(()=>update(data,32,['owner']));
const plan=update(data,32,members);
assert.deepEqual(load(),plan);
assert.equal(plan.shares[0].target,'disk2');
assert.throws(()=>update(data,32,members));
const old={...data,revision:1,index:0};
delete old.target;delete old.minFreeGiB;
update(old,32,members);
assert.equal(load().shares[0].target,'disk2');assert.equal(load().shares[0].minFreeGiB,4);
update({...data,index:0,revision:2,mode:'ssd',exportSMB:false},32);
assert.equal(load().shares[0].target,'cache');
assert.equal(load().shares[0].rw,'');
console.log('Policy round-trip, stale revision, UID and old browser guards OK');
JS
