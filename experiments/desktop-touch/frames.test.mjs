import {test} from "node:test";
import assert from "node:assert/strict";
import {ContactFrames} from "./frames.mjs";

test("wire size, little-endian display mapping, two distinct fingers and release",()=>{
  const d=new ContactFrames(0x1234);
  const a={id:182,x:0,y:1}, b={id:513,x:0.5,y:0.25};
  const start=d.frame([a,b]);
  assert.equal(start.length,78);
  assert.deepEqual([...start.slice(0,23)],[38,0,74,0,1,0,0,0,0,0,0,0,0,0,52,18,0,0,58,0,9,2,5]);
  assert.deepEqual([...start.slice(23,33)],[192,0,0,64,156,193,32,78,16,39]);
  assert(start.slice(33).every(n=>n===0));
  const moved=d.frame([{...b,x:1},a]);
  assert.deepEqual([...moved.slice(23,33)],[192,0,0,64,156,193,64,156,16,39]);
  const lift=d.frame([b]);
  assert.equal(lift[21],2);
  assert.deepEqual([...lift.slice(23,33)],[0,0,0,64,156,193,32,78,16,39]);
  const cancel=d.cancel();
  assert.equal(cancel[21],1);
  assert.deepEqual([...cancel.slice(23,28)],[1,32,78,16,39]);
  assert.equal(d.cancel()[21],0);
});
test("invalid and excess contacts leave prior state intact",()=>{
  const d=new ContactFrames(1);
  const five=Array.from({length:5},(_,id)=>({id,x:0,y:1}));
  assert.equal(d.frame(five)[21],5);
  assert.throws(()=>d.frame([...five,{id:6,x:0,y:0}]));
  assert.throws(()=>d.frame([five[0],five[0]]));
  assert.throws(()=>d.frame([{id:2,x:-.01,y:0}]));
  assert.equal(d.cancel()[21],5);
});

import {matchedTouchDisplay,touchCapability} from "../../app/desktop-tools.mjs";
test("Apple extended name requires a control session and MSB-first capability",()=>{
  const field=new Uint8Array(23);
  field[5]=0x52;
  assert.equal(touchCapability(field.subarray(0,20)),"plain");
  assert.equal(touchCapability(field),"unsupported");
  field[10]=0x02;
  assert.equal(touchCapability(field),"supported");
  for(const flag of [0x01,0x53,0x58,0x10,0x02]){
    field[5]=flag;assert.equal(touchCapability(field),"restricted");
  }
  field[5]=0x56;assert.equal(touchCapability(field),"session");
  const display={id:9,width:1920,height:1080};
  assert.equal(matchedTouchDisplay(display,3840,2160),9);
  assert.equal(matchedTouchDisplay(display,1600,900),0);
  assert.equal(matchedTouchDisplay(null,1600,900),0);
});

test("calibrated iPhone points use the measured logical range on both axes",()=>{
  const d=new ContactFrames(3);
  for(const [fraction,expected] of [[0,0],[.25,10000],[.5,20000],[.75,30000],[1,40000]]){
    const frame=new DataView(d.frame([{id:1,x:fraction,y:fraction}]).buffer);
    assert.equal(frame.getUint16(24,true),expected);
    assert.equal(frame.getUint16(26,true),expected);
  }
});
