import { admin } from "/admin.js";
import { byProject } from "/projects.mjs";
let addresses = [];
const $ = (id) => document.getElementById(id),
  put = (id, text) => ($(id).textContent = text);
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
let session = "",
  timer,
  busy = false,
  plan,
  index,
  rfb;
const gi = (n) => (n / 1073741824).toFixed(1);
async function api(path, data = {}) {
  const r = await fetch("/" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + session,
    },
    body: JSON.stringify(data),
  });
  if (r.status === 401 && session) location.reload();
  const body = await r.json().catch(() => ({}));
  if (!r.ok)
    throw Error(
      body.error ||
        (r.status === 429
          ? "尝试过多，请稍后再试"
          : r.status === 401
            ? "管理员账号或密码不正确"
            : "请求失败，请检查服务状态"),
    );
  return body;
}
$("gate").onsubmit = async (e) => {
  e.preventDefault();
  put("error", "");
  try {
    session = (
      await api("login", {
        username: $("loginName").value,
        password: $("secret").value,
      })
    ).id;
    $("login").hidden = true;
    $("panel").hidden = false;
    await refresh();
    schedule(settings.refreshSeconds);
  } catch (err) {
    put("error", err.message);
  } finally {
    $("secret").value = "";
  }
};
$("logout").onclick = () => api("logout").finally(() => location.reload());
function icon(name, color = "currentColor") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "ico");
  svg.style.color = color;
  const u = document.createElementNS(svg.namespaceURI, "use");
  u.setAttribute("href", "#i-" + name);
  svg.append(u);
  return svg;
}
let apps = {},
  settings = {};
let shortcutKey = "";
function schedule(seconds = 4) {
  clearInterval(timer);
  if (session && !document.hidden) timer = setInterval(refresh, seconds * 1000);
}
document.addEventListener("visibilitychange", () => {
  schedule(settings.refreshSeconds);
  if (!document.hidden && session) refresh();
});
const tools = admin({
  $,
  put,
  api,
  tab,
  el,
  icon,
  applied: (ui) => {
    settings = ui;
    apps = ui.icons || {};
    previous = "";
    schedule(ui.refreshSeconds);
    $("desktop").hidden = $("launch").hidden = !ui.desktop;
    $("allocated").max = $("size").max = ui.cacheGiB;
    put("zone", ui.timeZone);
    document
      .querySelectorAll(".machineName")
      .forEach((e) => (e.textContent = ui.name));
  },
});
function customize(v) {
  settings = v.ui;
  apps = settings.icons || {};
  document.title = settings.name + " · 管理中心";
  document
    .querySelectorAll(".machineName")
    .forEach((e) => (e.textContent = settings.name));
  $("desktop").hidden = $("launch").hidden = !settings.desktop;
  $("allocated").max = $("size").max = settings.cacheGiB;
  put("zone", settings.timeZone);
  const key = JSON.stringify(v.shortcuts);
  if (key === shortcutKey) return;
  shortcutKey = key;
  document.querySelectorAll(".customShortcut").forEach((e) => e.remove());
  for (const link of v.shortcuts) {
    const btn = el("button", "", "customShortcut"),
      desc = el("span", link.name);
    desc.append(el("small", link.up ? "在线 · 仅本机" : "未响应"));
    btn.append(icon(link.icon || "box"), desc, icon("chevron-right"));
    btn.onclick = () =>
      info(link.name, [
        ["健康检查", link.up ? "正常" : "未响应"],
        ["本机地址", "http://127.0.0.1:" + link.port],
        ["访问方式", "在服务器本机的浏览器中打开。"],
      ]);
    $("network").before(btn);
  }
}
function item(c) {
  if (Object.hasOwn(apps, c.name)) return apps[c.name];
  const title = c.service || c.name;
  const types = [
    ["caddy", "caddy", "#159dbe"],
    ["proxy", "route", "#5651b0"],
    ["dns", "globe", "#247dd4"],
    ["health", "activity", "#0b9464"],
    ["share", "waypoints", "#18987c"],
  ];
  const kind = types.find(([match]) =>
    (c.image + " " + c.name).toLowerCase().includes(match),
  );
  return kind ? [title, kind[1], kind[2]] : [title, "box", "#42779e"];
}
const okay = (c) =>
  c.state === "running" && !/unhealthy|starting/.test(c.status);
