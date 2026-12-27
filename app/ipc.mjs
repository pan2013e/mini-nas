// Bounded component RPC. A stalled socket must not leave /status pending
// indefinitely. This is a total deadline, even on a trickling response.
import http from "node:http";
export function ipc(
  socketPath,
  path,
  payload,
  deadline,
  limit = 8 * 1024 * 1024,
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path, method: "POST", agent: false },
      (res) => {
        let size = 0;
        const parts = [];
        res.once("error", fail);
        res.once("aborted", () => fail(Error("Incomplete component response")));
        res.on("data", (part) => {
          size += part.length;
          if (size > limit) {
            fail(Error("Component response too large"));
            return;
          }
          parts.push(part);
        });
        res.on("end", () => {
          clearTimeout(timer);
          try {
            const body = JSON.parse(
              Buffer.concat(parts).toString("utf8") || "{}",
            );
            if (res.statusCode !== 200)
              throw Object.assign(Error(body.error || "服务请求失败"), {
                code: res.statusCode,
              });
            resolve(body);
          } catch (e) {
            fail(e);
          }
        });
      },
    );
    function fail(e) {
      clearTimeout(timer);
      req.destroy();
      reject(e);
    }
    const timer = setTimeout(
      () => fail(Error("Component deadline exceeded")),
      deadline,
    );
    req.once("error", fail);
    req.end(payload == null ? undefined : JSON.stringify(payload));
  });
}
