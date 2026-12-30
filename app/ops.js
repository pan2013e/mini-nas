import { restartNames } from "/projects.mjs";
const titles = {
  login: "管理登录",
  layout: "调整首页布局",
  logout: "退出登录",
  password: "修改管理员密码",
  settings: "保存设置",
  shares: "保存共享策略",
  shareApply: "申请应用共享策略",
  shareCancel: "取消共享变更",
  users: "更改 SMB 账号",
  enroll: "授权 Mac 自动登录",
  revoke: "撤销浏览器信任",
  manage: "容器操作",
  deploy: "应用部署",
  key: "下载恢复密钥",
  download: "下载备份",
  backup: "手动备份",
  fileBackup: "请求共享文件备份",
  pauseVolumes:"申请暂停挂载",
  resumeVolumes:"申请恢复挂载",
  "auto-backup": "自动备份",
  verify: "校验备份",
  logs: "查看容器日志",
  seen: "通知标为已读",
  mac: "Mac 桌面认证",
  screen: "开启低延迟画面",
  sound: "收听 Mac",
  mic: "发送麦克风",
  display: "自适应分辨率",
};
const when = (t) => new Date(t).toLocaleString("zh-CN", { hour12: false });
const format = (v, unit) =>
  Number.isFinite(v)
    ? v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " " + unit
    : "—";