const label = (c) =>
  c.state !== "running"
    ? "已停止"
    : c.status.includes("unhealthy")
      ? "异常"
      : c.status.includes("starting")
        ? "启动中"
        : c.status.includes("healthy")
          ? "健康"
          : "运行中";
let current = [],
  loading = false;
function info(name, values) {
  put("detailName", name);
  $("actions").replaceChildren();
  const dl = el("dl", "");
  for (const [k, v] of values) dl.append(el("dt", k), el("dd", v));
  $("info").replaceChildren(dl);
  $("detail").showModal();
}
$("hide").onclick = () => $("detail").close();
$("launch").onclick = () => $("desktop").click();
$("network").onclick = () =>
  info(
    "网络地址",
    addresses.map((h) => [
      h.endsWith(".ts.net:10443")
        ? "Tailnet"
        : h.includes(":")
          ? "本地入口"
          : "域名",
      "https://" + h,
    ]),
  );
function detail(c) {
  info(item(c)[0], [
    ["容器", c.name],
    ["项目", c.project],
    ["镜像", c.image],
    ["状态", c.status],
  ]);
  if (!c.manage) {
    const lock = el("small", "受保护 · 仅可查看", "protected");
    lock.prepend(icon("lock"));
    $("actions").append(lock);
    return;
  }
  for (const a of c.state === "running" ? ["restart", "stop"] : ["start"]) {
    const btn = el(
      "button",
      { start: "启动", restart: "重启", stop: "停止" }[a],
    );
    btn.prepend(
      icon(a === "restart" ? "rotate-cw" : a === "stop" ? "square" : "play"),
    );
    btn.onclick = async () => {
      if (busy || !confirm("确定" + btn.textContent + " " + c.name + "？"))
        return;
      busy = true;
      btn.disabled = true;
      btn.textContent = "处理中…";
      try {
        await api("manage", { name: c.name, action: a });
      } catch (e) {
        alert(e.message);
      } finally {
        busy = false;
        $("detail").close();
        refresh();
      }
    };
    $("actions").append(btn);
  }
}
const projectState = new Map();
let previous = "";
function services() {
  const key = $("search").value.trim().toLowerCase();
  const next = JSON.stringify([current, key]);
  if (next === previous) return;
  previous = next;
  for (const compact of [true, false]) {
    const area = $(compact ? "grid" : "list");
    const groups = byProject(current, compact ? "" : key);
    if (!groups.length) {
      area.replaceChildren(el("p", "暂无匹配的容器"));
      continue;
    }
    area.replaceChildren(
      ...groups.map(([project, rows]) => {
        const group = el("details", "", "project");
        const title = el("summary", "");
        const count = rows.filter(okay).length;
        const name = el("b", project);
        const id = area.id + "/" + project;
        const summary = el(
          "small",
          count + " / " + rows.length,
          count === rows.length ? "good" : "stopped",
        );
        title.append(icon("layers"), name, summary, icon("chevron-down"));
        if (rows.every((c) => !c.manage)) {
          const lock = icon("lock");
          lock.classList.add("lock");
          title.insertBefore(lock, summary);
          title.title = "整个项目受保护，仅可查看";
        }
        group.append(title);
        group.open =
          (!compact && key.length > 0) || (projectState.get(id) ?? true);
        group.ontoggle = () => {
          if (group.isConnected) projectState.set(id, group.open);
        };
        const body = el("div", "", "groupBody");
        for (const c of rows) {
          const [title, symbol, color] = item(c),
            card = el("button", "", "tile"),
            desc = el("span", "");
          card.title = c.name + " · " + c.status;
          const badge = el("span", "", "badge");
          badge.append(icon(symbol, color));
          desc.append(
            el("b", title),
            el("small", label(c), okay(c) ? "good" : "stopped"),
          );
          if (!c.manage) {
            const lock = icon("lock");
            lock.classList.add("lock");
            desc.lastChild.append(lock);
            card.title += " · 受保护";
            card.setAttribute("aria-label", c.name + " 受保护，仅可查看");
          }
          card.append(badge, desc);
          if (!compact)
            card.append(
              el("span", c.name),
              el("small", c.image),
              icon("chevron-right"),
            );
          card.onclick = () => detail(c);
          body.append(card);
        }
        group.append(body);
        return group;
      }),
    );
  }
}
function machine(v) {
  addresses = v.network.hosts;
  put("lan", v.network.lan || "—");
  put("tail", v.network.tail || "—");
  const h = v.host;
  put("chip", h ? h.chip + (h.cores ? " · " + h.cores + " 核" : "") : "—");
  put("physical", h ? gi(h.ram) + " GiB" : "—");
  put(
    "age",
    h
      ? "采样于 " + new Date(h.at * 1000).toLocaleTimeString("zh-CN")
      : "暂无近期采样",
  );
  const metrics = $("sensors");
  if (!h) {
    metrics.replaceChildren(el("small", "等待 Mac 端采集器更新"));
    return;
  }
  const temp = (t) =>
    Number.isFinite(t) && t > 0 ? t.toFixed(1) + " °C" : "—";
  const pct = (t) => (Number.isFinite(t) ? Math.round(100 * t) + "%" : "—");
  const pairs = [
    ["CPU 活跃率", pct(h.cpu)],
    ["GPU 活跃率", pct(h.gpu)],
    ["内存已用", gi(h.used) + " GiB"],
    ["系统功耗", Number.isFinite(h.watts) ? h.watts.toFixed(1) + " W" : "—"],
    ["CPU 温度", temp(h.cpuTemp)],
    ["GPU 温度", temp(h.gpuTemp)],
    ["交换空间", Number.isFinite(h.swap) ? gi(h.swap) + " GiB" : "—"],
    ["风扇转速", Number.isFinite(h.fan) ? Math.round(h.fan) + " rpm" : "—"],
  ];
  metrics.replaceChildren(
    ...pairs.map(([k, value], i) => {
      const cell = el("div", "", "sensor");
      cell.append(el("small", k), el("strong", value));
      if ((i === 4 || i === 5) && value !== "—")
        cell.classList.add("temperature");
      return cell;
    }),
  );
}
$("search").oninput = services;
function charts(v) {
  $("stats").replaceChildren(
    ...["CPU", "内存"].map((name, i) => {
      const card = el("div", "", "chart"),
        row = el("div", "", "row"),
        b = el("b", name);
      b.prepend(icon(i ? "memory-stick" : "cpu"));
      row.append(
        b,
        el(
          "strong",
          i
            ? gi(v.memory) + " / " + gi(v.ram) + " GiB"
            : v.cpu == null
              ? "采样中"
              : v.cpu + "%",
        ),
      );
      const canvas = el("canvas", "");
      canvas.width = 600;
      canvas.height = 100;
      const ctx = canvas.getContext("2d"),
        x = (n) => 600 - (600 * (v.samples.length - 1 - n)) / 59,
        y = (n) => 96 - n * 0.92;
      ctx.strokeStyle = "#e8e9eb";
      ctx.lineWidth = 1;
      for (let k = 1; k < 4; k++) {
        ctx.beginPath();
        ctx.moveTo(0, k * 25);
        ctx.lineTo(600, k * 25);
        ctx.stroke();
      }
      if (v.samples.length) {
        const g = ctx.createLinearGradient(0, 0, 0, 110);
        g.addColorStop(0, i ? "#5384ee77" : "#ff7a4377");
        g.addColorStop(1, i ? "#5384ee0a" : "#ff7a430a");
        ctx.beginPath();
        v.samples.forEach((pair, j) => ctx.lineTo(x(j), y(pair[i])));
        ctx.lineWidth = 4;
        ctx.strokeStyle = i ? "#497cca" : "#f16a32";
        ctx.stroke();
        ctx.lineTo(600, 100);
        ctx.lineTo(x(0), 100);
        ctx.fillStyle = g;
        ctx.fill();
      }
      card.append(row, canvas);
      return card;
    }),
  );
}
function storage(v) {
  $("disks").replaceChildren(
    ...v.disks.map((d) => {
      const card = el("div", "", "disk"),
        row = el("div", "", "row"),
        bar = el("progress", ""),
        meta = el("div", "", "row"),
        title = el("b", d.name);
      title.prepend(icon(d.name === settings.cacheName ? "zap" : "hard-drive"));
      bar.max = d.total;
      bar.value = d.total - d.free;
      row.append(title, el("b", Math.round((bar.value / bar.max) * 100) + "%"));
      meta.append(
        el(
          "small",
          d.name === settings.cacheName ? "缓存卷 · 配额" : "系统盘 · 共享空间",
        ),
        el("small", "可用 " + gi(d.free) + " / " + gi(d.total) + " GiB"),
      );
      card.append(row, bar, meta);
      return card;
    }),
  );
  if (
    settings.cacheMounted &&
    !v.disks.some((d) => d.name === settings.cacheName)
  )
    $("disks").append(el("small", "未检测到缓存卷"));
}
function budget(p) {
  return p.shares.reduce((a, r) => a + r.size, 0);
}
const useName = (r) =>
  ({ appdata: "Docker 专用", private: "内部目录", smb: "SMB 共享" })[
    r.kind ?? "smb"
  ];
