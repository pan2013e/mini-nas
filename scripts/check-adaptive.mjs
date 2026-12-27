import assert from "node:assert/strict";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../app/desktop.mjs",import.meta.url),"utf8");
const code = src.slice(src.indexOf("export class AdaptiveVideo"),src.indexOf("// Keep all keyboard"));
const {AdaptiveVideo} = await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
const good = {sourceWidth:3072, sourceHeight:1728, viewportPixels:1536,
  decoding:4, jitter:5, buffered:14, estimateKbps:26000, merged:0, encoderP95:22};
function feed(p, stats, n=16, size=true, rate=true) {
  for (let i=0; i<n; i++) p.sample({ssrc:1, timestamp:30000+i*1000, packetsReceived:500,
    framesDecoded:30, packetsLost:0},{ssrc:1,timestamp:29000+i*1000,packetsReceived:0,
    framesDecoded:0,packetsLost:0},{...good,...stats},size,rate);
  return [p.height,p.fps];
}
const p=new AdaptiveVideo();
assert.deepEqual(feed(p,{}),[2160,60]);
assert.deepEqual(feed(p,{merged:16,encoderP95:56},3),[2160,30]);
assert.deepEqual(feed(p,{jitter:53},3),[1440,30]);
assert.deepEqual(feed(p,{buffered:490},1),[720,15]);
assert.deepEqual(feed(p,{sourceWidth:2560,sourceHeight:1440}),[1440,60]);
assert.deepEqual(feed(p,{viewportPixels:500}),[720,60]);
assert.deepEqual(feed(p,{sourceWidth:1920,sourceHeight:1080}),[1080,60]);
assert.deepEqual(feed(new AdaptiveVideo(),{estimateKbps:5000}),[1440,60]);
assert.deepEqual(feed(new AdaptiveVideo(),{sourceWidth:null,sourceHeight:null}),[1440,60]);
p.height=2160;
assert.deepEqual(feed(p,{buffered:490},2,false,true),[2160,15]);
assert.deepEqual(feed(p,{viewportPixels:520},2,false,false),[2160,15]);
console.log("PASS dynamic source, DPR viewport, load, loss, fixed selection and legacy helper");
