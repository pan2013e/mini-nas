// Fixed request envelope. Target discovery and the recovery journal live on macOS.
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { persist } from "./state.mjs";

const read = path => fs.existsSync(path) ? JSON.parse(fs.readFileSync(path,"utf8")) : null;
const reject = message => {throw Error(message)};
export function mounts({settings="/settings",data="/data",stats="/stats/host"}={}){
  const request=data+"/share-apply/mount.json",report=stats+"/mount-control.json";
  function state(){
    const cfg=read(settings+"/mount-control.json");
    if(cfg?.enabled!==true)return null;
    const q=read(request),result=read(report);
    if(q&&result?.id!==q.id){
      const expired=Date.now()/1000-q.time>=120;
      return {...result,token:undefined,id:q.id,action:q.action,
        state:expired?"failed":"queued",pending:!expired,
        message:expired?"请求已过期，请检查主机维护服务":"等待主机执行"};
    }
    return result?{...result,pending:result.state==="busy"}:{state:"online",held:false,pending:false};
  }
  function planned(m){
    if(!m||m.state==="failed"||!(m.held||m.state==="busy"&&m.action==="pause"))return null;
    const cfg=read(settings+"/mount-control.json");
    return {checks:[...(cfg?.checks||[]),...(m.containers||[])],ports:cfg?.ports||[]};
  }
  function submit(input,revision){
    const prev=state();
    if(!prev||prev.pending||input.revision!==revision)reject("挂载状态或策略已变化，请刷新");
    const {action,token}=input;
    if(!["preview","pause","resume"].includes(action)||Object.keys(input).some(k=>!["action","revision","token"].includes(k)))
      reject("无效的挂载请求");
    if((action==="resume")!==!!prev.held)reject("请先核对当前挂载状态");
    const time=Math.floor(Date.now()/1000),id=randomBytes(16).toString("hex");
    if(action==="pause"&&(prev.state!=="preview"||typeof token!=="string"||token!==prev.token||
        !/^[0-9a-f]{64}$/.test(token)||time-prev.at>120))reject("请重新预览将要停止的服务");
    persist(request,{action,revision,time,id,...(action==="pause"?{token}:{})});
    return state();
  }
  return {state,submit,planned};
}
export const control=mounts();
