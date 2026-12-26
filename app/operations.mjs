// A bounded local history. Only explicit event codes and non-secret metadata
// are retained. Never persist request bodies, raw logs or desktop activity.
import fs from "node:fs";
import { persist } from "./state.mjs";

export class Operations {
  constructor(dir = "/data") {
    this.dir = dir;
    const load = (file, fallback) => {
      try {
        return JSON.parse(fs.readFileSync(dir + "/" + file + ".json", "utf8"));
      } catch {
        return fallback;
      }
    };
    this.history = load("history", []);
    this.events = load("audit", []);
    this.notices = load("notifications", []);
    this.lastHost = null;
    this.active = new Map();
    for (const item of [...this.notices].reverse()) {
      if (item.state === "alert") this.active.set(item.key, item.title);
      else if (item.state === "resolved") this.active.delete(item.key);
    }
  }
  save(name, value) {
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
    if (!ok && prev?.action === action && !prev.ok && now - prev.at < 10000) {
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
      );
  }
  add(key, title, state) {
    this.notices.unshift({ at: Date.now(), key, title, state, read: false });
    this.notices.length = Math.min(200, this.notices.length);
    this.save("notifications", this.notices);
  }
  alert(key, title, on) {
    if (on === this.active.has(key)) return;
    if (on) {
      this.active.set(key, title);
      this.add(key, title, "alert");
    } else {
      const old = this.active.get(key);
      this.active.delete(key);
      this.add(key, old, "resolved");
    }
  }
  summary() {
    return {
      unread: this.notices.filter((n) => !n.read).length,
      active: this.active.size,
    };
  }
  read() {
    this.notices.forEach((n) => (n.read = true));
    this.save("notifications", this.notices);
  }
  collect(v) {
    const h = v.host;
    const at = Date.now();
    const m = { at };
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
      this.alert("temp", "Mac CPU 温度达到 90°C", m.temp >= 90);
      this.alert("ram", "Mac 内存使用率达到 95%", m.ram >= 95);
    }
    this.alert("host", "Mac 采样未更新", !h);
    this.alert("docker", "Docker 服务无响应", !v.containers);
    m.disk = v.disks[0] ? 100 * (1 - v.disks[0].free / v.disks[0].total) : null;
    if (m.disk != null)
      this.alert("disk", "内部 SSD 空间使用达到 90%", m.disk >= 90);
    if (v.health)
      this.alert("health", "主机健康检查异常或过期", v.health.status !== "ok");
    if (v.containers) {
      m.running = v.containers.filter((c) => c.state === "running").length;
      const keys = new Set();
      for (const c of v.containers) {
        const key = "container/" + c.name;
        keys.add(key);
        this.alert(
          key,
          c.name + " · 容器已停止或异常",
          !["running", "created"].includes(c.state) ||
            c.status.includes("unhealthy"),
        );
      }
      for (const key of this.active.keys())
        if (key.startsWith("container/") && !keys.has(key))
          this.alert(key, "", false);
    }
    for (const link of v.shortcuts)
      this.alert(
        "service/" + link.port,
        link.name + " · 服务检查失败",
        !link.up,
      );
    for (const k of Object.keys(m))
      if (k !== "at" && Number.isFinite(m[k]))
        m[k] = Math.round(m[k] * 100) / 100;
    this.history.push(m);
    this.history = this.history
      .filter((x) => at - x.at <= 86400000)
      .slice(-1440);
    this.save("history", this.history);
  }
}
