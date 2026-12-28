const localStorage = {
  getItem(key){try{return window.localStorage.getItem(key)}catch{return null}},
  setItem(key,value){try{window.localStorage.setItem(key,value)}catch{}}
};
import { serviceTools } from "/services.mjs";
import { operations } from "/ops.js";
import { admin } from "/admin.js";
import { byProject } from "/projects.mjs";
let addresses = [];
const latencySamples = [];
let measuring = false,
  latencyTimer,
  measuredAt = "—";
async function measureLatency() {
  if (measuring || !session || document.hidden || !$("viewer").hidden) return;
  measuring = true;
  const start = performance.now();
  try {
    const reply = await fetch("/health", {
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!reply.ok) throw Error("health");
    await reply.arrayBuffer();
    if (document.hidden || !session) return;
    latencySamples.push(Math.max(1, Math.round(performance.now() - start)));
    if (latencySamples.length > 3) latencySamples.shift();
    const sorted = latencySamples.slice().sort((a, b) => a - b);
    const ms =
      sorted.length === 2
        ? Math.round((sorted[0] + sorted[1]) / 2)
        : sorted[Math.floor(sorted.length / 2)];
    put("channel", ms + " ms");
    $("channel").dataset.grade =
      ms <= 50 ? "fast" : ms <= 150 ? "medium" : "slow";
    measuredAt = new Date().toLocaleTimeString("zh-CN");
  } catch {
    latencySamples.length = 0;
    put("channel", "无响应");
    $("channel").dataset.grade = "slow";
  } finally {
    measuring = false;
  }
}
function scheduleLatency() {
  clearInterval(latencyTimer);
  if (!session || document.hidden || !$("viewer").hidden) return;
  measureLatency();
  latencyTimer = setInterval(measureLatency, 10000);
}
const $ = (id) => document.getElementById(id),
  put = (id, text) => ($(id).textContent = text);
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
const themeButton=$("themeToggle");
function setTheme(theme){
  document.documentElement.dataset.theme=theme;
  themeButton.textContent=theme==="dark"?"浅色":"深色";
}
if(themeButton){
  setTheme(localStorage.getItem("mini.theme") || (matchMedia("(prefers-color-scheme:dark)").matches?"dark":"light"));
  themeButton.onclick=()=>{
    const theme=document.documentElement.dataset.theme==="dark"?"light":"dark";
    setTheme(theme);localStorage.setItem("mini.theme",theme);
  };
}
// Keep credential fields non-editable through initial rendering and dialog
// autofocus. Unlock only the field the user actually interacts with.
function guardForm(form) {
  for (const field of form.querySelectorAll("[data-manual]"))
    field.readOnly = true;
}
for (const event of ["pointerdown", "keydown", "paste", "click"]) {
  document.addEventListener(
    event,
    (e) => {
      const field = e.target;
      if (
        !e.isTrusted ||
        !field.matches?.("input[data-manual]") ||
        field.disabled ||
        field.dataset.fixed === "true"
      )
        return;
      if (
        event === "keydown" &&
        ["Tab", "Escape", "Shift", "Enter"].includes(e.key)
      )
        return;
      field.readOnly = false;
    },
    true,
  );
}
for (const dialog of document.querySelectorAll("dialog"))
  dialog.addEventListener("close", () => guardForm(dialog));
$("auth").addEventListener("close", () => {
  $("credentials").reset();
});
function recordPage(...args){try{history.replaceState(...args)}catch{}}
function notify(message){
  let toast=$("toast");
  if(!toast){
    toast=el("div","","toast");
    toast.id="toast";toast.setAttribute("role","status");
  }
  (document.querySelector("dialog[open]")||document.body).append(toast);
  toast.textContent=message;
  clearTimeout(toast.timer);
  toast.timer=setTimeout(()=>toast.remove(),5000);
}
window.miniConfirm = (message) => new Promise(resolve=>{
  const modal=el("dialog","","miniConfirm"), actions=el("div","","row");
  const cancel=el("button","取消"),go=el("button","继续","primary");
  actions.append(cancel,go);
  modal.append(el("h2","请确认"),el("p",message),actions);
  cancel.onclick=()=>modal.close();
  go.onclick=()=>modal.close("ok");
  modal.onclose=()=>{modal.remove();resolve(modal.returnValue==="ok")};
  document.body.append(modal);
  modal.showModal();
});
let session = "",
  timer,
  busy = false,
  plan,
  index,
  rfb;
const gi = (n) => (n / 1073741824).toFixed(1);
async function api(path, data = {}, imageSession) {
  const r = await fetch("/" + path, {
    ...(path === "ticket" ? { signal: AbortSignal.timeout(12000) } : {}),
    method: "POST",
    headers: {
      "Content-Type": imageSession ? "image/png" : "application/json",
      ...(imageSession ? { "X-Desktop": imageSession } : {}),
      Authorization: "Bearer " + session,
    },
    body: imageSession ? data : JSON.stringify(data),
  });

  if(r.status===428 && !data.confirmation && session){
    const version=routing;
    const password=await stepUp("确认管理操作",({
      "users/save":"保存 Samba 账号和权限变更",
      save:plan?.apply ? (data.remove?"移除目录策略并取消导出，磁盘文件会保留":"保存目录与权限。需要重载 SMB 时会等待连接空闲") : "修改共享导出、访问权限或删除目录策略",
      "files/apply":"重新应用共享策略，空闲时生效",
      "files/cancel":"取消尚未开始切换的共享变更",
      manage:"确认容器操作 · "+data.name+" · "+data.action,
      "settings/save":data.skipRoutineReauth!==settings.skipRoutineReauth?"更改二次验证设置":"更改权限或服务检查",
    })[path]||"请再次输入管理员密码");
    if(!password||version!==routing)throw Error("操作已取消");
    return api(path,{...data,confirmation:password});
  }
  if (r.status === 401 && session) {
    forget();
    if (!$("panel").hidden || !$("viewer").hidden) location.reload();
    throw Error("登录已过期，请重新登录。");
  }
  if (r.ok && path === "password") {
    await eraseMac();
    loginChannel?.postMessage("logout");
    forget();
  }
  if (
    path === "clipboard/desktop" &&
    r.ok &&
    r.headers.get("content-type") === "image/png"
  )
    return { image: await r.blob() };
  if (path === "backup/download" && r.ok) return r.blob();
  const body = await r.json().catch(() => ({}));
  if (path === "ticket" && r.status === 403)
    throw Object.assign(Error("远程桌面已被停用。"), { denied: true });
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
const sessionKey = "mini-console.session";
function forget() {
  session = "";
  clearInterval(latencyTimer);
  clearInterval(timer);
  try {
    sessionStorage.removeItem(sessionKey);
  } catch {}
}
const loginChannel = window.BroadcastChannel
  ? new BroadcastChannel("mini-nas-session")
  : null;
if (loginChannel)
  loginChannel.onmessage = (e) => {
    if (e.data === "logout" && session) {
      forget();
      location.reload();
    }
  };
function signOut() {
  loginChannel?.postMessage("logout");
  forget();
  recordPage({}, "", location.pathname);
  location.reload();
}
async function start(id) {
  session = id;
  // Validate the existing session before showing any privileged view.
  const snapshot = await api("status");
  try {
    if (id !== "cookie") sessionStorage.setItem(sessionKey, id);
    else sessionStorage.removeItem(sessionKey);
  } catch {}
  $("login").hidden = true;
  $("panel").hidden = false;
  await refresh(snapshot);
  schedule(settings.refreshSeconds);
  await navigate(canonical(), { restore: true });
  scheduleLatency();
}
$("gate").onsubmit = async (e) => {
  e.preventDefault();
  put("error", "");
  const submit = $("gate").querySelector("button");
  submit.disabled = true;
  try {
    const result = await api("login", {
      browser: true,
      username: $("loginName").value,
      password: $("secret").value,
    });
    await start(result.id);
  } catch (err) {
    forget();
    put("error", err.message);
  } finally {
    submit.disabled = false;
    $("secret").value = "";
    guardForm($("gate"));
  }
};
$("logout").onclick = () => api("logout").finally(signOut);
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
let shortcutKey = "",
  latestHealth = null;
function schedule(seconds = 4) {
  clearInterval(timer);
  if (session && !document.hidden) timer = setInterval(refresh, seconds * 1000);
}
document.addEventListener("visibilitychange", () => {
  schedule(settings.refreshSeconds);
  scheduleLatency();
  if (!document.hidden && session) refresh();
});
// Device-bound browser record: non-exportable Web Crypto key in this origin's
// IndexedDB plus a random factor released only on an authenticated ticket.
function stepUp(title, details) {
  const modal = $("stepUp"),
    field = $("stepPassword");
  if (modal.open) return Promise.resolve(null);
  put("stepTitle", title);
  put("stepCopy", details);
  field.value = "";
  field.readOnly = true;
  modal.returnValue = "";
  $("stepCancel").onclick = () => modal.close("cancel");
  return new Promise((resolve) => {
    modal.addEventListener(
      "close",
      () => {
        const value = modal.returnValue === "yes" ? field.value : null;
        field.value = "";
        field.readOnly = true;
        resolve(value);
      },
      { once: true },
    );
    modal.showModal();
    field.focus();
  });
}
function recordStore(action, record) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open("mini-desktop-device", 1);
    opening.onupgradeneeded = () =>
      opening.result.createObjectStore("credentials");
    opening.onerror = () => reject(Error("浏览器无法访问本地凭据。"));
    opening.onsuccess = () => {
      const db = opening.result;
      const tx = db.transaction(
        "credentials",
        action === "read" ? "readonly" : "readwrite",
      );
      const store = tx.objectStore("credentials");
      const task =
        action === "read"
          ? store.get("mac")
          : action === "clear"
            ? store.delete("mac")
            : store.put(record, "mac");
      tx.oncomplete = () => {
        db.close();
        resolve(task.result);
      };
      tx.onabort = () => {
        db.close();
        reject(Error("无法更新本机凭据。"));
      };
    };
  });
}
const eraseMac = () => recordStore("clear").catch(() => {});
async function unlockKey(local, grant) {
  const encoder = new TextEncoder();
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: Uint8Array.from(atob(grant.wrap), (c) => c.charCodeAt(0)),
      info: encoder.encode(location.origin + "|" + grant.id),
    },
    local,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
