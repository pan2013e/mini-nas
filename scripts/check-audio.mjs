// Synthetic media only. No getUserMedia, hardware capture, tap or audible playback.
import fs from "node:fs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";
import { mediaBridge } from "../app/clipboard.mjs";
const root = fs.mkdtempSync(join(os.tmpdir(), "mini-audio-"));
for (const d of ["secrets", "clip-ipc/media-in", "clip-ipc/out"])
  fs.mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
const secret = join(root, "secrets/clip.key");
fs.writeFileSync(secret, crypto.randomBytes(32), { mode: 0o600 });
const bridge = mediaBridge({ dir: join(root, "clip-ipc"), secret });
const session = crypto.randomBytes(32).toString("hex");
const b = await chromium.launch({
  channel: "chrome",
  args: [
    "--mute-audio",
    "--autoplay-policy=no-user-gesture-required",
    "--no-proxy-server",
    "--disable-background-networking",
  ],
});
const proc = spawn(process.argv[2], [root, "--test"], { stdio: "inherit" });
try {
  const p = await b.newPage();
  await p.route("**/*", (r) =>
    r.fulfill({ body: "<audio autoplay></audio>", contentType: "text/html" }),
  );
  await p.goto("https://demo.test");
  for (const channel of ["sound", "mic"]) {
    const sdp = await p.evaluate(async (channel) => {
      const pc = (window[channel] = new RTCPeerConnection({ iceServers: [] }));
      if (channel === "sound") {
        pc.ontrack = ({ track }) =>
          (document.querySelector("audio").srcObject = new MediaStream([
            track,
          ]));
        pc.addTransceiver("audio", { direction: "recvonly" });
      } else {
        const ctx = (window.ctx = new AudioContext());
        const tone = ctx.createOscillator(),
          sink = ctx.createMediaStreamDestination();
        tone.connect(sink);
        tone.start();
        await ctx.resume();
        pc.addTransceiver(sink.stream.getAudioTracks()[0], {
          direction: "sendonly",
        });
      }
      const o = await pc.createOffer();
      await pc.setLocalDescription(o);
      return o.sdp;
    }, channel);
    const ans = await bridge({ op: "audioStart", channel, sdp, session });
    assert.ok(ans.ok, ans.error);
    assert.match(ans.sdp, /opus\/48000/);
    assert.ok(!ans.sdp.includes("m=video "));
    await p.evaluate(
      ({ channel, sdp }) =>
        window[channel].setRemoteDescription({ type: "answer", sdp }),
      { channel, sdp: ans.sdp },
    );
    await p.waitForFunction(
      (c) => window[c].connectionState === "connected",
      channel,
      { timeout: 7000 },
    );
    const invalid = await bridge({
      op: "audioStop",
      channel,
      session: "0".repeat(64),
    });
    assert.equal(invalid.ok, false);
  }
  await p.waitForTimeout(2000);
  const result = await p.evaluate(async () => {
    const r = [...(await sound.getStats()).values()].find(
      (v) => v.type === "inbound-rtp",
    );
    return { count: r.packetsReceived, energy: r.totalAudioEnergy };
  });
  console.log("Browser audio", result);
  assert.ok(result.count > 45 && result.energy > 0);
  const mic = await bridge({ op: "audioAlive", channel: "mic", session });
  console.log("Mac synthetic input", mic);
  assert.ok(mic.ok && mic.decoded > 45 && mic.signal);
  for (const channel of ["mic", "sound"]) {
    assert.ok((await bridge({ op: "audioStop", session, channel })).ok);
    assert.equal(
      (await bridge({ op: "audioAlive", session, channel })).ok,
      false,
    );
  }
} finally {
  proc.kill();
  await b.close();
  fs.rmSync(root, { recursive: true, force: true });
}
