import fs from "node:fs";
import crypto from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
export function bridge({ dir = "/clip-ipc", secret = "/clip.key" } = {}) {
  if (!fs.existsSync(secret)) return null;
  const key = fs.readFileSync(secret);
  if (key.length !== 32) throw Error("Invalid clipboard key");
  let busy = false;
  return async ({ op, text, change, dx, dy }) => {
    if (
      ![
        "scroll",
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
    const scroll=op==="scroll";
    if(scroll && ![dx,dy].every(n=>Number.isInteger(n)&&Math.abs(n)<=512))
      throw Error("滚动量无效");
    const passive = scroll || op === "cursor" || op === "inputStatus";
    if (!passive && busy) throw Error("另一个输入操作尚未完成。");
    if (!passive) busy = true;
    try {
      return await exchange(
        dir,
        key,
        "",
        {
          op,
          ...(scroll?{dx,dy}:{}),
          text: op === "write" || typing ? text : undefined,
          change: Number.isSafeInteger(change) ? change : undefined,
        },
        scroll ? 250 : 4000,
        typing || scroll ? 3 : 12,
      );
    } finally {
      if (!passive) busy = false;
    }
  };
}
export const maxImage = 8 * 1024 * 1024;
export function mediaBridge({ dir = "/clip-ipc", secret = "/clip.key" } = {}) {
  if (!fs.existsSync(secret) || !fs.existsSync(dir + "/media-in")) return null;
  const key = fs.readFileSync(secret);
  if (key.length !== 32) throw Error("Invalid media key");
  return async ({
    op,
    session,
    sdp,
    image,
    height,
    fps,
    channel,
    text,
    change,
    viewWidth,
    viewHeight,
    prior = false,
  }) => {
    if (
      ![
        "image",
        "clipRead",
        "clipPoll",
        "clipPush",
        "clipStamp",
        "start",
        "alive",
        "stop",
        "status",
        "displayFit",
        "displayRestore",
        "speakerHold",
        "speakerRelease",
        "activity",
        "audioStart",
        "audioAlive",
        "audioStop",
        "folder",
      ].includes(op) ||
      !/^[a-f0-9]{64}$/.test(session)
    )
      throw Error("无效的媒体操作。");
    const payload = { op, session };
    if (fps !== undefined && (op === "start" || op === "alive")) {
      if (![15, 30, 60].includes(fps)) throw Error("不支持该帧率。");
      payload.fps = fps;
    }
    if (height !== undefined && (op === "start" || op === "alive")) {
      if (![720, 1080, 1440, 2160].includes(height)) throw Error("不支持该画质。");
      payload.height = height;
    }
    if (op === "displayFit") {
      if (
        ![viewWidth, viewHeight].every(
          (v) => Number.isInteger(v) && v >= 160 && v <= 16384,
        )
      )
        throw Error("窗口尺寸无效。");
      Object.assign(payload, { viewWidth, viewHeight });
    }
    if (op.startsWith("clip")) {
      if (change !== undefined || op === "clipPoll" || op === "clipPush") {
        if (!Number.isSafeInteger(change)) throw Error("剪贴板版本无效。");
        payload.change = change;
      }
      if (op === "clipPush") {
        if (
          typeof text !== "string" ||
          !text ||
          Buffer.byteLength(text) > 65536
        )
          throw Error("仅支持 64 KiB 以内的非空文本。");
        payload.text = text;
      }
    }
    if (op === "image") {
      if (
        !Buffer.isBuffer(image) ||
        image.length > maxImage ||
        image.length < 33 ||
        !image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
        image.toString("ascii", 12, 16) !== "IHDR"
      )
        throw Error("仅支持 8 MiB 以内的 PNG 图片。");
      const w = image.readUInt32BE(16),
        h = image.readUInt32BE(20);
      if (!w || !h || w > 8192 || h > 8192 || w * h > 16777216)
        throw Error("图片尺寸过大。");
      payload.image = image.toString("base64");
    }
    if (op.startsWith("audio")) {
      if (!["sound", "mic"].includes(channel)) throw Error("声音方向无效。");
      payload.channel = channel;
      if (op === "audioStart") {
        if (
          typeof sdp !== "string" ||
          sdp.length > 65535 ||
          !sdp.startsWith("v=0") ||
          !sdp.includes("m=audio ") ||
          !sdp.includes("opus/48000/2") ||
          sdp.includes("m=video ")
        )
          throw Error("浏览器不支持 Opus 音频。");
        payload.sdp = sdp;
        payload.prior = prior === true;
      }
    }
    if (op === "folder") {
      if (!["received", "outgoing"].includes(channel))
        throw Error("文件夹无效。");
      payload.channel = channel;
    }
    if (op === "start") {
      if (
        typeof sdp !== "string" ||
        sdp.length > 65535 ||
        !sdp.startsWith("v=0") ||
        !sdp.includes("m=video ") ||
        !sdp.includes("H264/90000")
      )
        throw Error("浏览器未提供 H.264。");
      payload.sdp = sdp;
      payload.prior = prior === true;
    }
    return exchange(
      dir,
      key,
      "media-",
      payload,
      op === "start" || op === "audioStart" ? 42000 : 8000,
      op === "start" ? 75 : 20,
    );
  };
}
async function exchange(dir, key, prefix, payload, timeout, interval) {
  const id = crypto.randomBytes(16).toString("hex");
  const temp = dir + "/." + id,
    request = dir + "/" + prefix + "in/" + id,
    reply = dir + "/out/" + id;
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(prefix + "in:" + id));
    const data = JSON.stringify({ ...payload, time: Date.now() / 1000 });
    const packet = Buffer.concat([
      iv,
      cipher.update(data, "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    await fs.promises.writeFile(temp, packet, { mode: 0o600, flag: "wx" });
    await fs.promises.rename(temp, request);
    const until = Date.now() + timeout;
    let body;
    while(Date.now()<until){
      let handle;
      try{
        handle=await fs.promises.open(reply,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        const st=await handle.stat();
        if(!st.isFile()||st.nlink!==1||st.size>12*1024*1024||st.size<28)throw Error("invalid reply");
        body=await handle.readFile();
        if(body.length!==st.size)throw Error("changed reply");
        break;
      }catch(e){if(e.code!=="ENOENT")throw e;}
      finally{await handle?.close();}
      await sleep(interval);
    }
    if(!body)throw Error("timeout");
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      body.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from(prefix + "out:" + id));
    decipher.setAuthTag(body.subarray(-16));
    return JSON.parse(
      Buffer.concat([
        decipher.update(body.subarray(12, -16)),
        decipher.final(),
      ]),
    );
  } catch {
    throw Error(
      prefix
        ? "Mac 媒体助手未响应。"
        : "Mac 剪贴板助手未响应，请检查本机授权。",
    );
  } finally {
    for (const file of [temp, request, reply])
      try {
        fs.unlinkSync(file);
      } catch {}
  }
}