async function rememberMac(credentials, mediaID, current) {
  const password = await stepUp(
    "授权 Mac 自动登录",
    "登录信息仅加密存于本浏览器。30 天内仍需有效管理登录，可在设置中撤销。仅在可信设备且没有不受信任的扩展时使用。",
  );
  if (!password || !current()) return;
  const random = crypto.getRandomValues(new Uint8Array(32));
  const local = await crypto.subtle.importKey("raw", random, "HKDF", false, [
    "deriveKey",
  ]);
  random.fill(0);
  const grant = await api("desktop/enroll", {
    session: mediaID,
    current: password,
  });
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(credentials));
  const key = await unlockKey(local, grant);
  try {
    const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
    if (current())
      await recordStore("write", {
        local,
        iv,
        box,
        id: grant.id,
        until: grant.until,
      });
  } finally {
    data.fill(0);
  }
  if (current()) rfb?.inputWarning?.("已信任此浏览器 30 天");
}
async function storedMac(grant) {
  try {
    const record = await recordStore("read");
    if (!record) return null;
    if (!grant || record.id !== grant.id || record.until !== grant.until) {
      await eraseMac();
      return null;
    }
    const key = await unlockKey(record.local, grant);
    const data = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: record.iv },
        key,
        record.box,
      ),
    );
    try {
      return JSON.parse(new TextDecoder().decode(data));
    } finally {
      data.fill(0);
    }
  } catch {
    return null;
  }
}
// null cancels. Undefined omits the password entirely on routine requests.
async function routinePrompt(title,details,confirmAction=false){
  if(!settings.skipRoutineReauth)return stepUp(title,details);
  if(confirmAction&&!await window.miniConfirm(title+" · "+details))return null;
  return undefined;
}
const ops = operations({ $, el, api, put, navigate, stepUp:routinePrompt });
const tools = admin({
  stepUp,routinePrompt,
  eraseMac,
  $,
  put,
  api,
  el,
  icon,
  applied: (ui) => {
    settings = ui;
    apps = ui.icons || {};
    previous = "";
    schedule(ui.refreshSeconds);
    $("desktop").hidden = !ui.desktop;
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
  $("desktop").hidden = !settings.desktop;
  $("allocated").max = $("size").max = settings.cacheGiB;
  put("zone", settings.timeZone);
  addresses = v.network.hosts;
  const key = JSON.stringify([
    v.shortcuts,
    v.health?.status,
    v.health?.level,
    v.health?.issues,
  ]);
  latestHealth = v.health;
  if (key === shortcutKey) return;
  shortcutKey = key;
  const list = $("checkRows");
  list.replaceChildren();
  function check(title, ok, summary, open) {
    const button = el("button", "", "statusCheck");
    button.append(
      el("b", title),
      el("span", summary, ok ? "good" : "attention"),
      icon("chevron-right"),
    );
    button.onclick = open;
    list.append(button);
  }
  if (v.health) {
    const h = v.health;
    check(
      "网络与宿主机",
      h.level === "ok" || h.level === "info",
      h.level === "ok" ? "正常" : h.label + " · " + h.details.length + " 项",
      () => {
        const latest = latestHealth;
        info("网络与宿主机检查", [
          ["状态", latest.label],
          [
            "采样时间",
            latest.at ? new Date(latest.at).toLocaleString() : "暂无",
          ],
          ["检查结果", latest.details.join("、") || "正常"],
          ...(latest.probe
            ? [
                [
                  "代理节点",
                  latest.probe.failed +
                    " / " +
                    latest.probe.total +
                    " 异常 · " +
                    latest.probe.threshold +
                    " 个触发告警",
                ],
              ]
            : []),
        ]);
      },
    );
    list.lastElementChild.querySelector("span").dataset.level = h.level;
  }
  for (const link of v.shortcuts)
    check(link.name, link.up, link.up ? "在线" : "未响应", () =>
      info(link.name + " · 服务检查", [
        ["探测结果", link.up ? "在线" : "未响应"],
        ["本机地址", "http://127.0.0.1:" + link.port],
        ["检查位置", "Mac 宿主机"],
      ]),
    );
  $("checks").hidden = !list.childElementCount;
}
function item(c) {
  if (Object.hasOwn(apps, c.name)) return apps[c.name];
  const title = c.managed?.title || c.service || c.name;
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
let nativeRows = null,
  nativeTime = 0,
  scope = "all";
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
$("channel").onclick = () =>
  info("连接延迟", [
    ["往返时间", $("channel").textContent],
    ["最近测量", measuredAt],
    [
      "测量方法",
      "浏览器每 10 秒请求一次管理中心，显示最近 3 次 HTTP 往返时间的中位数。后台暂停。",
    ],
    ["颜色", "绿色 ≤ 50 ms，橙色 ≤ 150 ms，红色 > 150 ms 或请求失败。"],
    ...addresses.map((h) => [/^100\./.test(h)?"Tailnet 地址":/^\d+\./.test(h)?"本地地址":"域名", "https://" + h]),
  ]);
function detail(c) {
  info(item(c)[0], [
    ["容器", c.name],
    ["项目", c.project],
    ["镜像", c.image],
    ["状态", c.status],
  ]);
  ops.details(c);
  if (c.managed) {
    const open = el("button", "应用管理");
    open.prepend(icon("settings-2"));
    open.onclick = () => {
      $("detail").close();
      launcher.manage(c.managed.project);
    };
    $("actions").append(open);
    if (c.manage) return;
  }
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
      if (busy)
        return;
      if(settings.skipRoutineReauth&&a!=="start"&&!await window.miniConfirm((a==="stop"?"停止":"重启")+" "+c.name+"？"))return;
      busy = true;
      btn.disabled = true;
      btn.textContent = "处理中…";
      try {
        await api("manage", { name: c.name, action: a });
      } catch (e) {
        notify(e.message);
      } finally {
        busy = false;
        $("detail").close();
        refresh();
      }
    };
    $("actions").append(btn);
  }
}
const launcher = serviceTools({
  $,
  el,
  api,
  icon,
  stepUp:routinePrompt,
  refresh,
  getContainers: () => current,
  item,
  label,
  okay,
  detail,
  nativeDetail,
  states: nativeStatesProxy,
});
function nativeStatesProxy(r) {
  return nativeStates[r.state] || "未知";
}
const projectState = new Map(history.state?.folds || []);
let previous = "";
const nativeStates = {
  running: "运行中",
  scheduled: "定时待命",
  completed: "已完成",
  waiting: "按需待命",
  off: "未开启",
  unloaded: "未加载",
  stopped: "已停止",
  failed: "上次失败",
};
function nativeDetail(r) {
  info(r.name, [
    ["来源", "macOS · " + r.domain],
    ["状态", nativeStatesProxy(r)],
    ["类型", r.mode],
    ["用途", r.description],
    ["标识", r.source],
    ...(Number.isInteger(r.last) ? [["上次退出码", String(r.last)]] : []),
    ["采样时间", new Date(nativeTime * 1000).toLocaleString("zh-CN")],
  ]);
  const lock = el("small", "本机服务受保护 · 仅可查看", "protected");
  lock.prepend(icon("lock"));
  $("actions").append(lock);
}
function nativeGroup(project, rows, key) {
  const group = el("details", "", "project hostGroup"),
    summary = el("summary", ""),
    body = el("div", "", "groupBody"),
    id = "native/" + project;
  const active = rows.filter((r) => r.state === "running").length;
  const problems = rows.filter((r) =>
    ["failed", "stopped"].includes(r.state),
  ).length;
  const count = el(
    "small",
    active +
      " 运行 / " +
      rows.length +
      " 项" +
      (problems ? " · " + problems + " 异常" : ""),
    problems ? "stopped" : "",
  );
  summary.append(
    icon("monitor"),
    el("b", project),
    icon("lock"),
    count,
    icon("chevron-down"),
  );
  group.open =
    !!key || (projectState.get(id) ?? !project.endsWith("应用与维护"));
  group.ontoggle = () => {
    if (group.isConnected && !key) {
      projectState.set(id, group.open);
      recordPage({ ...history.state, folds: [...projectState] }, "");
    }
  };
  for (const r of rows) {
    const card = el("button", "", "tile nativeService");
    const badge = el("span", "", "badge");
    const state = nativeStates[r.state] || "未知";
    const title = el("span", "");
    const mark = el(
      "small",
      state,
      r.state === "running"
        ? "good"
        : ["stopped", "failed"].includes(r.state)
          ? "stopped"
          : "",
    );
    mark.append(icon("lock"));
    badge.append(icon(r.mode === "定时" ? "activity" : "server", "#417297"));
    title.append(el("b", r.name), mark);
    card.append(
      badge,
      title,
      el("span", r.description),
      el("small", r.mode||"本机"),
      el("small", r.source),
      icon("chevron-right"),
    );
    card.setAttribute("aria-label", r.name + " · " + state + " · 本机受保护");
    card.onclick = () => nativeDetail(r);
    body.append(card);
  }
  group.append(summary, body);
  return group;
}
function chooseScope(value) {
  scope = ["native", "docker"].includes(value) ? value : "all";
  for (const btn of document.querySelectorAll("#serviceScope button"))
    btn.setAttribute("aria-pressed", String(btn.dataset.scope === scope));
}
for (const btn of document.querySelectorAll("#serviceScope button"))
  btn.onclick = () => {
    chooseScope(btn.dataset.scope);
    services();
    remember();
  };
function services() {
  const key = $("search").value.trim().toLowerCase();
  const filter = $("stateFilter").value;
  const next = JSON.stringify([
    current.map(({ status, ...r }) => ({
      ...r,
      display: label({ status, ...r }),
    })),
    nativeRows,
    key,
    filter,
    scope,
    launcher.mode(),
    apps,
  ]);
  if ($("nativeCount")) {
    put("nativeCount", nativeRows?.length ?? "—");
    put("containerCount", current.length);
    put(
      "nativeTime",
      nativeRows
        ? "本机采样 " + new Date(nativeTime * 1000).toLocaleTimeString("zh-CN")
        : "本机采样不可用",
    );
  }
  if (next === previous) return;
  previous = next;
  for (const compact of [true, false]) {
    const area = $(compact ? "grid" : "list");
    const subset =
      compact || filter === "all"
        ? current
        : current.filter((c) =>
            filter === "on"
              ? okay(c)
              : filter === "attention"
                ? !okay(c)
                : filter === "protected"
                  ? !c.manage
                  : c.manage,
          );
    const groups =
      compact || scope !== "native"
        ? byProject(subset, compact ? "" : key)
        : [];
    if (!compact && scope !== "docker" && filter !== "editable" && nativeRows) {
      const nativeGroups = new Map();
      for (const row of nativeRows) {
        if (filter === "on" && row.state !== "running") continue;
        if (
          filter === "attention" &&
          !["stopped", "failed", "unloaded", "off"].includes(row.state)
        )
          continue;
        if (
          ![row.name, row.source, row.group, row.description, "macOS 本机"]
            .join(" ")
            .toLowerCase()
            .includes(key)
        )
          continue;
        const title = "macOS · " + row.group;
        if (!nativeGroups.has(title)) nativeGroups.set(title, []);
        nativeGroups.get(title).push(row);
      }
      const sorted = [...nativeGroups].sort(([a], [b]) =>
        a.endsWith("应用与维护")
          ? 1
          : b.endsWith("应用与维护")
            ? -1
            : a.localeCompare(b, "zh-CN"),
      );
      if (scope === "all" && !key) groups.push(...sorted);
      else groups.unshift(...sorted);
    }
    if (!compact && launcher.mode() === "map") {
      launcher.draw(groups, key);
      continue;
    }
    if (!groups.length) {
      area.replaceChildren(
        el("p", compact ? "暂无匹配的容器" : "暂无匹配的服务"),
      );
      continue;
    }
    const focusKey=area.contains(document.activeElement)?document.activeElement.dataset.service:null;
    area.replaceChildren(
      ...groups.map(([project, rows]) => {
        if (!compact && rows[0]?.native === true)
          return nativeGroup(project, rows, key);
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
          if (
            group.isConnected &&
            (!key || compact) &&
            projectState.get(id) !== group.open
          ) {
            projectState.set(id, group.open);
            recordPage(
              { ...history.state, folds: [...projectState] },
              "",
            );
          }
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
          if (!c.manage && !rows.every(v=>!v.manage)) {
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
              el("small", (c.endpoints||[]).map(p=>p[1]+"/"+p[3]).join(" · ")||c.networks?.join(", ")||"—"),
              Object.assign(el("small", c.image),{title:c.image}),
              icon("chevron-right"),
            );
          card.onclick = () => detail(c);
          card.dataset.service=c.name;
          body.append(card);
        }
        group.append(body);
        return group;
      }),
    );
    if(focusKey)Array.from(area.querySelectorAll("[data-service]")).find(x=>x.dataset.service===focusKey)?.focus({preventScroll:true});
  }
}
function machine(v) {
  put("lan", v.network.lan || "—");
  put("tail", v.network.tail || "—");
  const h = v.host?.unavailable ? null : v.host;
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
        cell.dataset.level=parseFloat(value)>=80?"hot":parseFloat(value)>=65?"warm":"normal";
      const ratio=[h.cpu,h.gpu,h.used/h.ram][i];
      if(Number.isFinite(ratio))cell.style.setProperty("--fill",Math.min(100,Math.max(0,ratio*100))+"%");
      return cell;
    }),
  );
}
for (const [key, mode] of [
  ["showList", "list"],
  ["showMap", "map"],
])
  $(key).onclick = () => {
    launcher.setView(mode);
    services();
    remember();
  };
