import { chromium } from "playwright-core";
import fs from "node:fs";
import zlib from "node:zlib";
import assert from "node:assert/strict";
const W = 3072,
  H = 1728,
  frames = [];
const z = zlib.createDeflate({ level: 1 });
let chunks = [];
z.on("data", (c) => chunks.push(c));
for (const [f, w, h] of [
  [1, W, H],
  [2, 1087, 529],
  [3, 391, 135],
  [4, 673, 561],
  [5, 1887, 613],
  [6, 1024, 928],
]) {
  const payload = [];
  function run(n) {
    let num = n - 1;
    while (num >= 255) {
      payload.push(255);
      num -= 255;
    }
    payload.push(num);
  }
  for (let y = 0; y < h; y += 64)
    for (let x = 0; x < w; x += 64) {
      const tw = Math.min(w - x, 64),
        th = Math.min(h - y, 64),
        n = tw * th;
      const type = [0, 1, 2, 4, 16, 128, 131][(x / 64 + (5 * y) / 64 + f) % 7];
      payload.push(type);
      if (type === 0) {
        for (let i = 0; i < n; i++) payload.push(i % 255, f, 100);
      }
      if (type === 1) payload.push(200, f, 10);
      if ([2, 4, 16].includes(type)) {
        for (let i = 0; i < type; i++) payload.push(5, i * 15, 200);
        for (let i = 0; i < Math.ceil((tw * Math.log2(type)) / 8) * th; i++)
          payload.push(i & 255);
      }
      if (type === 128) {
        for (let i = 0; i < n; i += 13) {
          payload.push(i % 255, 10, 230);
          run(Math.min(13, n - i));
        }
      }
      if (type === 131) {
        payload.push(10, 20, 30, 40, 50, 60, 70, 80, 90);
        for (let i = 0; i < n;) {
          if (i % 7 === 0) {
            payload.push(1);
            i++;
          } else {
            payload.push(130);
            const k = Math.min(n - i, 27);
            run(k);
            i += k;
          }
        }
      }
    }
  z.write(Buffer.from(payload));
  await new Promise((resolve) => z.flush(zlib.constants.Z_SYNC_FLUSH, resolve));
  const body = Buffer.concat(chunks);
  chunks = [];
  const frame = Buffer.alloc(20);
  frame.writeUInt16BE(1, 2);
  frame.writeUInt16BE(w, 8);
  frame.writeUInt16BE(h, 10);
  frame.writeUInt32BE(16, 12);
  frame.writeUInt32BE(body.length, 16);
  frames.push(Buffer.concat([frame, body]));
}
// Multiple adjacent rectangles in one update exercise batching, backpressure
// and the continuous dictionary across both small and large payloads.
const burst = [Buffer.from([0, 0, 0, 27])];
for (let i = 0; i < 27; i++) {
  z.write(Buffer.from([1, i, 255 - i, 115]));
  await new Promise((resolve) => z.flush(zlib.constants.Z_SYNC_FLUSH, resolve));
  const body = Buffer.concat(chunks);
  chunks = [];
  const rect = Buffer.alloc(16);
  rect.writeUInt16BE(32 * i, 0);
  rect.writeUInt16BE(60, 4);
  rect.writeUInt16BE(49, 6);
  rect.writeUInt32BE(16, 8);
  rect.writeUInt32BE(body.length, 12);
  burst.push(rect, body);
}
frames.push(Buffer.concat(burst));
z.destroy();
const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--no-proxy-server", "--disable-background-networking"],
});
const url = "https://desktop.test";
const hashes = [];
const delayMs = Number(process.env.DESKTOP_DELAY_MS || 0);
const mbps = Number(process.env.VNC_MBPS || 0),
  rtt = Number(process.env.VNC_RTT || 0),
  cap = process.env.VNC_CAP || "auto";
