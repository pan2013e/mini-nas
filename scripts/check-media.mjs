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
const proc = child.spawn(process.argv[2], [root, "--test"], {
  stdio: "inherit",
});
const media = mediaBridge({
  dir: root + "/clip-ipc",
  secret: root + "/secrets/clip.key",
});
const session = "a".repeat(64);
let browser;
try {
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
  const answer = await media({ op: "start", sdp, session });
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
  assert.ok((await media({ op: "alive", session })).ok);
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