// Live counters use bytes/s. Existing history rows are MiB/s.
// Choose one unit per history graph, for axes and peaks. Individual readings adapt to their own magnitude.
const rateScale = bytes => bytes>=125000 ? [125000,"Mbps"] : [125,"Kbps"];
export function networkRate(bytes){
  const [factor,unit]=rateScale(bytes);
  return format(bytes/factor,unit);
}
export function operations({ $, el, api, put, navigate, stepUp }) {
  let page=1;
  const pageSize=15;
  let data,
    kind = "monitor",
    version = 0;
  const levels = { critical: "严重", warning: "警告", info: "提示" };
  const pane = $("opsPane");
  const button = (text, fn) => {
    const b = el("button", text);
    b.onclick = fn;
    return b;
  };
  const fields = [
    ["cpu", "CPU", "%"],
    ["ram", "内存", "%"],
    ["temp", "CPU 温度", "°C"],
    ["gpu", "GPU", "%"],
    ["gpuTemp", "GPU 温度", "°C"],
    ["watts", "系统功耗", "W"],
    ["swap", "交换空间", "GiB"],
    ["fan", "风扇转速", "rpm"],
    ["rx", "网络接收", "bitrate"],
    ["tx", "网络发送", "bitrate"],
    ["disk", "内置 SSD 已用", "%"],
    ["reads", "磁盘读取", "MiB/s"],
    ["writes", "磁盘写入", "MiB/s"],
    ["running", "运行中容器", "个"],
  ];
  function graph([key, label, unit], points, span) {
    const card = el("article", "", "opGraph");
    const values = points.filter((x) => Number.isFinite(x[key]));
    const last = values.at(-1);
    let multiplier=1;
    const rate=unit==="bitrate";
    if(rate){
      const highest=Math.max(0,...values.map(p=>p.peak?.[key]??p[key]));
      const [factor,suffix]=rateScale(highest*1048576);
      multiplier=1048576/factor;
      unit=suffix;
    }
    const value=p=>p[key]*multiplier;
    const peak=p=>(p.peak?.[key]??p[key])*multiplier;
    const show=n=>rate ? networkRate(n*1048576) : format(n,unit);
    card.append(el("small",label+(rate&&last?" · "+unit:"")),el("strong",show(last?.[key])));
    if (!last) {
      card.append(el("p", "等待数据"));
      return card;
    }
    const max = Math.max(unit === "%" ? 100 : 0.01, ...values.map(peak));
    const minTime = Date.now() - span;
    const c = document.createElement("canvas");
    const scale=Math.max(1,Math.min(3,devicePixelRatio||1));
    c.width=600*scale;c.height=140*scale;
    c.ariaLabel = label + " 趋势";
    const ctx = c.getContext("2d");
    ctx.scale(scale,scale);
    ctx.strokeStyle = "#8795a259";
    ctx.fillStyle="#8291a5";ctx.font="15px system-ui";
    ctx.lineWidth = 1;
    for (const y of [10, 70, 130]) {
      ctx.beginPath();
      ctx.fillText(String(Number((max*(130-y)/120).toFixed(1))),1,Math.max(14,y+2));
      ctx.moveTo(46, y);
      ctx.lineTo(600, y);
      ctx.stroke();
    }
    ctx.strokeStyle = unit === "°C" ? "#dc541a" : "#187976";
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = 3;
    ctx.beginPath();
    let prev;
    for (const p of values) {
      const x = Math.min(595, Math.max(46, 46+(549 * (p.at - minTime)) / span)),
        y = 130 - (118 * value(p)) / max;
      if (peak(p) > value(p)) {
        ctx.fillStyle = "#c9803890";
        const upper = 130 - (118 * peak(p)) / max;
        ctx.fillRect(x - 0.8, upper, 1.6, Math.max(1, y - upper));
        ctx.fillStyle = ctx.strokeStyle;
      }
      if (!prev || p.at - prev.at > data.step * 120000) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      if(values.length===1)ctx.fillRect(x-2,y-2,4,4);
      prev = p;
    }
    ctx.stroke();
    const stats = el("small", "");
    const reset = () =>
      (stats.textContent =
        "峰值 " +
        format(Math.max(...values.map(peak)), unit));
    reset();
    c.onpointermove = (e) => {
      const box = c.getBoundingClientRect();
      const at = minTime + Math.max(0,((e.clientX-box.left)*600/box.width-46)/549)*span;
      const x = values.reduce((a, b) =>
        Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a,
      );
      if (Math.abs(x.at - at) > Math.max(60000 * data.step, span * 0.01)) {
        stats.textContent = when(at) + " · 无数据";
        return;
      }
      stats.textContent =
        when(x.at) +
        " · " +
        show(x[key]) +
        (data.step > 1 ? " · 峰值 " + format(peak(x), unit) : "");
    };
    c.onpointerleave = reset;
    const axis = el("div", "", "opAxis");
    const short = (t) =>
      new Date(t).toLocaleString(
        "zh-CN",
        span > 86400000
          ? { month: "numeric", day: "numeric" }
          : { hour: "2-digit", minute: "2-digit", hour12: false },
      );
    for (const t of [minTime, minTime + span / 2, minTime + span])
      axis.append(el("span", short(t)));
    card.append(c, axis, stats);
    return card;
  }
  function badge(summary) {
    const count = summary?.unread || 0;
    $("noticesCount").hidden = !count;
    put("noticesCount", String(count));
    const counts = summary?.counts || {};
    $("noticesCount").dataset.level = counts.critical
      ? "critical"
      : counts.warning
        ? "warning"
        : "info";
  }
  function controls(){
    for (const t of $("opsTabs").children)
      t.setAttribute("aria-pressed", String(t.dataset.view === kind));
    const monitor = kind === "monitor";
    $("opsHours").hidden = !monitor;
    $("opsLevel").hidden = kind !== "notifications";
    $("markRead").hidden = kind !== "notifications";
    $("opsQuery").hidden = monitor;
    $("opsKind").hidden = monitor;
    $("opsPager").hidden = monitor;
    if(!monitor && $("opsKind").dataset.kind!==kind){
      const filters=kind==="notifications"?{all:"全部通知",unread:"只看未读",alarm:"告警变化",resolved:"已恢复",security:"安全与提醒"}:
        {key:"重要操作",all:"全部记录",failed:"只看失败",access:"身份与安全",system:"系统管理",desktop:"远程桌面"};
      $("opsKind").replaceChildren(...Object.entries(filters).map(([key,text])=>new Option(text,key)));
      $("opsKind").dataset.kind=kind;
    }
  }
  function draw() {
    if (!data) return;
    controls();
    const monitor=kind==="monitor";
    pane.replaceChildren();
    pane.className = monitor ? "opGraphs" : "opRows";
    if (monitor) {
      const span = Number($("opsHours").value) * 3600000;
      const points = data.history;
      put(
        "opsSummary",
        data.step === 1
          ? ""
          : "每 " + data.step + " 分钟取平均值，橙色为峰值",
      );
      pane.append(...fields.map((f) => graph(f, points, span)));
      return;
    }
    const notifications = kind === "notifications";
    const source=notifications?data.notices:data.events;
    const query=$("opsQuery").value.trim().toLowerCase();
    const filter=$("opsKind").value,level=$("opsLevel").value;
    put("opsSummary",notifications?
      "当前告警 "+data.active.length+" 项　·　未读 "+data.summary.unread+" 条":
      filter==="key"?"显示登录、安全与系统变更。桌面连接和已读操作可在全部记录中查看。":"保留最近 500 条操作记录");
    function entry(time,title,status,tone,unread=false){
      const line=el("div","","opRow");
      const chip=el("span",status,"opLevel");chip.dataset.level=tone;
      const label=el("b",title);
      if(unread){label.prepend(el("span","未读","opUnread"));line.classList.add("opNew")}
      line.append(el("time",when(time)),label,chip);
      return line;
    }
    if(notifications){
      const banner=el("div","","openAlerts");
      for(const v of data.active){
        if(level&&level!==v.level)continue;
        if(query&&!v.title.toLowerCase().includes(query))continue;
        banner.append(entry(v.since,v.title,levels[v.level],v.level));
      }
      if(banner.childElementCount)pane.append(el("h3","当前告警"),banner);
      pane.append(el("h3","通知历史"));
    }
    const list=[];
    for(const v of source){
      let status,tone,title;
      if(notifications){
        const category=v.state==="resolved"?"resolved":["security","completed"].includes(v.state)?"security":"alarm";
        if(level&&v.level!==level)continue;
        if(filter==="unread"?v.read:filter!=="all"&&filter!==category)continue;
        status=({alert:levels[v.level],resolved:"已恢复",security:"安全",completed:"已完成",escalated:"升级",reduced:"降级",updated:"更新"})[v.state]||"提示";
        tone=category==="resolved"?"ok":v.level;title=v.title;
      }else{
        const category=["mac","screen","sound","mic","display"].includes(v.action)?"desktop":
          ["password","login","logout","enroll","revoke","key"].includes(v.action)?"access":"system";
        if(filter==="key"?(category==="desktop"||v.action==="seen"):
          filter==="failed"?v.ok:filter!=="all"&&filter!==category)continue;
        status=v.ok?"成功":"失败";tone=v.ok?"quiet":"critical";
        title=(titles[v.action]||v.action)+(v.target?" · "+v.target:"")+(v.times?" × "+v.times:"");
      }
      if(!(title+" "+status+" "+when(v.at)+" "+(v.key||"")).toLowerCase().includes(query))continue;
      list.push({v,title,status,tone});
    }
    const pages=Math.max(1,Math.ceil(list.length/pageSize));
    page=Math.min(pages,Math.max(1,page));
    for(const {v,title,status,tone} of list.slice((page-1)*pageSize,page*pageSize))
      pane.append(entry(v.at,title,status,tone,notifications&&!v.read));
    if(!list.length)pane.append(el("p","当前筛选条件下暂无记录"));
    put("opsTotal","共 "+list.length+" 条");
    put("opsPageNo",page+" / "+pages);
    $("opsPrev").disabled=page===1;
    $("opsNext").disabled=page===pages;
  }
  async function show(view) {
    const gen = ++version;
    if (kind !== view) {
      data = null;
      page=1;
      $("opsLevel").value="";
      put("opsQuery", "");
      $("opsQuery").value = "";
      pane.replaceChildren();
    }
    kind = view;
    controls();
    if(!data)put("opsSummary","正在读取…");
    try {
      const hours = Number($("opsHours").value);
      const result = await api("operations", {
        view,
        hours,
        revision: data?.hours === hours ? data.revision : undefined,
      });
      if (gen !== version) return;
      if (result.unchanged) return;
      data = { ...result, hours };
      badge(result.summary);
      draw();
    } catch (e) {
      if(gen===version)put("opsSummary", e.message);
    }
  }
  function resetPage(){page=1;draw()}
  $("opsQuery").oninput = resetPage;
  $("opsKind").onchange = resetPage;
  for(const [id,delta] of [["opsPrev",-1],["opsNext",1]])$(id).onclick=()=>{
    page+=delta;draw();$("opsSummary").scrollIntoView({block:"nearest"});
  };
  $("opsHours").onchange = () => show(kind);
  $("opsLevel").onchange = resetPage;
  $("markRead").onclick = async () => {
    const button=$("markRead");
    if(button.disabled)return;
    button.disabled=true;
    try{await api("notifications/read");await show(kind)}
    catch(e){put("opsSummary",e.message)}
    finally{button.disabled=false}
  };
  for (const t of $("opsTabs").children)
    t.onclick = () =>
      navigate(
        t.dataset.view === "monitor" ? "/operations" : "/" + t.dataset.view,
      );
  let serial = 0;
  async function details(c) {
    const id = ++serial;
    const pane = el("div", "", "inspect");
    $("info").append(pane);
    const stats = el("div", "正在读取容器指标…");
    const log = el("pre", "", "dockerLog");
    log.hidden = true;
    const reload = async () => {
      try {
        const v = await api("docker/inspect", { name: c.name });
        if (id !== serial) return;
        const mem = (x) => format(x == null ? null : x / 1048576, "MiB");
        const lines = [
          ["CPU", format(v.cpu, "%")],
          ["内存", mem(v.memory) + " / " + mem(v.limit)],
          ["网络收 / 发", mem(v.rx) + " / " + mem(v.tx)],
          ["创建时间", when(v.created)],
          ["自动重启", (restartNames[v.restart] || v.restart) +
            (v.restarts ? " · 已重启 " + v.restarts + " 次" : "")],
          ["端口", v.ports.join("，") || "未映射"],
          [
            "挂载",
            v.mounts
              .map(
                ([, target, rw]) => target + (rw ? " 读写" : " 只读"),
              )
              .join("，") || "无",
          ],
          ...(v.stale ? [["镜像更新", "已有新镜像，重建容器后生效"]] : []),
        ];
        const list = el("dl");
        for (const [name, text] of lines)
          list.append(el("dt", name), el("dd", text));
        stats.replaceChildren(list);
      } catch (e) {
        stats.textContent = e.message;
      }
    };
    const actions = el("div", "", "opActions");
    actions.append(button("刷新指标", reload));
    if (c.manage)
      actions.append(
        button("最近日志", async () => {
          if (!log.hidden) {
            log.hidden = true;
            log.textContent = "";
            return;
          }
          const current = await stepUp(
            "查看容器日志",
            "将读取最近 100 行，可能包含敏感内容。",
          );
          if (current===null || current==="") return;
          log.hidden = false;
          log.textContent = "加载中…";
          try {
            const v = await api("docker/logs", { name: c.name, current });
            if (id === serial) log.textContent = v.text || "暂无日志";
          } catch (e) {
            log.textContent = e.message;
          }
        }),
      );
    pane.append(stats, actions, log);
    await reload();
  }
  $("detail").addEventListener("close", () => {
    serial++;
    $("info").replaceChildren();
  });
  return { show, badge, details, fields, titles };
}
