import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, createHash } from "node:crypto";
import fs from "node:fs";
import { join, dirname as rootOf } from "node:path";
import {registry, bindings, choices, stable, volumes} from "./mounts.mjs";
import { catalog, compile, exact, customImage, templateFor, requireApp as check } from "./launch.mjs";

const exec = promisify(execFile);
const hash = (doc) =>
  createHash("sha256").update(JSON.stringify(doc)).digest("hex");
const ident = "mini-nas.instance";
const composeLabel = "com.docker.compose.project";
const safeId = (v) => typeof v === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(v);
function write(file, data) {
  const fd = fs.openSync(file + ".next", "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(file + ".next", file);
  const dir = fs.openSync(rootOf(file), "r");
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}
// This fixed program runs in the approved file service. No host paths or
// program text are accepted from clients. Existing unclaimed folders fail closed.
const claimDirectories=String.raw`
import os,json,sys,stat,re,fcntl
from pathlib import Path
from maintenance import guard
from volume_guard import opened,require
q=json.loads(sys.argv[1])
project,uid,slot=q["project"],q["uid"],q["slot"]
require(re.fullmatch('[a-z][a-z0-9-]{0,62}',project) and re.fullmatch('[a-f0-9]{24}',uid),'bad owner')
b=json.loads(Path('/policy/bindings.json').read_text())
plan=json.loads(Path('/policy/shares.json').read_text())
r=next(x for x in plan['shares'] if x['name']=='AppData')
require(b['approvedRevision']==plan['revision'] and b.get('driver')=='direct' and
        r['mode']=='direct' and r.get('dockerAccess')=='apps' and not r['exportSMB'] and
        r['target']==slot and slot in b['volumes'],'unapproved app root')
guard(b)
root=Path('/volumes')/slot/'AppData'
claims=Path('/work/direct-claims')
claims.mkdir(mode=0o700,exist_ok=True)
def ensure(parent,name,claim,create):
    marker=claims/claim
    owner=[uid,b['volumes'][slot]]
    if not marker.exists():
        require(create,'unknown owner')
        os.mkdir(name,0o700,dir_fd=parent)
        with marker.open('x') as f:
            json.dump(owner,f); f.flush();os.fsync(f.fileno())
        os.fsync(parent)
    require(json.loads(marker.read_text())==owner,'wrong owner')
    info=os.stat(name,dir_fd=parent,follow_symlinks=False)
    require(stat.S_ISDIR(info.st_mode) and info.st_dev==os.fstat(parent).st_dev,'invalid directory')
with opened(claims) as lock, opened(root) as top:
    fcntl.flock(lock,fcntl.LOCK_EX)
    require(os.fstat(top).st_dev==root.parent.stat().st_dev,'nested mount')
    ensure(top,project,project,q['new'])
    with opened(project,parent=top) as parent:
        for item in q['items']:
            name=item['name']
            require(re.fullmatch('[a-z][a-z0-9-]{0,30}',name),'bad slot')
            ensure(parent,name,project+'.'+name,item['create'])
    os.fsync(lock)
guard(b)
`;
const portsFor=s=>[s.port,...(s.extraPorts||[]).map(x=>x.port)];
export function deployer(
  api,
  policy,
  root = "/managed",
  source = "/settings/launch.json",
  viewRoot = "/host-stats/app-storage",
) {
  const cat = catalog(
    fs.existsSync(source) ? JSON.parse(fs.readFileSync(source)) : {},
    process.env,
  );
  const state = join(root, "state.json");
  const records = new Map();
  if (fs.existsSync(state))
    for (const r of JSON.parse(fs.readFileSync(state))) {
      check(safeId(r.project) && /^[0-9a-f]{24}$/.test(r.uid));
      records.set(r.project, r);
    }
  // Bind a short-lived ticket to the full preview, including its new owner label.
  const previews = new Map();
  let busy = false, pull=null;
  const protectedName = (p) =>
    policy.protectedProjects.includes(p) ||
    p === "mini-console" ||
    policy.allow.some((a) => a.project === p || a.name === p) ||
    p === process.env.CONSOLE_PROJECT;
  const save = (r) => {
    write(state, [
      ...[...records.values()].filter((x) => x.project !== r.project),
      r,
    ]);
    records.set(r.project, r);
  };
  const exactContainer = (r, c) =>
    c &&
    r &&
    c.Names.includes("/" + r.project) &&
    c.Labels?.[composeLabel] === r.project &&
    c.Labels?.[ident] === r.uid &&
    c.Labels?.["com.docker.compose.service"] === "app" &&
    c.Labels?.["mini-nas.protected"] !== "true";
  function owned(c) {
    const r = records.get(c.Labels?.[composeLabel]);
    if (
      !cat.enabled ||
      !r ||
      r.pending ||
      r.removed ||
      protectedName(r.project) ||
      r.cid !== c.Id ||
      !exactContainer(r, c)
    )
      return null;
    return {
      project: r.project,
      locked: r.locked,
      revision: r.rev,
      title: r.spec.name,
    };
  }
  async function inventory() {
    const [images, nets, vols] = await Promise.all([
      api("GET", "/images/json"),
      api("GET", "/networks"),
      api("GET", "/volumes"),
    ]);
    return { images, nets, vols: vols.Volumes || [] };
  }
  async function run(doc, args) {
    const file = join(root, doc.name + ".json");
    write(file, doc);
    await exec(
      "/usr/local/bin/docker",
      [
        "compose",
        "--env-file",
        "/dev/null",
        "--project-name",
        doc.name,
        "-f",
        file,
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: "/tmp",
          DOCKER_HOST: "unix:///var/run/docker.sock",
          COMPOSE_DISABLE_ENV_FILE: "1",
        },
        timeout: 23000,
        maxBuffer: 128 * 1024,
        killSignal: "SIGKILL",
      },
    );
  }
  const fingerprint = doc=>hash(stable(doc));
  const visible = all=>registry(all, process.env.CONSOLE_PROJECT,viewRoot);
  async function prepare(t, spec, views, project, uid, previous, provision) {
    if(spec.template==="custom" && spec.dirs.length){
      const projectName=process.env.CONSOLE_PROJECT;
      const files=(await list()).find(c=>c.Labels?.[composeLabel]===projectName&&
        c.Labels?.["com.docker.compose.service"]==="files"&&c.Labels?.["mini-nas.protected"]==="true"&&
        c.State==="running"&&/\(healthy\)/.test(c.Status));
      const root=files?.Mounts?.find(m=>m.Type==="bind"&&m.Destination==="/volumes/"+cat.appData.slot);
      check(root && root.Source+"/AppData"===cat.appData.path,"AppData 不可用，已拒绝空目录挂载");
      const q={project,uid,slot:cat.appData.slot,new:provision&&!previous?.dirs?.length,
        items:spec.dirs.map(d=>({name:d.slot,create:provision&&!previous?.dirs?.some(x=>x.slot===d.slot)}))};
      try{
        await exec("/usr/local/bin/docker",["exec","-w","/storage",files.Id,"python3","-B","-c",claimDirectories,JSON.stringify(q)],{timeout:8000,maxBuffer:4096});
      }catch{check(false,"挂载归属或磁盘核验失败，已有目录不会自动接管");}
    }
    for(const m of bindings(t,spec,views)) {
      const exists=previous?.mounts?.some(x=>x.share===m.share && x.slot===m.slot);
      const action=provision&&!exists?"create":"existing";
      try {
        await exec("/usr/local/bin/docker",["exec",m.view.cid,"python3","-B","/storage/provider.py",
          "grant",project,m.slot,uid,m.view.epoch,action],{timeout:6000,maxBuffer:4096});
      } catch {
        check(false,"存储目录不可用、已存在或挂载已变化，请核对原目录后再试");
      }
    }
  }
  const list = () => api("GET", "/containers/json?all=true");
  const publicRecord = (r) => ({
    project: r.project,
    rev: r.rev,
    spec: r.spec,
    locked: r.locked,
    removed: r.removed,
    pending: r.pending,
    previous: r.previous?.spec || null,
    paused:!!r.paused,
  });
  async function perform(body) {
    exact(body, ["op", "project", "spec", "revision", "proof"]);
    if(body.op==="pull"){
      check(cat.enabled && cat.custom,"未开放自定义镜像");
      exact(body.spec,["image"]);
      const image=customImage(body.spec.image);
      check(!pull?.running,"已有镜像下载任务");
      const job=pull={image,running:true};
      exec("/usr/local/bin/docker",["pull",image],{cwd:root,timeout:600000,maxBuffer:4194304,
        env:{HOME:"/tmp",PATH:"/usr/local/bin:/usr/bin:/bin",DOCKER_HOST:"unix:///var/run/docker.sock"}})
        .then(()=>{job.ok=true},()=>{job.ok=false}).finally(()=>{job.running=false});
      return {started:true};
    }
    const { op, project, spec, revision, proof } = body;
    const [all, inv] = await Promise.all([list(), inventory()]);
    const views = visible(all);
    const available = (t) =>
      inv.images.some((i) =>
        i.RepoDigests?.some((x) => x.split("@")[1] === t.image.split("@")[1]),
      );
    if (op === "inventory") {
      return {
        enabled: cat.enabled,
        custom: cat.custom,
        appFolders:!!cat.appData?.path,
        pull:pull?{...pull}:null,
        lo: cat.lo,
        hi: cat.hi,
        prefix: cat.prefix,
        addresses: cat.addresses,
        shares:views.map(({name,access,mode})=>({name,access,mode})),
        templates: cat.templates.map(
          ({
            id,
            title,
            description,
            web,
            port,
            volume,
            readonly,
            localOnly,
            image,
          }) => ({
            id,
            title,
            description,
            web,
            port,
            volume,
            readonly,
            localOnly,
            image,
            mountTargets:choices(cat.templates.find(x=>x.id===id)),
            mountable:!!cat.templates.find(x=>x.id===id && (x.nginx||x.command?.length)),
            ready: available({ image }),
          }),
        ),
        records: [...records.values()].map(publicRecord),
        ports: [
          ...new Set(
            all.flatMap((c) =>
              (c.Ports || []).map((p) => p.PublicPort).filter(Boolean),
            ),
          ),
        ],
        images: inv.images.map((x) => ({
          tags: x.RepoTags || [],
          refs:(x.RepoDigests||[]).filter(ref=>{try{customImage(ref,true);return true}catch{return false}}),
          size: x.Size,
          id: x.Id.slice(7, 19),
        })),
        networks: inv.nets.map((x) => ({
          name: x.Name,
          driver: x.Driver,
          internal: x.Internal,
        })),
        volumes: volumes(inv.vols,all),
      };
    }
    check(cat.enabled, "部署功能未启用");
    check(
      [
        "preview",
        "create",
        "update",
        "rollback",
        "remove",
        "lock",
        "unlock",
        "start",
        "stop",
        "restart",
        "restore",
      ].includes(op),
      "未知操作",
    );
    const existing = records.get(project);
    const editing = !!project;
    check(
      !editing || (existing && existing.rev === revision && safeId(project)),
      "应用状态已更新，请重新打开",
    );
    check(
      !editing || !existing.pending,
      "上一次部署中断，请在主机上核对后再操作",
    );
    check(editing || op === "preview" || op === "create");
    if(["start","stop","restart","remove","lock","unlock"].includes(op))
      check(!spec,"运行控制不可更改挂载");
    const draft =
      op === "rollback" ? existing?.previous?.spec : (spec ?? existing?.spec);
    const ticket = previews.get(proof);
    const uid = existing?.uid || ticket?.uid || randomBytes(12).toString("hex");
    const retiring = editing && ["lock","unlock","stop","remove"].includes(op);
    if(retiring)check(!spec,"不可在清理操作中修改模板");
    const doc = retiring ? null : compile(cat,draft,uid,views),
      p = retiring ? existing.project : doc.name,
      t = retiring ? null : templateFor(cat,draft);
    check(
      !protectedName(p) && !policy.protectedProjects.includes(draft.name),
      "项目名称受保护",
    );
    check(
      editing
        ? project === p && existing.spec.template === draft.template
        : !records.has(p),
      "应用名称已被使用或不允许修改",
    );
    const r = existing || {
      uid,
      project: p,
      rev: 0,
      locked: true,
      removed: false,
    };
    const found = all.filter(
      (c) => c.Names.includes("/" + p) || c.Labels?.[composeLabel] === p,
    );
    const current = found[0];
    check(
      found.length <= 1 &&
        (!current ||
          (exactContainer(r, current) && r.cid === current.Id && !r.removed)),
      "同名容器或项目不属于管理中心，已拒绝接管",
    );
    for (const obj of [...inv.nets, ...inv.vols]) {
      if (
        obj.Name === p + "-data" ||
        obj.Name === p + "-net" ||
        obj.Labels?.[composeLabel] === p
      )
        check(
          editing &&
            obj.Labels?.[ident] === uid &&
            obj.Labels?.[composeLabel] === p,
          "已有非托管卷或网络，已拒绝复用",
        );
    }
    const volume = inv.vols.find((x) => x.Name === p + "-data");
    if (volume)
      check(
        volume.Driver === "local" && !Object.keys(volume.Options || {}).length,
        "不支持此类型的数据卷",
      );
    if (op === "lock" || op === "unlock") {
      check(current && !r.removed && r.locked === (op === "unlock"));
      save({ ...r, rev: r.rev + 1, locked: op === "lock" });
      return { project: p };
    }
    if (op === "remove" || ["start", "stop", "restart"].includes(op)) {
      check(!r.locked && current && !r.removed, "应用受保护或容器已变更");
      if (op === "remove") {
        // Remove the exact container, never a volume or an entire foreign project.
        if (current.State === "running")
          await api("POST", "/containers/" + r.cid + "/stop?t=10");
        await api("DELETE", "/containers/" + r.cid + "?v=false");
        save({ ...r, rev: r.rev + 1, removed: true, locked: true, cid: null });
        const net = inv.nets.find(
          (x) => x.Name === p + "-net" && x.Labels?.[ident] === uid,
        );
        if (net) await api("DELETE", "/networks/" + net.Id).catch(() => {});
      } else {
        if(op!=="stop" && r.spec.dirs?.length)await prepare(t,draft,views,p,uid,r.spec,false);
        if (op!=="stop" && r.spec.mounts?.length) {
          check(fingerprint(doc)===r.digest,"挂载配置已更改");
          await prepare(t,draft,views,p,uid,r.spec,false);
          if(current.Labels["mini-nas.views"]!==doc.services.app.labels["mini-nas.views"]) {
            await reconnect(r,current,doc);
            return {project:p};
          }
        }
        if (op==="stop" && r.paused)save({...r,paused:false,rev:r.rev+1});
        if (op!=="stop" || current.State==="running")
          await api("POST", "/containers/" + r.cid + "/" + op);
      }
      return { project: p };
    }
    check(draft.template==="custom"?inv.images.some(i=>i.RepoDigests?.includes(t.image)):available(t),
      "Mac 上还没有此镜像，下载后才能创建");
    const wanted=portsFor(draft);
    check(
      !all.some(
        (c) =>
          c.Id !== current?.Id &&
          (c.Ports || []).some((q) => q.PublicPort === draft.port),
      ),
      "端口已被 Docker 占用",
    );
    check(
      ![...records.values()].some(
        (x) => !x.removed && x.project !== p && portsFor(x.spec).some(n=>wanted.includes(n)),
      ),
      "端口已分配给其他应用",
    );
    if (r.needsVolume) check(volume, "找不到原始数据卷，拒绝用空卷覆盖");
    // A second deterministic hash allows rollback only while the approved catalog is unchanged.
    const validation = fingerprint(compile(cat, draft, "0".repeat(24),views));
    if (op === "preview") {
      const token = randomBytes(24).toString("hex");
      if (previews.size >= 128) previews.delete(previews.keys().next().value);
      previews.set(token, {
        uid,
        digest: hash(doc),
        until: Date.now() + 300000,
      });
      return { compose: doc, proof: token };
    }
    check(
      ticket && ticket.until > Date.now() && ticket.digest === hash(doc),
      "预览已失效，请重新核对",
    );
    previews.delete(proof);
    check(
      (op === "create" && !editing) ||
        (op === "restore" && r.removed) ||
        (["update", "rollback"].includes(op) &&
          current &&
          !r.locked &&
          !r.removed),
      "应用受保护或操作不匹配",
    );
    if (op === "restore") check(hash(r.spec) === hash(draft));
    if (op === "rollback")
      check(validation === r.previous?.proof, "旧版模板或地址已变化");
    check(editing || records.size < 40, "已达托管项目上限");
    check(
      [...records.values()].filter((x) => !x.removed && x.project !== p)
        .length < 12,
      "已达运行项目上限",
    );
    const old = r.spec && compile(cat, r.spec, uid,views);
    if (old)
      check(fingerprint(old) === r.digest, "已批准的模板或主机设置有变化，需先核对");
    const next = {
      ...r,
      rev: r.rev + 1,
      pending: true,
      spec: draft,
      digest: fingerprint(doc),
      removed: false,
      paused: false,
      locked: true,
    };
    const up = [
      "up",
      "--no-build",
      "--pull",
      "never",
      "--no-deps",
      "--wait",
      "--wait-timeout",
      "12",
      "app",
    ];
    async function deploy(v) {
      await run(v, up);
      await new Promise((done) => setTimeout(done, 850));
      const fresh = (await list()).find((c) => exactContainer(r, c));
      check(
        fresh?.State === "running" &&
          !/unhealthy|restarting/.test(fresh.Status),
        "启动检查失败",
      );
      for(const rule of v.services.app.ports)check(
        fresh.Ports.some(
          (p) =>
            p.IP === rule.host_ip &&
            p.PublicPort === Number(rule.published) &&
            p.PrivatePort === rule.target && p.Type===rule.protocol,
        ),
        "端口映射未生效",
      );
      return fresh.Id;
    }
    await prepare(t,draft,views,p,uid,r.spec,op==="create"||op==="update");
    save(next);
    try {
      const cid = await deploy(doc);
      const previous = current
        ? { spec: r.spec, proof: fingerprint(compile(cat, r.spec, "0".repeat(24),views)) }
        : r.previous;
      save({ ...next, previous, cid, pending: false, needsVolume: !!doc.volumes || !!volume });
      return { project: p, locked: true };
    } catch (error) {
      // No volume removal. A lost CLI acknowledgement is ambiguous, keep it frozen.
      if (error.killed) check(false, "部署超时，已锁定，需在主机核对");
      try {
        const after = (await list()).filter(
          (c) => c.Names.includes("/" + p) || c.Labels?.[composeLabel] === p,
        );
        check(after.every((c) => exactContainer(r, c)));
        if (current) {
          const cid = await deploy(old);
          if (current.State !== "running")
            await api("POST", "/containers/" + cid + "/stop?t=10");
          save({ ...r, cid, rev: next.rev, locked: true });
        } else {
          for (const c of after)
            await api("DELETE", "/containers/" + c.Id + "?force=1&v=false");
          save({ ...next, pending: false, removed: true, cid: null });
        }
      } catch {
        check(false, "启动或回退未完成，已锁定，请在主机核对");
      }
      check(
        false,
        current
          ? "启动检查失败，已恢复原配置并保护"
          : "启动检查失败，已移除未完成容器，保留配置与卷",
      );
    }
  }
  async function reconnect(r,current,doc) {
    check(exactContainer(r,current)&&current.Id===r.cid&&fingerprint(doc)===r.digest);
    // Recheck ownership immediately before allowing Compose to recreate.
    const peers=(await list()).filter(c=>c.Names.includes("/"+r.project)||
      c.Labels?.[composeLabel]===r.project);
    check(peers.length===1&&peers[0].Id===r.cid&&exactContainer(r,peers[0]));
    const next={...r,pending:true,rev:r.rev+1};
    save(next);
    // Never recreate an unmanaged/replaced container. Leave ambiguous
    // Compose outcomes locked for explicit inspection.
    await run(doc,["up","--force-recreate","--no-build","--pull","never","--no-deps",
                   "--wait","--wait-timeout","12","app"]);
    const fresh=(await list()).find(c=>exactContainer(r,c));
    check(fresh?.State==="running" && fresh.Labels["mini-nas.views"]===doc.services.app.labels["mini-nas.views"]);
    save({...next,cid:fresh.Id,paused:false,pending:false});
  }
  async function reconcile() {
    if(busy||!cat.enabled)return;
    const mounted=[...records.values()].filter(r=>!r.pending&&!r.removed&&
      r.spec?.mounts?.length&&!protectedName(r.project));
    if (!mounted.length)return;
    busy=true;
    try {
      const all=await list(), views=visible(all);
      for(const r of mounted) {
        const current=all.find(c=>c.Id===r.cid);
        if(!exactContainer(r,current))continue;
        // A user-stopped app stays stopped across a provider remount.
        if(!r.paused && !["running","restarting"].includes(current.State))continue;
        let doc;
        try {
          doc=compile(cat,r.spec,r.uid,views);
          check(fingerprint(doc)===r.digest);
        } catch {
          if (!r.paused) {
            if(current.State==="running"||current.State==="restarting") {
              try { await api("POST","/containers/"+r.cid+"/stop?t=10"); }
              catch { continue; }
            }
            save({...r,rev:r.rev+1,paused:true});
          }
          continue;
        }
        if(!r.paused&&current.Labels["mini-nas.views"]===doc.services.app.labels["mini-nas.views"])continue;
        const t=cat.templates.find(x=>x.id===r.spec.template);
        const inv=await inventory();
        if(r.needsVolume && !inv.vols.some(v=>v.Name===r.project+"-data"&&v.Labels?.[ident]===r.uid&&
           v.Driver==="local"&&!Object.keys(v.Options||{}).length))continue;
        if(!inv.nets.some(n=>n.Name===r.project+"-net"&&n.Labels?.[ident]===r.uid))continue;
        if(all.some(c=>c.Id!==r.cid && c.Labels?.[composeLabel]===r.project))continue;
        try {
          await prepare(t,r.spec,views,r.project,r.uid,r.spec,false);
          await reconnect(r,current,doc);
        } catch { /* Missing directory waits. Interrupted rebuild stays locked. */ }
      }
    } finally {busy=false;}
  }
  return {
    owned,
    reconcile,
    async handle(body) {
      if(body?.op==="inventory")return perform(body);
      check(!busy, "已有部署任务，请稍候");
      busy = true;
      try {
        return await perform(body);
      } finally {
        busy = false;
      }
    },
  };
}
