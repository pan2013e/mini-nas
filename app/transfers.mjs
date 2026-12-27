// Dedicated desktop inbox/outbox. Neither directory is a Samba share.
// Uploads become visible only on completion, and never replace existing files.
import { constants as C } from "node:fs";
import {
  lstat,
  open,
  link,
  unlink,
  opendir,
  statfs,
  realpath,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, extname } from "node:path";
import { once } from "node:events";

export const maxFile = 256 * 1024 * 1024;
const quota = 2 * 1024 ** 3;
function valid(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    !/^[.\s]|[.\s]$|[\\/:*?"<>|\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(
      name,
    ) &&
    Buffer.byteLength(name) <= 220
  );
}
async function folder(dir) {
  if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory())
    throw Error();
}
function fail(code, message) {
  throw Object.assign(new Error(message), { status: code });
}
export function exchangeFiles(root = "/clip-ipc/files") {
  let busy = false;
  const incoming = join(root, "received"),
    outgoing = join(root, "outgoing");
  async function list() {
    const files = [];
    await folder(outgoing);
    for await (const item of await opendir(outgoing)) {
      if (!valid(item.name) || !item.isFile()) continue;
      const st = await lstat(join(outgoing, item.name)).catch(() => null);
      if (st?.isFile() && st.nlink === 1)
        files.push({ name: item.name, size: st.size, modified: st.mtimeMs });
      if (files.length >= 200) break;
    }
    return files.sort((a, b) => b.modified - a.modified);
  }
  async function space(size) {
    await folder(incoming);
    const info = await statfs(incoming);
    let used = 0,
      count = 0;
    for await (const entry of await opendir(incoming)) {
      if (++count > 1024) fail(409, "收件夹文件过多，请在 Mac 上整理。");
      if (!entry.isFile())continue;
      const file=join(incoming,entry.name);
      try {
        const item=await lstat(file);
        if(/^\.mini-part-[0-9a-f-]{36}$/.test(entry.name)&&item.isFile()&&item.nlink===1&&Date.now()-item.mtimeMs>86400000) {
          await unlink(file);
          continue;
        }
        used+=item.size;
      }catch(e){if(e.code!=="ENOENT")throw e;}
    }
    if (used + size > quota || info.bavail * info.bsize < size + 1024 ** 3)
      fail(507, "收件夹限 2 GiB，请移走已接收的文件或释放空间。");
  }
  async function upload(req, name, check) {
    const size = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(size) || size < 0 || size > maxFile)
      fail(413, "单个文件不能超过 256 MiB。");
    await space(size);
    const path = join(incoming, ".mini-part-" + randomUUID());
    const file = await open(path, "wx", 0o600);
    try {
      let transferred = 0;
      for await (const chunk of req) {
        check();
        transferred += chunk.length;
        if (transferred > size) fail(400, "文件长度不符。");
        await file.writeFile(chunk);
      }
      if (transferred !== size || !req.complete) fail(400, "传输未完成。");
      await file.sync();
      const ext = extname(name),
        base = name.slice(0, name.length - ext.length);
      for (let i = 0; i < 1000; i++) {
        check();
        const saved = i ? base + " (" + i + ")" + ext : name;
        try {
          await link(path, join(incoming, saved));
          return { saved };
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
      }
      fail(409, "同名文件过多，请改名。");
    } finally {
      await file.close();
      await unlink(path).catch(() => {});
    }
  }
  async function download(res, name, check, signal) {
    await folder(outgoing);
    const path = join(outgoing, name);
    const st = await lstat(path).catch(() => null);
    if (!st?.isFile() || st.nlink !== 1) fail(404, "文件不可用，请刷新列表。");
    const f = await open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    try {
      const info = await f.stat();
      if (!info.isFile() || info.nlink !== 1 || info.dev !== st.dev || info.ino !== st.ino)
        fail(409, "文件已变化。");
      if (info.size > maxFile) fail(413, "单个文件不能超过 256 MiB。");
      check();
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": info.size,
        "Content-Disposition": "attachment",
        "Cache-Control": "no-store",
      });
      let offset = 0;
      while (offset < info.size) {
        const b = Buffer.allocUnsafe(Math.min(info.size - offset, 128 * 1024));
        const { bytesRead } = await f.read(b);
        if (!bytesRead) throw Error();
        offset += bytesRead;
        check();
        if (!res.write(b.subarray(0, bytesRead)))
          await once(res, "drain", { signal });
      }
      res.end();
    } finally {
      await f.close();
    }
  }
  return async (req, res, send, ws, allowed) => {
    if (!ws?.desktopLogin.authenticated || !allowed())
      return send(403, { error: "请先登录 Mac 远程桌面。" });
    const op = req.headers["x-transfer"];
    if (busy && op !== "list")
      return send(429, { error: "另一个文件正在传输。" });
    if (op !== "list") busy = true;
    const ctl = new AbortController();
    const abort = () => {
      ctl.abort();
      if (!res.writableEnded) res.destroy();
    };
    const check = () => {
      if (!allowed() || ctl.signal.aborted) throw Error();
    };
    const tick = setInterval(() => {
      if (!allowed()) abort();
    }, 1000);
    ws.once("close", abort);
    res.once("close", abort);
    try {
      if (op === "list") {
        const files = await list();
        check();
        return send(200, { files, maxFile });
      }
      const name = decodeURIComponent(req.headers["x-file-name"] || "");
      if (!valid(name))
        fail(400, "请使用普通文件名，勿包含隐藏前缀、路径或特殊字符。");
      if (op === "upload") return send(200, await upload(req, name, check));
      if (op === "download")
        return await download(res, name, check, ctl.signal);
      return send(400, {});
    } catch (e) {
      if (res.headersSent || res.destroyed) return res.destroy();
      return send(e.status || 400, {
        error: e.status ? e.message : "传输失败，请检查收发目录或重新连接。",
      });
    } finally {
      clearInterval(tick);
      ws.off("close", abort);
      res.off("close", abort);
      if (op !== "list") busy = false;
    }
  };
}
