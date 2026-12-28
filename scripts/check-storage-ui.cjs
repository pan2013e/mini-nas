// This is an offline fixture. No request can reach a deployed console.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const path = require("node:path");
(async () => {
  const browser = await chromium.launch({
    channel: "chrome",
    args: ["--disable-background-networking"],
  });
  try {
    for (const width of [1280, 820, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const plan = { revision: 0, diskTargets: true, shares: [] };
      const check = {
        phase: "WRITE",
        state: "running",
        done: 2e10,
        total: 3e12,
        percent: 0.33,
        speed: 169,
        seconds: 120,
        temperature: 26,
      };
      const host = {
        at: Date.now() / 1000,
        native: [
          {
            name: "Host media",
            group: "远程桌面",
            source: "local.test-media",
            mode: "常驻",
            state: "running",
            description: "媒体助手",
            domain: "用户",
            manage: true,
          },
          {
            name: "Task",
            group: "网络与监控",
            source: "local.sync",
            mode: "定时",
            state: "failed",
            description: "同步",
            domain: "用户",
            last: 1,
          },
        ],
        ram: 16e9,
        used: 1e9,
        storage: {
          slots: {
            cache: { online: true, free: 28 * 2 ** 30, size: 32 * 2 ** 30 },
          },
          disks: [
            {
              id: "disk4",
              size: 3e12,
              smart: {
                model: "Test drive",
                level: "ok",
                194: 32,
                5: 0,
                197: 0,
                198: 0,
                199: 0,
                9: 2,
                at: 1800,
                history: [
                  [900, 26],
                  [1200, 29],
                  [1500, 31],
                  [1800, 32],
                ],
              },
            },
          ],
          check,
        },
      };
      const status = {
        ui: {
          desktop: true,
          refreshSeconds: 15,
          name: "Test",
          timeZone: "UTC",
          cacheGiB: 32,
        },
        host,
        plan,
        containers: [
          {
            name: "demo-web-1",
            image: "demo:1",
            service: "web",
            project: "demo",
            status: "healthy",
            state: "running",
            manage: false,
          },
        ],
        smb: false,
        network: { hosts: [] },
        up: 1,
        disks: [],
        shortcuts: [],
        memory: 1,
        ram: 16e9,
        samples: [],
      };
      await page.route("**/*", (r) => {
        const u = new URL(r.request().url());
        if (u.origin !== "https://storage.test") return r.abort();
        const key = u.pathname.slice(1);
        if (r.request().method() === "POST") {
          if (key === "save") {
            const item = r.request().postDataJSON();
            item.size = Number(item.size);
            plan.shares.push(item);
            plan.revision++;
          }
          return r.fulfill({
            json:
              { users: {users:[{login:"editor",label:"编辑者",enabled:true}]}, status, session: { id: "fixture" }, shares: plan, save: plan }[
                key
              ] || {},
          });
        }
        if (key === "health") return r.fulfill({ body: "ok" });
        if (!/^(storage|services|docker|[a-z-]+\.(m?js|css))$/.test(key))
          return r.abort();
        return r.fulfill({
          path: path.join(
            __dirname,
            "../app",
            ["storage", "services", "docker"].includes(key)
              ? "index.html"
              : key,
          ),
          contentType: key.endsWith("js")
            ? "text/javascript"
            : key.endsWith("css")
              ? "text/css"
              : "text/html; charset=utf-8",
        });
      });
      await page.goto("https://storage.test/storage");
      await page.waitForSelector("#verifyPanel");
      assert.equal(await page.textContent("#verifyPercent"), "0.33%");
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      assert.match(await page.innerText("#driveList"), /26–32/);
      Object.assign(check, { phase: "PASS", resumed: true, state: "review", reviewed: true, percent: 100, done: check.total });
      await page.reload();
      await page.waitForSelector("#verifyPanel");
      assert.equal(await page.textContent("#verifyTitle"), "全盘校验记录已复核");
      assert.match(await page.textContent("#verifyTip"), /复核记录一致/);
      await page.click("#new");
      await page.check("#replica");
      await page.selectOption("#diskTarget", "auto");
      await page.click("#name");
      await page.fill("#name", "家庭照片");
      await page.selectOption("#diskTarget", "disk2");
      await page.selectOption("#mode", "ssd");
      assert(await page.isHidden("#targetField"));
      await page.selectOption("#mode", "stage");
      assert(await page.isVisible("#schedule"));
      assert(await page.isHidden("#threshold"));
      await page.check("#exportSMB");
      await page.waitForSelector("#members select");
      assert.equal(await page.inputValue("#minFreeGiB"), "4");
      assert.match(await page.innerText("#routeHint"), /5 GiB/);
      await page.fill("#minFreeGiB","32");
      assert.equal(await page.locator("#minFreeGiB").evaluate(e=>e.checkValidity()),false);
      await page.fill("#minFreeGiB","8");
      assert.match(await page.innerText("#routeHint"), /9 GiB/);
      await page.uncheck("#exportSMB");
      assert(await page.isHidden("#threshold"));
      await page.click("#edit .primary");
      await page.waitForSelector("#policies .shareRow");
      assert.match(await page.innerText("#policies"), /数据盘 2/);
      assert.equal(plan.shares[0].replica, true);
      assert.equal(plan.shares[0].exportSMB, false);
      assert.equal(plan.shares[0].target, "disk2");
      if (process.env.CAPTURE_DIR)
        await page.screenshot({
          path: path.join(process.env.CAPTURE_DIR, width + ".png"),
        });
      await page.click("#dockerTab");
      assert.equal(new URL(page.url()).pathname, "/services");
      await page.click("#showMap");
      await page.waitForSelector("#topology .flowNode");
      assert.equal(await page.locator("#topology .flowNode").count(), 3);
      await page.reload();
      await page.waitForSelector("#topology .flowNode");
      assert.equal(await page.getAttribute("#showMap","aria-pressed"),"true");
      await page.click('[data-scope="native"]');
      assert.equal(await page.locator("#topology .flowNode").count(), 2);
      await page.locator("#topology .flowNode").first().click();
      assert.equal(await page.locator("#actions button").count(), 0);
      await page.click("#hide");
      await page.click("#showList");
      await page.click('[data-scope="native"]');
      assert.equal(await page.locator("#list .nativeService").count(), 2);
      assert.equal(await page.locator("#list .tile").count(), 2);
      await page
        .locator(".nativeService")
        .filter({ hasText: "Host media" })
        .click();
      assert.equal(await page.locator("#actions button").count(), 0);
      assert.match(await page.textContent("#actions"), /受保护/);
      assert.doesNotMatch(await page.textContent("#info"),/object HTML/);
      assert.ok(await page.evaluate(()=>{const nav=document.querySelector(".navrow nav");return nav.scrollHeight<=nav.clientHeight+1}));
      await page.click("#hide");
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      if (process.env.CAPTURE_DIR)
        await page.screenshot({
          path: path.join(
            process.env.CAPTURE_DIR,
            "services-" + width + ".png",
          ),
        });
      await page.selectOption("#stateFilter", "attention");
      assert.equal(await page.locator("#list .nativeService").count(), 1);
      await page.fill("#search", "local.sync");
      await page.reload();
      await page.waitForSelector(".nativeService");
      assert.equal(await page.inputValue("#search"), "local.sync");
      await page.selectOption("#stateFilter", "editable");
      assert.equal(await page.locator(".nativeService").count(), 0);
      await page.goto("https://storage.test/docker");
      await page.waitForSelector("#list .tile");
      assert.equal(new URL(page.url()).pathname, "/services");
      await page.click('[data-scope="docker"]');
      assert.equal(await page.locator("#list .tile").count(), 1);
      assert.equal(await page.locator("#list .nativeService").count(), 0);
      assert.deepEqual(errors, []);
      console.log(width, "storage UI ok");
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
