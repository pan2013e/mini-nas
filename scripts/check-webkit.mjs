// Only the --test helper and generated pixels. No Mac screen, mic or credentials.
import { webkit, chromium } from "playwright-core";
import { mediaBridge } from "../app/clipboard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
assert.ok(process.argv[2],"pass the --build-only media executable");
const base=fs.mkdtempSync(path.join(os.tmpdir(),"mini-webkit-"));
const secret=path.join(base,"key"),dir=path.join(base,"clip-ipc");
fs.mkdirSync(path.join(base,"secrets"));
for(const sub of ["media-in","out"])fs.mkdirSync(path.join(dir,sub),{recursive:true});
fs.writeFileSync(secret,crypto.randomBytes(32),{mode:0o600});
fs.linkSync(secret,path.join(base,"secrets","clip.key"));
const session=crypto.randomBytes(32).toString("hex");
const agent=spawn(process.argv[2],[base,"--test"],{stdio:"inherit"});
const media=mediaBridge({dir,secret});
let browser;
try {
  browser=process.env.TEST_CHROME?await chromium.launch({channel:"chrome"}):await webkit.launch();
  const p=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844}});
  p.on("pageerror",e=>console.log(e.message));
  p.on("console",m=>console.log(m.text().slice(0,135)));
  const src=fs.readFileSync("app/desktop.mjs","utf8");
  const code=src.slice(src.indexOf("export class AdaptiveVideo"),src.indexOf("// Touch phones use"));
  await p.exposeFunction("bridge",async (op,sdp,height,fps)=>{
    if(op==="start" && process.env.VARIANT==="busy")throw Error("已有视频会话或请求无效。");
    const reply=await media({session,op,sdp,height,fps});
    if(reply.error)throw Error(reply.error);
    return reply;
  });
  await p.route("**/*",route=>route.fulfill({contentType:"text/html",body:`
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{margin:0}canvas{width:390px;height:219px}.wanVideo{position:fixed;pointer-events:none}</style>
    <div id="viewer"><div id="screen"><canvas width="2560" height="1440"></canvas></div>
    <button id="deskOptions">Menu</button><div id="menu"><label><select id="quality"></select></label>
    <label><select id="rate"></select></label></div></div>`}));
  await p.goto("https://desktop.test");
  await p.evaluate(({code,variant})=>{
    window.localStorage.setItem("mini-desktop-transport-v2","vnc");
    const Peer=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends Peer{
      constructor(...args){
        super(...args);window.peer=this;
        this.addEventListener("iceconnectionstatechange",()=>console.log("ICE",this.iceConnectionState));
        this.addEventListener("track",()=>console.log("video track received"));
      }
    };
    const menu=document.querySelector("#menu");
    const r=window.remote={_canvas:document.querySelector("canvas"),_screen:document.querySelector("#screen"),
      _rfbConnectionState:"connected", _fbWidth:2560,_fbHeight:1440,screenApproved:true,
      media:window.bridge,vncRateControl:document.querySelector("#rate"),cancelPull(){},visualUpdate(){},inputWarning:console.log};
    const choice=(title,options,value,change)=>{
      const label=document.createElement("label"),select=document.createElement("select");
      select.setAttribute("aria-label",title);
      for(const [k,t] of options)select.add(new Option(t,k));
      select.value=value;select.onchange=()=>change(select.value);
      label.append(select);menu.append(label);return select;
    };
    if(variant==="constrained"){
      Object.defineProperty(RTCRtpReceiver,"getCapabilities",{value:undefined});
      Object.defineProperty(RTCRtpTransceiver.prototype,"setCodecPreferences",{value:undefined});
      HTMLVideoElement.prototype.requestVideoFrameCallback=()=>1;
    }
    if(variant==="blocked"){
      const play=HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play=function(){
        if(!window.tapped) {
          this.autoplay=false;
          this.pause();
          return Promise.reject(new DOMException("gesture required","NotAllowedError"));
        }
        return play.call(this);
      };
      document.addEventListener("click",e=>{if(e.target.closest(".rtcPlay"))window.tapped=true},{capture:true});
    }
    const init=new Function(code.replace("export class","class")+";return videoControls")();
    init(r,choice,menu,(parent,child)=>parent.appendChild(child));
  },{code,variant:process.env.VARIANT});
  await p.getByLabel("画面传输").selectOption("rtc");
  if(process.env.VARIANT==="blocked")await p.locator(".rtcPlay").click({timeout:8000});
  await p.waitForFunction(()=>window.remote.videoActive||!document.querySelector("video"),null,{timeout:18000});
  console.log("status",await p.locator(".mediaInfo").textContent());
  if(process.env.VARIANT==="busy"){
    assert.match(await p.locator(".mediaInfo").textContent(),/正被占用/);
    assert.equal(await p.getByLabel("画面传输").inputValue(),"vnc");
    assert.equal(await p.locator("video").count(),0);
  } else {
  assert.match(await p.locator(".mediaInfo").textContent(),/1280 × 720/);
  await p.waitForFunction(()=>remote.videoActive && document.querySelector("video")?.currentTime>.25,null,{timeout:3500});
  await p.waitForTimeout(7000);
  const info=await p.evaluate(()=>[remote.videoActive,peer.connectionState,document.querySelector("video")?.videoWidth,document.querySelector("video")?.videoHeight,document.querySelector("video")?.currentTime]);
  console.log("decoded",info);
  assert.ok(info[0]&&info[1]==="connected"&&info[2]>0&&info[3]>0&&info[4]>.25);
  }
} finally {
  await browser?.close();agent.kill();fs.rmSync(base,{recursive:true,force:true});
}
