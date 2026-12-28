import { mediaBridge } from "../app/clipboard.mjs";
import fs from "node:fs";
import child from "node:child_process";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
// Started only by check-clean.sh using disposable credentials and a private clipboard.
const root = process.cwd();
assert.match(
  fs.readFileSync(".env", "utf8"),
  /^COMPOSE_PROJECT_NAME=mini-check-\d+$/m,
);
assert.ok(
  fs
    .readFileSync("local/test.yaml", "utf8")
    .includes("host.docker.internal:127.0.0.1"),
);
assert.match(process.argv[3], /^127\.0\.0\.1:\d+$/);
const url = "https://" + process.argv[3];
const helper = child.spawn(process.argv[2], [root, "--test", "--test-trust"], {
  stdio: "inherit",
});
const keyboard = child.spawn(
  root + "/bin/test-input",
  [root, "--test", "--text-input"],
  { stdio: "inherit" },
);
const b = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: [
    "--no-proxy-server",
    "--disable-background-networking",
    "--mute-audio",
  ],
});
try {
  const p = await b.newPage({
    ignoreHTTPSErrors: true,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 1360, height: 850 },
  });
  // Isolate the client clipboard too. Never touch the test runner's general
  // pasteboard, even if Chrome has a persistent clipboard grant.
  await p.addInitScript(() => {
    const RealSocket = window.WebSocket;
    window.WebSocket = new Proxy(RealSocket, {
      construct(target, args) {
        const socket = new target(...args);
        if (socket.url.includes("/vnc/")) window.fixtureSocket = socket;
        return socket;
      },
    });
    const board = (window.testBoard = Object.assign(new EventTarget(), {
      text: "initial local",
      reads: 0,
      writes: 0,
      blocked: false,
      png: null,
      async read() {
        this.reads++;
        if (this.blocked) throw new DOMException("blocked", "NotAllowedError");
        if (this.png)
          return [
            new ClipboardItem({
              "image/png": this.png,
              "text/plain": new Blob(["not to sync"], { type: "text/plain" }),
            }),
          ];
        return [
          new ClipboardItem({
            "text/plain": new Blob([this.text], { type: "text/plain" }),
          }),
        ];
      },
      async write(items) {
        if (this.blocked) throw new DOMException("blocked", "NotAllowedError");
        this.png = await items[0].getType("image/png");
      },
      async writeText(value) {
        this.text = value;
        this.writes++;
        this.dispatchEvent(new Event("clipboardchange"));
      },
    }));
    Object.defineProperty(navigator, "clipboard", { value: board });
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (desc) =>
      desc.name === "clipboard-read"
        ? Promise.resolve({ state: "granted" })
        : query(desc);
  });
  p.setDefaultTimeout(16000);
  p.on("pageerror", (e) => console.log("page", e.message));
  p.on("console", (m) => console.log(m.text().slice(0, 110)));
  p.on("response", (r) => {
    if (r.status() >= 400)
      console.log(r.status(), new URL(r.url()).pathname.split("/")[1]);
  });
  await p.route("**/health", async (r) => {
    await new Promise((resolve) => setTimeout(resolve, 95));
    await r.continue();
  });
  p.on("dialog", (d) => {
    console.log(d.message());
    d.dismiss();
  });
  let ordered = 0;
  p.on("websocket", (ws) =>
    ws.on("framesent", (e) => {
      if (typeof e.payload === "string") ordered++;
    }),
  );
  const noAuth = await p.request.post(url + "/clipboard/image", {
    headers: { Origin: url, "Content-Type": "image/png" },
    data: Buffer.from("bad"),
  });
  assert.equal(noAuth.status(), 403);
  const macLogin = async () => {
    await p.click("#password");
    await p.fill("#password", "mock");
    await p.press("#password", "Enter");
    await p.waitForSelector("#clipboardMenu");
  };
  const remember = [];
  const selection = () =>
    p.locator('select[aria-label="画面传输"]').inputValue();
  const preference = () =>
    p.evaluate(() => localStorage.getItem("mini-desktop-transport-v2"));
  p.on("response", async (res) => {
    if (
      res.url().endsWith("/video") &&
      res.request().postDataJSON().op === "start" &&
      res.ok()
    )
      remember.push((await res.json()).approved);
  });
  await p.route("**/video", (r) =>
    r.continue({
      postData: JSON.stringify({
        ...r.request().postDataJSON(),
        prior: true,
        screenApproved: true,
      }),
    }),
  );
  await p.goto(url + "/desktop");
  await p.click("#secret");
  await p.fill(
    "#secret",
    fs.readFileSync(root + "/secrets/access.txt", "utf8").trim(),
  );
  await p.evaluate(() =>
    localStorage.setItem("mini-desktop-transport-v2", "vnc"),
  );
  await p.click("#gate button");
  await p.check("#resumeMac");
  await macLogin();
  await p.evaluate(() => window.fixtureSocket.close());
  await p.waitForSelector("#retryDesk");
  await p.waitForSelector("#clipboardMenu");
  assert.equal(await p.locator("#auth").isVisible(), false);
  assert.equal(
    await p.evaluate(
      () =>
        Object.values(localStorage).includes("mock") ||
        Object.values(sessionStorage).includes("mock"),
    ),
    false,
  );
  console.log("Interrupted WebSocket reconnected with page-only opt-in");

  await p.waitForTimeout(1600);
  assert.equal(await selection(), "vnc");
  assert.equal(await preference(), "vnc");
  console.log(await p.locator("#streamStats").textContent());
  const unauth = await p.request.post(url + "/desktop-file", {
    headers: {
      Origin: url,
      "Content-Type": "application/octet-stream",
      "X-Transfer": "list",
      "X-Desktop": "invalid",
    },
  });
  assert.equal(unauth.status(), 403);
  const shared = root + "/clip-ipc/files/";
  const example = Buffer.alloc(500000, 91);
  const name = "报告 01.txt";
  fs.writeFileSync(shared + "outgoing/" + name, example);
  fs.symlinkSync("/etc/hosts", shared + "outgoing/ignored");
  await p.waitForFunction(
    () =>
      document.querySelector("#sharePanel [data-speaker]")?.hidden === false,
  );
  await p.click("#shareTools");
  await p.waitForSelector("#sharePanel [data-list] button");
  assert.equal(await p.locator("[data-list] .shareLine").count(), 1);
  const downloaded = p.waitForEvent("download");
  await p.click("#sharePanel [data-list] button");
  assert.deepEqual(fs.readFileSync(await (await downloaded).path()), example);
  for (const i of [0, 1]) {
    const saved = i ? "报告 01 (1).txt" : name;
    const upload = p.waitForResponse(
      (r) =>
        r.url().endsWith("/desktop-file") &&
        r.request().headers()["x-transfer"] === "upload",
    );
    await p.setInputFiles("#sharePanel input[type=file]", {
      name,
      mimeType: "text/plain",
      buffer: example,
    });
    const response = await upload;
    assert.equal(response.status(), 200, await response.text());
    assert.deepEqual(fs.readFileSync(shared + "received/" + saved), example);
    await p.waitForSelector("[data-job]", { state: "hidden" });
  }
  for (const width of [390, 1360]) {
    await p.setViewportSize({ width, height: 810 });
    assert.ok(
      await p.evaluate(() => {
        const el = document.getElementById("sharePanel");
        return (
          el.scrollWidth <= el.clientWidth + 1 &&
          document.querySelector("#leave").getBoundingClientRect().right <=
            innerWidth + 1
        );
      }),
    );
    if (process.env.PREVIEW_DIR)
      await p.screenshot({
        path: process.env.PREVIEW_DIR + "/" + width + ".png",
      });
  }
  console.log(
    "Authorized file send, receive, link filtering and name collision passed",
  );
  // Never ask the host for microphone access, even on Chrome versions
  // which consult OS permissions before enabling fake media devices.
  await p.evaluate(() => {
    window.testMicCalls = 0;
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async (opts) => {
        if (opts.video !== false || !opts.audio)
          throw Error("unexpected device request");
        window.testMicCalls++;
        const ctx = (window.testCtx = new AudioContext());
        const destination = ctx.createMediaStreamDestination(),
          tone = ctx.createOscillator();
        tone.connect(destination);
        tone.start();
        await ctx.resume();
        window.testTrack = destination.stream.getAudioTracks()[0];
        return destination.stream;
      },
    });
  });
  for (const k of ["sound", "mic"]) {
    assert.equal(await p.evaluate(() => testMicCalls), 0);
    await p.click('[data-tab="' + k + '"]');
    const btn = '[data-voice="' + k + '"]';
    await p.click(btn);
    await p.waitForFunction(
      (sel) =>
        document.querySelector(sel).getAttribute("aria-pressed") === "true",
      btn,
    );
    assert.equal(await p.locator("#sharePanel").isVisible(), false);
    await p.click("#shareTools");
    if (k === "mic")
      await p.waitForFunction(() =>
        document
          .querySelector("#sharePanel [role=status]")
          .textContent.includes("Mac 正在接收音频"),
      );
    await p.click(btn);
    await p.waitForFunction(
      (sel) =>
        document.querySelector(sel).getAttribute("aria-pressed") === "false",
      btn,
    );
    await p.waitForTimeout(300);
  }
  assert.deepEqual(
    await p.evaluate(() => [testMicCalls, testTrack.readyState]),
    [1, "ended"],
  );
  await p.evaluate(() => testCtx.close());
  await p.click("#sharePanel [data-close]");
  console.log(
    "Independent system sound and mock browser microphone toggles passed",
  );
  const badClip = await p.request.post(url + "/clipboard/desktop", {
    headers: { Origin: url },
    data: { op: "clipRead", session: "0".repeat(64) },
  });
  assert.equal(badClip.status(), 401);
  assert.equal(
    await p.evaluate(async () => {
      const res = await fetch("/clipboard/desktop", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer cookie",
        },
        body: JSON.stringify({ op: "clipRead", session: "0".repeat(64) }),
      });
      return res.status;
    }),
    403,
  );
  assert.equal(await p.evaluate(() => testBoard.reads), 0);
  await p.click("#clipboardMenu");
  await p.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 1050;
    c.height = 800;
    const ctx = c.getContext("2d");
    const pix = ctx.createImageData(1050, 800);
    for (let i = 0; i < pix.data.length; i += 4) {
      pix.data[i] = Math.random() * 255;
      pix.data[i + 1] = i % 235;
      pix.data[i + 2] = 43;
      pix.data[i + 3] = 255;
    }
    ctx.putImageData(pix, 0, 0);
    window.expectedPixels = c.toDataURL();
    const file = new File(
      [await new Promise((ok) => c.toBlob(ok))],
      "test.png",
      { type: "image/png" },
    );
    const d = new DataTransfer();
    d.items.add(file);
    document
      .querySelector(".textBridge textarea")
      .dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, clipboardData: d }),
      );
  });
  await p.waitForSelector(".clipPreview img");
  await p.click('[data-action="write"]');
  await p.waitForFunction(() =>
    document.querySelector(".textBridge small").textContent.includes("已写入"),
  );
  console.log("private PNG >128K success");
  const media = mediaBridge({
    dir: root + "/clip-ipc",
    secret: root + "/secrets/clip.key",
  });
  const request = (op, change, text) =>
    media({ session: "a".repeat(64), op, change, text });
  const imageStamp = (await request("clipStamp")).change;
  const imagePoll = await request("clipPoll", imageStamp - 1);
  assert.ok(imagePoll.skipped && !imagePoll.text && !imagePoll.image);
  await p.click('[data-action="clear"]');
  await p.click('[data-action="read"]');
  await p.waitForSelector(".clipPreview img");
  await p.click('[data-action="local"]');
  await p.waitForFunction(() => testBoard.png?.size > 128 * 1024);
  assert.equal(
    await p.evaluate(async () => {
      const image = await createImageBitmap(testBoard.png);
      const c = document.createElement("canvas");
      c.width = image.width;
      c.height = image.height;
      c.getContext("2d").drawImage(image, 0, 0);
      return c.toDataURL() === expectedPixels;
    }),
    true,
  );
  await p.evaluate(() => (testBoard.blocked = true));
  await p.click('[data-action="local"]');
  await p.waitForFunction(() =>
    document
      .querySelector(".textBridge [role=status]")
      .textContent.includes("下载 PNG"),
  );
  const pngFile = p.waitForEvent("download");
  await p.click('[data-action="save"]');
  assert.ok(fs.statSync(await (await pngFile).path()).size > 128 * 1024);
  if (process.env.PREVIEW_DIR)
    await p.screenshot({ path: process.env.PREVIEW_DIR + "/clip-image.png" });
  await p.click('[data-action="clear"]');
  console.log(
    "Mac to browser PNG pixels match, denied permission download passed",
  );
  await p.evaluate(() => {
    testBoard.blocked = false;
    testBoard.png = null;
  });
  const toggle = p.locator("[data-sync]");
  assert.equal(await toggle.isChecked(), false);
  const base = await request("clipPush", imageStamp, "initial Mac");
  assert.ok(base.ok);
  assert.equal((await request("clipPush", imageStamp, "stale")).ok, false);
  await toggle.check();
  const waitNote = (t) =>
    p.waitForFunction(
      (t) => document.querySelector("[data-sync-note]").textContent.includes(t),
      t,
    );
  await waitNote("同步已开启");
  assert.equal((await request("clipRead")).text, "initial Mac");
  assert.equal(await p.evaluate(() => testBoard.text), "initial local");
  await p.evaluate(() => {
    testBoard.text = "本机换行\r\n♻";
    testBoard.dispatchEvent(new Event("clipboardchange"));
  });
  await waitNote("本机 → Mac");
  const remote = await request("clipRead");
  assert.equal(remote.text, "本机换行\r\n♻");
  await request("clipPush", remote.change, "来自 Mac 🐳");
  await waitNote("Mac → 本机");
  assert.equal(await p.evaluate(() => testBoard.text), "来自 Mac 🐳");
  await p.waitForTimeout(1350);
  assert.equal(await p.evaluate(() => testBoard.writes), 1);
  if (process.env.PREVIEW_DIR)
    await p.screenshot({ path: process.env.PREVIEW_DIR + "/clip-sync.png" });
  await p.evaluate(() => {
    window.focused = false;
    document.hasFocus = () => window.focused;
    window.dispatchEvent(new Event("blur"));
  });
  const paused = await p.evaluate(() => testBoard.reads);
  await p.waitForTimeout(1250);
  assert.equal(await p.evaluate(() => testBoard.reads), paused);
  const stamp = await request("clipStamp");
  await request("clipPush", stamp.change, "Mac simultaneous");
  await p.evaluate(() => {
    testBoard.text = "local simultaneous";
    window.focused = true;
    window.dispatchEvent(new Event("focus"));
  });
  await waitNote("两端剪贴板");
  assert.equal(await toggle.isChecked(), false);
  assert.equal((await request("clipRead")).text, "Mac simultaneous");
  assert.equal(await p.evaluate(() => testBoard.text), "local simultaneous");
  await toggle.check();
  await waitNote("同步已开启");
  await p.evaluate(() => {
    testBoard.png = new Blob(["example"], { type: "image/png" });
    testBoard.dispatchEvent(new Event("clipboardchange"));
  });
  await waitNote("已跳过");
  assert.equal((await request("clipRead")).text, "Mac simultaneous");
  await toggle.uncheck();
  const stopped = await p.evaluate(() => testBoard.reads);
  await p.waitForTimeout(1200);
  assert.equal(await p.evaluate(() => testBoard.reads), stopped);
  await p.evaluate(() => (testBoard.blocked = true));
  await toggle.click();
  await waitNote("浏览器拒绝");
  assert.equal(await toggle.isChecked(), false);
  console.log(
    "Sync baseline, both directions, focus, clipboard conflict, no echo and permission denial passed",
  );

  await p.evaluate(() => {
    delete document.hasFocus;
    testBoard.png = null;
    testBoard.blocked = false;
  });
  await p.click('.textBridge button[aria-label="关闭"]');
  await p.click("#deskOptions");
  await p.selectOption("#widthMode", "unicode");
  await p.focus("#screen canvas");
  await p.keyboard.type("a,b!c.");
  await p.waitForTimeout(500);
  assert.equal(ordered, 3);
  await p.waitForFunction(
    () => document.getElementById("state").innerText === "已连接",
    null,
    { timeout: 3000 },
  );
  console.log("ordered WS", ordered, await p.locator("#state").innerText());
  // The mobile transfer test above leaves a 765px video viewport. Give automatic promotion room.
  await p.setViewportSize({width:1680,height:1050});
  await p.click("#deskOptions");
  await p.getByLabel("画面传输").selectOption("rtc");
  await p.waitForTimeout(2200);
  console.log(
    "video",
    await p.locator(".mediaInfo").textContent(),
    await p.locator("#streamStats").textContent(),
  );
  await p.waitForFunction(
    () =>
      document.querySelector(".wanVideo")?.currentTime > 1 &&
      !document.querySelector(".wanVideo").hasAttribute("data-pending"),
  );
  // Exercise the receiver policy separately from the real decoder below.
  const heights = await p.evaluate(async () => {
    const { AdaptiveVideo } = await import("/desktop.mjs");
    const policy = new AdaptiveVideo();
    const baseline = {
      ssrc: 7,
      packetsLost: 90,
      framesDecoded: 0,
      packetsReceived: 0,
    };
    return [0, 0, 0, 0, 1, 0, 1, 1, 0, 1, 1].map((bad) => {
      const now = {
        ...baseline,
        packetsLost: 90 + bad * 5,
        framesDecoded: 50,
        packetsReceived: 100,
      };
      policy.sample(now, baseline, { jitter: 8, buffered: 10, decoding: 2 });
      return policy.height;
    });
  });
  assert.deepEqual(
    heights,
    [1080, 1080, 1440, 1440, 1440, 1440, 1440, 1080, 1080, 1080, 720],
  );
  const starts = await p.evaluate(async () => {
    const { AdaptiveVideo } = await import("/desktop.mjs");
    const results = [20, 75, 120, 160].map((ms) => {
      const a = new AdaptiveVideo(ms);
      return [a.height, a.fps];
    });
    const a = new AdaptiveVideo();
    a.height = 1440;
    a.fps = 60;
    a.sample(
      { ssrc: 1, packetsLost: 21, packetsReceived: 90, framesDecoded: 3 },
      { ssrc: 1, packetsLost: 0, packetsReceived: 0, framesDecoded: 0 },
      { jitter: 50, buffered: 500, decoding: 5 },
    );
    results.push([a.height, a.fps]);
    return results;
  });
  assert.deepEqual(starts, [
    [1080, 30],
    [1080, 30],
    [720, 30],
    [720, 15],
    [720, 15],
  ]);
  const decisions = await p.evaluate(async () => {
    const { AdaptiveVideo } = await import("/desktop.mjs");
    const policy = new AdaptiveVideo();
    policy.height = 1440;
    const report = (loss, autoHeight, autoFPS) => {
      const prev = {
        ssrc: 1,
        packetsReceived: 10,
        packetsLost: 0,
        framesDecoded: 10,
      };
      const now = {
        ...prev,
        packetsReceived: 110,
        packetsLost: loss,
        framesDecoded: 100,
      };
      policy.sample(
        now,
        prev,
        { buffered: 8, jitter: 5, decoding: 3 },
        autoHeight,
        autoFPS,
      );
      return [policy.height, policy.fps];
    };
    const stable = [0, 0, 0].map((n) => report(n, true, true)).at(-1);
    const slow = [5, 5, 5].map((n) => report(n, true, true)).at(-1);
    const fixed = [5, 5, 5].map((n) => report(n, false, true)).at(-1);
    const locked = [5, 5, 5].map((n) => report(n, true, false)).at(-1);
    return [stable, slow, fixed, locked];
  });
  assert.deepEqual(decisions, [
    [1440, 60],
    [1440, 30],
    [1440, 15],
    [1080, 15],
  ]);
  const guards = await p.evaluate(async () => {
    const { AdaptiveVideo } = await import("/desktop.mjs");
    const run = (autoRate, drops, burst = false) => {
      const a = new AdaptiveVideo();
      a.height = 1440;
      a.fps = 60;
      const prev = {
        ssrc: 1,
        packetsReceived: 0,
        framesDecoded: 0,
        jitter: 0.003,
      };
      const trace = [];
      for (let i = 1; i <= 34; i++) {
        a.sample(
          {
            ...prev,
            timestamp: 1000 * i,
            packetsReceived: 150,
            framesDecoded: 60,
            packetsLost: burst && i === 1 ? 1 : 0,
            nackCount: burst && i === 1 ? 3 : 0,
          },
          prev,
          {
            jitter: burst ? 11 : 3,
            buffered: 18,
            decoding: 4,
            fps: 60,
            presented: 30,
            playbackDrops: i <= 3 ? drops : 0,
          },
          false,
          autoRate,
        );
        if ([1, 2, 3, 15, 34].includes(i)) trace.push(a.fps);
      }
      return trace;
    };
    const delayed = new AdaptiveVideo();
    delayed.fps = 60;
    delayed.height = 1440;
    const prev = {
      ssrc: 1,
      framesDecoded: 0,
      timestamp: 0,
      packetsReceived: 0,
      jitter: 0.002,
    };
    const recovered = {
      ssrc: 1,
      framesDecoded: 42,
      timestamp: 1000,
      packetsReceived: 100,
      nackCount: 1,
      packetsLost: 0,
    };
    const noisy = { jitter: 13, buffered: 40, decoding: 3 };
    delayed.sample(recovered, prev, noisy, false, true);
    const retried = [delayed.fps];
    for (let i = 0; i < 6; i++)
      delayed.sample(recovered, prev, noisy, false, true);
    retried.push(delayed.fps);
    for (let i = 0; i < 3; i++)
      delayed.sample(
        { ...recovered, nackCount: 0 },
        prev,
        { ...noisy, jitter: 3 },
        false,
        true,
      );
    retried.push(delayed.fps);
    const weak = new AdaptiveVideo(120);
    const sizes = Array.from({ length: 8 }, () => {
      weak.sample(
        { ssrc: 1, packetsReceived: 100, framesDecoded: 30 },
        { ssrc: 1, packetsReceived: 0, framesDecoded: 0 },
        { jitter: 10, buffered: 40, decoding: 3 },
      );
      return weak.height;
    });
    return [
      run(true, 20),
      run(false, 20),
      run(true, 0),
      run(true, 0, true)[0],
      retried,
      sizes,
    ];
  });
  assert.deepEqual(guards, [
    [60, 60, 30, 30, 60],
    [60, 60, 60, 60, 60],
    [60, 60, 60, 60, 60],
    30,
    [30, 30, 60],
    [720, 720, 720, 720, 720, 720, 720, 1080],
  ]);
  const fps = p.getByLabel("WebRTC 帧率");
  const verifyFPS = async (target) => {
    await p.waitForFunction(
      (target) => {
        const stats = document.querySelector("#streamStats").textContent;
        const n = Number(stats.match(/(\d+) fps/)?.[1]);
        return (
          stats.includes("2560×1440") &&
          n > target * 0.8 &&
          n < target * 1.18 &&
          document
            .querySelector(".mediaInfo")
            .textContent.includes("上限 " + target + " fps")
        );
      },
      target,
      { timeout: 30000 },
    );
    console.log("Live cadence", await p.locator("#streamStats").textContent());
  };
  const quality = p.getByLabel("WebRTC 画质");
  const decoded = (height) =>
    p.waitForFunction(
      (h) => {
        const v = document.querySelector(".wanVideo");
        return v?.videoWidth === (h * 16) / 9 && v.videoHeight === h;
      },
      height,
      { timeout: 22000 },
    );
  assert.equal(await quality.inputValue(), "auto");
  await decoded(1080);
  await decoded(1440);
  console.log("Automatic 1080p to 1440p promotion verified");
  assert.equal(await fps.inputValue(), "auto");
  await verifyFPS(60);
  for (const rate of [15, 30, 60]) {
    await p.click("#deskOptions");
    await fps.selectOption(String(rate));
    await verifyFPS(rate);
  }
  for (const h of [720, 1080, 1440]) {
    await p.click("#deskOptions");
    assert.ok(await p.locator("#quality").isHidden());
    await quality.selectOption(String(h));
    await decoded(h);
  }
  assert.equal(remember.length, 1);
  console.log("Live browser resolution changes without reconnect passed");
  await p.setViewportSize({ width: 390, height: 844 });
  await p.waitForFunction(() =>
    document.getElementById("viewer").classList.contains("hasPad"),
  );
  await p.tap('[data-tap="zoom"]');
  await p.waitForFunction(
    () => {
      const video = document.querySelector(".wanVideo").getBoundingClientRect();
      const canvas = document
        .querySelector("#screen canvas")
        .getBoundingClientRect();
      return (
        ["x", "y", "width", "height"].every(
          (k) => Math.abs(video[k] - canvas[k]) < 1,
        ) && video.width > innerWidth * 1.8
      );
    },
    null,
    { timeout: 1200 },
  );
  await p.touchscreen.tap(165, 150);
  await p.tap('[data-tap="zoom"]');
  await p.tap('[data-tap="keyboard"]');
  await p.keyboard.insertText("输入");
  await p.tap('[data-tap="done"]');
  await p.waitForTimeout(3400);
  assert.match(
    await p.locator(".playbackTiming").textContent(),
    /视频缓冲 [0-9.]+ ms · 解码 [0-9.]+ ms/,
  );
  console.log(
    "Touch video alignment and telemetry",
    await p.locator(".playbackTiming").textContent(),
  );
  await p.waitForFunction(() =>
    /编码 P95 [0-9.]+ ms/.test(
      document.querySelector(".playbackTiming").textContent,
    ),
  );
  assert.match(
    await p.locator(".playbackTiming").textContent(),
    /呈现回调 \d+ 次/,
  );
  assert.match(await p.locator("#streamStats").textContent(), /2560×1440/);
  console.log(await p.locator("#streamStats").textContent());
  await p.route("**/video", (r) =>
    r.request().postDataJSON()?.op === "alive"
      ? r.fulfill({ status: 400, json: { error: "offline" } })
      : r.continue(),
  );
  await p.waitForSelector(".wanVideo", { state: "detached" });
  await p.waitForTimeout(2200);
  await p.waitForFunction(
    () => document.getElementById("state").innerText === "已连接",
    null,
    { timeout: 3000 },
  );
  await p.tap('[data-tap="secondary"]');
  await p.setViewportSize({ width: 1360, height: 850 });
  assert.equal(await selection(), "vnc");
  assert.ok(await quality.evaluate((el) => el.parentElement.hidden));
  assert.ok(await fps.evaluate((el) => el.parentElement.hidden));
  assert.equal(await preference(), "rtc");
  console.log("VNC fallback preserved WebRTC preference");
  assert.deepEqual(remember, [true]);
  await p.unroute("**/video");
  await p.evaluate(() => localStorage.removeItem("mini-desktop-transport-v2"));
  const enterVideo = async () => {
    await p.waitForSelector("#password");
    assert.equal(await p.locator(".wanVideo").count(), 0);
    await macLogin();
    await p.waitForSelector(".wanVideo:not([data-pending])");
    assert.equal(await selection(), "rtc");
    assert.equal(await quality.inputValue(), "1440");
    assert.equal(await fps.inputValue(), "60");
    await decoded(1440);
  };
  await p.reload();
  await enterVideo();
  assert.deepEqual(remember, [true, false]);
  await p.click("#leave");
  await p.click("#logout");
  await p.click("#secret");
  await p.fill(
    "#secret",
    fs.readFileSync(root + "/secrets/access.txt", "utf8").trim(),
  );
  await p.click("#gate button");
  await p.waitForSelector("#desktop");
  await p.goto(url + "/desktop");
  await enterVideo();
  assert.deepEqual(remember, [true, false, false]);
  await p.click("#deskOptions");
  await p.getByLabel("画面传输").selectOption("vnc");
  await p.waitForSelector(".wanVideo", { state: "detached" });
  assert.equal(await preference(), "vnc");
  await p.reload();
  await macLogin();
  await p.waitForTimeout(500);
  assert.equal(await selection(), "vnc");
  assert.equal(await p.locator(".wanVideo").count(), 0);
  assert.deepEqual(remember, [true, false, false]);
  console.log(
    "Transport restored on refresh and login, explicit VNC persisted",
  );
  console.log(
    "Native prompt on first login and reuse after Mac reconnect passed",
  );
  await p.evaluate(() => window.fixtureSocket.close());
  await p.waitForSelector("#password");
  assert.equal(await p.locator("#resumeMac").isChecked(), false);
  await p.click("#abort");
  await p.click("#settingsTab");
  await p.waitForSelector("#trustedRows button");
  const labels = await p.locator("#trustedRows").textContent();
  for (const scope of ["画面", "听 Mac", "麦克风"])
    assert.ok(labels.includes(scope));
  p.removeAllListeners("dialog");
  p.on("dialog", (d) => d.accept());
  await p.click("#trustedRows button");
  await p.click(".miniConfirm .primary");
  await p.waitForFunction(() =>
    document.getElementById("trustedRows").textContent.includes("暂无"),
  );
  await p.evaluate(() => localStorage.removeItem("mini-desktop-transport-v2"));
  await p.goto(url + "/desktop");
  await enterVideo();
  assert.deepEqual(remember, [true, false, false, true]);
  await p.click("#deskOptions");
  await p.getByLabel("画面传输").selectOption("vnc");
  await p.waitForSelector(".wanVideo", { state: "detached" });
  await p.reload();
  await p.check("#keepMac");
  await macLogin();
  await p.click("#stepPassword");
  await p.fill(
    "#stepPassword",
    fs.readFileSync(root + "/secrets/access.txt", "utf8").trim(),
  );
  const enrolled = p.waitForResponse((r) =>
    r.url().endsWith("/desktop/enroll"),
  );
  await p.click("#stepUp .primary");
  assert.equal((await enrolled).status(), 200);
  await p.waitForFunction(() =>
    document.getElementById("state").textContent.includes("30 天"),
  );
  await p.reload();
  await p.waitForSelector("#clipboardMenu");
  assert.equal(await p.locator("#auth").isVisible(), false);
  await p.click("#deskOptions");
  const sized = p.waitForResponse(
    (r) =>
      r.url().endsWith("/display") &&
      r.request().postDataJSON().op === "displayFit",
  );
  await p.getByLabel("虚拟屏幕").selectOption("fit");
  await p.click(".miniConfirm .primary");
  assert.equal((await sized).status(), 200);
  await p.click("#deskOptions");
  await p.getByLabel("虚拟屏幕").selectOption("off");
  console.log(
    "Opt-in encrypted Mac login after reload and isolated display-fit passed",
  );
  await p.click("#leave");
  await p.click("#settingsTab");
  await p.waitForSelector("#trustedRows button");
  assert.match(await p.locator("#trustedRows").textContent(), /自动登录 Mac/);
  await p.click("#trustedRows button");
  await p.click(".miniConfirm .primary");
  await p.waitForFunction(() =>
    document.getElementById("trustedRows").textContent.includes("暂无"),
  );
  await p.goto(url + "/desktop");
  await p.waitForSelector("#password");
  await p.click("#abort");
  console.log("Revocation requires fresh Mac credentials");

  console.log(
    "Trusted browser across logins, three scopes, revocation and WebRTC default passed",
  );
} finally {
  await b.close();
  helper.kill();
  keyboard.kill();
}