try {
  for (const mode of mbps
    ? ["compat", "touch"]
    : process.env.TOUCH_ONLY
      ? ["touch"]
      : ["compat", "fallback", "auto", "hybrid", "touch"]) {
    const page = await browser.newPage({
      viewport: { width: 1500, height: 925 },
      hasTouch: mode === "touch" || mode === "hybrid",
      isMobile: mode === "touch",
    });
    const iosHome=mode==="touch"&&!!process.env.IOS_HOME;
    if(iosHome)await page.addInitScript(()=>Object.defineProperty(navigator,"standalone",{value:true}));
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) => console.log("error", e.message));
    page.on("console", (m) => {
      if (m.type() === "error") console.log("console", m.text().slice(0, 150));
    });
    page.on("dialog", (d) => {
      console.log("dialog", d.message());
      d.dismiss();
    });
    await page.addInitScript(
      (cap) => localStorage.setItem("mini-vnc-rate", cap),
      cap,
    );
    await page.addInitScript((mode) => {
      Object.defineProperty(navigator, "platform", {
        get: () => (mode === "touch" ? "iPhone" : "Win32"),
      });
      Object.defineProperty(navigator, "userAgentData", {
        get: () => ({ platform: mode === "touch" ? "iOS" : "Windows" }),
      });
      localStorage.setItem(
        "mini-desktop-quality",
        mode === "fallback" ? "auto" : mode,
      );
    }, mode);
    const status = {
      ui: {
        desktop: true,
        refreshSeconds: 4,
        name: "Demo",
        timeZone: "UTC",
        cacheGiB: 32,
      },
      host: null,
      containers: [],
      smb: false,
      network: { hosts: [] },
      up: 1000,
      disks: [],
      shortcuts: [],
      memory: 1000,
      ram: 2000,
      plan: { shares: [] },
      samples: [],
    };
    const direct = [], reports=[];
    const apple=mode==="touch"&&process.env.APPLE_TOUCH;
    const testingResume=apple==="native"&&process.env.TEST_RESUME;
    const dialects=[];
    let peer,failInits=0,missingDisplay=0;
    let loginCount = 0;
    let hint = "text";
    let remoteChinese = true;
    let startDesktop;
    await page.route("**/*", async (r) => {
      const path = new URL(r.request().url()).pathname;
      if (!r.request().url().startsWith(url)) return r.abort();
      if (
        delayMs > 0 &&
        (path === "/ticket" ||
          path === "/desktop.mjs" ||
          path === "/zrle.mjs" ||
          path.startsWith("/novnc/"))
      )
        await new Promise((ok) => setTimeout(ok, delayMs));
      if (path === "/login") loginCount++;
      if (path === "/users" && r.request().method() === "POST")
        return r.fulfill({ json: { users: [] } });
      if (path === "/shares")
        return r.fulfill({ json: { revision: 0, shares: [] } });
      if (path === "/logout") return r.fulfill({ json: {} });
      if (path === "/settings")
        return r.fulfill({
          json: {
            ui: {
              ...status.ui,
              sessionHours: 8,
              icons: {},
              shortcuts: [],
              locked: [],
            },
            network: status.network,
            containers: [],
            cap: 32,
            desktopAllowed: true,
          },
        });
      if (path === "/clipboard") {
        const message = r.request().postDataJSON();
        if (message.op === "cursor")
          return r.fulfill({ json: { cursor: hint } });
        if (message.op === "inputStatus" && missingDisplay>0){
          missingDisplay--;
          return r.fulfill({json:{authorized:true,pixelScroll:true}});
        }
        if (message.op === "inputStatus")
          return r.fulfill({
            json: { authorized: true, pixelScroll:true, chinese: remoteChinese,touch:apple?{id:77,width:W,height:H}:undefined },
          });
        if (message.op === "punctuation" && !remoteChinese)
          return r.fulfill({ json: { chinese: false } });
        assert.equal(["type", "punctuation"].includes(message.op), true);
        await new Promise((ok) => setTimeout(ok, 22));
        direct.push(message.text);
        return r.fulfill({ json: { authorized: true, chinese: true } });
      }
      if (["/login", "/status", "/ticket", "/health"].includes(path))
        return r.fulfill({
          json: {
            "/login": { id: "test" },
            "/status": status,
            "/ticket": {
              t: "demo",
              clipboard: true,
              orderedInput: mode === "touch",
            },
            "/health": { ok: true },
          }[path],
        });
      const file =
        "app/" +
        (r.request().resourceType() === "document"
          ? "index.html"
          : path.startsWith("/novnc/")
            ? "node_modules/@novnc" + path
            : path.slice(1));
      if (!fs.existsSync(file)) return r.fulfill({ status: 404 });
      return r.fulfill({
        body: fs.readFileSync(file),
        headers:
          path === "/zrle.mjs"
            ? {
                "Content-Security-Policy":
                  mode === "fallback"
                    ? "script-src 'self'"
                    : "script-src 'self' 'wasm-unsafe-eval'",
              }
            : {},
        contentType: file.endsWith("js")
          ? "text/javascript"
          : file.endsWith("css")
            ? "text/css"
            : "text/html; charset=utf-8",
      });
    });
    let wire = 0,
      completedAt = 0;
    let lastPointer = [];
    let pressed = [],
      wheels = [],
      times = [];
    await page.routeWebSocket("wss://desktop.test/vnc/demo", (ws) => {
      if (delayMs > 0)
        console.log(
          "Desktop cold connection preparation",
          Math.round(performance.now() - startDesktop),
          "ms",
        );
      peer=ws;
      let clientApple=false;
      let stage = 0,
        index = 0,
        prev = 0;
      ws.onMessage((chunk) => {
        if (stage === 0) {
          const dialect=Buffer.from(chunk).toString();
          clientApple=dialect==="RFB 003.889\n";
          dialects.push(clientApple?"apple":"standard");
          if(!testingResume)assert.equal(dialect,apple?"RFB 003.889\n":"RFB 003.008\n");
          stage++;
          ws.send(Buffer.from([1, 1]));
          return;
        }
        if (stage === 1) {
          stage++;
          ws.send(Buffer.alloc(4));
          return;
        }
        if (stage === 2) {
          stage++;
          assert.equal(chunk[0],clientApple?0x81:1);
          if(failInits&&clientApple){failInits--;void ws.close();return}
          const extended=clientApple&&(apple==="native"||apple==="restricted");
          let header = Buffer.alloc(extended?50:28);
          header.writeUInt16BE(W);
          header.writeUInt16BE(H, 2);
          header.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0], 4);
          header.writeUInt32BE(header.length-24,20);
          if(extended){
            header.writeUInt32BE(apple==="native"?0x52:0x51,26);
            header[34]=0xee;
            header[35]=0xff;
          }
          header.write("Test",header.length-4);
          ws.send(header.subarray(0,25));
          ws.send(header.subarray(25));
          return;
        }
        if (typeof chunk === "string") {
          const cmd=JSON.parse(chunk);
          if(cmd.op==="scroll"){direct.push(cmd);ws.send("scroll-unavailable");return}
          direct.push(cmd.text);
          return;
        }
        const data = Buffer.from(chunk);
        if (data[0] === 3) {
          if (prev) times.push(Date.now() - prev);
          if (index >= frames.length) return;
          const frame = frames[index++];
          prev = Date.now();
          if (mbps) {
            const start = Math.max(
              wire,
              Date.now() + rtt + (index === 1 ? 300 : 0),
            );
            wire = start + (frame.length * 8) / 1000 / mbps;
            setTimeout(
              () => ws.send(frame.subarray(0, 45)),
              start - Date.now(),
            );
            setTimeout(() => {
              ws.send(frame.subarray(45));
              completedAt = Date.now();
            }, wire - Date.now());
            return;
          }
          const transmit = () => {
            ws.send(frame.subarray(0, 18));
            ws.send(frame.subarray(18, 45));
            ws.send(frame.subarray(45));
          };
          if (index === 1) setTimeout(transmit, 300);
          else transmit();
        }
        if (data[0] === 38) reports.push(data);
        if (data[0] === 4)
          for (let i = 0; i < data.length; i += 8)
            pressed.push([data[i + 1], data.readUInt32BE(i + 4)]);
        if (data[0] === 5)
          for (let i = 0; i < data.length; i += 6) {
            wheels.push(data[i + 1]);
            lastPointer = [data.readUInt16BE(i + 2), data.readUInt16BE(i + 4)];
          }
      });
      ws.send(Buffer.from(apple?"RFB 003.889\n":"RFB 003.008\n"));
    });
    await page.goto(url);
    assert.ok(
      await page
        .locator("#secret")
        .evaluate((e) => e.readOnly && e.value === ""),
    );
    await page.click("#secret");
    await page.fill("#secret", "test");
    await page.click("#gate button");
    await page.waitForSelector("#overview");
    assert.equal(new URL(page.url()).pathname, "/dashboard");
    await page.waitForFunction(() =>
      document.querySelector("#channel").textContent.includes("ms"),
    );
    assert.match(await page.innerText("#channel"), /^\d+ ms$/);
    await page.click("#userTab");
    await page.click("#addUser");
    for (const id of ["smbLogin", "smbLabel", "newPassword", "confirmPassword"])
      assert.ok(
        await page.locator("#" + id).evaluate((e) => e.readOnly && !e.value),
      );
    await page.click("#cancelIdentity");
    await page.click("#settingsTab");
    await page.click("[data-section=portalSettings]");
    assert.equal(new URL(page.url()).pathname, "/settings/portal");
    await page.reload();
    await page.waitForSelector("#portalSettings");
    assert.equal(loginCount, 1);
    await page.click("#shareTab");
    await page.waitForSelector("#shares");
    await page.goBack();
    await page.waitForSelector("#portalSettings");
    assert.equal(new URL(page.url()).pathname, "/settings/portal");
    console.log("refresh, history, latency and autofill guards passed");
    await page.evaluate(() => {
      // The Playwright WebSocket mock inherits methods from a second prototype.
      window.WebSocket = new Proxy(WebSocket, {
        construct(T, args) {
          const w = new T(...args);
          for (const k of [
            "send",
            "close",
            "binaryType",
            "onerror",
            "onmessage",
            "onopen",
            "protocol",
            "readyState",
          ]) {
            if (
              Object.getOwnPropertyNames(Object.getPrototypeOf(w)).includes(
                k,
              ) ||
              Object.keys(w).includes(k)
            )
              continue;
            const proto = Object.getPrototypeOf(w);
            Object.defineProperty(w, k, {
              enumerable: true,
              configurable: true,
              get() {
                return Reflect.get(proto, k, w);
              },
              set(v) {
                const d = Object.getOwnPropertyDescriptor(proto, k);
                if (d?.set) d.set.call(w, v);
                else Reflect.set(Object.getPrototypeOf(proto), k, v, w);
              },
            });
          }
          return w;
        },
      });
    });
    // Keep the synthetic WebSocket and canvas instrumentation in this document.
    // The new-tab navigation itself is exercised by check-storage-ui.cjs.
    if (delayMs > 0) startDesktop = performance.now();
    await page.evaluate(() => {
      history.pushState({ fromPage: true }, "", document.getElementById("desktop").href);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForFunction(() =>
      document.querySelector("#streamStats").textContent.includes("ZRLE"),
    );
    if (mbps) {
      const until = Date.now() + 15000;
      while (
        (times.length < frames.length || completedAt < wire - 3) &&
        Date.now() < until
      )
        await page.waitForTimeout(50);
      await page.waitForTimeout(250);
      console.log("VNC simulation", {
        mbps,
        rtt,
        cap,
        requests: times.length,
        intervals: times,
      });
      assert.equal(times.length, frames.length);
      if (cap !== "auto" && mode !== "compat")
        assert.ok(times.slice(2).every((n) => n >= 1000 / Number(cap) - 8));
      assert.equal(await page.getByLabel("VNC 请求上限").inputValue(), cap);
    }
    const hash = await page.evaluate(async () => {
      const c = document.querySelector("#screen canvas");
      const p = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      return Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", p)),
      ).join(".");
    });
    hashes.push(hash);
    console.log(mode, "updates", times.length);
    assert.equal(times.length, frames.length);
    if (mode !== "compat" && !mbps) {
      const values = await page.locator("#deskMetrics dd").allTextContents();
      assert.equal(
        values[2],
        mode === "fallback" ? "JS · 后台线程" : "WASM SIMD",
      );
      for (const text of values.slice(3, 7))
        assert.match(text, /^\d+\.\d+ ms$/);
      assert.match(values[7], /^8 块 \/ [1-9]\d* 次$/);
      console.log("decoder and queue", values);
    }
    if (mode === "auto") {
      const canvas = page.locator("#screen canvas");
      await canvas.focus();
      await canvas.dispatchEvent("wheel", {
        deltaY: 100,
        clientX: 100,
        clientY: 180,
        deltaMode: 0,
        buttons: 0,
      });
      await page.keyboard.down("Meta");
      await page.keyboard.press("c");
      await page.keyboard.up("Meta");
      await page.keyboard.down("Control");
      await page.keyboard.press("c");
      await page.keyboard.up("Control");
      await page.waitForTimeout(200);
      console.log("input codes", pressed, "wheel steps", wheels.length / 2);
      assert.deepEqual(
        wheels,
        Array.from({ length: 24 }, () => [16, 0]).flat(),
      );
      console.log(await page.innerText("#streamStats"));
      assert.match(await page.innerText("#streamStats"), /WASM/);
      wheels = [];
      await page.click("#deskOptions");
      await page.getByLabel("滚轮速度").selectOption("128");
      await canvas.dispatchEvent("wheel", {
        deltaY: -100,
        clientX: 100,
        clientY: 160,
        deltaMode: 0,
        buttons: 0,
      });
      await page.waitForTimeout(400);
      assert.deepEqual(
        wheels,
        Array.from({ length: 128 }, () => [8, 0]).flat(),
      );
      console.log("128 wheel pairs received");
      assert.deepEqual(pressed, [
        [1, 65515],
        [1, 99],
        [0, 99],
        [0, 65515],
        [1, 65507],
        [1, 99],
        [0, 99],
        [0, 65507],
      ]);
      pressed = [];
      await canvas.focus();
      await page.keyboard.press("Control+v");
      await page.waitForSelector("#pasteHint");
      assert.equal(
        await page
          .locator("#pasteHint kbd")
          .allTextContents()
          .then((v) => v.join("+")),
        "Ctrl+Shift+V",
      );
      await page.waitForTimeout(100);
      assert.deepEqual(pressed, [
        [1, 65507],
        [1, 118],
        [0, 118],
        [0, 65507],
      ]);
      assert.ok(await canvas.evaluate((c) => c === document.activeElement));
      await page.waitForSelector("#pasteHint", {
        state: "hidden",
        timeout: 4500,
      });
      await page.click("#clipboardMenu");
      await page
        .locator(".textBridge textarea")
        .dispatchEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true });
      assert.ok(await page.locator("#pasteHint").isHidden());
      await page.click('.textBridge button[aria-label="关闭"]');
      console.log(
        "Ctrl+V forwarded intact with expiring canvas-only shortcut hint",
      );
      pressed = [];
      await page.getByRole("button", { name: "⌘", exact: true }).click();
      await page.keyboard.press("s");
      await page.click("#deskOptions");
      await page.getByLabel("直接发送快捷键").selectOption("Tab");
      await page.keyboard.down("Meta");
      await page.locator("#deskOptions").focus();
      await page.keyboard.up("Meta");
      await page.waitForTimeout(200);
      console.log("toolbar + blur releases", pressed);
      assert.deepEqual(pressed, [
        [1, 65515],
        [1, 115],
        [0, 115],
        [0, 65515],
        [1, 65515],
        [1, 65289],
        [0, 65289],
        [0, 65515],
        [1, 65515],
        [0, 65515],
      ]);
    }
    if (mode === "auto") {
      pressed = [];
      const canvas = page.locator("#screen canvas");
      await canvas.focus();
      await page.keyboard.press("Comma");
      await page.keyboard.press("Period");
      await page.keyboard.type("ping");
      await page.waitForTimeout(250);
      assert.deepEqual(direct, ["，", "。"]);
      assert.deepEqual(
        pressed,
        [..."ping"].flatMap((c) => [
          [1, c.charCodeAt(0)],
          [0, c.charCodeAt(0)],
        ]),
      );
      await page.selectOption("#widthMode", "full");
      await page.keyboard.type("ab12, .");
      await page.waitForTimeout(470);
      assert.equal(direct.slice(2).join(""), "ａｂ１２，　．");
      remoteChinese = false;
      await page.selectOption("#widthMode", "native");
      await page.keyboard.press("Comma");
      await page.waitForTimeout(130);
      assert.deepEqual(pressed.slice(-2), [
        [1, 44],
        [0, 44],
      ]);
      await page.click("#quickInput");
      await page.fill(".quickType textarea", "测试中文输入，直接发送。");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".quickType", { state: "hidden" });
      assert.equal(direct.at(-1), "测试中文输入，直接发送。");
      await canvas.hover();
      await page.waitForFunction(
        () => document.querySelector("#screen canvas").style.cursor === "text",
      );
      hint = "pointer";
      await page.mouse.move(450, 300);
      await page.waitForFunction(
        () =>
          document.querySelector("#screen canvas").style.cursor === "pointer",
      );
      pressed = [];
      direct.length = 0;
      await canvas.focus();
      remoteChinese = true;
      await page.keyboard.type("3.14");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Period");
      await page.waitForTimeout(150);
      assert.deepEqual(
        pressed.filter((x) => x[0] === 1).map((x) => x[1]),
        [51, 46, 49, 52, 65363],
      );
      assert.deepEqual(direct, ["。"]);
      await page.selectOption("#widthMode", "unicode");
      await page.keyboard.type("7..");
      await page.waitForTimeout(150);
      assert.deepEqual(direct, ["。", "。"]);
      await page.click("#quickInput");
      await page.selectOption(".quickType select", "unicode");
      await page.fill(".quickType textarea", "价格3.14元.数字７。5");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".quickType", { state: "hidden" });
      assert.equal(direct.at(-1), "价格3.14元。数字７.5");
      console.log(
        "decimal and punctuation in live typing and quick input passed",
      );
      console.log(
        "ordered input, full-width, Chinese/English, quick typing and cursor changes passed",
      );
      for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 780 });
        const bars = await page.evaluate(() => {
          const bar = document.querySelector(".tools");
          return [bar.scrollWidth <= bar.clientWidth + 1, bar.offsetHeight];
        });
        assert.ok(
          bars[0] && bars[1] <= 44,
          "toolbar layout at " + width + "px: " + bars,
        );
        if (process.env.PREVIEW_DIR) {
          await page.screenshot({
            path: process.env.PREVIEW_DIR + "/remote-" + width + ".png",
          });
          await page.click("#deskOptions");
          await page.locator("#deskMetrics summary").click();
          await page.waitForTimeout(100);
          assert.ok(
            await page
              .locator("#deskMenu")
              .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
          );
          await page.screenshot({
            path: process.env.PREVIEW_DIR + "/menu-" + width + ".png",
          });
          await page.locator("#deskMetrics summary").click();
          await page.click("#closeOptions");
        }
      }
      console.log("single-row toolbar passed");
      await page.setViewportSize({width:1280,height:720});
      const handle=page.locator("#deskHandle"), tools=page.locator("#viewer .tools");
      assert(await handle.isHidden()&&await tools.isVisible());
      await page.click("#deskOptions");
      const bars=page.getByLabel("工具栏",{exact:true});
      assert.equal(await bars.inputValue(),"fixed");
      await bars.selectOption("auto");
      await page.waitForSelector("#deskHandle");
      assert(await tools.isHidden());
      await handle.click();assert(await tools.isVisible());
      await page.click("#deskOptions");
      await bars.selectOption("fixed");
      assert(await handle.isHidden()&&await tools.isVisible());
      console.log("Desktop tools default visible and opt-in folding passed");
    }
    if(testingResume){
      const visibility=async hidden=>page.evaluate(hidden=>{
        Object.defineProperty(document,"hidden",{configurable:true,value:hidden});
        document.dispatchEvent(new Event("visibilitychange"));
      },hidden);
      const native=()=>page.waitForFunction(()=>document.querySelector("#nativeTouchStatus")?.textContent.includes("已协商"));
      const drop=async()=>{
        await peer.close();
        await page.waitForSelector("#retryDesk");
      };
      await native();
      await visibility(true);
      await drop();
      await page.waitForTimeout(1500);
      assert.equal(dialects.length,1,"no connection attempts in the background");
      await visibility(false);
      await native();
      assert.deepEqual(dialects,["apple","apple"]);
      console.log("Background disconnect and foreground native renegotiation passed");
      await visibility(true);
      missingDisplay=1;
      await visibility(false);
      await page.waitForFunction(()=>document.querySelector("#nativeTouchStatus")?.textContent.includes("未确认"));
      await page.waitForFunction(()=>document.querySelector("#nativeTouchStatus")?.textContent.includes("已协商"),null,{timeout:4000});
      assert.equal(dialects.length,2,"live socket retained on display refresh");
      await drop();await native();
      assert.equal(dialects.at(-1),"apple");
      console.log("Delayed socket close and missing display on resume passed");
      failInits=2;
      await drop();
      await page.waitForFunction(()=>document.querySelector("#nativeTouchStatus")?.textContent.includes("兼容输入"),null,{timeout:13000});
      assert.deepEqual(dialects.slice(-3),["apple","apple","standard"]);
      await page.click("#deskHandle");
      await page.click("#deskOptions");
      await page.click("#retryNativeTouch");
      await native();
      assert.equal(dialects.at(-1),"apple");
      console.log("Two failed Apple initializations, temporary fallback and explicit retry passed");
      await page.evaluate(()=>localStorage.setItem("mini-native-touch","compat"));
      await visibility(true);await drop();await visibility(false);
      await page.waitForFunction(()=>document.querySelector("#nativeTouchStatus")?.textContent.includes("手动选择"));
      assert.equal(dialects.at(-1),"standard");
      await page.close();
      console.log("Manual compatibility preference retained");
      continue;
    }
    if(mode!=="touch"){
      assert.equal(await page.locator("#touchDock,#touchPointer,.touchViewer").count(),0);
    }
    if(mode==="hybrid"){
      const check=await page.evaluate(async()=>{
        const {mobileClient}=await import("/desktop.mjs");
        const matches=()=>({matches:true}), fine=()=>({matches:false});
        const mac={platform:"MacIntel",maxTouchPoints:5,userAgent:"Macintosh"};
        return [
          mobileClient(),mobileClient(mac,fine),mobileClient(mac,matches),
          mobileClient({...mac,userAgent:"Macintosh Mobile/15E148"},fine),
          mobileClient({userAgentData:{platform:"Android",mobile:false}},fine),
          mobileClient({userAgentData:{platform:"Windows",mobile:false},maxTouchPoints:10},matches),
          mobileClient({platform:"Linux x86_64",maxTouchPoints:2},matches)
        ];
      });
      assert.deepEqual(check,[false,false,true,true,true,false,false]);
      if(await page.isVisible("#closeOptions"))await page.click("#closeOptions");
      await page.setViewportSize({width:810,height:560});
      await page.waitForTimeout(200);
      assert.equal(await page.locator(".touchDesktop").count(),1);
      assert.equal(await page.locator("#touchDock,#touchPointer,.touchViewer").count(),0);
      const canvas=page.locator("#screen canvas");
      const box=await canvas.boundingBox(), x=box.x+box.width/2,y=box.y+box.height/2;
      const cdp=await page.context().newCDPSession(page);
      const gesture=(type,...pts)=>cdp.send("Input.dispatchTouchEvent",{type,touchPoints:pts.map(([x,y],id)=>({x,y,id}))});
      wheels=[];
      await gesture("touchStart",[x-30,y],[x+30,y]);
      await gesture("touchMove",[x-90,y],[x+90,y]);await gesture("touchEnd");
      await page.waitForTimeout(120);
      assert.equal((await canvas.boundingBox()).width,box.width);
      assert.deepEqual(wheels,[]);
      await page.touchscreen.tap(x,y);await page.waitForTimeout(100);
      assert.deepEqual(wheels,[1,0]);
      wheels=[];
      await gesture("touchStart",[x,y]);await gesture("touchMove",[x,y-45]);await gesture("touchEnd");
      await page.waitForTimeout(150);assert(wheels.includes(16));
      await page.click("#leave");assert.equal(await page.locator(".touchDesktop,#touchNote").count(),0);
      console.log("Touch laptop: desktop toolbar, no mobile pointer or pinch zoom, tap and swipe passed");
    }
    if (mode === "touch" && !mbps) {
      // Show the repository's fictional demo in previews only, after the
      // frame checksum has been recorded. Do not capture a real desktop.
      if (process.env.PREVIEW_DIR) {
        await page.evaluate(
          async (src) => {
            const el = document.querySelector("#screen canvas");
            const demo = new Image();
            demo.src = src;
            await demo.decode();
            el.getContext("2d").drawImage(
              demo,
              0,
              0,
              el.width,
              (el.width * demo.height) / demo.width,
            );
          },
          "data:image/png;base64," +
            fs.readFileSync("docs/dashboard.png").toString("base64"),
        );
      }
      const dock = page.locator("#touchDock");
      await dock.waitFor({state:"attached"});
      const cdp = await page.context().newCDPSession(page);
      const fingers = (type, ...points) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: points.map(([x, y], id) => ({ x, y, id })),
        });
      const tap = (key) => page.tap('[data-tap="' + key + '"]');
      const wait = () => page.waitForTimeout(100);
      const preview = async (id) => {
        if (process.env.PREVIEW_DIR)
          await page.screenshot({
            path: process.env.PREVIEW_DIR + "/touch-" + id + ".png",
          });
      };
      for (const [width, height] of [
        [320, 640],
        [844, 390],
        [440, 956],
        [390, 844],
      ]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(300);
        const handle=page.locator("#deskHandle"),tools=page.locator("#viewer .tools");
        if(width>height){
          assert(await handle.isVisible());
          await preview("landscape-hidden");
          assert(await dock.isHidden()&&await tools.isHidden());
          assert.equal(await handle.getAttribute("aria-expanded"),"false");
          const before=await page.locator("#screen canvas").boundingBox();
          assert(before.height>=height-2);
          if(iosHome)console.log("Standalone landscape uses all available height");
          if(iosHome){
            const rotate=angle=>page.evaluate(angle=>{
              Object.defineProperty(window,"orientation",{configurable:true,value:angle});
              Object.defineProperty(window.screen,"width",{configurable:true,value:390});
              Object.defineProperty(window.screen,"height",{configurable:true,value:844});
              window.dispatchEvent(new Event("orientationchange"));
            },angle);
            const dragTo=async(x,y)=>{
              const box=await handle.boundingBox();
              await fingers("touchStart",[box.x+22,box.y+22]);
              await fingers("touchMove",[x,y]);await fingers("touchEnd");await wait();
              return handle.boundingBox();
            };
            await rotate(90);
            assert((await handle.boundingBox()).x>=62);
            await rotate(-90);
            assert.equal((await handle.boundingBox()).x,0);
            const bottom=await dragTo(width-5,height-5);
            assert.equal(bottom.x+bottom.width,width);
            assert(Math.abs(bottom.y+bottom.height-height)<.1);
            await handle.tap();await wait();
            assert((await handle.boundingBox()).y+44<height-40);
            await handle.tap();await wait();
            assert(Math.abs((await handle.boundingBox()).y+44-height)<.1);
            const top=await dragTo(8,5);
            assert.equal(top.y,0);assert.equal(top.x,0);
            const island=await dragTo(width-5,height/2);
            assert(island.x+44<=width-62);
            await rotate(90);
            assert.equal((await handle.boundingBox()).x+44,width);
            const middle=await dragTo(312,180);
            assert(Math.abs(middle.x+22-312)<1&&Math.abs(middle.y+22-180)<1);
            const gutter=await dragTo(39,82);
            assert(Math.abs(gutter.x+22-39)<1&&gutter.x+44<before.x);
            console.log("Free placement on canvas and gutter, edge travel and island avoidance passed");
          }
          const f=await handle.boundingBox();
          await fingers("touchStart",[f.x+22,f.y+22]);
          await fingers("touchMove",[width-60,150]);
          await fingers("touchEnd");await wait();
          assert((await handle.boundingBox()).x>width/2&&await tools.isHidden());
          const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem("mini-bars-mobile-position")));
          assert(Math.abs(saved.x-(width-60)/width)<.002&&Math.abs(saved.y-150/height)<.002);
          await page.waitForFunction(()=>Number(getComputedStyle(document.getElementById("deskHandle")).opacity)<.24);
          await preview("faded");
          await handle.tap();await page.waitForTimeout(170);
          assert.equal(await handle.evaluate(el=>getComputedStyle(el).opacity),"1");
          assert(await tools.isVisible()&&await dock.isVisible());
          assert.deepEqual(await page.locator("#screen canvas").boundingBox(),before);
          await page.tap("#deskOptions");
          const menu=page.locator("#deskMenu"),rect=await menu.boundingBox();
          const swipeMenu=async distance=>{
            const x=rect.x+12,y=rect.y+rect.height*(distance>0?.24:.78);
            await fingers("touchStart",[x,y]);
            for(let i=1;i<=8;i++)await fingers("touchMove",[x,y+distance*i/8]);
            await fingers("touchEnd");await wait();
          };
          await swipeMenu(120);
          assert.equal(await menu.evaluate(m=>m.scrollTop),0);
          await swipeMenu(-130);
          assert(await menu.evaluate(m=>m.scrollTop>0));
          await menu.evaluate(m=>{m.scrollTop=m.scrollHeight});
          await swipeMenu(-100);
          assert(await page.evaluate(()=>scrollY===0&&scrollX===0&&
            getComputedStyle(document.body).position==="fixed"&&getComputedStyle(document.documentElement).overflow==="hidden"));
          assert.deepEqual(await page.locator("#screen canvas").boundingBox(),before);
          if(apple==="native"){
            await page.waitForTimeout(5100);
            assert(await menu.isVisible());
          }
          await page.tap("#closeOptions");
          if(apple==="native"){
            await page.waitForSelector("#viewer.barsFolded",{timeout:6500});
            assert(await tools.isHidden()&&await dock.isHidden());
            await handle.tap();
          }
          await handle.tap();assert(await tools.isHidden());
          await handle.tap();assert(await tools.isVisible());
          console.log("Landscape floating control, stable canvas and contained menu scrolling passed");
        }else{
          assert(await handle.isHidden()&&await dock.isVisible()&&await tools.isVisible());
        }
        const dims = await page.evaluate(() =>
          [".tools", "#touchDock", "#screen canvas"].map((sel) => {
            const el = document.querySelector(sel),
              b = el.getBoundingClientRect();
            return [
              el.scrollWidth <= el.clientWidth + 1,
              b.left >= -1,
              b.right <= innerWidth + 1,
              b.bottom <= innerHeight + 1,
              b.height,
            ];
          }),
        );
        if(iosHome){
          const keys=await dock.locator(".touchActions").boundingBox();
          if(width>height)assert(height-keys.y-keys.height<18);
          else {
            const expected=Math.min(42,Math.max(28,width*.1));
            assert(Math.abs(height-keys.y-keys.height-expected)<.5);
            console.log("Portrait",width,height,"dock clearance",height-keys.y-keys.height);
            await page.tap("#full");
            await page.waitForSelector("#viewer.browserFull");
            assert(await dock.evaluate(el=>parseFloat(getComputedStyle(el).paddingBottom)<18));
            await page.tap("#full");
            await page.waitForSelector("#viewer.browserFull",{state:"detached"});
            assert(await dock.evaluate(el=>parseFloat(getComputedStyle(el).paddingBottom)>=18));
            console.log("Standalone portrait inset and fullscreen exemption passed");
          }
        }
        console.log("touch layout", width, dims);
        await preview(width);
        if(width>height){
          const full=page.locator("#full");
          await full.tap();
          await page.waitForFunction(()=>document.fullscreenElement===document.getElementById("viewer"));
          assert.equal(await full.getAttribute("aria-pressed"),"true");
          assert(await dock.isVisible());
          await full.tap();
          await page.waitForFunction(()=>!document.fullscreenElement);
          assert.equal(await full.getAttribute("aria-pressed"),"false");
          // Safari without element fullscreen should explain the limitation,
          // never replace the interactive viewer with a native video player.
          await page.evaluate(()=>{
            Object.defineProperty(document,"fullscreenEnabled",{configurable:true,value:false});
            Object.defineProperty(document,"webkitFullscreenEnabled",{configurable:true,value:false});
          });
          if(iosHome){
            await page.evaluate(()=>document.dispatchEvent(new Event("fullscreenchange")));
            assert(await full.isHidden());
          }else{
            await full.tap();
            assert.match(await page.innerText("#touchNote"),/iPhone Safari 不支持网页全屏.*添加到主屏幕/);
          }
          await page.evaluate(()=>{
            // Model a WebKit-only browser, including asynchronous state events.
            Object.defineProperty(document,"webkitFullscreenElement",{configurable:true,writable:true,value:null});
            Object.defineProperty(document,"webkitFullscreenEnabled",{configurable:true,value:true});
            const change=element=>{
              document.webkitFullscreenElement=element;
              document.dispatchEvent(new Event("webkitfullscreenchange"));
            };
            document.getElementById("viewer").webkitRequestFullscreen=function(){change(this)};
            document.webkitExitFullscreen=()=>change(null);
            document.dispatchEvent(new Event("webkitfullscreenchange"));
          });
          await full.tap();assert.equal(await full.getAttribute("aria-pressed"),"true");
          await full.tap();assert.equal(await full.getAttribute("aria-pressed"),"false");
          await page.evaluate(()=>{
            delete document.fullscreenEnabled;
            delete document.webkitFullscreenElement;
            delete document.webkitFullscreenEnabled;
            delete document.webkitExitFullscreen;
            delete document.getElementById("viewer").webkitRequestFullscreen;
          });
          console.log("Landscape native fullscreen entry, exit, unavailable API passed");
        }
        for (const row of dims)
          assert.ok(row.slice(0, 4).every(Boolean) && row[4] > 30);
      }
      const c = await page.locator("#screen canvas").boundingBox();
      const pad = await page.locator("#touchPad").boundingBox();
      wheels = [];
      if(apple==="native"){
        await page.waitForFunction(()=>document.querySelector("#nativeTouchStatus")?.textContent.includes("已协商"));
        const x=c.x+c.width*.5,y=c.y+c.height*.5;
        await fingers("touchStart",[x-50,y],[x+50,y]);
        await fingers("touchMove",[x-75,y],[x+75,y]);
        await fingers("touchEnd");await wait();
        assert(!wheels.length&&!direct.length);
        assert(reports.some(f=>f[21]===2&&f[23]===192&&f[28]===193));
        assert(reports.every(f=>f.length===78&&f.readUInt32LE(14)===77&&f[20]===9));
        assert(reports.at(-1)[23]<32);
        assert.equal((await page.locator("#screen canvas").boundingBox()).width,c.width);
        await fingers("touchStart",[x,y]);await fingers("touchCancel");await wait();
        assert((reports.at(-1)[76]&64)!==0);
        const arrow=page.locator("#touchPointer"), screenCanvas=page.locator("#screen canvas");
        const cursorStyle=()=>screenCanvas.evaluate(el=>el.style.cursor);
        const px=Math.floor(c.x+c.width*.3),py=Math.floor(c.y+c.height*.65);
        await page.touchscreen.tap(px,py);await wait();
        assert(await arrow.isHidden());
        assert.equal(await cursorStyle(),"none");
        assert.deepEqual(wheels,[]);
        await fingers("touchStart",[100,pad.y+70]);await wait();
        const location=await arrow.boundingBox();
        assert(location&&Math.abs(location.x+2-px)<2&&Math.abs(location.y+2-py)<2);
        assert(Math.abs(lastPointer[0]-(px-c.x)*W/c.width)<12);
        assert(Math.abs(lastPointer[1]-(py-c.y)*H/c.height)<12);
        assert.deepEqual(wheels,[0]);
        await fingers("touchMove",[120,pad.y+78]);await fingers("touchEnd");await wait();
        assert((await arrow.boundingBox()).x>location.x+15);
        await page.touchscreen.tap(px,py);await wait();
        assert(await arrow.isHidden());
        const mx=Math.floor(x+32),my=Math.floor(y-26);
        await page.mouse.move(mx,my);await wait();
        assert(await arrow.isHidden());
        assert.notEqual(await cursorStyle(),"none");
        assert(Math.abs(lastPointer[0]-(mx-c.x)*W/c.width)<12);
        assert(Math.abs(lastPointer[1]-(my-c.y)*H/c.height)<12);
        await tap("surface");await wait();
        const afterMouse=await arrow.boundingBox();
        assert(afterMouse&&Math.abs(afterMouse.x+2-mx)<2&&Math.abs(afterMouse.y+2-my)<2);
        await tap("surface");await wait();
        assert(await arrow.isHidden());
        await page.touchscreen.tap(px,py);await wait();
        assert(await arrow.isHidden());
        assert.equal(await cursorStyle(),"none");
        console.log("Native touch, relative pad, physical mouse and pointer restoration passed");
        wheels=[];
        await page.click("#deskOptions");
        await page.selectOption('select[aria-label="触摸输入"]',"compat");
        console.log("Apple native reports, multiple contacts, cancel and fallback passed");
      }else if(apple){
        assert.match(await page.textContent("#nativeTouchStatus"),/兼容输入/);
        console.log("Apple fallback",apple);
      }
      const n=reports.length;
      await page.touchscreen.tap(c.x + c.width / 4, c.y + c.height / 2);
      await wait();assert.equal(reports.length,n);
      await wait();
      assert.deepEqual(wheels, [1, 0]);
      assert.ok(
        Math.abs(lastPointer[0] - W / 4) < 10 &&
          Math.abs(lastPointer[1] - H / 2) < 10,
      );
      // Only the fixture RFB socket receives these gestures.
      wheels=[];
      await fingers("touchStart",[145,160]);await fingers("touchMove",[145,98]);await fingers("touchEnd");await wait();
      const pixels=direct.pop();
      assert(pixels.op==="scroll" && pixels.dy<0 && pixels.dx===0 && !wheels.includes(1));
      wheels=[];
      await fingers("touchStart",[145,160]);await fingers("touchMove",[145,98]);await fingers("touchEnd");await wait();
      assert(wheels.includes(16)&&!wheels.includes(1));
      wheels=[];
      await fingers("touchStart",[118,154],[174,154]);await fingers("touchEnd");await wait();
      assert.deepEqual(wheels,[4,0]);
      wheels=[];
      await fingers("touchStart",[126,145]);await page.waitForTimeout(510);
      await fingers("touchMove",[176,166]);await fingers("touchEnd");await wait();
      assert(wheels[0]===1&&wheels.at(-1)===0&&!wheels.includes(4));
      await tap("surface");
      assert.equal(await page.textContent('[data-tap="surface"]'),"指针");
      wheels=[];
      await fingers("touchStart",[126,145]);await fingers("touchMove",[178,169]);await fingers("touchEnd");await wait();
      assert(!wheels.includes(1)&&!wheels.includes(16));
      await tap("surface");
      console.log("Direct swipe, two-finger secondary click, hold-to-drag and relative mode passed");
      await tap("secondary");
      await wait();
      assert.deepEqual(wheels.slice(-2), [4, 0]);
      await fingers("touchStart", [165, 155]);
      await page.waitForTimeout(570);
      await fingers("touchEnd");
      await wait();
      assert.deepEqual(wheels.slice(-2), [4, 0]);
      wheels = [];
      await tap("drag");
      await fingers("touchStart", [90, pad.y + 160]);
      await fingers("touchMove", [126, pad.y + 161]);
      await fingers("touchEnd");
      await tap("drag");
      await wait();
      assert.ok(wheels[0] === 1 && wheels.length >= 3 && wheels.at(-1) === 0);
      const swipe = async (speed, fromY, distance, drift=0) => {
        await page.click("#deskOptions");
        await page.getByLabel("滚轮速度").selectOption(String(speed));
        wheels = [];
        await fingers("touchStart", [140,fromY], [200,fromY]);
        await fingers("touchMove", [140+drift,fromY-distance], [200+drift,fromY-distance]);
        await fingers("touchEnd");
        await page.waitForTimeout(250);
        assert.ok(!wheels.includes(1));
        return wheels.slice();
      };
      const low = await swipe(12,pad.y+170,60);
      const normal = await swipe(24,pad.y+170,60);
      const high = await swipe(128,pad.y+170,60);
      console.log("60px two-finger scroll ticks at 12/24/128", [low,normal,high].map(x=>x.length/2));
      const ticks = (steps,bit=16) => Array.from({length:steps},()=>[bit,0]).flat();
      assert.deepEqual(low,ticks(10));
      assert.deepEqual(normal,ticks(21));
      assert.deepEqual(high,ticks(115));
      assert.deepEqual(await swipe(128,pad.y+130,-20,1),ticks(38,8));
      assert.deepEqual(await swipe(128,c.y+c.height/2,40),ticks(76));
      // Slow parallel motion must not be mistaken for a pinch or a tap.
      wheels=[];
      await fingers("touchStart",[140,pad.y+130],[200,pad.y+130]);
      for (let i=1;i<=6;i++)
        await fingers("touchMove",[140,pad.y+130-i],[200,pad.y+130-i]);
      await fingers("touchEnd");
      await wait();
      assert.deepEqual(wheels,ticks(11));
      console.log("Touch pad, direct screen, reversal, axis jitter and fine motion passed");
      await fingers("touchStart", [125, 156], [255, 156]);
      await fingers("touchMove", [55, 156], [325, 156]);
      await fingers("touchEnd");
      await wait();
      assert.ok(
        (await page.locator("#screen canvas").boundingBox()).width >
          c.width * 1.9,
      );
      await tap("zoom");
      await wait();
      assert.ok(
        Math.abs(
          (await page.locator("#screen canvas").boundingBox()).width - c.width,
        ) < 3,
      );
      await tap("drag");
      await fingers("touchStart", [110, pad.y + 110]);
      await fingers("touchCancel");
      await wait();
      assert.equal(wheels.at(-1), 0);
      pressed = [];
      await tap("keyboard");
      await wait();
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        "touchInput",
      );
      await page.keyboard.insertText("x");
      await page.keyboard.press("Backspace");
      await cdp.send("Input.imeSetComposition", {
        text: "zhong",
        selectionStart: 5,
        selectionEnd: 5,
      });
      await cdp.send("Input.insertText", { text: "中" });
      await tap("enter");
      await tap("cmd");
      await page.keyboard.insertText("a");
      await wait();
      console.log("mobile keys", pressed, direct);
      assert.deepEqual(
        pressed.filter((v) => v[0] === 1).map((v) => v[1]),
        [120, 65288, 65293, 65515, 97],
      );
      assert.equal(direct.join(""), "中");
      await page.setViewportSize({ width: 390, height: 458 });
      await wait();
      await preview("typing");
      await tap("done");
      await wait();
      assert.ok(await page.locator("#touchInput").isHidden());
      await page.tap("#deskOptions");
      await wait();
      await preview("options");
      await page.tap("#closeOptions");
      await page.tap("#leave");
      assert.equal(await dock.count(), 0);
      assert.equal(await page.locator("#deskHandle").count(),0);
      assert(!(await page.getAttribute('meta[name="viewport"]',"content")).includes("viewport-fit=cover"));
      assert(await page.evaluate(()=>getComputedStyle(document.body).position!=="fixed"));
      if(iosHome){
        await page.waitForFunction(()=>location.pathname!=="/desktop");
        await page.setViewportSize({width:956,height:440});
        // Recreate the viewer in the same browser. The previous nodes are gone.
        await page.evaluate(()=>{
          localStorage.removeItem("mini-native-touch");
          history.pushState({fromPage:true},"",document.getElementById("desktop").href);
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        const restored=page.locator("#deskHandle");
        await restored.waitFor();
        const b=await restored.boundingBox();
        assert(Math.abs((b.x+b.width/2)/956-784/844)<.002&&Math.abs((b.y+b.height/2)/440-150/390)<.002);
        await fingers("touchStart",[b.x+22,b.y+22]);
        await fingers("touchMove",[65,250]);
        await fingers("touchCancel");await wait();
        assert.deepEqual(await restored.boundingBox(),b);
        await preview("restored");
        console.log("Free relative position and cancelled drag verified after reconnect");
      }
      console.log(
        "touch pointer, right click, drag/cancel, scroll, zoom, IME, keyboard and disconnect passed",
      );
    }

    await page.close();
  }
  for (const hash of hashes) assert.equal(hash, hashes[0]);
  console.log("full canvas identical");
} finally {
  await browser.close();
}