$("stateFilter").onchange = () => {
  services();
  remember();
};
$("opsTab").onclick = () => navigate("/operations");
$("search").oninput = () => {
  services();
  if(!searchTimer)remember();
  clearTimeout(searchTimer);
  searchTimer=setTimeout(()=>{searchTimer=null;remember()},250);
};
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
      const scale=Math.max(1,Math.min(3,devicePixelRatio||1));
      canvas.width=600*scale;canvas.height=100*scale;
      const ctx = canvas.getContext("2d"),
        x = (n) => 600 - (600 * (v.samples.length - 1 - n)) / Math.max(5,v.samples.length-1),
        y = (n) => 96 - n * 0.92;
      ctx.scale(scale,scale);
      ctx.strokeStyle = "#8795a238";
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
      const known=d.total>0&&Number.isFinite(d.free);
      bar.max=known?d.total:1;
      bar.value=known?d.total-d.free:0;
      const used=bar.value/bar.max;
      bar.dataset.level=used>=.9?"hot":used>=.75?"warm":"normal";
      row.append(title,el("b",known?Math.round(used*100)+"%":"—"));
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
const targetName = (r) =>
  r.mode === "direct"
    ? diskLabel(r)
    : r.mode === "ssd"
      ? "仅缓存"
      : "缓存 → " + diskLabel(r);
