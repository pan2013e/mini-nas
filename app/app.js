const localStorage = {
  getItem(key){try{return window.localStorage.getItem(key)}catch{return null}},
  setItem(key,value){try{window.localStorage.setItem(key,value)}catch{}}
};
import { serviceTools } from "/services.mjs";
import { operations, networkRate } from "/ops.js";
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
      "users/save":"保存 SMB 账号和权限变更",
      save:data.remove?"移除目录策略"+(plan?.apply?"并停止共享":"")+"，磁盘文件会保留":data.index===-1?"创建目录并应用共享设置":"保存目录与权限"+(plan?.apply?"。如有设备正在访问共享，可能要等其断开后生效":""),
      "files/apply":"重新应用共享策略，空闲时生效",
      "files/mount":"更改数据盘挂载状态",
      "files/cancel":"取消尚未开始切换的共享变更",
      manage:"确认容器操作 · "+data.name+" · "+data.action,
      "settings/save":data.skipRoutineReauth!==settings.skipRoutineReauth?"更改二次验证设置":"更改权限、门户或服务检查",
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
    "Mac 登录信息会加密保存在此浏览器 30 天，可在设置中撤销。请仅在私人设备上使用。",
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
      "网络与主机",
      h.level === "ok" || h.level === "info",
      h.level === "ok" ? "正常" : h.label + " · " + h.details.length + " 项",
      () => {
        const latest = latestHealth;
        info("网络与主机检查", [
          ["状态", latest.label],
          [
            "检查时间",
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
                    " 异常",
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
        ["检查结果", link.up ? "在线" : "未响应"],
        ["本机地址", "http://127.0.0.1:" + link.port],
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
    ["状态", nativeStatesProxy(r)],
    ["类型", r.mode],
    ["用途", r.description],
    ["标识", r.source],
    ...(r.last ? [["上次退出码", String(r.last)]] : []),
  ]);
  const lock = el("small", "受保护 · 仅可查看", "protected");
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
    put("nativeTime", nativeRows ? "" : "暂时无法读取本机服务状态。");
    $("nativeTime").hidden = !!nativeRows;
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
  put("age", h ? "" : "数据未更新");
  drawHome(v,h);
}
const defaultHome=["cpu","gpu","ram","watts","temp","gpuTemp","reads","writes","net","storage","projects","shares","checks","stats"];
const homeSections={net:["网卡速率","netCard"],storage:["存储空间","disks"],projects:["Docker 项目","grid"],
  shares:["存储目录","simpleShares"],checks:["运行检查","checks"],stats:["容器资源","stats"],
  alerts:["当前告警","alertHome"],recent:["近期操作","auditHome"]};
let lastHome=defaultHome;
function homeChooser(selected) {
  const metrics=$("metricChoices"), sections=$("sectionChoices");
  metrics.replaceChildren();sections.replaceChildren();
  const fields=new Map(ops.fields.map(([key,name])=>[key,name]));
  for(const key of new Set([...selected,...fields.keys(),...Object.keys(homeSections)])){
    const metric=fields.has(key),name=metric?fields.get(key):homeSections[key]?.[0];
    if(!name)continue;
    const line=el("div","","pickLine"), check=el("input"),caption=el("label");
    check.type="checkbox";check.value=key;check.checked=selected.includes(key);
    caption.append(check,document.createTextNode(name));line.append(caption);
    if(metric)for(const [arrow,title,up] of [["↑","上移",true],["↓","下移",false]]){
      const b=el("button",arrow,"plain");b.type="button";b.setAttribute("aria-label",title+name);
      b.onclick=()=>{const sibling=up?line.previousElementSibling:line.nextElementSibling;
        if(sibling){if(up)sibling.before(line);else sibling.after(line);b.focus()}};
      line.append(b);
    }
    (metric?metrics:sections).append(line);
  }
}
$("editHome").onclick=()=>{homeChooser(lastHome);$("homeEditor").showModal()};
$("homeCancel").onclick=()=>$("homeEditor").close();
$("homeReset").onclick=()=>homeChooser(defaultHome);
$("homeForm").onsubmit=async e=>{
  e.preventDefault();
  const layout=Array.from($("homeForm").querySelectorAll("input:checked"),x=>x.value);
  if(!layout.length)return notify("请至少选择一项");
  try{await api("dashboard/layout",{layout});$("homeEditor").close();await refresh()}
  catch(err){notify(err.message)}
};
$("homeNotices").onclick=()=>navigate("/notifications");
$("homeAudit").onclick=()=>navigate("/audit");
function drawHome(v,h){
  const dash=v.dashboard||{},points=dash.trend||[],links=v.links?.interfaces||[];
  const selected=lastHome=dash.layout||defaultHome;
  const latest=points.at(-1)||{};
  const now={...(Date.now()-latest.at<160000?latest:{}),cpu:h?.cpu*100,gpu:h?.gpu*100,temp:h?.cpuTemp,
    gpuTemp:h?.gpuTemp,watts:h?.watts,ram:h?.ram?h.used/h.ram*100:null,swap:h?.swap/1073741824,
    fan:h?.fan,running:v.containers?.filter(x=>x.state==="running").length};
  const sys=v.disks.find(x=>x.kind==="system")||v.disks[0];
  now.disk=sys?.total?(1-sys.free/sys.total)*100:null;
  if(links.length)for(const key of ["rx","tx"])now[key]=links.reduce((a,b)=>a+b[key],0)/1048576;
  const metrics=$("sensors");metrics.replaceChildren();
  for(const key of selected){
    const field=ops.fields.find(f=>f[0]===key);if(!field)continue;
    const [,title,suffix]=field,n=now[key], cell=el("button","","homeMetric");
    const value=!Number.isFinite(n)?"—":suffix==="bitrate"?networkRate(n*1048576):suffix==="MiB/s"?unit(n*1048576,true):n.toLocaleString("zh-CN",{maximumFractionDigits:1})+(suffix==="%"?"":" ")+suffix;
    cell.append(el("small",title),el("strong",value));
    cell.title=title+" · 最近一小时，点击查看资源历史";
    cell.onclick=()=>navigate("/operations");
    const spark=el("canvas");spark.width=300;spark.height=48;spark.setAttribute("aria-hidden","true");
    const ctx=spark.getContext("2d");
    const high=Math.max(1,...points.map(p=>p[key]||0));
    ctx.strokeStyle=getComputedStyle(document.documentElement).getPropertyValue("--muted");ctx.lineWidth=3;ctx.lineJoin="round";
    let t=null;ctx.beginPath();
    for(const point of points){
      if(!Number.isFinite(point[key])){t=null;continue}
      const x=298-(Date.now()-point.at)/12000,y=44-39*point[key]/high;
      if(!t||point.at-t>90000)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      t=point.at;
    }
    ctx.stroke();
    if((suffix==="%"&&n>90)||(suffix==="°C"&&n>=80))cell.dataset.hot="yes";
    cell.append(spark);metrics.append(cell);
  }
  metrics.hidden=!metrics.childElementCount;
  for(const [key,[,id]] of Object.entries(homeSections)){
    const box=$(id).closest("article");
    box.hidden=!selected.includes(key)||(key==="checks"&&!$("checkRows").childElementCount);
  }
  for(const [key,id] of [["recent","auditHome"],["alerts","alertHome"]]){
    const box=$(id).lastElementChild;box.replaceChildren();
    for(const r of dash[key]||[]){
      const item=el("div","","homeEvent");
      item.append(el("span",key==="recent"?ops.titles[r.action]||r.action:r.title),
        el("small",new Date(r.at||r.since).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})));
      box.append(item);
    }
    if(!box.childElementCount)box.append(el("p",key==="recent"?"暂无操作":"没有未解决的告警"));
  }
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
$("opsTab").onclick = () => navigate($("noticesCount").hidden?"/operations":"/notifications");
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
              ? "等待数据"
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
let latestStorage=null;
const dataDiskName = key => /^disk[1-9]\d*$/.test(key) ? "数据盘 "+key.slice(4) : "未分配硬盘";
const diskEntries = info => Object.entries(info?.slots||{}).filter(([k])=>/^disk[1-9]\d*$/.test(k))
  .sort(([a],[b])=>Number(a.slice(4))-Number(b.slice(4)));
