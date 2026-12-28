import {attach,choices} from "./mounts.mjs";
// Deployment policy is trusted local configuration. The browser supplies
// scalar choices only. Never merge user objects or parse user YAML as Compose.
import net from "node:net";
export function requireApp(value, message = "应用配置无效") {
  if (!value) throw Object.assign(Error(message), { safe: true });
}
const name = /^[a-z][a-z0-9-]{0,30}$/;
const digest = /^[a-z0-9][a-z0-9./_-]{0,180}@sha256:[a-f0-9]{64}$/;
export const builtins = [
  {
    id: "tools",
    title: "IT-Tools",
    description: "本地运行的开发与文本工具",
    image:
      "ghcr.io/corentinth/it-tools@sha256:8b8128748339583ca951af03dfe02a9a4d7363f61a216226fc28030731a5a61f",
    port: 80,
    user: "101:101",
    nginx: true,
    web: true,
  },
  {
    id: "static",
    title: "NGINX",
    description: "静态站点，网页文件保存在专用卷",
    image:
      "nginx@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8",
    port: 80,
    user: "101:101",
    nginx: true,
    web: true,
    volume: "/usr/share/nginx/html",
    allowShare: true,
    readonly: true,
  },
  {
    id: "valkey",
    title: "Valkey",
    description: "本机键值缓存，独立数据卷",
    image:
      "valkey/valkey@sha256:4f4df4329a2987d49cc51196136f523cbba2f8bd331cca23a7d85ca058e2d28d",
    port: 6379,
    user: "999:999",
    volume: "/data",
    command: [
      "valkey-server",
      "--appendonly",
      "yes",
      "--maxmemory-policy",
      "noeviction",
    ],
    localOnly: true,
  },
];
export function catalog(cfg, env) {
  const templates = cfg.templates ?? builtins;
  requireApp(Array.isArray(templates) && templates.length <= 40);
  const ids = new Set();
  for (const t of templates) {
    requireApp(
      t &&
        typeof t.id === "string" &&
        name.test(t.id) &&
        !ids.has(t.id) &&
        typeof t.title === "string" &&
        t.title.length <= 48 &&
        typeof t.image === "string" &&
        digest.test(t.image) &&
        Number.isInteger(t.port) &&
        t.port > 0 &&
        t.port <= 65535 &&
        /^[1-9]\d{0,5}:[1-9]\d{0,5}$/.test(t.user),
    );
    if (t.volume)
      requireApp(
        /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(t.volume) &&
          !/^\/(dev|run|proc|sys|etc|boot)(\/|$)/.test(t.volume),
      );
    if (t.command)
      requireApp(
        Array.isArray(t.command) &&
          t.command.every((s) => typeof s === "string" && !s.includes("$")),
      );
    choices(t);
    ids.add(t.id);
  }
  const prefix = cfg.prefix ?? "console-app",
    lo = cfg.portMin ?? 20000,
    hi = cfg.portMax ?? 29999;
  requireApp(
    typeof prefix === "string" &&
      name.test(prefix) &&
      [lo, hi].every(Number.isInteger) &&
      lo >= 1024 &&
      hi <= 65535 &&
      hi >= lo,
  );
  const addresses = { local: "127.0.0.1" };
  for (const [k, ip] of [
    ["lan", env.LAN_IP],
    ["tail", env.TAIL_IP],
  ]) {
    if (
      cfg.expose?.includes(k) &&
      net.isIPv4(ip) &&
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
        ip,
      )
    )
      addresses[k] = ip;
  }
  return {
    enabled: cfg.enabled === true,
    prefix,
    lo,
    hi,
    addresses,
    templates,
  };
}
export function exact(obj, keys) {
  requireApp(
    obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      Object.keys(obj).every((k) => keys.includes(k)),
    "包含未获准的配置项",
  );
}
export function compile(cat, s, uid, views=[]) {
  exact(s, [
    "name",
    "template",
    "port",
    "scope",
    "cpu",
    "memory",
    "restart",
    "timezone",
    "mounts",
  ]);
  requireApp(
    typeof s.name === "string" && name.test(s.name) && !s.name.endsWith("-"),
    "名称应以小写字母开头，只含小写字母、数字和短横线，最长 31 个字符",
  );
  const t = cat.templates.find((t) => t.id === s.template);
  requireApp(t && /^[a-f0-9]{24}$/.test(uid), "模板未获批准");
  requireApp(
    Number.isInteger(s.port) && s.port >= cat.lo && s.port <= cat.hi,
    "宿主机端口不在许可范围",
  );
  requireApp(
    typeof s.scope === "string" &&
      Object.hasOwn(cat.addresses, s.scope) &&
      (!t.localOnly || s.scope === "local"),
    "访问范围不可用",
  );
  requireApp(
    [0.25, 0.5, 1, 2].includes(s.cpu) &&
      [128, 256, 512, 1024, 2048].includes(s.memory),
    "CPU 或内存超过限制",
  );
  requireApp(
    ["no", "unless-stopped", "on-failure:3"].includes(s.restart),
    "无效的重启策略",
  );
  requireApp(
    typeof s.timezone === "string" &&
      /^[A-Za-z0-9+/_-]{1,64}$/.test(s.timezone),
    "时区无效",
  );
  try {
    new Intl.DateTimeFormat("en", { timeZone: s.timezone });
  } catch {
    requireApp(false, "时区无效");
  }
  const project = cat.prefix + "-" + s.name;
  const labels = { "mini-nas.instance": uid, "dev.orbstack.domains": "" };
  const service = {
    image: t.image,
    container_name: project,
    user: t.user,
    read_only: true,
    init: true,
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges:true"],
    pids_limit: 96,
    cpus: s.cpu,
    mem_limit: s.memory + "m",
    restart: s.restart,
    labels,
    environment: { TZ: s.timezone },
    ports: [
      {
        host_ip: cat.addresses[s.scope],
        target: t.port,
        published: String(s.port),
        protocol: "tcp",
      },
    ],
    logging: {
      driver: "json-file",
      options: { "max-size": "5m", "max-file": "3" },
    },
    tmpfs: ["/tmp:size=32m,mode=1777"],
  };
  if (t.nginx) {
    service.entrypoint = ["nginx", "-g", "daemon off;"];
    service.tmpfs.push(
      "/run:size=4m,mode=1777",
      "/var/cache/nginx:size=16m,mode=1777",
    );
    service.sysctls = { "net.ipv4.ip_unprivileged_port_start": "0" };
  }
  if (t.command) service.command = t.command;
  const doc = {
    name: project,
    services: { app: service },
    networks: { default: { name: project + "-net", driver: "bridge", labels } },
  };
  if (t.volume && !(Array.isArray(s.mounts)&&s.mounts.some(m=>m?.slot==="data"))) {
    doc.volumes = { data: { name: project + "-data", labels } };
    service.volumes = [
      {
        type: "volume",
        source: "data",
        target: t.volume,
        read_only: !!t.readonly,
      },
    ];
  }
  return attach(doc,t,s,views);
}
