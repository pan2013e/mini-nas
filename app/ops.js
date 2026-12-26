const titles = {
  login: "管理登录",
  logout: "退出登录",
  password: "修改管理员密码",
  settings: "保存设置",
  shares: "更改共享策略",
  users: "更改 SMB 账号",
  enroll: "授权 Mac 自动登录",
  revoke: "撤销浏览器信任",
  manage: "容器操作",
  key: "下载恢复密钥",
  download: "下载备份",
  backup: "手动备份",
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
    card.append(el("small", label), el("strong", format(last?.[key], unit)));
    if (!last) {
      card.append(el("p", "等待采样"));
      return card;
    }
    const max = Math.max(
      unit === "%" ? 100 : 0.01,
      ...values.map((x) => x[key]),
    );
    const minTime = Date.now() - span;
    const c = document.createElement("canvas");
    c.width = 600;
    c.height = 140;
    c.ariaLabel = label + " 趋势";
    const ctx = c.getContext("2d");
    ctx.strokeStyle = "#e4e7eb";
    ctx.lineWidth = 1;
    for (const y of [10, 70, 130]) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(600, y);
      ctx.stroke();
    }
    ctx.strokeStyle = unit === "°C" ? "#dc541a" : "#187976";
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = 3;
    ctx.beginPath();
    let prev;
    for (const p of values) {
      const x = Math.min(595, Math.max(4, (595 * (p.at - minTime)) / span)),
        y = 130 - (118 * p[key]) / max;
      if (!prev || p.at - prev.at > 120000) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      ctx.fillRect(x - 2, y - 2, 5, 5);
      prev = p;
    }
    ctx.stroke();
    const stats = el("small", "");
    const reset = () =>
      (stats.textContent =
        "峰值 " +
        format(Math.max(...values.map((x) => x[key])), unit) +
        " · " +
        values.length +
        " 个采样");
    reset();
    c.onpointermove = (e) => {
      const box = c.getBoundingClientRect();
      const at = minTime + ((e.clientX - box.left) / box.width) * span;
      const x = values.reduce((a, b) =>
        Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a,
      );
      stats.textContent = when(x.at) + " · " + format(x[key], unit);
    };
    c.onpointerleave = reset;
    card.append(c, stats);
    return card;
  }
  function badge(summary) {
    const count = summary?.unread || 0;
    $("noticesCount").hidden = !count;
    put("noticesCount", String(count));
  }
  function draw() {
    if (!data) return;
    for (const t of $("opsTabs").children)
      t.setAttribute("aria-pressed", String(t.dataset.view === kind));
    const monitor = kind === "monitor";
    $("opsHours").hidden = !monitor;
    $("markRead").hidden = kind !== "notifications";
    $("opsQuery").hidden = monitor;
    pane.replaceChildren();
    pane.className = monitor ? "opGraphs" : "opRows";
    if (monitor) {
      const span = Number($("opsHours").value) * 3600000;
      const points = data.history.filter((x) => x.at > Date.now() - span);
      put(
        "opsSummary",
        "每分钟采样 · 保留 24 小时 · " +
          (points.length ? "最近 " + when(points.at(-1).at) : "等待首次采样") +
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
        ? data.active.length +
            " 项待处理 · " +
            data.summary.unread +
            " 条未读 · 最近 200 条"
        : "仅记录操作与结果，不记录口令、键入内容或剪贴板 · 最近 500 条",
    );
    if (notifications && data.active.length)
      pane.append(el("p", data.active.join("　·　"), "opsIssues"));
    const query = $("opsQuery").value.trim().toLowerCase();
    for (const v of source) {
      const label = notifications
        ? v.title
        : (titles[v.action] || v.action) +
          (v.target ? " · " + v.target : "") +
          (v.times ? " × " + v.times : "");
      const state = notifications
        ? { alert: "告警", resolved: "已恢复", security: "安全" }[v.state]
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
      pane.append(line);
    }
    if (!pane.children.length)
      pane.append(el("p", query ? "没有匹配的记录" : "暂无记录"));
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
    try {
      const result = await api("operations");
      if (gen !== version) return;
      data = result;
      badge(result.summary);
      draw();
    } catch (e) {
      put("opsSummary", e.message);
    }
  }
  $("opsQuery").oninput = draw;
  $("opsHours").onchange = draw;
  $("markRead").onclick = async () => {
    await api("notifications/read");
    show(kind);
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
          if (!current) return;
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
