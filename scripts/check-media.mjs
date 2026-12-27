import fs from "node:fs";
import { chromium } from "playwright-core";
import { mediaBridge } from "../app/clipboard.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import child from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mini-media-"));
for (const d of ["secrets", "clip-ipc/media-in", "clip-ipc/out"])
  fs.mkdirSync(path.join(root, d), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(root, "secrets/clip.key"), crypto.randomBytes(32), {
  mode: 0o600,
});
assert.ok(process.argv[2], "Pass the path to the test executable");
const large = process.argv.includes("--large");
const nativeHeight = large ? 1728 : 1440;
const proc = child.spawn(process.argv[2], [root, "--test", ...(large ? ["--large"] : [])], {
  stdio: "inherit",
});
const media = mediaBridge({
  dir: root + "/clip-ipc",
  secret: root + "/secrets/clip.key",
});
const session = "a".repeat(64);
let browser;
try {
  assert.deepEqual(await media({op:"activity",session}),{ok:true,inputActive:false,outputActive:false});
  browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-proxy-server", "--disable-background-networking"],
  });
  const p = await browser.newPage();
  p.on("console", (m) => console.log(m.text().slice(0, 150)));
  await p.route("**/*", (r) =>
    r.fulfill({
      body: '<video muted autoplay playsinline></video><canvas width="300" height="200"></canvas>',
      contentType: "text/html",
    }),
  );
  await p.goto("https://demo.test");
  const data = await p.evaluate(() => {
    const c = document.querySelector("canvas");
    c.getContext("2d").fillRect(0, 0, 100, 100);
    return c.toDataURL().split(",")[1];
  });
  assert.ok(
    (await media({ session, op: "image", image: Buffer.from(data, "base64") }))
      .ok,
  );
  await assert.rejects(
    media({ session, op: "image", image: Buffer.from("invalid") }),
  );
  assert.equal(
    (
      await media({
        session,
        op: "image",
        image: Buffer.from(data, "base64").subarray(0, 40),
      })
    ).ok,
    false,
  );
  console.log("private board PNG and rejection of invalid images passed");
  const sdp = await p.evaluate(async () => {
    const pc = (window.pc = new RTCPeerConnection({ iceServers: [] }));
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.onconnectionstatechange = () => console.log(pc.connectionState);
    pc.ontrack = ({ track }) => {
      document.querySelector("video").srcObject = new MediaStream([track]);
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    return offer.sdp;
  });
  await assert.rejects(media({ op: "start", sdp, session, height: 4320 }));
  await assert.rejects(media({ op: "start", sdp, session, fps: 120 }));
  const answer = await media({
    op: "start",
    sdp,
    session,
    height: large ? 2160 : 1440,
    fps: large ? 30 : 60,
  });
  if (answer.error) throw Error(answer.error);
  assert.match(answer.sdp, /a=candidate:/);
  await p.evaluate(
    (sdp) => pc.setRemoteDescription({ type: "answer", sdp }),
    answer.sdp,
  );
  await p.waitForFunction(
    () => document.querySelector("video").currentTime > 0.4,
    null,
    { timeout: 10000 },
  );
  console.log(
    "Decoded H264",
    await p.evaluate(async () =>
      [...(await pc.getStats()).values()]
        .filter((s) => s.type === "inbound-rtp")
        .map((s) => [
          s.frameWidth,
          s.frameHeight,
          s.framesDecoded,
          s.decoderImplementation,
        ]),
    ),
  );
  // The synthetic source has the same pixel format and dimensions as a QHD Mac.
  // Confirm real decoded frame sizes, not just the sender's requested setting.
  const verify = async (height) => {
    await p.waitForFunction(
      (h) => {
        const v = document.querySelector("video");
        return (
          v.videoWidth === (h * 16) / 9 &&
          v.videoHeight === h &&
          pc.connectionState === "connected"
        );
      },
      height,
      { timeout: 6500 },
    );
    console.log("Received", (height * 16) / 9, "×", height);
  };
  await verify(nativeHeight);
  // Measure actual received frames over wall time, never the requested rate.
  async function measure(target, ms) {
    await p.waitForTimeout(550);
    const report = await p.evaluate(async (ms) => {
      async function videoStats() {
        return [...(await pc.getStats()).values()].find(
          (s) => s.type === "inbound-rtp" && s.kind === "video",
        );
      }
      const a = await videoStats();
      await new Promise((resolve) => setTimeout(resolve, ms));
      const b = await videoStats();
      return {
        width: b.frameWidth,
        height: b.frameHeight,
        decoded: b.framesDecoded - a.framesDecoded,
        seconds: (b.timestamp - a.timestamp) / 1000,
        dropped: b.framesDropped - a.framesDropped,
        lost: b.packetsLost - a.packetsLost,
      };
    }, ms);
    const fps = report.decoded / report.seconds;
    console.log("Target", target, "actual fps", fps.toFixed(2), report);
    assert.equal(report.width, nativeHeight * 16 / 9);
    assert.equal(report.height, nativeHeight);
    assert.ok(
      fps > target * 0.75 && fps < target * 1.18,
      "unexpected decoded cadence",
    );
  }
  await measure(large ? 30 : 60, 5000);
  const { video: report } = await media({ op: "alive", session });
  assert.equal(report.sourceHeight,nativeHeight);
  assert.equal(report.sourceWidth,nativeHeight*16/9);
  assert.ok(report.peak > 0 && report.peak <= 2);
  assert.ok(report.encoderP95 > 0 && report.targetKbps > 0);
  if (
    answer.sdp.includes("transport-wide-cc") &&
    answer.sdp.includes("transport-cc")
  ) {
    assert.ok(
      report.estimateKbps >= 400 && report.estimateKbps <= 32000,
      "missing receiver feedback",
    );
  }
  console.log("Sender queue and encode time", report);
  for (const fps of large ? [15, 30] : [15, 30, 60]) {
    assert.ok((await media({ op: "alive", session, height: large ? 2160 : 1440, fps })).ok);
    await measure(fps, 1900);
  }
  await assert.rejects(media({ op: "alive", session, fps: "60" }));
  for (const height of [720, 1080, 1440, 2160]) {
    assert.ok((await media({ op: "alive", session, height })).ok);
    await verify(Math.min(height,nativeHeight));
  }
  await assert.rejects(media({ op: "alive", session, height: "1440" }));
  assert.equal(
    (await media({ op: "alive", session: "b".repeat(64) })).ok,
    false,
  );
  assert.ok((await media({ op: "stop", session })).ok);
} finally {
  await browser?.close();
  proc.kill("SIGTERM");
  fs.rmSync(root, { recursive: true, force: true });
}