function diskLabel(r) {
  if (r.target === "auto") return "自动选盘";
  return r.target === "disk2"
    ? "数据盘 2"
    : r.target === "disk1"
      ? "数据盘 1"
      : "硬盘";
}
let memberRequest = 0;
function describeDocker(v) {
  return {apps:"应用独立目录",ro:"整目录只读",rw:"整目录可读写"}[v] || "";
}
function accessHint() {
  const value=$("dockerAccess").value;
  $("exportSMB").disabled=value==="apps";
  $("dockerAccess").querySelector('[value="apps"]').disabled=$("exportSMB").checked;
  put("dockerAccessHint",value==="apps"
    ? "每个容器只看到自己的子目录。应用数据建议使用此项。"
    : value ? "在服务页逐个授权容器。直接挂载不受 SMB 账号权限限制。"
    : "与 SMB 导出分别配置。");
  showThreshold();
}
$("dockerAccess").onchange=accessHint;
function toggleExport(row = {}) {
  accessHint();
  const active = $("exportSMB").checked,
    request = ++memberRequest;
  $("accessMembers").hidden = !active;
  showThreshold();
  $("edit").querySelector(".primary").disabled = active;
  put("alert", "");
  if (active) tools.members(row, () => memberRequest === request);
  else $("rw").value = $("ro").value = "";
}
$("exportSMB").onchange = () => toggleExport(plan.shares[index] || {});
function shareRows(p, compact) {
  const area = $(compact ? "simpleShares" : "policies");
  area.replaceChildren(
    ...p.shares.slice(0, compact ? 4 : 80).map((r, i) => {
      const row = el("button", "", "shareRow"),
        title = el("b", r.name);
      title.prepend(icon(r.exportSMB ? "folder" : "lock"));
      row.append(
        title,
        el(
          "span",
          targetName(r) +
            (r.replica ? " · 手动备份" : "") +
            ((r.exportSMB || r.dockerAccess) && r.mode === "stage" && r.minFreeGiB
              ? " · 剩余 ≤ " + r.minFreeGiB + " GiB 直写"
              : "") +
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
            (r.dockerAccess ? "Docker · "+describeDocker(r.dockerAccess)+"　·　" : "") +
            (r.exportSMB
              ? "导出到 SMB　·　读写 " +
                  (r.rw || "无") +
                  "　·　只读 " +
                  (r.ro || "无")
              : r.dockerAccess ? "不导出 SMB" : "仅本机 · 不导出"),
          ),
        );
      row.append(icon("chevron-right"));
      row.onclick = async () => {
        if (compact && !(await navigate("/storage", { snapshot: p }))) return;
        const j=compact?plan.shares.findIndex(x=>x.name===r.name):i;
        if(j<0)return notify("目录已变更，请刷新后重新选择");
        edit(j);
      };
      return row;
    }),
  );
  if(p.unavailable){area.replaceChildren(el("small","目录策略暂不可用"));return;}
  if (!p.shares.length) {
    const empty = el("div", "", "empty"),
      btn = el("button", "新建目录");
    btn.prepend(icon("plus"));
    btn.onclick = async () => {
      if (compact && !(await navigate("/storage", { snapshot: p }))) return;
      edit(-1);
    };
    empty.append(icon("folder-plus"), el("span", "还没有存储目录"), btn);
    area.append(empty);
  }
}
async function refresh(snapshot = null) {
  if (
    !snapshot &&
    (document.hidden ||
      busy ||
      loading ||
      !$("usersPage").hidden ||
      !$("preferences").hidden ||
      !$("viewer").hidden ||
      !$("shares").hidden)
  )
    return;
  loading = true;
  try {
    const v = snapshot || (await api("status"));
    if (settings.refreshSeconds !== v.ui.refreshSeconds)
      schedule(v.ui.refreshSeconds);
    customize(v);
    ops.badge(v.notifications);
    if (!$("opsPage").hidden)
      void ops.show(
        currentPath === "/operations" ? "monitor" : currentPath.slice(1),
      );
    current = v.containers || [];
    nativeRows = Array.isArray(v.host?.native)
      ? v.host.native.map((r) => ({ ...r, native: true, manage: false }))
      : null;
    nativeTime = v.host?.at || 0;
    if (!$("overview").hidden) machine(v);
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
      v.plan.unavailable
        ? "共享策略不可读取，请检查配置"
        : "缓存预算　" + budget(v.plan) + " / " + settings.cacheGiB + " GiB",
    );
    if (!$("overview").hidden) {
      const job=v.host?.storage?.check, summary=$("diskSummary");
      summary.hidden=job?.state!=="running" || !Number.isFinite(job?.percent);
      if(!summary.hidden){
        summary.querySelector("progress").value=job.percent;
        summary.querySelector(".percent").textContent=job.percent.toFixed(2)+"%";
        summary.querySelector("p").textContent=[
          job.phase==="WRITE"?"全盘写入":job.phase==="READ_VERIFY"?"回读比对":"准备中",
          Number.isFinite(job.speed)?job.speed.toFixed(1)+" MB/s":null,
          Number.isFinite(job.temperature)?job.temperature+" °C":null
        ].filter(Boolean).join("   ·   ");
      }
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
    ["opsPage", "opsTab"],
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
// The path selects a page; per-entry history state holds only view preferences.
const pages = {
  "/operations": "opsPage",
  "/notifications": "opsPage",
  "/audit": "opsPage",
  "/dashboard": "overview",
  "/services": "dockerPage",
  "/storage": "shares",
  "/users": "usersPage",
  "/desktop": "viewer",
};
const sections = {
  "/settings/general": "general",
  "/settings/storage": "resources",
  "/settings/services": "links",
  "/settings/docker": "appearance",
  "/settings/network": "net",
  "/settings/monitoring": "monitoring",
  "/settings/backup": "backup",
};
let currentPath = "",
  routing = 0,
  scrollTask = 0;
history.scrollRestoration = "manual";
function canonical() {
  const p = location.pathname.replace(/\/+$/, "");
  if (p === "/docker") return "/services";
  if (p === "/settings") return "/settings/general";
  return Object.hasOwn(pages, p) || Object.hasOwn(sections, p)
    ? p
    : "/dashboard";
}
function remember() {
  if (!session || currentPath !== location.pathname || !currentPath) return;
  recordPage(
    {
      ...history.state,
      scroll: scrollY,
      serviceScope: scope,
      serviceView: launcher.mode(),
      serviceFilter: $("stateFilter").value,
      search: currentPath === "/services" ? $("search").value : "",
    },
    "",
  );
}
window.addEventListener(
  "scroll",
  () => {
    if (scrollTask) return;
    const version = routing;
    scrollTask = setTimeout(() => {
      scrollTask = 0;
      if (version === routing) remember();
    }, 120);
  },
  { passive: true },
);
window.addEventListener("pagehide", remember);
window.addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});
let routeIndex=history.state?.routeIndex??0;
window.addEventListener("popstate", () => {
  if(canonical()===currentPath)return;
  if (session) navigate(canonical(), { restore: true });
});
async function navigate(
  path,
  { restore = false, reload = false, snapshot = null } = {},
) {
  if (!session) return;
  const section = sections[path];
  const sameForm =
    section && sections[currentPath] && !reload && !!tools.ready();
  if (!sameForm && !(await tools.leave())) {
    if(restore){
      const delta=routeIndex-(history.state?.routeIndex??0);
      if(delta)history.go(delta);else recordPage(history.state,"",currentPath);
    }
    return;
  }
  const version = ++routing;
  if (!restore) remember();
  const oldPath = currentPath;
  if (!restore && path !== currentPath) {
    history.pushState({ fromPage: !!currentPath, routeIndex:++routeIndex }, "", path);
  } else if (location.pathname !== path) {
    recordPage(history.state, "", path);
  }
  const view = history.state || {};
  routeIndex=view.routeIndex??0;
  currentPath = path;
  if (oldPath === "/desktop" && path !== "/desktop" && !$("viewer").hidden)
    teardownViewer();
  for(const id of ["detail","editor","identity","appSheet","stepUp"]) $(id)?.close("cancel");
  document.querySelectorAll("dialog.miniConfirm").forEach(d=>d.close("cancel"));
  const area = section ? "preferences" : pages[path];
  if (area === "viewer") {
    if (!settings.desktop) {
      return navigate("/dashboard", { restore: true });
    }
    await openViewer(version);
    return;
  }
  tab(area);
  const nav=document.querySelector(".navrow nav .active");
  if(nav){
    const row=nav.parentElement;
    if(nav.offsetLeft<row.scrollLeft||nav.offsetLeft+nav.offsetWidth>row.scrollLeft+row.clientWidth)
      row.scrollLeft=Math.max(0,nav.offsetLeft+nav.offsetWidth/2-row.clientWidth/2);
  }
  try {
    if (area === "opsPage") {
      await ops.show(path === "/operations" ? "monitor" : path.slice(1));
    } else if (area === "shares") {
      const data = await api("shares");
      if (version !== routing) return;
      plan = data;
      draw();
      void updateDrives();
    } else if (area === "usersPage") {
      await tools.loadUsers();
    } else if (section) {
      if (!sameForm) await tools.loadSettings(() => version === routing);
      if (version !== routing) return;
      tools.select(section);
    } else {
      if (area === "dockerPage") {
        chooseScope(view.serviceScope);
        launcher.setView(view.serviceView);
        $("stateFilter").value = view.serviceFilter || "all";
        $("search").value = view.search || "";
        services();
      }
      if (!restore || oldPath) await refresh();
    }
    if (version !== routing) return;
    const top = Number(view.scroll) || 0;
    if (top > 0)
      requestAnimationFrame(() => {
        if (version === routing) window.scrollTo(0, top);
      });
    return true;
  } catch (e) {
    if (version === routing && session) {
      notify(e.message);
      if (section) navigate("/dashboard", { restore: true });
    }
    return false;
  }
}
$("home").onclick = () => navigate("/dashboard");
$("dockerTab").onclick = $("all").onclick = () => navigate("/services");
let searchTimer;
$("shareTab").onclick = $("goShare").onclick = () => navigate("/storage");
$("userTab").onclick = () => navigate("/users");
$("settingsTab").onclick = () => navigate("/settings/general");
for (const [path, section] of Object.entries(sections)) {
  document.querySelector('#menu [data-section="' + section + '"]').onclick =
    () => navigate(path);
}
// Resolve the module graph while the user is about to open the viewer.
// No desktop connection, authentication or ticket is created on hover.
let desktopModule;
function loadDesktop() {
  if (!desktopModule) {
    desktopModule = import("/desktop.mjs");
    // Start the roots of noVNC's deeper import chains together. These are
    // already dependencies of the pinned client. Do not fetch on dashboard load.
    for (const src of [
      "/zrle.mjs",
      "/novnc/core/rfb.js",
      "/novnc/core/input/util.js",
      "/novnc/core/input/keysymdef.js",
      "/novnc/core/input/vkeys.js",
      "/novnc/core/input/fixedkeys.js",
      "/novnc/core/input/domkeytable.js",
      "/novnc/core/crypto/crypto.js",
      "/novnc/core/crypto/bigint.js",
      "/novnc/core/display.js",
      "/novnc/core/deflator.js",
      "/novnc/vendor/pako/lib/zlib/deflate.js",
      "/novnc/vendor/pako/lib/zlib/inflate.js",
      "/novnc/vendor/pako/lib/zlib/inffast.js",
      "/novnc/vendor/pako/lib/zlib/inftrees.js",
    ]) {
      const link = document.createElement("link");
      link.rel = "modulepreload";
      link.href = src;
      document.head.append(link);
    }
  }
  return desktopModule;
}
for (const kind of ["pointerenter", "focus", "touchstart"])
  $("desktop").addEventListener(
    kind,
    () => {
      if (!$("desktop").hidden) loadDesktop().catch(() => {});
    },
    { once: true, passive: true },
  );
