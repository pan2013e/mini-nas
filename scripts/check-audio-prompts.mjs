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
            return { mic: true, sound: true };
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
    await page.click(".audioNudge .primary");
    await page.waitForFunction(() => requests.includes("prompt"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("button", { name: "收听 Mac" }).waitFor();
    assert.deepEqual(await page.evaluate(() => requests), [
      "activity",
      "activity",
      "prompt",
      "activity",
    ]);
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