const targetName = (r) =>
  r.mode === "direct"
    ? "硬盘 / 阵列"
    : r.mode === "ssd"
      ? "仅缓存"
      : "缓存 → 硬盘";
function volumeMap(p) {
  const list = new Map();
  for (const c of current) {
    for (const m of c.volumes || []) {
      if (m.ipc) continue;
      if (!list.has(m.name)) list.set(m.name, { name: m.name, uses: [] });
      list.get(m.name).uses.push(c.name + " → " + m.target);
    }
  }
  for (const r of p.shares) {
    for (const v of r.volumes || []) {
      if (!list.has(v)) list.set(v, { name: v, uses: [] });
      list.get(v).folder = r;
    }
  }
  return Array.from(list.values()).sort((a, b) => a.name.localeCompare(b.name));
}
function inventory() {
  const volumes = volumeMap(plan);
  put(
    "volumeCount",
    volumes.filter((v) => v.folder).length + " / " + volumes.length + " 已规划",
  );
  $("volumeRows").replaceChildren(
    ...volumes.map((v) => {
      const line = el("div", "", "volumeLine"),
        left = el("div", "");
      left.append(
        el("b", v.name),
        el("small", v.uses.join(" · ") || "当前未挂载"),
      );
      const dest = el(
        "span",
        v.folder
          ? targetName(v.folder) + " · " + v.folder.name + "/" + v.name
          : "未规划",
      );
      line.append(left, dest);
      return line;
    }),
  );
  if (!volumes.length) put("volumeRows", "当前未检测到具名数据卷。");
}
function mapping(row) {
  const selected = row.volumes || [];
  $("volumeChoices").replaceChildren(
    ...volumeMap(plan).map((v) => {
      const field = el("label", ""),
        check = el("input", ""),
        desc = el("span", v.name);
      check.type = "checkbox";
      check.value = v.name;
      check.checked = selected.includes(v.name);
      check.disabled = !!v.folder && !check.checked;
      desc.append(
        el(
          "small",
          check.disabled
            ? "已分配到 " + v.folder.name
            : v.uses.join(" · ") || "当前未挂载",
        ),
      );
      field.append(check, desc);
      return field;
    }),
  );
}
let memberRequest = 0;
function selectKind(row = {}) {
  const kind = $("kind").value,
    smb = kind === "smb",
    docker = kind === "appdata";
  const version = ++memberRequest;
  $("accessMembers").hidden = !smb;
  $("mapping").hidden = !docker;
  $("mode").querySelector("[value=stage]").disabled = docker;
  if (docker && $("mode").value === "stage") $("mode").value = "ssd";
  $("mode").onchange();
  put(
    "kindHint",
    smb
      ? "仅授权的 Samba 用户可访问。"
      : docker
        ? "永不导出到 SMB，运行中的卷不能定时搬移。"
        : "不会生成 Samba 共享项，无需分配用户。",
  );
  put("alert", "");
  $("edit").querySelector(".primary").disabled = smb;
  if (smb) tools.members(row, () => version === memberRequest);
  else $("rw").value = $("ro").value = "";
}
$("kind").onchange = () => selectKind();

