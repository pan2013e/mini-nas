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
    custom: cfg.custom === true,
    appData: cfg.appData,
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
export function customImage(ref, pinned=false) {
  requireApp(typeof ref==="string" && ref.length<=220 &&
    /^(?:(?:docker\.io|ghcr\.io|lscr\.io|quay\.io)\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,126}|@sha256:[a-f0-9]{64})$/.test(ref),
    "请指定镜像和版本标签或 SHA256 摘要");
  const first=ref.split("/")[0];
  requireApp(first!=="localhost","不允许本机仓库");
  if(ref.includes("/")&&first.includes("."))requireApp(["docker.io","ghcr.io","lscr.io","quay.io"].includes(first),"不支持该仓库");
  if(pinned)requireApp(digest.test(ref),"请先拉取镜像并选择固定摘要");
  return ref;
}

export function templateFor(cat,s) {
  if(s.template!=="custom")return cat.templates.find(t=>t.id===s.template);
  requireApp(cat.custom,"主机未开放自定义部署");
  const {image,target,user}=s;
  customImage(image,true);
  requireApp(Number.isInteger(target)&&target>=1&&target<=65535,"容器端口无效");
  requireApp(typeof user==="string"&&/^[1-9]\d{0,5}:[1-9]\d{0,5}$/.test(user),"请使用非 root 用户 UID:GID");
  return {id:"custom",port:target,image,user};
}

function customFields(cat,s,service,project) {
  requireApp(!s.mounts && ["tcp","udp"].includes(s.protocol),"端口协议无效");
  requireApp(Array.isArray(s.extraPorts)&&s.extraPorts.length<=7,"最多映射 8 个端口");
  service.ports[0].protocol=s.protocol;
  const used=new Set([s.port]);
  for(const p of s.extraPorts){
    exact(p,["port","target","protocol"]);
    requireApp(Number.isInteger(p.port)&&p.port>=cat.lo&&p.port<=cat.hi&&!used.has(p.port)&&
      Number.isInteger(p.target)&&p.target>=1&&p.target<=65535&&["tcp","udp"].includes(p.protocol),
      "附加端口无效、超出范围或重复");
    used.add(p.port);
    service.ports.push({host_ip:cat.addresses[s.scope],target:p.target,published:String(p.port),protocol:p.protocol});
  }
  requireApp(Array.isArray(s.variables)&&s.variables.length<=32,"环境变量上限为 32 项");
  for(const pair of s.variables){
    exact(pair,["key","value"]);
    const {key,value}=pair;
    requireApp(typeof key==="string"&&/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)&&
      !Object.hasOwn(service.environment,key)&&!/^(__|DOCKER_|COMPOSE_|LD_|DYLD_|MINI_NAS_)|^(PATH|NODE_OPTIONS|TZ|BASH_ENV|ENV|PYTHONPATH|HOSTNAME)$/i.test(key)&&
      !/(PASSWORD|PASSWD|TOKEN|SECRET|PRIVATE_KEY|API_KEY)/i.test(key)&&
      typeof value==="string"&&value.length<=512&&!/[\x00-\x1f]/.test(value),"环境变量无效、重复或属于保留项。请勿填写密钥。");
    service.environment[key]=value.replaceAll("$",()=> "$$");
  }
  requireApp(Array.isArray(s.dirs)&&s.dirs.length<=8,"目录最多 8 个");
  if(!s.dirs.length)return;
  const root=cat.appData?.path;
  requireApp(typeof root==="string"&&/^\/Volumes\/[a-zA-Z0-9_-]+\/MiniNAS\/AppData$/.test(root)&&
    /^disk[1-9]\d*$/.test(cat.appData.slot),"请在主机配置专用 AppData 根目录");
  const slots=new Set(),targets=[];
  service.volumes=s.dirs.map(m=>{
    exact(m,["slot","target","access"]);
    requireApp(typeof m.slot==="string"&&/^[a-z][a-z0-9-]{0,30}$/.test(m.slot)&&!slots.has(m.slot)&&
      ["ro","rw"].includes(m.access)&&typeof m.target==="string"&&m.target.length<=150&&
      /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(m.target)&&
      !/^\/(dev|proc|sys|etc|boot|bin|sbin|lib64?|run|root|tmp|usr|var\/run)(\/|$)/.test(m.target)&&
      !targets.some(t=>t===m.target||t.startsWith(m.target+"/")||m.target.startsWith(t+"/")),
      "目录名称、挂载位置或访问权限无效，不能使用系统路径或重叠路径");
    targets.push(m.target);slots.add(m.slot);
    return {type:"bind",source:root+"/"+project+"/"+m.slot,target:m.target,read_only:m.access==="ro",
      bind:{create_host_path:false,propagation:"rprivate"}};
  });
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
    ...(s?.template==="custom"?["image","target","protocol","variables","extraPorts","dirs","user"]:[]),
  ]);
  requireApp(
    typeof s.name === "string" && name.test(s.name) && !s.name.endsWith("-"),
    "名称应以小写字母开头，只含小写字母、数字和短横线，最长 31 个字符",
  );
  const t = templateFor(cat,s);
  requireApp(t && /^[a-f0-9]{24}$/.test(uid), "模板未获批准");
  requireApp(
    Number.isInteger(s.port) && s.port >= cat.lo && s.port <= cat.hi,
    "端口不在许可范围",
  );
  requireApp(
    typeof s.scope === "string" &&
      Object.hasOwn(cat.addresses, s.scope) &&
      (!t.localOnly || s.scope === "local"),
    "访问范围不可用",
  );
  requireApp(
    (s.template==="custom" ?
      Number.isFinite(s.cpu)&&s.cpu>=0.25&&s.cpu<=4&&Number.isInteger(s.cpu*4)&&
      Number.isInteger(s.memory)&&s.memory>=64&&s.memory<=4096 :
      [0.25, 0.5, 1, 2].includes(s.cpu) && [128, 256, 512, 1024, 2048].includes(s.memory)),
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
  if(s.template==="custom")customFields(cat,s,service,project);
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