$("reload").onclick = () => {
  navigate(currentPath || "/dashboard", { reload: true });
  $("reload").firstElementChild.animate(
    [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
    400,
  );
};
function drawDrives(host) {
  const info = host?.storage,
    list = $("driveList");
  put(
    "driveStamp",
    info
      ? new Date(host.at * 1000).toLocaleTimeString("zh-CN") + " 采样"
      : "暂无快照",
  );
  list.replaceChildren();
  if (!info?.disks?.length)
    list.append(
      el(
        "small",
        info?.disks ? "未检测到外置物理盘" : "暂时无法读取外置盘状态",
      ),
    );
  for (const disk of info?.disks || []) {
    const line = el("div", "", "row driveLine");
    const name = el(
      "b",
      disk.id + "　" + (disk.size / 1e12).toFixed(2) + " TB",
    );
    name.prepend(icon("hard-drive"));
    line.append(
      name,
      el(
        "small",
        disk.layout
          ? disk.layout + " · " + disk.partitions + " 个分区"
          : "未识别到分区",
      ),
    );
    list.append(line);
    const s = disk.smart;
    if (!s) {
      list.append(el("small", "SMART 暂不可用"));
      continue;
    }
    const card = el("div", "", "driveHealth");
    card.dataset.level = s.level;
    const metrics = el("div", "", "smartMetrics");
    for (const [id, label] of [
      ["194", "盘温"],
      ["5", "重映射"],
      ["197", "待处理"],
      ["198", "不可修复"],
      ["199", "CRC 错误"],
      ["9", "通电小时"],
    ]) {
      const cell = el("div", "");
      cell.append(
        el("small", label),
        el(
          "b",
          s[id] == null ? "—" : String(s[id]) + (id === "194" ? " °C" : ""),
        ),
      );
      metrics.append(cell);
    }
    const head = el("div", "", "row");
    head.append(
      el("b", s.model.trim()),
      el("span", s.level === "ok" ? "SMART 正常" : s.issues.join("、")),
    );
    card.append(head, metrics);
    if (s.history?.length) {
      const graph = el("canvas", "");
      graph.width = 1000;
      graph.height = 74;
      graph.setAttribute("role", "img");
      graph.setAttribute("aria-label", "近 24 小时盘温");
      const ctx = graph.getContext("2d");
      const values = s.history.map((p) => p[1]);
      const high = Math.max(...values),
        low = Math.min(...values),
        start = s.history[0][0];
      const span = Math.max(300, s.at - start);
      ctx.strokeStyle = ctx.fillStyle =
        s.level === "ok" ? "#168271" : "#ce5420";
      ctx.lineWidth = 3;
      let prev = null;
      for (const [at, temp] of s.history) {
        const x = 6 + ((at - start) * 988) / span,
          y = 64 - ((temp - low) * 54) / Math.max(high - low, 5);
        ctx.beginPath();
        if (prev && at - prev.at < 660) {
          ctx.moveTo(prev.x, prev.y);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
        ctx.fillRect(x - 2, y - 3, 5, 6);
        prev = { at, x, y };
      }
      const fmt = (at) =>
        new Date(at * 1000).toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
        });
      card.append(
        graph,
        el(
          "small",
          "盘温历史 · 最近 24 小时内　" +
            fmt(start) +
            " – " +
            fmt(s.at) +
            "　" +
            low +
            "–" +
            high +
            " °C",
        ),
      );
    }
    list.append(card);
  }
  const volumes = $("volumeList");
  volumes?.replaceChildren();
  for (const [key, slot] of Object.entries(info?.slots || {})) {
    const name = { disk1: "数据盘 1", disk2: "数据盘 2", cache: "SSD 缓存" }[
      key
    ];
    const row = el("div", "", "row driveLine");
    row.append(
      el("b", name),
      el(
        "small",
        slot.online
          ? "卷身份匹配 · 可用 " +
              gi(slot.free) +
              " / " +
              gi(slot.size) +
              " GiB"
          : "挂载缺失或卷身份不匹配",
      ),
    );
    volumes?.append(row);
  }
  const job = info?.check;
  $("verifyPanel").hidden = !job;
  if (!job) return;
  const active = job.state === "running";
  const phase = {
    WRITE: "写入测试数据",
    READ_VERIFY: job.resumed ? "只读续验 · 本机日志" : "逐字节回读校验",
    PRECHECK: "设备核对",
  }[job.phase];
  const state = {
    stopped: "已停止",
    passed: "全盘校验通过",
    stale: "进度中断，待确认",
    review: job.reviewed ? "全盘校验记录已复核" : "续验结束，请核对本机日志",
  }[job.state];
  put(
    "verifyTitle",
    active ? (job.phase === "WRITE" ? "1 / 2　" : "2 / 2　") + phase : state,
  );
  if(![job.percent,job.speed,job.seconds,job.done,job.total].every(Number.isFinite)){
    put("verifyPercent","准备中"); $("verifyBar").removeAttribute("value");
    $("verifyStats").replaceChildren();put("verifyTip","等待校验进程更新");return;
  }
  put("verifyPercent", job.percent.toFixed(2) + "%");
  $("verifyBar").value = job.percent;
  $("verifyPanel").dataset.state = job.state;
  const stats = [
    "本阶段 " +
      (job.done / 1e9).toFixed(1) +
      " / " +
      (job.total / 1e9).toFixed(1) +
      " GB",
    "平均 " + job.speed.toFixed(1) + " MB/s",
    job.temperature == null ? "" : "最近盘温 " + job.temperature + " °C",
    "耗时 " +
      Math.floor(job.seconds / 3600) +
      " 时 " +
      (Math.floor(job.seconds / 60) % 60) +
      " 分",
  ];
  $("verifyStats").replaceChildren(
    ...stats.filter(Boolean).map((t) => el("span", t)),
  );
  put(
    "verifyTip",
    job.resumed && job.state === "review"
      ? job.reviewed
        ? "写入与续验日志和复核记录一致，绑定的数据卷在线。"
        : "本机续验记录显示回读结束，验收前请核对原始记录和 SMART。"
      : active
        ? "验盘期间请保持通电，勿拔盘或初始化。写完后自动回读，总进度各占一半。"
        : job.state === "passed"
          ? "测试数据已全部比对。卷的挂载情况请查看上方状态。"
          : "未确认通过，请先检查任务日志。",
  );
}
let driveLoading = false, savingShare=false, driveGeneration=0;
async function updateDrives() {
  if (
    !$("drivePanel") ||
    driveLoading || savingShare ||
    $("shares").hidden ||
    document.hidden ||
    !session
  )
    return;
  driveLoading = true;
  const generation=driveGeneration;
  try {
    const v = await api("status");
    if(generation!==driveGeneration)return;
    if ($("smbActual"))
      put("smbActual", v.smb ? "SMB 可用" : "SMB 未就绪");
    drawDrives(v.host);
    drawFileTasks(v.host?.storage?.tasks);
  } catch {
    if(generation===driveGeneration)put("driveStamp","刷新失败 · 保留上次数据");
  } finally {
    driveLoading = false;
    if(generation!==driveGeneration&&!savingShare)void updateDrives();
  }
}
setInterval(updateDrives, 30000);
let backupQueuedUntil = 0;
function drawFileTasks(status) {
  if (!$("fileTasks") || !plan) return;
  const selected = plan.shares.filter((r) => r.replica);
  $("fileTasks").hidden =
    !selected.length && !plan.shares.some((r) => r.mode === "stage");
  const approved = status?.revision === plan.revision && status?.ready;
  const label = Date.now() < backupQueuedUntil ? "pending" : status?.backup;
  $("fileBackup").disabled =
    !approved || !selected.length || plan.apply?.pending || ["pending", "running"].includes(label);
  const note = {
    pending: "已提交，等待本机处理",
    running: "备份中",
    done: "上次备份已完成",
    failed: "备份未完成，请检查连接和后台日志",
    expired: "本次请求已过期，未执行备份。请重新提交。",
    unknown: "上次操作状态未知",
  };
  put(
    "fileTaskStatus",
    !selected.length
      ? "未启用目录备份。"
      : !approved
        ? "请检查策略、磁盘和维护服务。"
        : selected.length +
          " 个目录可手动备份。" +
          (note[label] || "仅在主动请求时创建。"),
  );
  const moves = approved ? Object.values(status.moved ?? {}) : [];
  const sum = (k) => moves.reduce((s, m) => s + (m[k] || 0), 0);
  put(
    "fileMoveStatus",
    moves.length
      ? "上次转存 · 已移动 " +
          sum("moved") +
          " · 占用 " +
          sum("busy") +
          " · 最近修改 " +
          sum("recent") +
          " · 变化或冲突 " +
          (sum("changed") + sum("conflict") + sum("unsafe")) +
          (sum("pairs") ? " · 含 Mac 配对 " + sum("pairs") : "") +
          (sum("unpaired") ? " · 待核对配对 " + sum("unpaired") : "") +
          (sum("metadata") ? " · 属性不兼容 " + sum("metadata") : "") +
          (sum("directorySidecars") ? " · 保留目录元数据 " + sum("directorySidecars") : "") +
          (sum("unpublished") ? " · 未发布 " + sum("unpublished") : "")
      : "",
  );
}
if ($("fileBackup"))
  $("fileBackup").onclick = async () => {
    const current = await routinePrompt("备份所选目录","备份会暂停共享。请先停止写入并断开 SMB。",true);
    if (current===null || current==="") return;
    try {
      await api("files/backup", { current, revision: plan.revision });
      backupQueuedUntil = Date.now() + 30000;
      $("fileBackup").disabled = true;
      put("fileTaskStatus", "已提交，通常在五分钟内处理。");
    } catch (e) {
      put("fileTaskStatus", e.message);
    }
  };
