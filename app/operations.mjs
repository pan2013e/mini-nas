// Explicit event codes only. Do not persist request bodies, credentials,
// clipboard data, raw logs or desktop content.
import fs from "node:fs";
import { persist } from "./state.mjs";
import { History } from "./history.mjs";

export const dashboardKeys = ["cpu","gpu","ram","watts","temp","gpuTemp","swap","fan",
  "rx","tx","disk","reads","writes","running","net","storage","projects","shares","checks","stats","alerts","recent"];
export const dashboardDefault = ["cpu","gpu","ram","watts","temp","gpuTemp","reads","writes",
  "net","storage","projects","shares","checks","stats"];
export function dashboardLayout(value) {
  if(!Array.isArray(value) || !value.length || new Set(value).size!==value.length ||
    !value.every(k=>dashboardKeys.includes(k)))throw Error("请至少选择一项有效的首页内容");
  return value;
}

export const severity = ["info", "warning", "critical"];
const rank = (level) => severity.indexOf(level);
export const severityLabel = {
  info: "提示",
  warning: "警告",
  critical: "严重",
};
const defaultRules = {
  temperature: [90, 95],
  memory: [90, 95],
  storage: [90, 95],
  docker: "critical",
  container: "warning",
  service: "warning",
  host: "warning",
  health: "warning",
  backup: "critical",
  badLogin: "warning",
  healthIssues: {},
  containers: {},
  expectedHost: false,
  expectedHealth: false,
};
export function rules(input = {}) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !Object.hasOwn(defaultRules, key))
  )
    throw Error("未知的监控设置。");
  const r = {};
  for (const [key, def] of Object.entries(defaultRules)) {
    const value = input[key] ?? def;
    if (Array.isArray(def)) {
      const max = key === "temperature" ? 125 : 100;
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        !value.every((n) => Number.isInteger(n) && n >= 1 && n <= max) ||
        value[0] >= value[1]
      )
        throw Error("告警阈值需为正整数，警告值应低于严重值。");
    } else if (typeof def === "object") {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).length > 128 ||
        Object.entries(value).some(
          ([name, level]) =>
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) ||
            !severity.includes(level),
        )
      )
        throw Error("检查项或容器的告警级别无效。");
    } else if (
      typeof def === "boolean"
        ? typeof value !== "boolean"
        : !severity.includes(value)
    )
      throw Error("无效的监控规则。");
    r[key] = value;
  }
  return r;
}
export function healthItems(h, config) {
  if (!h || h.status === "missing")
    return config.expectedHealth
      ? [{ key: "missing", level: config.health }]
      : [];
  if (h.status === "stale") return [{ key: "stale", level: config.health }];
  const list = [...new Set(h.issues ?? [])];
  if (!list.length && h.status !== "ok") list.push("unknown");
  return list
    .map((key) => ({
      key,
      level: Object.hasOwn(config.healthIssues, key)
        ? config.healthIssues[key]
        : config.health,
    }))
    .sort((a, b) => rank(b.level) - rank(a.level));
}
const friendly={
  internet_probes:"代理出口探测异常",native_immich_ml:"Immich 原生机器学习",immich_worker:"Immich 媒体处理",
  immich_server_http:"Immich 本机 API",immich_https:"Immich HTTPS",transmission_https:"Transmission HTTPS",
  caddy_meta_https:"Meta-Harness HTTPS",meta_harness:"Meta-Harness 服务",surge_gateway:"Surge 网关",
  surge_groups:"Surge 策略组",surge_traffic:"Surge 流量统计",coredns:"内网 DNS",mutagen:"工作区转发",
  tailscale:"Tailscale 在线状态",orbstack_docker:"OrbStack 引擎",surge:"Surge 控制器",
  surge_login:"Surge 登录启动",surge_updater:"Surge 订阅更新",mihomo_sync:"Mihomo 同步"
};
export const issueName=(key,icons={})=>icons[key]?.[0]||friendly[key]||key;
function retired(key){
  return /^(container|health)\/(immich_machine_learning|immich_ml|nas-storage-[a-f0-9]+-1|lab-.*|r[0-9]+lab.*)$/.test(key)
    ||key==="volume/cache";
}
export function displayNotice(entry,icons={},store={}){
  const [domain,id]=entry.key.split("/");
  let title=entry.title;
  if(domain==="container")title=issueName(id,icons)+" · 容器状态";
  if(domain==="health"&&id!=="stale"&&id!=="missing")title=issueName(id,icons);
  if(domain==="drive"||domain==="volume"){
    const slot=domain==="volume"?id:Object.keys(store?.slots||{}).find(k=>store.slots[k]?.physical===id);
    title=title.replace(/^disk[0-9]+/,slot?"数据盘 "+slot.slice(4):"外置硬盘");
  }
  return {...entry,title};
}
export class Operations {
  constructor(dir = "/data", config = {}) {
    this.dir = dir;
    this.config = rules(config);
    const load = (file, fallback) => {
      try {
        return JSON.parse(fs.readFileSync(dir + "/" + file + ".json", "utf8"));
      } catch {
        return fallback;
      }
    };
    try {
      this.series = new History(dir);
    } catch {
      console.error("Cannot open metrics history. Existing data retained.");
      this.series = null;
    }
    this.events = load("audit", []);
    this.notices = load("notifications", []).filter(n=>!retired(n.key)).map((v) => ({
      ...v,
      level: v.level || (v.state === "alert" ? "warning" : "info"),
    }));
    this.lastHost = null;
    const saved = load("incidents", null);
    this.active = new Map((saved || []).filter(([key])=>!retired(key)));
    if (!saved)
      for (const item of [...this.notices].reverse()) {
        if (item.state === "alert")
          this.active.set(item.key, {
            key: item.key,
            title: item.title,
            level: item.level,
            since: item.at,
          });
        if (item.state === "resolved") this.active.delete(item.key);
      }
    this.rev = 0;
  }
  get history() {
    return this.series?.query().points ?? [];
  }
  save(name, value) {
    this.rev++;
    try {
      persist(this.dir + "/" + name + ".json", value);
    } catch {
      console.error("Cannot persist " + name);
    }
  }
  record(action, ok = true, target = "") {
    const now = Date.now();
    const event = { at: now, action, ok, target };
    const prev = this.events[0];
    if (!ok && prev?.action === action && prev.target===target && !prev.ok && now - prev.at < 10000) {
      prev.at = now;
      prev.times = (prev.times || 1) + 1;
    } else this.events.unshift(event);
    this.events.length = Math.min(this.events.length, 500);
    this.save("audit", this.events);
    if (
      action === "login" &&
      !ok &&
      this.events
        .filter((e) => e.action === "login" && !e.ok && now - e.at <= 300000)
        .reduce((n, e) => n + (e.times || 1), 0) >= 5
    )
      this.alert("badLogin", "5 分钟内多次登录失败", true);
    if (action === "login" && ok) this.alert("badLogin", "登录已恢复", false);
    if (ok && ["key", "enroll", "password"].includes(action))
      this.add(
        action,
        {
          key: "已下载恢复密钥",
          enroll: "新增 Mac 自动登录授权",
          password: "管理密码已更改",
        }[action],
        "security",
        "info",
      );
  }
  add(key, title, state, level) {
    this.notices.unshift({
      at: Date.now(),
      key,
      title,
      state,
      level,
      read: false,
    });
    this.notices.length = Math.min(200, this.notices.length);
    if (!this.batch) this.flush();
  }
  flush() {
    this.save("notifications", this.notices);
    this.save("incidents", [...this.active]);
  }
  alert(key, title, on, level = this.config[key] || "warning") {
    const old = this.active.get(key);
    if (on) {
      if (old?.level === level && old.title === title) return;
      this.active.set(key, {
        key,
        title,
        level,
        since: old?.since ?? Date.now(),
      });
      this.add(
        key,
        title,
        !old
          ? "alert"
          : rank(level) > rank(old.level)
            ? "escalated"
            : rank(level) < rank(old.level)
              ? "reduced"
              : "updated",
        level,
      );
    } else if (old) {
      this.active.delete(key);
      this.add(key, old.title, "resolved", old.level);
    }
  }
  summary() {
    const counts = { info: 0, warning: 0, critical: 0 };
    for (const item of this.active.values()) counts[item.level]++;
    return {
      unread: this.notices.filter((n) => !n.read).length,
      active: this.active.size,
      counts,
    };
  }
  read() {
    this.notices.forEach((n) => (n.read = true));
    this.save("notifications", this.notices);
  }
  overview(view, hours) {
    const meta = { summary: this.summary(), revision: this.rev };
    if (view === "notifications")
      return {
        ...meta,
        notices: this.notices,
        active: [...this.active.values()].sort(
          (a, b) => rank(b.level) - rank(a.level) || b.since - a.since,
        ),
      };
    if (view === "audit") return { ...meta, events: this.events };
    if (!this.series) throw Error("历史数据库不可用");
    const { step, points } = this.series.query(hours);
    return { ...meta, history: points, step };
  }
  collect(v) {
    this.batch = true;
    const first = this.notices[0];
    try {
      this.collectSample(v);
    } finally {
      this.batch = false;
      if (first !== this.notices[0]) this.flush();
    }
  }
  collectSample(v) {
    const h = v.host,
      cfg = this.config;
    const at = Date.now(),
      m = { at };
    const limit = (id, title, value, [warn, critical], unit) => {
      if (!Number.isFinite(value)) return;
      const high = value >= critical;
      this.alert(
        id,
        title + "达到 " + (high ? critical : warn) + unit,
        value >= warn,
        high ? "critical" : "warning",
      );
    };
    if (h) {
      Object.assign(m, {
        cpu: h.cpu == null ? null : h.cpu * 100,
        gpu: h.gpu == null ? null : h.gpu * 100,
        temp: h.cpuTemp,
        gpuTemp: h.gpuTemp,
        watts: h.watts,
        ram: h.ram ? (100 * h.used) / h.ram : null,
        swap: h.swap / 1073741824,
        fan: h.fan,
      });
      const old = this.lastHost,
        dt = old && h.at - old.at;
      for (const k of ["rx", "tx", "reads", "writes"])
        if (dt > 0 && dt < 180 && h[k] >= old[k] && old[k] != null)
          m[k] = (h[k] - old[k]) / dt / 1048576;
      this.lastHost = h;
      limit("temp", "Mac CPU 温度", m.temp, cfg.temperature, "°C");
      limit("ram", "Mac 内存使用率", m.ram, cfg.memory, "%");
    }
    this.alert("host", "Mac 主机状态未更新", !h && cfg.expectedHost);
    this.alert("docker", "Docker 服务无响应", !v.containers);
    const disk =
      v.disks.find((d) => d.kind === "system") ?? v.disks.find((d) => !d.kind);
    m.disk = disk?.total ? 100 * (1 - disk.free / disk.total) : null;
    limit("disk", "内置 SSD 空间使用", m.disk, cfg.storage, "%");
    // Retire the former catch-all without inventing a recovery event.
    if (this.active.delete("health")) this.save("incidents", [...this.active]);
    const keep = new Set();
    function mark(name) {
      keep.add(name);
      return name;
    }
    const store = h?.storage;
    const planned=v.maintenance;
    this.alert("mount-control","数据盘维护未完成，请检查挂载与服务",v.mount?.state==="failed"&&!!v.mount.held,"critical");
    if (store) {
      for (const [slot, volume] of Object.entries(store.slots ?? {})) {
        if(planned){mark("volume/"+slot);continue}
        this.alert(
          mark("volume/" + slot),
          slot + " 未挂载，或不是原来的硬盘",
          !volume.online,
          "critical",
        );
      }
      for (const d of store.disks ?? []) {
        if(d.smartDeferred&&!d.smart){mark("drive/"+d.id);continue}
        const smart = d.smart;
        const level = smart?.level ?? "warning";
        this.alert(
          mark("drive/" + d.id),
          d.id + " · " + (smart?.issues?.join("、") || "无法读取健康状态"),
          level !== "ok",
          level,
        );
      }
      if (store.check) {
        this.alert(
          "burn-in",
          "验盘任务停止或进度中断",
          ["stale", "stopped"].includes(store.check.state),
          "critical",
        );
        if (
          store.check.state === "passed" &&
          !this.notices.some((n) => n.key === "burn-pass/" + store.check.at)
        ) {
          this.add(
            "burn-pass/" + store.check.at,
            "全盘写入及回读校验通过",
            "completed",
            "info",
          );
        }
      }
    }
    const present=new Set((v.containers||[]).map(c=>c.name));
    for (const { key, level } of healthItems(v.health, cfg)) {
      if(present.has(key)||retired("health/"+key))continue;
      const text =
        key === "stale"
          ? "主机健康检查已过期"
          : key === "missing"
            ? "主机健康检查未接入"
            : "健康检查 · " + key;
      this.alert(mark("health/" + key), text, true, level);
    }
    if (v.containers) {
      m.running = v.containers.filter((c) => c.state === "running").length;
      for (const c of v.containers) {
        if(planned?.checks.includes(c.name)){mark("container/"+c.name);continue}
        if(retired("container/"+c.name))continue;
        const key = mark("container/" + c.name);
        this.alert(
          key,
          c.name + " · 容器已停止或异常",
          !["running", "created"].includes(c.state) ||
            c.status.includes("unhealthy"),
          Object.hasOwn(cfg.containers, c.name)
            ? cfg.containers[c.name]
            : cfg.container,
        );
      }
    }
    for (const link of v.shortcuts){
      if(planned?.ports.includes(link.port)){mark("service/"+link.port);continue}
      this.alert(
        mark("service/" + link.port),
        link.name + " · 服务检查失败",
        !link.up,
        cfg.service,
      );
    }
    for (const key of this.active.keys()) {
      if (keep.has(key)) continue;
      if (
        (key.startsWith("drive/") && store?.disks) ||
        (key.startsWith("volume/") && store?.slots) ||
        (key.startsWith("container/") && v.containers) ||
        key.startsWith("service/") ||
        (key.startsWith("health/") &&
          ((!v.health && !cfg.expectedHealth) ||
            v.health?.status === "ok" ||
            v.health?.status === "degraded" ||
            (key === "health/missing" && v.health)))
      )
        this.alert(key, "", false);
    }
    if (
      this.active.has("badLogin") &&
      !this.events.some(
        (e) => e.action === "login" && !e.ok && at - e.at < 300000,
      )
    )
      this.alert("badLogin", "", false);
    for (const k of Object.keys(m))
      if (k !== "at" && Number.isFinite(m[k]))
        m[k] = Math.round(m[k] * 100) / 100;
    try {
      this.series.add(m);
      this.alert("metricsStore", "历史数据库不可用", false);
      this.rev++;
    } catch {
      this.alert(
        "metricsStore",
        "历史数据库不可用，采样未写入",
        true,
        "critical",
      );
    }
  }
}