function shareRows(p, compact) {
  const area = $(compact ? "simpleShares" : "policies");
  area.replaceChildren(
    ...p.shares.slice(0, compact ? 4 : 80).map((r, i) => {
      const row = el("button", "", "shareRow"),
        title = el("b", r.name);
      title.prepend(
        icon(
          r.kind === "appdata"
            ? "docker"
            : r.kind === "private"
              ? "lock"
              : "folder",
        ),
      );
      row.append(
        title,
        el(
          "span",
          targetName(r) +
            (r.mode !== "direct" ? " · " + r.size + " GiB" : "") +
            (r.mode === "stage"
              ? " · 每日 " + String(r.hour).padStart(2, "0") + ":00"
              : ""),
        ),
      );
      if (!compact)
        row.append(
          el(
            "small",
            useName(r) +
              "　·　" +
              (r.kind === "private"
                ? "不共享"
                : r.kind === "appdata"
                  ? "不共享 · " + r.volumes.length + " 个卷"
                  : "读写  " +
                    (r.rw || "无") +
                    "　 ·　只读  " +
                    (r.ro || "无")),
          ),
        );
      row.append(icon("chevron-right"));
      row.onclick = () => {
        if (compact) {
          tab("shares");
          plan = p;
          draw();
        }
        edit(i);
      };
      return row;
    }),
  );
  if (!p.shares.length) {
    const empty = el("div", "", "empty"),
      btn = el("button", "新建目录");
    btn.prepend(icon("plus"));
    btn.onclick = () => {
      if (compact) {
        tab("shares");
        plan = p;
        draw();
      }
      edit(-1);
    };
    empty.append(icon("folder-plus"), el("span", "还没有存储目录"), btn);
    area.append(empty);
  }
}
async function refresh() {
  if (
    document.hidden ||
    busy ||
    loading ||
    !$("usersPage").hidden ||
    !$("preferences").hidden ||
    !$("viewer").hidden ||
    !$("shares").hidden
  )
    return;
  loading = true;
  try {
    const v = await api("status");
    if (settings.refreshSeconds !== v.ui.refreshSeconds)
      schedule(v.ui.refreshSeconds);
    customize(v);
    $("tailHealth").hidden = !v.health;
    if (v.health) {
      put(
        "tailState",
        v.health.status === "ok"
          ? "检查正常"
          : v.health.status === "stale"
            ? "数据过期"
            : v.health.issues.length + " 项待检查",
      );
      $("tailHealth").onclick = () =>
        info("Tailnet 健康检查", [
          ["状态", v.health.status],
          ["检查时间", new Date(v.health.at).toLocaleString()],
          ["待检查", v.health.issues.join("、") || "无"],
        ]);
    }
    current = v.containers || [];
    if (!$("overview").hidden) machine(v);
    put(
      "channel",
      location.hostname.endsWith(".ts.net")
        ? "Tailnet"
        : location.port
          ? "局域网"
          : "HTTPS 域名",
    );
    put(
      "uptime",
      [
        Math.floor(v.up / 86400) + " 天",
        (Math.floor(v.up / 3600) % 24) + " 小时",
        (Math.floor(v.up / 60) % 60) + " 分钟",
      ]
        .slice(v.up < 86400 ? 1 : 0)
        .join(" "),
    );
    put("stamp", "更新于 " + new Date().toLocaleTimeString("zh-CN"));
    put(
      "count",
      v.containers
        ? byProject(current).length +
            " 组 · " +
            current.filter(okay).length +
            " / " +
            current.length +
            " 正常"
        : "无法读取",
    );
    put("node", "在线");
    $("node").className = "online";
    put("system", v.containers ? "Docker 运行中" : "Docker 未响应");
    $("system").className = v.containers ? "online" : "stopped";

    put("smb", v.smb ? "SMB 端口已监听" : "SMB 未开启");
    put(
      "budgetMini",
      "缓存预算　" + budget(v.plan) + " / " + settings.cacheGiB + " GiB",
    );
    if (!$("overview").hidden) {
      charts(v);
      storage(v);
      shareRows(v.plan, true);
    }
    services();
  } catch {
    put("stamp", "刷新失败，正在重试");
    put("node", "连接中断");
    $("node").className = "stopped";
    put("system", "状态不可用");
    $("system").className = "stopped";
  } finally {
    loading = false;
  }
}
function tab(id) {
  for (const [area, btn] of [
    ["shares", "shareTab"],
    ["preferences", "settingsTab"],
    ["usersPage", "userTab"],
    ["dockerPage", "dockerTab"],
    ["overview", "home"],
  ]) {
    $(area).hidden = area !== id;
    $(btn).classList.toggle("active", area === id);
  }
  window.scrollTo(0, 0);
}
$("home").onclick = () => {
  if (!tools.leave()) return;
  tab("overview");
  refresh();
};
$("dockerTab").onclick = $("all").onclick = () => {
  if (!tools.leave()) return;
  tab("dockerPage");
  $("search").value = "";
  services();
  refresh();
};
$("shareTab").onclick = $("goShare").onclick = async () => {
  try {
    if (!tools.leave()) return;
    plan = await api("shares");
    draw();
    tab("shares");
  } catch (e) {
    alert(e.message);
  }
};
$("reload").onclick = () => {
  if (!$("preferences").hidden) $("settingsTab").click();
  else if (!$("usersPage").hidden) $("userTab").click();
  else if ($("shares").hidden) refresh();
  else $("shareTab").click();
  $("reload").firstElementChild.animate(
    [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
    400,
  );
};
function draw() {
  $("config").hidden = true;
  const total = budget(plan);
  put("budget", "缓存预算已分配 " + total + " / " + settings.cacheGiB + " GiB");
  $("allocated").value = total;
  shareRows(plan, false);
  inventory();
}
$("new").onclick = () => edit(-1);
for (let n = 0; n < 24; n++)
  $("hour").add(new Option(String(n).padStart(2, "0") + ":00", n));
$("mode").onchange = () => {
  put(
    "modeHint",
    {
      direct: "直接放在硬盘或阵列上，不占缓存。",
      ssd: "只保留在 SSD，满时不自动溢出。请另做备份。",
      stage: "仅规划定时转存。转存程序尚未启用。",
    }[$("mode").value],
  );
  $("cap").hidden = $("mode").value === "direct";
  $("schedule").hidden = $("mode").value !== "stage";
};
function edit(i) {
  index = i;
  const r = plan.shares[i] || {};
  for (let id of ["name", "rw", "ro", "mode", "hour", "size"])
    $(id).value = r[id] ?? "";
  $("size").value = r.size || Math.min(4, settings.cacheGiB);
  $("hour").value = r.hour ?? 3;
  $("mode").value = r.mode || "direct";
  $("mode").onchange();
  $("del").hidden = i < 0;
  put("heading", i < 0 ? "新建存储目录" : "编辑存储目录");
  put("alert", "");
  $("editor").showModal();
  $("kind").value = i < 0 ? "private" : (r.kind ?? "smb");
  $("kind").disabled = i >= 0 && r.kind === "appdata";
  $("kind").querySelector("[value=smb]").disabled =
    i >= 0 && ["private", "appdata"].includes(r.kind);
  mapping(r);
  selectKind(r);
}
$("cancel").onclick = () => $("editor").close();
$("del").onclick = () => {
  if (confirm("删除这条未启用的策略？")) save(true);
};
$("edit").onsubmit = (e) => {
  e.preventDefault();
  save(false);
};
async function save(remove) {
  const kind = $("kind").value;
  const volumes =
    kind === "appdata"
      ? Array.from(
          $("volumeChoices").querySelectorAll("input:checked"),
          (e) => e.value,
        )
      : [];
  const data = { revision: plan.revision, index, remove, kind, volumes };
  for (let id of ["name", "rw", "ro", "mode", "hour", "size"])
    data[id] = $(id).value;
  try {
    if (kind !== "smb") data.rw = data.ro = "";
    plan = await api("save", data);
    $("editor").close();
    draw();
  } catch (e) {
    put("alert", e.message);
  }
}
$("preview").onclick = async () => {
  try {
    const result = await api("preview");
    put(
      "config",
      "# testparm 校验通过 · 未启用 · 已排除所有内部和 Docker 目录" +
        (result.omitted.length
          ? "\n# 无启用账号，已排除 " + result.omitted.join("、")
          : "") +
        "\n" +
        result.text,
    );
  } catch (e) {
    put("config", e.message);
  }
  $("config").hidden = false;
};
let stopMonitor = null;
function closeViewer() {
  stopMonitor?.();
  stopMonitor = null;
  const old = rfb;
  rfb = null;
  old?.disconnect();
  $("auth").close();
  $("password").value = "";
  $("screen").replaceChildren();
  if (document.fullscreenElement) document.exitFullscreen();
  $("viewer").hidden = true;
  $("panel").hidden = false;
  refresh();
}
$("desktop").onclick = async () => {
  $("panel").hidden = true;
  $("viewer").hidden = false;
  put("state", "连接中…");
  try {
    const { Desktop, monitor } = await import("/desktop.mjs");
    const saved = localStorage.getItem("mini-desktop-quality");
    if (["auto", "9", "6", "3", "compat"].includes(saved))
      $("quality").value = saved;
    const { t } = await api("ticket", {
      compact: $("quality").value !== "compat",
    });
    if ($("viewer").hidden) return;
    const socket = new WebSocket("wss://" + location.host + "/vnc/" + t);
    const r = (rfb = new Desktop($("screen"), socket));
    put("scale", "原始尺寸");
    r.tune($("quality").value);
    r.addEventListener("credentialsrequired", (e) => {
      const user = e.detail.types.includes("username");
      $("userLabel").hidden = !user;
      $("username").required = user;
      $("auth").showModal();
      $(user ? "username" : "password").focus();
    });
    r.addEventListener("connect", () => {
      put("state", "已连接");
      stopMonitor = monitor(r, $("streamStats"));
      r.focus();
    });
    r.addEventListener("disconnect", () => {
      if (rfb === r) {
        closeViewer();
        alert("屏幕共享连接已结束，请确认 Mac 账号和屏幕共享权限。");
      }
    });
  } catch (e) {
    closeViewer();
    alert(e.message);
  }
};
$("credentials").onsubmit = (e) => {
  e.preventDefault();
  rfb.sendCredentials({
    username: $("username").value,
    password: $("password").value,
  });
  $("password").value = "";
  $("auth").close();
};
$("quality").onchange = () => {
  if (rfb) {
    rfb.tune($("quality").value);
    localStorage.setItem("mini-desktop-quality", $("quality").value);
    rfb.focus();
  }
};
$("leave").onclick = $("abort").onclick = $("auth").oncancel = closeViewer;
$("scale").onclick = () => {
  if (rfb) {
    rfb.scaleViewport = !rfb.scaleViewport;
    put("scale", rfb.scaleViewport ? "原始尺寸" : "适应窗口");
    rfb.focus();
  }
};
$("full").onclick = () =>
  document.fullscreenElement
    ? document.exitFullscreen()
    : $("viewer").requestFullscreen?.();
