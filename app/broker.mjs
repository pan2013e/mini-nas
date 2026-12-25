import { readConfig, canManage } from "./policy.mjs";
const policy = readConfig();
import fs from "node:fs";
import http from "node:http";
const path = "/ipc/broker.sock";
function api(method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: "/var/run/docker.sock",
        path: "/v1.47" + path,
        method,
        timeout: 32000,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          if (res.statusCode >= 300) return reject(Error("docker"));
          try {
            resolve(body ? JSON.parse(body) : null);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req
      .on("timeout", () => req.destroy())
      .on("error", reject)
      .end();
  });
}
fs.rmSync(path, { force: true });
http
  .createServer(async (req, res) => {
    try {
      const containers = (await api("GET", "/containers/json?all=true")).map(
        (c) => {
          const name = c.Names[0].slice(1);
          return {
            id: c.Id,
            name,
            service: c.Labels["com.docker.compose.service"] || name,
            image: c.Image.split("@")[0],
            project: c.Labels["com.docker.compose.project"] || "—",
            state: c.State,
            status: c.Status,
            volumes: (c.Mounts || [])
              .filter((m) => m.Type === "volume" && m.Name)
              .map((m) => ({
                name: m.Name,
                target: m.Destination,
                ipc: /^\/(ipc(-api)?|users)$/.test(m.Destination),
              })),
            manage: canManage(policy, c),
          };
        },
      );
      if (req.url === "/list")
        return res.end(
          JSON.stringify(containers.map(({ id, ...rest }) => rest)),
        );
      const target = containers.find(
        (c) =>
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
