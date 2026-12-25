import fs from "node:fs";
import crypto from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
export function bridge({ dir = "/clip-ipc", secret = "/clip.key" } = {}) {
  if (!fs.existsSync(secret)) return null;
  const key = fs.readFileSync(secret);
  if (key.length !== 32) throw Error("Invalid clipboard key");
  let busy = false;
  return async ({ op, text, change }) => {
    if (
      ![
        "cursor",
        "stamp",
        "read",
        "write",
        "inputStatus",
        "type",
        "punctuation",
      ].includes(op)
    )
      throw Error("无效的剪贴板操作。");
    if (
      op === "write" &&
      (typeof text !== "string" || !text || Buffer.byteLength(text) > 65536)
    )
      throw Error("仅支持 64 KiB 以内的非空文本。");
    const typing = op === "type" || op === "punctuation";
    if (
      typing &&
      (typeof text !== "string" ||
        !text ||
        Buffer.byteLength(text) > 4096 ||
        /[\x00-\x1f\x7f-\x9f\u2028\u2029\uf700-\uf8ff]/u.test(text))
    )
      throw Error("直接输入仅支持 4 KiB 以内的单行文本。");
    const passive = op === "cursor" || op === "inputStatus";
    if (!passive && busy) throw Error("另一个输入操作尚未完成。");
    if (!passive) busy = true;
    const id = crypto.randomBytes(16).toString("hex");
    const temp = dir + "/." + id,
      request = dir + "/in/" + id,
      reply = dir + "/out/" + id;
    try {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from("in:" + id));
      const data = JSON.stringify({
        op,
        time: Date.now() / 1000,
        text: op === "write" || typing ? text : undefined,
        change: Number.isSafeInteger(change) ? change : undefined,
      });
      const packet = Buffer.concat([
        iv,
        cipher.update(data, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      fs.writeFileSync(temp, packet, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, request);
      const until = Date.now() + 4000;
      while (!fs.existsSync(reply) && Date.now() < until)
        await sleep(typing ? 3 : 12);
      if (!fs.existsSync(reply)) throw Error("timeout");
      const body = fs.readFileSync(reply);
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key,
        body.subarray(0, 12),
      );
      decipher.setAAD(Buffer.from("out:" + id));
      decipher.setAuthTag(body.subarray(-16));
      return JSON.parse(
        Buffer.concat([
          decipher.update(body.subarray(12, -16)),
          decipher.final(),
        ]),
      );
    } catch {
      throw Error("Mac 剪贴板助手未响应，请检查本机授权。");
    } finally {
      if (!passive) busy = false;
      for (const file of [temp, request, reply])
        try {
          fs.unlinkSync(file);
        } catch {}
    }
  };
}