let shareTimer, sharePosting=false;
function watchApplication(){
  clearTimeout(shareTimer);
  if(!plan?.apply?.pending||$("shares").hidden||!session)return;
  const gen=routing, id=plan.apply.id;
  shareTimer=setTimeout(async()=>{
    if(gen!==routing||$("shares").hidden||!session)return;
    try{
      const next=await api("shares");
      if(gen!==routing||plan?.apply?.id!==id||sharePosting)return;
      plan=next;
      if(next.apply?.pending)drawApplication();
      else {draw();void updateDrives();}
    }catch{
      if(gen===routing)put("shareProgress","暂时无法获取进度，正在重试。");
    }finally{if(gen===routing)watchApplication();}
  },plan.apply.state==="waiting"?4000:1400);
}
function drawApplication(){
  const panel=$("shareRollout"),job=plan?.apply;
  if(!panel)return;
  panel.hidden=!job;
  $("new").disabled=!!job?.pending;
  for(const b of $("policies").querySelectorAll("button"))b.disabled=!!job?.pending;
  put("shareHelp",job?"仅共享已导出并授权的目录。":"草稿需本机审批。");
  if(!job){clearTimeout(shareTimer);return;}
  const phase=job.state;
  const messages={
    idle:"网页应用已启用",queued:"等待 Mac 接收",checking:"正在核验",
    waiting:"等待空闲",switching:"正在应用",restoring:"正在恢复",
    interrupted:"等待恢复",cancelled:"已取消",failed:"未能应用",expired:"请求已过期",
    partial:"部分生效",done:"已应用"
  };
  panel.dataset.state=phase;
  put("sharePhase",messages[phase]||"状态未知");
  let note=job.message||"保存后自动应用。";
  if(phase==="queued")note="已排队，可离开页面。";
  if(job.cancelling)note="正在取消…";
  if(phase==="done")note="第 "+job.revision+" 版 · "+(job.message || (job.published.length?"已发布 "+job.published.length+" 个 SMB 共享。":"无 SMB 共享"));
  if(phase==="partial")note+=" 已发布 "+job.published.join("、");
  put("shareProgress",note);
  const cancel=$("withdrawShare"),apply=$("publishShares");
  cancel.hidden=!["queued","checking","waiting"].includes(phase);
  cancel.disabled=sharePosting||!!job.cancelling;
  const retry=["failed","expired"].includes(phase);
  apply.hidden=!!job.pending||(!plan.shares.length&&!retry);
  apply.disabled=sharePosting;
  apply.textContent=retry?"重试应用":phase==="idle"?"应用并启动":"重新应用";
  $("shareDiff").hidden=!job.proposal;
  const list=$("shareProposal");
  list.replaceChildren();
  if(job.proposal){
    if(!job.proposal.length)list.append(el("p","移除全部目录策略并停止 SMB，共享文件会保留。"));
    for(const r of job.proposal){
      const rule=(!r.exportSMB?"不导出 SMB":"读写 "+(r.rw||"无")+" · 只读 "+(r.ro||"无"))+(r.dockerAccess?" · Docker "+describeDocker(r.dockerAccess):"");
      const schedule=r.mode==="stage"?" · 每日 "+String(r.hour).padStart(2,"0")+":00":"";
      list.append(el("p",r.name+" · "+targetName(r)+" · "+rule+schedule));
    }
    for(const r of plan.shares){
      if(!job.proposal.some(x=>x.name===r.name))list.append(el("p","移除策略，保留文件 · "+r.name));
    }
  }
  watchApplication();
}
async function submitApplication(cancel){
  if(sharePosting||savingShare||!plan?.apply)return;
  const gen=routing,job=plan.apply;
  sharePosting=true;drawApplication();
  try{
    const retry=["expired","failed"].includes(job.state);
    const next=await api(cancel?"files/cancel":"files/apply",
      cancel?{id:job.id}:{revision:plan.revision,retry:retry?job.id:undefined});
    if(gen===routing){plan=next;draw();}
  }catch(e){if(gen===routing)notify(e.message);}
  finally{sharePosting=false;if(gen===routing)drawApplication();}
}
if($("publishShares"))$("publishShares").onclick=()=>submitApplication(false);
if($("withdrawShare"))$("withdrawShare").onclick=()=>submitApplication(true);
function draw() {
  drawFileTasks(null);
  $("config").hidden = true;
  const total = budget(plan);
  put("budget", "缓存预算已分配 " + total + " / " + settings.cacheGiB + " GiB");
  $("allocated").value = total;
  shareRows(plan, false);
  drawApplication();
}
$("new").onclick = () => edit(-1);
for (let n = 0; n < 24; n++)
  $("hour").add(new Option(String(n).padStart(2, "0") + ":00", n));
