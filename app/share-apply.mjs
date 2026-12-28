// A root-confirmed proposal never replaces the active plan while clients use it.
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { persist } from "./state.mjs";
import { load, validate } from "./shares.mjs";

const inbox="/data/share-apply", request=inbox+"/request.json";
const read=path=>fs.existsSync(path)?JSON.parse(fs.readFileSync(path,"utf8")):null;
const now=()=>Math.floor(Date.now()/1000);
const digest=()=>createHash("sha256").update(
  fs.existsSync("/data/shares.json")?fs.readFileSync("/data/shares.json"):""
).digest("hex");
const pending=new Set(["queued","checking","waiting","switching","restoring","interrupted"]);

export function enabled(){
  return read("/settings/storage.json")?.webApply===true;
}
function agent(){
  return read("/stats/host/share-apply.json");
}
export function application(){
  if(!enabled())return null;
  const q=read(request), report=agent();
  if(!q)return {state:"idle",pending:false};
  const result=report?.id===q.id?report:null;
  let state=result?.state||"queued";
  if(state==="queued"&&now()-q.at>300)state="expired";
  return {state,id:q.id,revision:q.plan.revision,at:q.at,pending:pending.has(state),
    message:result?.message||"",published:result?.published||[],
    proposal:["done","cancelled"].includes(state)?undefined:q.plan.shares,
    cancelling:state==="waiting"&&read(inbox+"/cancel.json")?.id===q.id};
}
export function shareView(){
  const plan=load(), apply=application();
  if(apply&&["done","partial"].includes(apply.state)&&apply.revision!==plan.revision)
    return {...plan,apply:{state:"idle",pending:false,message:"当前版本需重新应用。"}};
  return apply?{...plan,apply}:plan;
}
export function cancel(id){
  const status=application();
  if(!status||status.id!==id||!["queued","waiting","checking"].includes(status.state))
    throw Error("任务状态已改变，请刷新后查看。");
  persist(inbox+"/cancel.json",{id});
  return shareView();
}
export function retry(data,limit){
  const current=load();
  if(data.revision!==current.revision)throw Error("目录已变更，请刷新后重试。");
  const q=read(request);
  if(data.retry){
    if(data.retry!==q?.id||q.base!==digest())throw Error("原策略已改变，请重新编辑。");
    return {revision:current.revision+1,shares:validate(q.plan.shares,limit)};
  }
  if(!current.shares.length)throw Error("请先新建目录。");
  return {revision:current.revision+1,shares:validate(current.shares,limit)};
}
export function enqueue(next){
  const prev=application();
  if(!prev||prev.pending)throw Error("已有目录变更等待处理。");
  const plan=load();
  if(plan.revision+1!==next.revision)throw Error("目录已变更，请刷新后重试。");
  if(!fs.existsSync(inbox))throw Error("Mac 尚未安装共享应用组件。");
  persist(request,{id:randomBytes(16).toString("hex"),at:now(),base:digest(),plan:next});
  return shareView();
}
