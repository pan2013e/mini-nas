import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import fs from "node:fs";
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--disable-background-networking", "--mute-audio"],
});
try {
  for (const width of [1200, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 820 } });
    page.setDefaultTimeout(5500);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (r) => {
      const p = new URL(r.request().url()).pathname;
      if (p === "/desktop-tools.mjs" || p === "/style.css")
        return r.fulfill({
          body: fs.readFileSync(new URL("../app" + p, import.meta.url)),
          contentType: p.endsWith("mjs") ? "text/javascript" : "text/css",
        });
      return r.fulfill({
        contentType: "text/html",
        body: '<link rel="stylesheet" href="/style.css"><main id="viewer"><div class="tools"><button id="deskOptions">选项</button></div><div id="screen"></div></main>',
      });
    });
    await page.clock.install();
    await page.goto("https://audio.test/");
    await page.evaluate(async () => {
      const { desktopTools } = await import("/desktop-tools.mjs");
      window.requests = [];
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          getUserMedia: async () => {
            requests.push("prompt");
            throw new DOMException("denied", "NotAllowedError");
          },
        },
      });
      window.demo = {
        _rfbConnectionState: "connecting",
        cancelInput() {},
        focus() {},
        tools: {
          audio: true,
          call: async (op) => {
            requests.push(op);
            return window.activity || { mic: true, sound: true };
          },
        },
      };
      window.start = () => desktopTools(window.demo, () => {});
      window.dispose = start();
      window.dispatchEvent(new Event("focus"));
    });
    assert.deepEqual(await page.evaluate(() => requests), []);
    await page.evaluate(() => {
      demo._rfbConnectionState = "connected";
      window.dispatchEvent(new Event("focus"));
    });
    await page.waitForSelector(".audioNudge");
    assert.deepEqual(await page.evaluate(() => requests), ["activity"]);
    assert.ok(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
    );
    await page.click(".audioNudge button:not(.primary)");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    assert.deepEqual(await page.evaluate(() => requests), ["activity"]);
    assert.equal(await page.locator(".audioNudge").count(), 0);
    await page.evaluate(() => {
      dispose();
      window.dispose = start();
      window.dispatchEvent(new Event("focus"));
    });
    // Simultaneous input/output (e.g. duplex playback) must never choose mic.
    const banner = page.locator(".audioNudge");
    await page.getByRole("button", { name: "收听 Mac" }).waitFor();
    await page.mouse.move(2, 2);
    await page.clock.fastForward(8200);
    assert.equal(await banner.count(), 0);
    await page.evaluate(() => {
      window.activity = { mic: true, sound: false };
      window.dispatchEvent(new Event("focus"));
    });
    await page.clock.fastForward(2100);
    assert.equal(await banner.count(), 0);
    await page.evaluate(() => {
      window.activity = { mic: false, sound: false };
      window.dispatchEvent(new Event("focus"));
    });
    await page.evaluate(() => {
      window.activity = { mic: true, sound: false };
      window.dispatchEvent(new Event("focus"));
    });
    assert.equal(await banner.count(), 0);
    await page.clock.fastForward(2100);
    await page.getByRole("button", { name: "启用本机麦克风" }).waitFor();
    await banner.hover();
    await page.clock.fastForward(9000);
    assert.equal(await banner.count(), 1);
    await page.mouse.move(2, 2);
    await page.clock.fastForward(8300);
    assert.equal(await banner.count(), 0);
    assert.ok(
      (await page.evaluate(() => requests)).every((x) => x === "activity"),
    );
    await page.evaluate(() => {
      dispose();
      window.dispose = start();
      window.dispatchEvent(new Event("focus"));
    });
    await page.clock.fastForward(2100);
    await page.click(".audioNudge .primary");
    assert.equal(
      await page.evaluate(() => requests.filter((x) => x === "prompt").length),
      1,
    );
    await page.evaluate(() => dispose());
    assert.equal(await page.locator(".audioNudge").count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(
      width,
      "audio prompt, click-only mic, dismissal and cleanup PASS",
    );
  }
} finally {
  await browser.close();
}