function showThreshold() {
  const input = $("minFreeGiB");
  if (!input) return;
  const enabled = $("mode").value === "stage" && ($("exportSMB").checked || !!$("dockerAccess").value);
  $("threshold").hidden = !enabled;
  input.disabled = !enabled;
  input.required = enabled;
  if (!enabled) return;
  const n = input.valueAsNumber;
  put(
    "routeHint",
    !input.validity.valid
      ? "请填写 0 到 " + input.max + " 的整数。"
      : n === 0
        ? "缓存满时写入可能失败。"
        : "缓存卷剩余 ≤ " +
          n +
          " GiB 时，新文件直写数据盘。回升到 " +
          (n + Math.min(n / 4, 1)) +
          " GiB 后恢复缓存。",
  );
}
if ($("minFreeGiB")) $("minFreeGiB").oninput = showThreshold;
$("mode").onchange = () => {
  put(
    "modeHint",
    {
      direct: "不占用 SSD 缓存。",
      ssd: "只存 SSD，写满后不会切换到硬盘。",
      stage:
        "默认静置 10 分钟后可转存。写入中的文件不会换盘。",
    }[$("mode").value],
  );
  if ($("targetField"))
    $("targetField").hidden = !plan.diskTargets || $("mode").value === "ssd";
  $("cap").hidden = $("mode").value === "direct";
  $("schedule").hidden = $("mode").value !== "stage";
  showThreshold();
};
function edit(i) {
  if(plan?.apply?.pending)return notify("正在等待应用。可以先取消等待再修改。");
  index = i;
  const r = plan.shares[i] || {};
  for (let id of ["name", "rw", "ro", "mode", "hour", "size"])
    $(id).value = r[id] ?? "";
  $("size").value = r.size || Math.min(4, settings.cacheGiB);
  $("hour").value = r.hour ?? 3;
  if ($("minFreeGiB")) {
    const max = Math.max(0, settings.cacheGiB - 1);
    $("minFreeGiB").max = max;
    $("minFreeGiB").value =
      r.mode === "stage"
        ? (r.minFreeGiB ?? 0)
        : Math.min(
            max,
            Math.max(1, Math.min(4, Math.floor(settings.cacheGiB / 8))),
          );
  }
  $("mode").value = r.mode || "direct";
  if ($("diskTarget"))
    $("diskTarget").value = ["disk2", "auto"].includes(r.target)
      ? r.target
      : "disk1";
  if ($("replica")) $("replica").checked = r.replica === true;
  $("mode").onchange();
  $("del").hidden = i < 0;
  put("heading", i < 0 ? "新建存储目录" : "编辑存储目录");
  put("alert", "");
  const integrated=!!plan.apply;
  if($("shareEditHelp"))$("shareEditHelp").hidden=!integrated;
  $("edit").querySelector(".primary").textContent=integrated?"保存并应用":"保存草稿";
  $("del").textContent=integrated?"移除策略":"删除策略";
  for(const key of ["name","mode","diskTarget"]){
    if($(key))$(key).disabled=integrated&&i>=0;
  }
  if($("shareEditHelp")&&integrated)$("shareEditHelp").textContent=i<0
    ?"保存后自动应用。"
    :"名称、模式和磁盘已固定。移除策略会保留文件。";
  guardForm($("edit"));
  $("editor").showModal();
  $("dockerAccess").value = r.dockerAccess || "";
  $("exportSMB").checked = r.exportSMB === true;
  toggleExport(r);
}
$("cancel").onclick = () => $("editor").close();
$("del").onclick = async () => {
  if(settings.skipRoutineReauth&&!await window.miniConfirm("移除目录策略？磁盘文件会保留。"))return;
  save(true);
};
$("edit").onsubmit = (e) => {
  e.preventDefault();
  save(false);
};
async function save(remove) {
  if(savingShare)return;
  const generation=routing;
  savingShare=true;driveGeneration++;
  const buttons=Array.from($("edit").querySelectorAll("button:not(:disabled)"));
  buttons.forEach(b=>b.disabled=true);
  const data = {
    revision: plan.revision,
    index,
    remove,
    exportSMB: $("exportSMB").checked,
    dockerAccess: $("dockerAccess").value,
  };
  for (let id of ["name", "rw", "ro", "mode", "hour", "size"])
    data[id] = $(id).value;
  try {
    if ($("diskTarget") && plan.diskTargets && data.mode !== "ssd")
      data.target = $("diskTarget").value;
    if ($("replica")) data.replica = $("replica").checked;
    if ($("minFreeGiB"))
      data.minFreeGiB =
        (data.exportSMB || data.dockerAccess) && data.mode === "stage"
          ? $("minFreeGiB").valueAsNumber
          : 0;
    if (!data.exportSMB) data.rw = data.ro = "";
    const next=await api("save", data);
    if(generation!==routing)return;
    plan=next;
    $("editor").close();
    draw();
  } catch (e) {
    put("alert", e.message);
  } finally {savingShare=false;buttons.forEach(b=>b.disabled=false);void updateDrives();}
}
$("preview").onclick = async () => {
  try {
    const result = await api("preview");
    put(
      "config",
      "# testparm 校验通过 · 当前策略预览 · 仅包含已勾选导出且有有效授权的目录" +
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
let stopMonitor = null,
  volatileMac = null,
  attempts = 0,
  retryTimer,
  handshakeTimer,
  connection = 0,
  waiting = false,
  wasConnected = false;
const retrySteps = [1, 2, 4, 8, 15, 30];
function releaseDesktop() {
  clearTimeout(handshakeTimer);
  clearTimeout(retryTimer);
  connection++;
  const old = rfb;
  rfb = null;
  stopMonitor?.();
  stopMonitor = null;
  if (old && old._rfbConnectionState !== "disconnected") old.disconnect();
  $("auth").close();
  if ($("stepUp").open) $("stepUp").close("cancel");
  $("password").value = "";
  $("screen").replaceChildren();
}
function retryNow() {
  if (!waiting || !session || currentPath !== "/desktop") return;
  waiting = false;
  clearTimeout(retryTimer);
  openViewer(routing, true);
}
function retryDesktop(reason) {
  if (!session || currentPath !== "/desktop" || $("viewer").hidden) return;
  releaseDesktop();
  waiting = true;
  const wait = retrySteps[attempts++];
  if (!wait) volatileMac = null;
  const note = !navigator.onLine
    ? "网络已断开，恢复后自动重连"
    : wait
      ? reason + "，" + wait + " 秒后重连"
      : "暂时无法连接，请稍后重试";
  put("retryNote", note);
  put("state", "等待重连");
  $("retryDesk").hidden = false;
  if (wait && navigator.onLine) retryTimer = setTimeout(retryNow, wait * 1000);
}
$("retryNow").onclick = () => {
  attempts = 0;
  retryNow();
};
$("retryLeave").onclick = closeViewer;
window.addEventListener("online", () => {
  if (waiting) {
    attempts = 0;
    retryNow();
  }
});
window.addEventListener("offline", () => {
  if (wasConnected && !waiting) retryDesktop("网络已断开");
});
window.addEventListener("pagehide", () => {
  volatileMac = null;
});
function teardownViewer() {
  wasConnected = waiting = false;
  volatileMac = null;
  attempts = 0;
  $("retryDesk").hidden = true;
  releaseDesktop();

  if (document.fullscreenElement) document.exitFullscreen();
  $("viewer").hidden = true;
  $("panel").hidden = false;
  scheduleLatency();
}
function closeViewer() {
  if (currentPath !== "/desktop") return;
  teardownViewer();
  if (history.state?.fromPage && history.length > 1) history.back();
  else navigate("/dashboard", { restore: true });
}
async function openViewer(version, retry = false) {
  if (!retry) {
    releaseDesktop();
    volatileMac = null;
    wasConnected = false;
    attempts = 0;
  }
  waiting = false;
  $("retryDesk").hidden = true;
  const slot = ++connection;
  const current = () =>
    version === routing &&
    slot === connection &&
    !!session &&
    !$("viewer").hidden;

  $("panel").hidden = true;
  $("viewer").hidden = false;
  clearInterval(latencyTimer);
  put("state", "连接中…");
  try {
    const saved = window.miniCompatUntil>Date.now()?"compat":localStorage.getItem("mini-desktop-quality");
    if (["auto", "9", "6", "3", "compat"].includes(saved))
      $("quality").value = saved;
    let ticketRTT;
    const ticket = async () => {
      const start = performance.now();
      const value = await api("ticket", {
        compact: $("quality").value !== "compat",
      });
      ticketRTT = performance.now() - start;
      return value;
    };
    const start = performance.now();
    const [{ Desktop, monitor }, initial] = await Promise.all([
      loadDesktop(),
      ticket(),
    ]);
    if (!current()) return;
    // Tickets expire after 20 s. A cold client can take longer to load noVNC.
    const {
      t,
      clipboard,
      mediaID,
      orderedInput,
      screenApproved,
      unlock,
      filesEnabled,
      audioEnabled,
    } = performance.now() - start < 15000 ? initial : await ticket();
    if (!current()) return;
    const socket = new WebSocket("wss://" + location.host + "/vnc/" + t);
    let usedDevice = false;
    let terminal = false,
      usedSaved = false;
    socket.addEventListener("close", (e) => {
      if (e.code === 4003) terminal = true;
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      event.stopImmediatePropagation();
      if (event.data === "speaker-muted" || event.data === "speaker-unknown") {
        r.speakerMuted = event.data === "speaker-muted";
        r.refreshSpeaker?.();
        if (!r.speakerMuted)
          r.inputWarning?.("无法确认 Mac 内置扬声器静音，请检查系统声音设置。");
      }
      if (event.data === "input-failed")
        r.inputWarning?.("Mac 输入失败，请确认输入助手授权");
    });
    const r = (rfb = new Desktop($("screen"), socket));
    const deadline = () => {
      clearTimeout(handshakeTimer);
      handshakeTimer = setTimeout(() => {
        if (current() && rfb === r) retryDesktop("连接超时");
      }, 16000);
    };
    deadline();
    r.ticketRTT = ticketRTT;
    put("scale", "原始尺寸");
    if (clipboard)
      r.clipboardRequest = (data) =>
        api("clipboard", { ...data, session: mediaID });
    if (orderedInput)
      r.orderedInput = (cmd) => socket.send(JSON.stringify(cmd));
    if (mediaID) {
      if (filesEnabled || audioEnabled)
        r.tools = {
          audio: audioEnabled,
          call: (op, channel, sdp) =>
            api("desktop-tools", { session: mediaID, op, channel, sdp }),
          file: filesEnabled
            ? (xhr) => {
                xhr.setRequestHeader("X-Desktop", mediaID);
                xhr.setRequestHeader("Authorization", "Bearer " + session);
              }
            : null,
        };
      r.display = (op, viewWidth, viewHeight) =>
        api("display", { session: mediaID, op, viewWidth, viewHeight });
      r.screenApproved = screenApproved;
      r.desktopBoard = (op, change, text) =>
        api("clipboard/desktop", { op, session: mediaID, change, text });
      r.sendImage = (png) => api("clipboard/image", png, mediaID);
      r.media = (op, sdp, height, fps) =>
        api("video", { session: mediaID, op, sdp, height, fps });
    }
    r.tune($("quality").value);
    async function foreground() {
      if (!document.hidden && document.hasFocus()) return true;
      put("state", "请回到此前台窗口继续登录");
      while (current() && (document.hidden || !document.hasFocus()))
        await new Promise((resolve) => setTimeout(resolve, 300));
      return current();
    }
    r.addEventListener("credentialsrequired", async (e) => {
      if (!current()) return;
      clearTimeout(handshakeTimer);
      if (!(await foreground())) return;
      const user = e.detail.types.includes("username");
      if (
        retry &&
        volatileMac &&
        !usedSaved &&
        (!user || volatileMac.username)
      ) {
        usedSaved = true;
        deadline();
        r.sendCredentials({ ...volatileMac });
        return;
      }
      if (!usedDevice && mediaID) {
        const saved = await storedMac(unlock);
        if (!current() || rfb !== r) return;
        if (saved && (!user || saved.username) && (await foreground())) {
          usedDevice = true;
          deadline();
          r.sendCredentials(saved);
          return;
        }
      }
      volatileMac = null;
      $("keepMac").parentElement.hidden =
        !mediaID || !crypto.subtle || !window.indexedDB;
      $("retryDesk").hidden = true;
      $("userLabel").hidden = !user;
      $("username").required = user;
      $("credentials").reset();
      guardForm($("credentials"));
      $("auth").showModal();
      $(user ? "username" : "password").focus();
    });
    r.addEventListener("securityfailure", () => {
      if (usedDevice) void eraseMac();
      terminal = true;
      if (current()) volatileMac = null;
    });
    r.addEventListener("connect", () => {
      if (!current()) return;
      attempts = 0;
      wasConnected = true;
      clearTimeout(handshakeTimer);
      $("retryDesk").hidden = true;
      r._rfbCredentials = {};
      put("state", "已连接");
      stopMonitor = monitor(r, $("streamStats"));
      if (r.pendingConsent) {
        const credentials = r.pendingConsent;
        r.pendingConsent = null;
        rememberMac(credentials, mediaID, current).catch((e) => {
          if (current()) notify(e.message || "无法保存自动登录。");
        });
      }
      r.focus();
    });
    r.addEventListener("disconnect", () => {
      if (!current() || rfb !== r) return;
      if (terminal) {
        closeViewer();
        notify("Mac 登录失败或授权已撤销，请重新连接。");
        return;
      }
      if (usedSaved && !r.wasLive) volatileMac = null;
      retryDesktop("连接中断");
    });
    r.addEventListener("connect", () => {
      r.wasLive = true;
    });
  } catch (e) {
    if (!current()) return;
    if (e.denied) {
      closeViewer();
      notify(e.message);
      return;
    }
    retryDesktop("暂时无法连接");
  }
}
$("credentials").onsubmit = (e) => {
  e.preventDefault();
  if (!rfb) return;
  const login = {
    username: $("username").value,
    password: $("password").value,
  };
  if ($("keepMac").checked) rfb.pendingConsent = login;
  volatileMac = $("resumeMac").checked ? login : null;
  clearTimeout(handshakeTimer);
  const currentClient = rfb;
  handshakeTimer = setTimeout(() => {
    if (rfb === currentClient) retryDesktop("登录超时");
  }, 16000);
  rfb.sendCredentials({ ...login });
  $("password").value = "";
  $("auth").close();
};
$("quality").onchange = () => {
  if (rfb) {
    $("closeOptions").click();
    rfb.tune($("quality").value);
    localStorage.setItem("mini-desktop-quality", $("quality").value);
    rfb.focus();
  }
};
$("leave").onclick = $("abort").onclick = $("auth").oncancel = closeViewer;
$("scale").onclick = () => {
  if (rfb) {
    $("closeOptions").click();
    rfb.scaleViewport = !rfb.scaleViewport;
    put("scale", rfb.scaleViewport ? "原始尺寸" : "适应窗口");
    rfb.focus();
  }
};
$("full").onclick = () =>
  document.fullscreenElement
    ? document.exitFullscreen()
    : $("viewer").requestFullscreen?.();

async function restoreSession() {
  let id;
  try {
    id = sessionStorage.getItem(sessionKey);
    if (!id) id = (await api("session")).id;
  } catch {}
  if (!id) return;
  $("login").hidden = true;
  try {
    await start(id);
  } catch (e) {
    session = "";
    $("login").hidden = false;
    $("panel").hidden = true;
    put("error", e.message);
  }
}
restoreSession();