function unit(bytes,rate=false) {
  if(!Number.isFinite(bytes))return "—";
  const levels=["B","KiB","MiB","GiB","TiB","PiB"];
  let n=0;
  while(bytes>=1024 && n<levels.length-1){bytes/=1024;n++}
  return bytes.toLocaleString("zh-CN",{maximumFractionDigits:n>=1?2:0})+" "+levels[n]+(rate?"/s":"");
}
function linkPanel(data) {
  const links=data?.interfaces||[];
  $("netCard").hidden=!lastHome.includes("net");
  $("netLinks").replaceChildren();
  if(!links.length) {
    $("netLinks").append(el("small","暂无活动网卡或采样已过期"));return;
  }
  for(const link of links){
    const box=el("div","","netLink"),head=el("div","","row"),rates=el("div","","row");
    const speed=link.mbps ? (link.mbps>=1000?link.mbps/1000+" Gbps":link.mbps+" Mbps") : "";
    head.append(el("b",link.name),el("small",speed?"协商速率 "+speed:"已连接"));
    for(const [k,t] of [["rx","↓ 接收"],["tx","↑ 发送"]]){
      const part=el("div");
      part.append(el("small",t),el("b",networkRate(link[k])));
      rates.append(part);
    }
    box.append(head,rates);$("netLinks").append(box);
  }
}
function storage(v) {
  linkPanel(v.links);
  const data=diskEntries(v.host?.storage).map(([key,d])=>({
    name:dataDiskName(key),kind:"data",total:d.online?d.size:null,free:d.online?d.free:null
  }));
  $("disks").replaceChildren(
    ...[...data,...v.disks].map((d) => {
      const card = el("div", "", "disk"),
        row = el("div", "", "row"),
        bar = el("progress", ""),
        meta = el("div", "", "row"),
        title = el("b", d.name);
      title.prepend(icon("hard-drive"));
      const known=d.total>0&&Number.isFinite(d.free);
      bar.max=known?d.total:1;
      bar.value=known?d.total-d.free:0;
      const used=bar.value/bar.max;
      bar.dataset.level=used>=.9?"hot":used>=.75?"warm":"normal";
      row.append(title,el("b",known?Math.round(used*100)+"%":"—"));
      meta.append(
        el(
          "small",
          d.kind==="data"?"NAS":"系统盘",
        ),
        el("small", known?"可用 "+unit(d.free)+" / "+unit(d.total):v.mount?.held?"已暂停":"离线"),
      );
      card.append(row, bar, meta);
      return card;
    }),
  );
}
function diskLabel(r) {
  if (r.target === "auto" && !latestStorage?.placement?.[r.name]) return "自动选盘";
  return dataDiskName(r.target==="auto"?latestStorage.placement[r.name]:r.target);
}
let memberRequest = 0;
function describeAccess(r) {
  return [
    r.exportSMB && r.rw ? "读写 " + r.rw : "",
    r.exportSMB && r.ro ? "只读 " + r.ro : "",
    r.dockerAccess==="apps" ? "应用专用" : "",
  ].filter(Boolean).join(" · ") || "未共享";
}
function toggleExport(row = {}) {
  $("exportSMB").disabled=plan.shares[index]?.dockerAccess==="apps";
  const active = $("exportSMB").checked,
    request = ++memberRequest;
  $("accessMembers").hidden = !active;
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
          diskLabel(r),
        ),
      );
      if (!compact)
        row.append(
          el(
            "small",
            describeAccess(r),
          ),
        );
      row.append(icon("chevron-right"));
      row.onclick = async () => {
        if (compact && !(await navigate("/storage", { snapshot: p }))) return;
        const j=compact?plan.shares.findIndex(x=>x.name===r.name):i;
        if(j<0)return notify("目录已变更，请刷新后重新选择");
        edit(j);
      };
      if(compact)return row;
      const wrap=el("div","","shareLine");
      const calc=el("button","计算大小","measureShare");
      calc.dataset.name=r.name;calc.title="按文件逻辑大小统计，不跟随符号链接";
      calc.setAttribute("aria-label","计算 "+r.name+" 使用空间");
      calc.onclick=()=>measureShare(r.name);
      wrap.append(row,calc);
      return wrap;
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
    latestStorage=v.host?.storage??null;
    customize(v);
    ops.badge(v.notifications);
    if (!$("opsPage").hidden)
      void ops.show(
        currentPath === "/operations" ? "monitor" : currentPath.slice(1),
      );
    current = v.containers || [];
    if (!$("portalPage").hidden) drawPortal();
    nativeRows = Array.isArray(v.host?.native)
      ? v.host.native.map((r) => ({ ...r, native: true, manage: false }))
      : null;
    if (!$("overview").hidden) machine(v);
    put(
      "uptime",
      [
        Math.floor(v.up / 86400) + " 天",
        (Math.floor(v.up / 3600) % 24) + " 小时",
        (Math.floor(v.up / 60) % 60) + " 分钟",
      ]
        .slice(...(v.up < 86400 ? [1] : [0, 2]))
        .join(" "),
    );
    put("stamp", "");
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

    put("smb", v.smb ? "SMB 已开启" : "SMB 未开启");
    put(
      "folderCount",
      v.plan.unavailable
        ? "无法读取目录策略"
        : v.plan.shares.length + " 个目录",
    );
    if (!$("overview").hidden) {
      const job=v.host?.storage?.check, summary=$("diskSummary");
      summary.hidden=job?.state!=="running" || !Number.isFinite(job?.percent);
      if(!summary.hidden){
        summary.querySelector("progress").value=job.percent;
        summary.querySelector(".percent").textContent=job.percent.toFixed(2)+"%";
        summary.querySelector("p").textContent=[
          job.phase==="WRITE"?"写入测试数据":job.phase==="READ_VERIFY"?"回读校验":"准备中",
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
const homeScreenApp=navigator.standalone===true||matchMedia("(display-mode: standalone)").matches;
const iPhoneClient=/iPhone|iPod/i.test(navigator.platform+" "+navigator.userAgent);
// Installed iOS viewers can extend down to the home indicator even when
// WebKit reports a zero bottom inset. Leave the other console pages alone.
const iosHome=navigator.standalone===true||(homeScreenApp&&
  (iPhoneClient||/iPad|^iOS/.test(navigator.userAgentData?.platform||navigator.platform)||
    (navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1)));
$("viewer").classList.toggle("iosHome",iosHome);
function desktopLink(link){
  if(!homeScreenApp)return;
  link.target="_self";
  link.onclick=e=>{e.preventDefault();navigate("/desktop")};
}
desktopLink($("desktop"));
let portalKey = "";
function drawPortal() {
  const links = [...(settings.portal || [])];
  if (settings.desktop)
    links.push({name:"远程桌面",url:"/desktop",note:"连接 Mac 桌面",icon:"monitor",scope:"local"});
  const entries = links.map(link => [link,current.find(c => c.name === link.container)]);
  const key = JSON.stringify(entries.map(([link,c]) => [link, c && label(c)]));
  if (key === portalKey) return;
  portalKey = key;
  const colors = {immich:"#e14b68",terminal:"#7956ce","download-tray":"#d44a30",monitor:"#227cc6",folder:"#be771b"};
  $("portalEmpty").hidden = !!entries.length;
  $("portalGrid").replaceChildren(...entries.map(([link,c]) => {
    const target = new URL(link.url,location.href);
    const card = el("a","","portalCard");
    card.href=target.href;
    card.target="_blank";
    if(link.url==="/desktop")desktopLink(card);
    card.rel="noopener noreferrer";
    const head=el("div","","portalHeading");
    const badge=el("span","","portalIcon");
    const glyph=$("i-"+link.icon) ? link.icon : "globe";
    badge.style.color=colors[glyph] || "#238c80";
    badge.append(icon(glyph));
    const text=el("div","","portalTitle");
    text.append(el("b",link.name),el("small",target.host));
    head.append(badge,text,icon("arrow-up-right"));
    card.append(head);
    if (link.note) card.append(el("p",link.note));
    const foot=el("div","","portalFoot");
    if(link.container) {
      const status=el("span",c?label(c):"状态未知","portalState");
      status.title="关联容器状态 · "+link.container;
      status.dataset.state=c ? (okay(c)?"up":"down"):"unknown";
      foot.append(status);
    }
    const scope={tailnet:"仅 Tailnet",lan:"仅局域网",local:"管理中心"}[link.scope];
    if (scope) foot.append(el("span",scope,"portalScope"));
    if(foot.childElementCount)card.append(foot);
    return card;
  }));
}
function tab(id) {
  for (const [area, btn] of [
    ["opsPage", "opsTab"],
    ["shares", "shareTab"],
    ["preferences", "settingsTab"],
    ["usersPage", "userTab"],
    ["portalPage", "portalTab"],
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
  "/portal": "portalPage",
  "/storage": "shares",
  "/users": "usersPage",
  "/desktop": "viewer",
};
const sections = {
  "/settings/general": "general",
  "/settings/services": "links",
  "/settings/portal": "portalSettings",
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
  for(const id of ["detail","editor","identity","appSheet","stepUp","homeEditor"]) $(id)?.close("cancel");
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
  if (area === "portalPage") drawPortal();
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
$("portalTab").onclick = () => navigate("/portal");
$("managePortal").onclick = () => navigate("/settings/portal");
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
    desktopModule = import("/desktop.mjs?touch=6");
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
  put("driveStamp", "");
  list.replaceChildren();
  if (!info?.disks?.length)
    list.append(
      el(
        "small",
        info?.disks ? "未检测到外置硬盘" : "暂时无法读取硬盘状态",
      ),
    );
  for (const disk of info?.disks || []) {
    const line = el("div", "", "row driveLine");
    const name = el(
      "b",
      dataDiskName(diskEntries(info).find(([,v])=>v.physical===disk.id)?.[0])+"　"+(disk.size / 1e12).toFixed(2)+" TB",
    );
    name.prepend(icon("hard-drive"));
    line.append(name);
    if (!disk.layout) line.append(el("small", "未识别到分区"));
    list.append(line);
    const s = disk.smart;
    if (!s) {
      list.append(el("small",disk.smartDeferred?"硬盘空闲，等待有读写时采集 SMART":"暂时无法读取健康状态"));
      continue;
    }
    const card = el("div", "", "driveHealth");
    card.dataset.level = s.level;
    const metrics = el("div", "", "smartMetrics");
    for (const [id, label, unit] of [
      ["194", "温度", " °C"],
      ["9", "通电时间", " 小时"],
      ["5", "重映射扇区", ""],
      ["197", "待处理扇区", ""],
      ["198", "不可修复扇区", ""],
      ["199", "传输错误", ""],
    ]) {
      // Error counters matter only once they are above zero.
      if (!["194", "9"].includes(id) && !s[id]) continue;
      const cell = el("div", "");
      cell.append(
        el("small", label),
        el(
          "b",
          s[id] == null ? "—" : s[id] + unit,
        ),
      );
      metrics.append(cell);
    }
    const head = el("div", "", "row");
    head.append(
      el("b", s.model.trim()),
      el("span", s.level === "ok" ? "健康" : s.issues.join("、")),
    );
    card.append(head, metrics);
    if(s.at)card.append(el("small",(disk.smartDeferred?"空闲时沿用上次采样 · ":"采样时间 · ")+new Date(s.at*1000).toLocaleString("zh-CN")));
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
      card.append(
        graph,
        el(
          "small",
          "近 24 小时温度 " +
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
  for (const [key, slot] of diskEntries(info)) {
    const name = dataDiskName(key);
    const row = el("div", "", "row driveLine");
    row.append(
      el("b", name),
      el(
        "small",
        slot.online
          ? (mountState?.held?"已挂载 · 服务维护中 · ":"")+"可用 " +
              gi(slot.free) +
              " / " +
              gi(slot.size) +
              " GiB"
          : mountState?.held?"维护中 · 已卸载":"未挂载，或不是原来的硬盘",
      ),
    );
    volumes?.append(row);
  }
  const job = info?.check?.reviewed || info?.check?.state==="passed" ? null : info?.check;
  $("verifyPanel").hidden = !job;
  if (!job) return;
  const active = job.state === "running";
  const phase = {
    WRITE: "写入测试数据",
    READ_VERIFY: "回读校验",
    PRECHECK: "准备中",
  }[job.phase];
  const state = {
    stopped: "已停止",
    passed: "全盘校验通过",
    stale: "进度中断，待确认",
    review: job.reviewed ? "全盘校验已复核" : "全盘校验待复核",
  }[job.state];
  put(
    "verifyTitle",
    active ? (job.phase === "WRITE" ? "1 / 2　" : "2 / 2　") + phase : state,
  );
  if(![job.percent,job.speed,job.seconds,job.done,job.total].every(Number.isFinite)){
    put("verifyPercent","准备中"); $("verifyBar").removeAttribute("value");
    $("verifyStats").replaceChildren();put("verifyTip","等待校验进度更新");return;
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
        ? ""
        : "校验已结束。请在 Mac 上核对校验记录和硬盘健康状态后再使用。"
      : active
        ? "校验期间请保持通电，不要拔出或初始化硬盘。"
        : job.state === "passed"
          ? ""
          : "尚未确认校验通过，请先在 Mac 上检查校验日志。",
  );
}
// All volume operations are one-shot requests to the local storage agent.
let mountState=null,mountPosting=false,mountTimer,mountPreview=null;
const mountLocked=()=>!!(mountState?.held||mountState?.pending&&mountState.action!=="preview");
function drawMount(m) {
  clearTimeout(mountTimer);
  const box=$("mountControl");
  if(!box)return;
  mountState=m;
  box.hidden=!m;
  if(!m)return;
  const preview=m.state==="preview"&&m.id===mountPreview&&Date.now()/1000-m.at<120;
  const action=m.held?"resume":preview?"pause":"preview";
  const waiting=m.pending||mountPosting;
  const rows=(m.containers||[]).map(name=>settings.icons?.[name]?.[0]||name);
  const agents=m.agents||[];
  const labels={pause:"暂停挂载",resume:"恢复挂载",preview:"查看暂停范围"};
  const button=$("mountAction");
  button.textContent=waiting?"处理中…":labels[action];
  button.disabled=!!(waiting||plan?.apply?.pending||sharePosting||savingShare);
  button.dataset.action=action;
  button.classList.toggle("primary",action==="resume");
  $("mountCancel").hidden=!preview||waiting;
  const titles={online:"数据盘挂载管理",preview:"确认暂停范围",paused:"挂载已暂停",
    failed:m.held?"需要恢复挂载":"操作未完成",busy:"正在处理",queued:"已提交"};
  put("mountTitle",m.state==="preview"&&!preview?titles.online:titles[m.state]||titles.online);
  box.dataset.state=m.state;
  const help="暂停前自动识别直接挂载和同组容器。管理中心和远程桌面保持运行。";
  put("mountNote",preview?"将按依赖顺序停止服务，随后卸载全部已绑定的数据卷。恢复时只启动暂停前运行的服务。":
    m.state==="preview"?help:m.message||help);
  const list=$("mountScope");
  list.hidden=!(preview||m.held||m.state==="busy");
  list.replaceChildren();
  if(!list.hidden){
    list.append(el("small",rows.length+" 个容器 · "+agents.length+" 个主机服务"));
    for(const name of [...rows,...agents])list.append(el("span",name));
  }
  const locked=mountLocked();
  if(locked)put("smbActual",m.state==="paused"?"数据盘维护中 · SMB 已暂停":"数据盘维护中");
  $("mountGuard").inert=locked;
  $("new").disabled=locked||!!plan?.apply?.pending;
  if(locked)$("fileBackup").disabled=true;
  if(m.pending||preview){
    const gen=routing;
    mountTimer=setTimeout(async()=>{
      if(gen!==routing||$("shares").hidden||!session)return;
      try{
        const next=(await api("files/mount/status")).mount;
        if(gen!==routing)return;
        drawMount(next);
        if(m.pending&&!next?.pending)void updateDrives();
      }catch{if(gen===routing)void updateDrives()}
    },preview?Math.max(250,120100+m.at*1000-Date.now()):1200);
  }
}
$("mountCancel").onclick=()=>{mountPreview=null;drawMount(mountState)};
$("mountAction").onclick=async()=>{
  if(mountPosting||mountState?.pending||!plan)return;
  const action=$("mountAction").dataset.action,gen=routing;
  const body={action,revision:plan.revision};
  if(action==="pause")body.token=mountState.token;
  if(action!=="preview"){
    const details=action==="pause"?"将断开 SMB，停止已列出的服务并卸载全部数据卷。请先保存工作。若有文件占用，系统不会强制卸载。":
      "将核对原卷身份和目录，再恢复暂停前运行的服务。";
    const confirmation=await routinePrompt(action==="pause"?"暂停数据盘挂载":"恢复数据盘挂载",details,true);
    if(confirmation===null||confirmation===""||gen!==routing)return;
    if(confirmation)body.confirmation=confirmation;
  }
  mountPosting=true;
  $("mountAction").disabled=true;
  try{
    const {mount}=await api("files/mount",body);
    if(gen!==routing)return;
    mountPreview=action==="preview"?mount.id:null;
    driveGeneration++;mountPosting=false;drawMount(mount);
  }catch(e){
    notify(e.message);mountPreview=null;void updateDrives();
  }finally{mountPosting=false}
};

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
    if(generation!==driveGeneration||mountPosting)return;
    if ($("smbActual"))
      put("smbActual", v.smb ? "SMB 可用" : "SMB 未就绪");
    latestStorage=v.host?.storage??null;
    drawMount(v.mount);
    drawDrives(v.host);
    drawFileTasks(v.host?.storage?.tasks);
  } catch {
    if(generation===driveGeneration)put("driveStamp","刷新失败，显示的是上次数据");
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
  $("fileTasks").hidden = !selected.length;
  const approved = status?.revision === plan.revision && status?.ready;
  const label = Date.now() < backupQueuedUntil ? "pending" : status?.backup;
  $("fileBackup").disabled =
    mountLocked() || !approved || !selected.length || plan.apply?.pending || ["pending", "running"].includes(label);
  const note = {
    pending: "已提交，等待执行",
    running: "备份中",
    done: "上次备份已完成",
    failed: "上次备份未完成，请检查硬盘和 SMB 连接",
    expired: "上次请求已过期，未执行备份，请重试",
    unknown: "上次操作状态未知",
  };
  put(
    "fileTaskStatus",
    !selected.length
      ? "没有启用备份的目录"
      : !approved
        ? "暂时无法备份，请检查目录策略和硬盘"
        : selected.length +
          " 个目录可备份" +
          (note[label] ? " · " + note[label] : ""),
  );
}
if ($("fileBackup"))
  $("fileBackup").onclick = async () => {
    const current = await routinePrompt("备份所选目录","备份期间共享会暂停。请先停止写入并断开 SMB 连接。",true);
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
  $("new").disabled=mountLocked()||!!job?.pending;
  for(const b of $("policies").querySelectorAll(".shareRow"))b.disabled=!!job?.pending;
  $("shareHelp").hidden=!!job;
  if(!job){clearTimeout(shareTimer);return;}
  const phase=job.state;
  const messages={
    idle:"待应用",queued:"正在提交",checking:"正在检查",
    waiting:"等待空闲",switching:"正在应用",restoring:"正在恢复",
    interrupted:"等待恢复",cancelled:"已取消",failed:"未能应用",expired:"请求已过期",
    partial:"部分生效",done:"已应用"
  };
  panel.dataset.state=phase;
  put("sharePhase",messages[phase]||"状态未知");
  let note=job.message||"";
  if(phase==="queued")note="系统会自动更新进度，可以离开此页面。";
  if(job.cancelling)note="正在取消…";
  if(phase==="done")note=job.published?.length?job.published.length+" 个目录已共享":"没有共享的目录";
  if(phase==="partial")note+=" 已共享 "+job.published.join("、");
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
    if(!job.proposal.length)list.append(el("p","移除全部目录策略并停止共享，文件会保留。"));
    for(const r of job.proposal){
      list.append(el("p",r.name+" · "+diskLabel(r)+" · "+describeAccess(r)));
    }
    for(const r of plan.shares){
      if(!job.proposal.some(x=>x.name===r.name))list.append(el("p",r.name+" · 移除策略，文件保留"));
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
const sizeByName=new Map();
let sizeTimer,sizePending=false;
function renderSizes(report){
  clearTimeout(sizeTimer);
  const running=["queued","running"].includes(report?.status);
  if(report?.revision===plan.revision)sizeByName.set(report.name,report);
  for(const button of $("policies").querySelectorAll(".measureShare")){
    const r=sizeByName.get(button.dataset.name);
    button.disabled=!!plan.apply?.pending||running||sizePending;
    if(r?.revision!==plan.revision)continue;
    button.textContent=r.status==="done"?unit(r.bytes)+(r.skipped?" *":""):
      r.status==="failed"?"重新统计":r.status==="queued"?"等待统计":"统计中…";
    if(r.status==="done"){
      button.append(el("small",new Date(r.at*1000).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})));
      button.title=r.files+" 个文件 · "+r.dirs+" 个目录 · "+new Date(r.at*1000).toLocaleString()+
        (r.skipped?" · 跳过 "+r.skipped+" 项":"")+" · 点击重新计算";
      button.setAttribute("aria-label",r.name+" "+unit(r.bytes)+" "+button.title);
    }
  }
  if(running&&!$("shares").hidden)sizeTimer=setTimeout(pollSize,2000);
}
async function pollSize(){
  if(!session||$("shares").hidden)return;
  try{
    const result=await api("files/usage");
    for(const row of result.rows||[])if(row.revision===plan.revision)sizeByName.set(row.name,row);
    renderSizes(result.report);
  }
  catch{if(session&&!$("shares").hidden)sizeTimer=setTimeout(pollSize,4000)}
}
async function measureShare(name){
  if(sizePending)return;
  sizePending=true;
  try{
    const result=await api("files/measure",{name,revision:plan.revision});
    sizePending=false;renderSizes(result.report);
  }catch(e){notify(e.message);void pollSize()}
  finally{sizePending=false}
}
function draw() {
  drawFileTasks(null);
  $("config").hidden = true;
  shareRows(plan, false);
  drawApplication();
  void pollSize();
}
$("new").onclick = () => edit(-1);
function edit(i) {
  if(plan?.apply?.pending)return notify("正在等待应用。可以先取消等待再修改。");
  index = i;
  const r = plan.shares[i] || {};
  for (let id of ["name", "rw", "ro"])
    $(id).value = r[id] ?? "";
  $("targetField").hidden = !plan.diskTargets;
  const online=diskEntries(latestStorage).filter(([,v])=>v.online);
  const target=$("diskTarget");
  target.replaceChildren();
  if(i<0&&!online.length)return notify("暂无已绑定的在线数据盘，请检查硬盘连接。");
  if(online.length>1||r.target==="auto")target.add(new Option("首次分配到剩余空间较大的盘","auto"));
  for(const [key,v] of online)target.add(new Option(dataDiskName(key)+" · 可用 "+unit(v.free),key));
  if(i>=0 && r.target!=="auto" && !online.some(([k])=>k===r.target))
    target.add(new Option(dataDiskName(r.target)+" · 离线",r.target));
  target.value=r.target||online[0]?.[0]||"";
  $("replicaField").hidden=online.length<2&&!r.replica;
  $("replica").checked=r.replica===true;
  $("del").hidden = i < 0;
  put("heading", i < 0 ? "新建存储目录" : "编辑存储目录");
  put("alert", "");
  const integrated=!!plan.apply;
  $("shareEditHelp").hidden=!integrated||i<0;
  $("edit").querySelector(".primary").textContent=integrated?"保存并应用":"保存草稿";
  $("del").textContent="移除策略";
  for(const key of ["name","diskTarget"]){
    if($(key))$(key).disabled=integrated&&i>=0;
  }
  guardForm($("edit"));
  $("editor").showModal();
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
    mode: "direct",
  };
  for (let id of ["name", "rw", "ro"])
    data[id] = $(id).value;
  try {
    if ($("diskTarget") && plan.diskTargets)
      data.target = $("diskTarget").value;
    if ($("replica")) data.replica = $("replica").checked;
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
      (result.omitted.length
        ? "# 没有可用账号，未包含：" + result.omitted.join("、") + "\n"
        : "") + result.text,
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
  wasConnected = false,
  appleInitFailures = 0;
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
// A suspended tab can lose a previously healthy socket. This says nothing
// about Apple protocol support. Only repeated foreground negotiation failures
// may temporarily select standard VNC. Never change the user's preference.
function failedDesktopAttempt(client,reason) {
  if(client!==rfb)return;
  if(!client.wasLive && client.appleVersion && !client.suspended &&
      !document.hidden && navigator.onLine)appleInitFailures++;
  retryDesktop(reason);
}
function retryNow() {
  if (!waiting || !session || currentPath !== "/desktop" || document.hidden || !navigator.onLine) return;
  waiting = false;
  clearTimeout(retryTimer);
  openViewer(routing, true);
}
function retryDesktop(reason) {
  if (!session || currentPath !== "/desktop" || $("viewer").hidden) return;
  releaseDesktop();
  waiting = true;
  const wait = retrySteps[attempts];
  if(!document.hidden&&navigator.onLine)attempts++;
  if (!wait) volatileMac = null;
  const note = !navigator.onLine
    ? "网络已断开，恢复后自动重连"
    : wait
      ? reason + "，" + wait + " 秒后重连"
      : "暂时无法连接，请稍后重试";
  put("retryNote", note);
  put("state", "等待重连");
  $("retryDesk").hidden = false;
  if (wait && navigator.onLine && !document.hidden) retryTimer = setTimeout(retryNow, wait * 1000);
}
function resumeDesktop(){
  if(!waiting||document.hidden||!navigator.onLine)return;
  appleInitFailures=attempts=0;
  retryNow();
}
$("retryNow").onclick = resumeDesktop;
$("retryLeave").onclick = closeViewer;
window.addEventListener("online",resumeDesktop);
document.addEventListener("visibilitychange",()=>{
  if(currentPath!=="/desktop")return;
  if(document.hidden){
    clearTimeout(retryTimer);
    if(rfb&&!rfb.wasLive)rfb.suspended=true;
    return;
  }
  if(attempts<=retrySteps.length)resumeDesktop();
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

  if (viewerFullscreen()) void exitViewerFullscreen().catch(()=>{});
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
    appleInitFailures=0;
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
      if (event.data === "scroll-unavailable") r.pixelScroll=false;
      if (event.data === "input-failed")
        r.inputWarning?.("Mac 输入失败，请确认输入助手授权");
    });
    const r = (rfb = new Desktop($("screen"), socket));
    r.skipTouchInit=appleInitFailures>=2;
    r.suspended=document.hidden;
    r.retryNative=()=>{
      if(!current()||rfb!==r||!r.wasLive||document.hidden||!navigator.onLine)return;
      appleInitFailures=attempts=0;
      releaseDesktop();
      void openViewer(routing,true);
    };
    const deadline = () => {
      clearTimeout(handshakeTimer);
      handshakeTimer = setTimeout(() => {
        if (current() && rfb === r) {
          failedDesktopAttempt(r,"连接超时");
        }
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
      attempts = appleInitFailures = 0;
      r.wasLive = true;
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
      failedDesktopAttempt(r,"连接中断");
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
    if (rfb === currentClient) {
      failedDesktopAttempt(currentClient,"登录超时");
    }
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
// Request native element fullscreen synchronously from the user's tap.
// Rotation alone provides no transient activation. Keep the controls and
// the interactive canvas together, including when video replaces the pixels.
const viewerFullscreen=()=> (document.fullscreenElement||document.webkitFullscreenElement)===$("viewer");
async function exitViewerFullscreen(){
  const exit=document.fullscreenElement ? document.exitFullscreen : document.webkitExitFullscreen;
  if(exit&&viewerFullscreen())await exit.call(document);
}
function syncViewerFullscreen(){
  const active=viewerFullscreen(),button=$("full");
  button.setAttribute("aria-pressed",String(active));
  const canEnter=!!((document.fullscreenEnabled!==false&&$("viewer").requestFullscreen)||
    (document.webkitFullscreenEnabled!==false&&$("viewer").webkitRequestFullscreen));
  $("viewer").classList.toggle("browserFull",active);
  button.hidden=homeScreenApp&&!canEnter&&!active;
  button.title=active?"退出浏览器全屏":!canEnter&&iPhoneClient?"如何隐藏 Safari 工具栏":"进入浏览器全屏";
  button.setAttribute("aria-label",button.title);
  requestAnimationFrame(()=>rfb?.positionVideo?.());
}
function fullNotice(text,duration){
  if(rfb?.touchNotice)rfb.touchNotice(text,duration);
  else notify(text);
}
const fullFailed=()=>fullNotice("浏览器未允许全屏，请检查网站权限");
for(const event of ["fullscreenchange","webkitfullscreenchange"])
  document.addEventListener(event,syncViewerFullscreen);
for(const event of ["fullscreenerror","webkitfullscreenerror"])
  $("viewer").addEventListener(event,fullFailed);
syncViewerFullscreen();
$("full").onclick = async () => {
  const viewer=$("viewer");
  try {
    if(viewerFullscreen())await exitViewerFullscreen();
    else if(viewer.requestFullscreen && document.fullscreenEnabled!==false)
      await viewer.requestFullscreen({navigationUI:"hide"});
    else if(viewer.webkitRequestFullscreen && document.webkitFullscreenEnabled!==false)
      await viewer.webkitRequestFullscreen();
    else {
      if(iPhoneClient)
        fullNotice("iPhone Safari 不支持网页全屏。点「分享」→「添加到主屏幕」，开启「作为网页 App 打开」，再从主屏幕启动。",7500);
      else fullNotice("当前浏览器不支持网页全屏或已禁用此权限");
      return;
    }
    syncViewerFullscreen();
  }catch{fullFailed()}
};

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
