const titles = {
  login: "管理登录",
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
  "auto-backup": "自动备份",
  verify: "校验备份",
  logs: "查看容器日志",
  seen: "通知标为已读",
  mac: "Mac 桌面认证",
  screen: "启动 WebRTC",
  sound: "收听 Mac",
  mic: "发送麦克风",
  display: "自适应分辨率",
};
const when = (t) => new Date(t).toLocaleString("zh-CN", { hour12: false });
const format = (v, unit) =>
  Number.isFinite(v)
    ? v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " " + unit
    : "—";
export function operations({ $, el, api, put, navigate, stepUp }) {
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
    ["rx", "网络接收", "MiB/s"],
    ["tx", "网络发送", "MiB/s"],
    ["disk", "内置 SSD 已用", "%"],
    ["reads", "磁盘读取", "MiB/s"],
    ["writes", "磁盘写入", "MiB/s"],
    ["running", "运行中容器", "个"],
  ];
  function graph([key, label, unit], points, span) {
    const card = el("article", "", "opGraph");
    const values = points.filter((x) => Number.isFinite(x[key]));
    const last = values.at(-1);
    const peak = (p) => p.peak?.[key] ?? p[key];
    card.append(el("small", label), el("strong", format(last?.[key], unit)));
    if (!last) {
      card.append(el("p", "等待采样"));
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
        y = 130 - (118 * p[key]) / max;
      if (peak(p) > p[key]) {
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
        format(Math.max(...values.map(peak)), unit) +
        " · " +
        values.length +
        " 个采样");
    reset();
    c.onpointermove = (e) => {
      const box = c.getBoundingClientRect();
      const at = minTime + Math.max(0,((e.clientX-box.left)*600/box.width-46)/549)*span;
      const x = values.reduce((a, b) =>
        Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a,
      );
      if (Math.abs(x.at - at) > Math.max(60000 * data.step, span * 0.01)) {
        stats.textContent = when(at) + " · 暂无采样";
        return;
      }
      stats.textContent =
        when(x.at) +
        " · " +
        format(x[key], unit) +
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
        (data.step === 1
          ? "每分钟采样"
          : "每 " + data.step + " 分钟均值 · 橙色标出峰值") +
          " · 保留 30 天 · " +
          (points.length
            ? "最近 " + when(points.at(-1).last)
            : "等待首次采样") +
          " · 网络统计 en 接口，磁盘为本机存储设备合计",
      );
      pane.append(...fields.map((f) => graph(f, points, span)));
      return;
    }
    const notifications = kind === "notifications";
    const source = notifications ? data.notices : data.events;
    put(
      "opsSummary",
      notifications
        ? Object.entries(levels)
            .map(([k, label]) => label + " " + data.summary.counts[k])
            .join(" · ") +
            " · " +
            data.summary.unread +
            " 条未读"
        : "仅记录操作与结果，不记录口令、键入内容或剪贴板 · 最近 500 条",
    );
    const selected = $("opsLevel").value;
    if (notifications) {
      const banner = el("div", "", "openAlerts");
      for (const incident of data.active) {
        if (selected && incident.level !== selected) continue;
        const tag = el("span", levels[incident.level], "opLevel");
        tag.dataset.level = incident.level;
        const item = el("div", "", "opRow");
        item.append(
          el("time", when(incident.since)),
          el("b", incident.title),
          tag,
        );
        banner.append(item);
      }
      if (banner.children.length) pane.append(el("h3", "当前状态"), banner);
      pane.append(el("h3", "通知历史"));
    }
    const query = $("opsQuery").value.trim().toLowerCase();
    let count = 0;
    for (const v of source) {
      if (notifications && selected && v.level !== selected) continue;
      const label = notifications
        ? v.title
        : (titles[v.action] || v.action) +
          (v.target ? " · " + v.target : "") +
          (v.times ? " × " + v.times : "");
      const state = notifications
        ? {
            alert: levels[v.level],
            resolved: "已恢复",
            security: "提示",
            escalated: "升级 · " + levels[v.level],
            reduced: "降级 · " + levels[v.level],
            updated: levels[v.level],
          }[v.state]
        : v.ok
          ? "成功"
          : "失败";
      if (!(label + state + when(v.at)).toLowerCase().includes(query)) continue;
      const line = el("div", "", "opRow");
      line.append(
        el("time", when(v.at)),
        el("b", label),
        el(
          "span",
          (notifications && !v.read ? "● " : "") + state,
          v.ok === false || v.state === "alert" ? "stopped" : "good",
        ),
      );
      if (notifications && v.state !== "resolved") {
        line.lastElementChild.className = "opLevel";
        line.lastElementChild.dataset.level = v.level;
      }
      count++;
      pane.append(line);
    }
    if (!count)
      pane.append(el("p", query || selected ? "没有匹配的记录" : "暂无记录"));
  }
  async function show(view) {
    const gen = ++version;
    if (kind !== view) {
      data = null;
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
  $("opsQuery").oninput = draw;
  $("opsHours").onchange = () => show(kind);
  $("opsLevel").onchange = draw;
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
          ["重启策略", v.restart + " · " + v.restarts + " 次"],
          ["端口", v.ports.join("，") || "未映射"],
          [
            "挂载",
            v.mounts
              .map(
                ([type, target, rw]) =>
                  type + " · " + target + (rw ? " 读写" : " 只读"),
              )
              .join("，") || "无",
          ],
          [
            "本机镜像",
            v.stale == null
              ? "无同名标签"
              : v.stale
                ? "同名标签已更换，可重建"
                : "与运行版本一致",
          ],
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
  return { show, badge, details };
}
