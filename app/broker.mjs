import { readConfig, canManage } from "./policy.mjs";
import { deployer } from "./deployer.mjs";
const policy = readConfig();
let apps;
try {
  apps = deployer(api, policy);
} catch {
  console.error("App catalog or state unreadable; disabling deployment only");
  apps = {
    owned: () => null,
    handle: async () => {
      throw Object.assign(Error("应用部署配置不可用，暂时只能查看"), {
        safe: true,
      });
    },
  };
}
// Storage controllers run independently. Broker downtime must never unmount a view.
if(apps.reconcile)setInterval(()=>apps.reconcile().catch(()=>console.error("App mount reconciliation deferred")),3000).unref();
import fs from "node:fs";
import http from "node:http";
const path = "/ipc/broker.sock";
function api(method, path, raw = false) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: "/var/run/docker.sock",
        path: "/v1.47" + path,
        method,
        timeout:
          method === "GET"
            ? path === "/containers/json?all=true"
              ? 1900
              : 5000
            : 32000,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > (raw ? 512 * 1024 : 8 * 1024 * 1024)) {
            res.destroy(Error("limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (res.statusCode >= 300) return reject(Error("docker"));
          try {
            const body = Buffer.concat(chunks);
            resolve(raw ? body : body.length ? JSON.parse(body) : null);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req
      .on("timeout", () => req.destroy(Error("Docker timeout")))
      .on("error", reject)
      .end();
  });
}
function textLogs(buf, tty) {
  const frames = [];
  if (tty) frames.push(buf);
  else
    for (let pos = 0; pos + 8 <= buf.length;) {
      const n = buf.readUInt32BE(pos + 4);
      pos += 8;
      if (pos + n > buf.length) throw Error();
      frames.push(buf.subarray(pos, pos + n));
      pos += n;
    }
  return Buffer.concat(frames)
    .toString("utf8")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .slice(-101)
    .map((line) =>
      /authorization|password|passwd|cookie|token|session|secret|api[_-]?key|private key|bearer|credential|[a-zA-Z0-9_+/-]{45,}/i.test(
        line,
      )
        ? "[已隐藏可能包含敏感信息的行]"
        : line.slice(0, 1200),
    )
    .join("\n");
}
async function inspect(c, logs) {
  const root = "/containers/" + c.id;
  const m = await api("GET", root + "/json");
  if (logs) {
    const current = mData(c, m);
    const app = apps.owned({ ...current, Id: m.Id });
    if (!canManage(policy, current) && !(app && !app.locked)) throw Error();
    return {
      text: textLogs(
        await api(
          "GET",
          root + "/logs?stdout=1&stderr=1&timestamps=1&tail=100",
          true,
        ),
        m.Config.Tty,
      ),
    };
  }
  const [st, images] = await Promise.all([
    c.state === "running"
      ? api("GET", root + "/stats?stream=false").catch(() => null)
      : null,
    api("GET", "/images/json").catch(() => []),
  ]);
  const cpu = st?.cpu_stats,
    prev = st?.precpu_stats;
  const delta = cpu?.system_cpu_usage - prev?.system_cpu_usage;
  const mem = st?.memory_stats;
  const nets = Object.values(st?.networks || {});
  const tag = images.find((i) => i.RepoTags?.includes(m.Config.Image));
  return {
    created: m.Created,
    started: m.State.StartedAt,
    restarts: m.RestartCount,
    restart: m.HostConfig.RestartPolicy.Name,
    stale: tag ? tag.Id !== m.Image : null,
    cpu:
      delta > 0
        ? (100 *
            (cpu.cpu_usage.total_usage - prev.cpu_usage.total_usage) *
            (cpu.online_cpus || 1)) /
          delta
        : null,
    memory:
      mem?.usage != null
        ? Math.max(0, mem.usage - (mem.stats?.inactive_file || 0))
        : null,
    limit: mem?.limit,
    rx: nets.reduce((n, x) => n + x.rx_bytes, 0),
    tx: nets.reduce((n, x) => n + x.tx_bytes, 0),
    mounts: m.Mounts.map((v) => [v.Type, v.Destination, v.RW]),
    ports: Object.entries(m.NetworkSettings.Ports || {}).flatMap(
      ([port, items]) =>
        (items || []).map((i) => i.HostIp + ":" + i.HostPort + " → " + port),
    ),
  };
}
function mData(c, m) {
  return { Names: [m.Name], Labels: m.Config.Labels, Image: m.Config.Image, ImageID:m.Image };
}
fs.rmSync(path, { force: true });
http
  .createServer(async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/apps") {
        try {
          let raw = "";
          req.setEncoding("utf8");
          for await (const chunk of req) {
            raw += chunk;
            if (raw.length > 16384) throw Error();
          }
          return res.end(JSON.stringify(await apps.handle(JSON.parse(raw))));
        } catch (e) {
          res.writeHead(e.safe ? 409 : 502);
          return res.end(
            JSON.stringify({
              error: e.safe ? e.message : "Docker 操作未完成，请检查部署状态",
            }),
          );
        }
      }
      const containers = (await api("GET", "/containers/json?all=true")).map(
        (c) => {
          const name = c.Names[0].slice(1),
            managed = apps.owned(c);
          return {
            id: c.Id,
            name,
            service: c.Labels["com.docker.compose.service"] || name,
            image: c.Image.split("@")[0],
            project: c.Labels["com.docker.compose.project"] || "—",
            state: c.State,
            status: c.Status,
            managed,
            depends: (c.Labels["com.docker.compose.depends_on"] || "")
              .split(",")
              .map((x) => x.split(":")[0])
              .filter(Boolean)
              .slice(0, 64),
            networks: Object.keys(c.NetworkSettings?.Networks || {}).slice(
              0,
              16,
            ),
            endpoints: c.Ports.filter((p) => p.PublicPort)
              .map((p) => [p.IP, p.PublicPort, p.PrivatePort, p.Type])
              .slice(0, 24),
            manage: managed ? !managed.locked : canManage(policy, c),
          };
        },
      );
      if (req.url === "/list")
        return res.end(
          JSON.stringify(containers.map(({ id, ...rest }) => rest)),
        );
      const details = containers.find(
        (c) =>
          req.url === "/inspect/" + c.name || req.url === "/logs/" + c.name,
      );
      if (details && req.method === "POST") {
        const logs = req.url.startsWith("/logs/");
        if (logs && !details.manage) {
          res.writeHead(403);
          return res.end();
        }
        return res.end(JSON.stringify(await inspect(details, logs)));
      }
      const target = containers.find(
        (c) =>
          !c.managed &&
          c.manage &&
          ["stop", "start", "restart"].some(
            (a) => req.url === "/" + c.name + "/" + a,
          ),
      );
      if (!target || req.method !== "POST") {
        res.writeHead(403);
        return res.end();
      }
      await api(
        "POST",
        "/containers/" + target.id + "/" + req.url.split("/")[2],
      );
      res.end("{}");
    } catch {
      res.writeHead(502);
      res.end();
    }
  })
  .listen(path, () => fs.chmodSync(path, 0o660));
