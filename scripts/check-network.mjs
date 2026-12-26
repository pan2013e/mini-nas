// Synthetic screen only. Browser ICE checks terminate at loopback. The other
// socket connects exclusively to this machine's disposable media helper.
// No system routing, network settings or production traffic are changed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import dgram from "node:dgram";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { mediaBridge } from "../app/clipboard.mjs";
import assert from "node:assert/strict";

const code = fs.readFileSync("app/desktop.mjs", "utf8");
const logic = code.slice(
  code.indexOf("export class AdaptiveVideo"),
  code.indexOf("// Keep all keyboard"),
);
const { AdaptiveVideo } = await import(
  "data:text/javascript;base64," + Buffer.from(logic).toString("base64")
);
const still = process.env.STILL === "1";
const swing = process.env.SWING === "1";
const profiles = [
  // Mbps, RTT in ms, one-way delay variation in ms, random packet loss
  [40, 20, 2, 0],
  [12, 75, 8, 0],
  [5, 120, 14, 0.002],
  [2, 160, 22, 0.005],
  [18, 90, 6, 0.015],
];
let seed = Number(process.env.NETWORK_SEED ?? 684328);
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
function random() {
  seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
  return seed / 4294967296;
}
function pipe(send, counters) {
  let free = 0,
    last = 0,
    variation = 0,
    lastChange = 0;
  return (buf, [mbps, rtt, jitter, loss]) => {
    const now = performance.now();
    const duration = ((buf.length + 28) * 8) / 1000 / mbps;
    free = Math.max(now, free);
    // Drop at a finite bottleneck instead of accumulating unlimited latency.
    if (free - now > 120 || random() < loss) {
      counters.drops++;
      return;
    }
    free += duration;
    if (now - lastChange >= 25) {
      lastChange = now;
      variation = (random() * 2 - 1) * jitter;
    }
    last = Math.max(last, free + rtt / 2 + variation);
    setTimeout(() => send(buf), Math.max(0, last - now));
  };
}
async function simulate(browser, args) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mini-video-net-"));
  for (const dir of ["secrets", "clip-ipc/media-in", "clip-ipc/out"])
    fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(root + "/secrets/clip.key", crypto.randomBytes(32), {
    mode: 0o600,
  });
  const proc = spawn(
    process.argv[2],
    [root, "--test", ...(still ? ["--still"] : [])],
    { stdio: "inherit" },
  );
  const media = mediaBridge({
    dir: root + "/clip-ipc",
    secret: root + "/secrets/clip.key",
  });
  const session = crypto.randomBytes(32).toString("hex");
  const front = dgram.createSocket("udp4"),
    back = dgram.createSocket("udp4");
  let client,
    done = false,
    page;
  try {
    back.on("error", (err) => {
      if (!done) throw err;
    });
    page = await browser.newPage();
    await page.route("**/*", (r) =>
      r.fulfill({
        body: "<video muted autoplay playsinline></video>",
        contentType: "text/html",
      }),
    );
    await page.goto("https://demo.test");
    const offer = await page.evaluate(async () => {
      const pc = (window.pc = new RTCPeerConnection({ iceServers: [] }));
      const t = pc.addTransceiver("video", { direction: "recvonly" });
      const codecs = RTCRtpReceiver.getCapabilities("video").codecs;
      t.setCodecPreferences(
        codecs.filter(
          (c) =>
            (c.mimeType.toLowerCase() === "video/h264" &&
              c.sdpFmtpLine?.includes("packetization-mode=1")) ||
            c.mimeType === "video/rtx",
        ),
      );
      pc.ontrack = ({ track }) =>
        (document.querySelector("video").srcObject = new MediaStream([track]));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      return offer.sdp;
    });
    const mode = new AdaptiveVideo(args[1]);
    const fixed = Number(process.env.FIXED_HEIGHT || 0);
    if (fixed) {
      assert.ok([720, 1080, 1440].includes(fixed));
      mode.height = fixed;
    }
    const control = (op) =>
      media({
        op,
        session,
        height: mode.height,
        fps: mode.fps,
        sdp: op === "start" ? offer : undefined,
      });
    const answer = await control("start");
    assert.ok(answer.sdp);
    console.error("Negotiated", {
      twcc: answer.sdp.includes("transport-wide-cc"),
      nack: answer.sdp.includes(" nack"),
    });
    const ips = Object.values(os.networkInterfaces())
      .flat()
      .map((i) => i.address);
    const lines = answer.sdp.split("\r\n");
    const candidate = lines.find(
      (s) => s.startsWith("a=candidate:") && ips.includes(s.split(" ")[4]),
    );
    assert.ok(candidate);
    const [, , , , ip, port] = candidate.split(" ");
    await new Promise((ok) => front.bind(0, "127.0.0.1", ok));
    await new Promise((ok) => back.connect(Number(port), ip, ok));
    let link = [100, 2, 0, 0],
      counts = { drops: 0 };
    const up = pipe((b) => {
      if (!done) back.send(b);
    }, counts);
    const down = pipe((b) => {
      if (client && !done) front.send(b, client.port, "127.0.0.1");
    }, counts);
    front.on("message", (b, r) => {
      if (r.address !== "127.0.0.1") return;
      if (!client) client = r;
      if (r.port === client.port) up(b, link);
    });
    back.on("message", (b) => down(b, link));
    const fake =
      "a=candidate:1 1 udp 2130706431 127.0.0.1 " +
      front.address().port +
      " typ host";
    const sdp = lines
      .map((line) =>
        line === candidate
          ? fake
          : line.startsWith("a=candidate:")
            ? null
            : line,
      )
      .filter(
        (v, i, a) =>
          v !== null && (!v.startsWith("a=candidate:") || a.indexOf(v) === i),
      )
      .join("\r\n");
    const first = await page.evaluate(async (sdp) => {
      const video = document.querySelector("video");
      const start = performance.now();
      const first = new Promise((resolve, reject) => {
        const fail = setTimeout(
          () => reject(Error("first frame timeout")),
          8000,
        );
        video.requestVideoFrameCallback(() => {
          clearTimeout(fail);
          resolve(performance.now() - start);
        });
      });
      await pc.setRemoteDescription({ type: "answer", sdp });
      return first;
    }, sdp);
    if (still) {
      console.log(JSON.stringify({ firstMs: Math.round(first) }));
      done = true;
      await control("stop");
      return;
    }
    await page.waitForFunction(
      () => document.querySelector("video").currentTime > 0.45,
      null,
      { timeout: 8000 },
    );
    const read = () =>
      page.evaluate(async () =>
        [...(await pc.getStats()).values()].find(
          (v) => v.type === "inbound-rtp",
        ),
      );
    let prev = await read();
    let sender = null;
    link = args;
    const seconds = Number(process.env.SAMPLE_SECONDS || 1);
    assert.ok([1, 3].includes(seconds));
    const count = (Number(process.env.ROUNDS || 10) * 3) / seconds;
    for (let i = 0; i < count; i++) {
      if (swing)
        link =
          i * seconds < (process.env.EARLY ? 6 : 9)
            ? profiles[1]
            : i * seconds < 21
              ? profiles[3]
              : profiles[0];
      await sleep(seconds * 1000);
      const v = await read();
      const delta = (k) => v[k] - prev[k],
        secs = delta("timestamp") / 1000;
      const avg = (key, n) =>
        delta(n) > 0 ? (1000 * delta(key)) / delta(n) : null;
      const stats = {
        estimateKbps: sender?.estimateKbps,
        jitter: Math.round(1000 * v.jitter),
        buffered: avg("jitterBufferDelay", "jitterBufferEmittedCount"),
        decoding: avg("totalDecodeTime", "framesDecoded"),
      };
      const rate = (delta("bytesReceived") * 8e-6) / secs,
        fps = delta("framesDecoded") / secs;
      const before = mode.height + "p" + mode.fps;
      mode.sample(v, prev, stats, !fixed, true);
      const changed = before !== mode.height + "p" + mode.fps;
      if (changed || ((i + 1) * seconds) % 3 === 0) {
        const result = await control("alive");
        assert.ok(result.ok);
        sender = result.video;
      }
      console.log(
        JSON.stringify({
          bw: sender?.estimateKbps,
          target: sender?.targetKbps,
          retransmitted: delta("retransmittedPacketsReceived"),
          nacks: delta("nackCount"),
          pli: delta("pliCount"),
          mbps: link[0],
          rtt: link[1],
          step: i + 1,
          seconds,
          decoded: delta("framesDecoded"),
          before,
          next: mode.height + "p" + mode.fps,
          height: v.frameHeight,
          stallCount: delta("freezeCount"),
          framesInBuffer: delta("jitterBufferEmittedCount"),
          elapsed: secs,
          fps: +fps.toFixed(1),
          rate: +rate.toFixed(2),
          buffer: stats.buffered == null ? null : Math.round(stats.buffered),
          jitter: Math.round(stats.jitter),
          lost: delta("packetsLost"),
          dropped: counts.drops,
          freezeMs: Math.round(delta("totalFreezesDuration") * 1000),
          decodeDrops: delta("framesDropped"),
        }),
      );
      counts.drops = 0;
      prev = v;
    }
    done = true;
    await control("stop");
  } finally {
    done = true;
    front.close();
    back.close();
    await page?.close();
    proc.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
assert.ok(process.argv[2], "Pass the Mini NAS Media test executable");
const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--no-proxy-server", "--disable-background-networking"],
});
try {
  if (still) {
    for (let i = 0; i < Number(process.env.TRIALS || 5); i++)
      await simulate(browser, profiles[0]);
  } else if (swing) await simulate(browser, profiles[1]);
  else
    for (const profile of profiles)
      if (!process.env.LINK || profile[0] === Number(process.env.LINK))
        await simulate(browser, profile);
} finally {
  await browser.close();
}
