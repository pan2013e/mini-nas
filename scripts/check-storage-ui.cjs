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
    for (const width of [1280, 390]) {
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
        ram: 16e9,
        used: 1e9,
        storage: { disks: [{ id: "disk4", size: 3e12 }], check },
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
        containers: [],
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
              { status, session: { id: "fixture" }, shares: plan, save: plan }[
                key
              ] || {},
          });
        }
        if (key === "health") return r.fulfill({ body: "ok" });
        if (!/^(storage|[a-z-]+\.(m?js|css))$/.test(key)) return r.abort();
        return r.fulfill({
          path: path.join(
            __dirname,
            "../app",
            key === "storage" ? "index.html" : key,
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
      await page.click("#new");
      await page.click("#name");
      await page.fill("#name", "家庭照片");
      await page.selectOption("#diskTarget", "disk2");
      await page.selectOption("#mode", "ssd");
      assert(await page.isHidden("#targetField"));
      await page.selectOption("#mode", "stage");
      assert(await page.isVisible("#schedule"));
      await page.click("#edit .primary");
      await page.waitForSelector("#policies .shareRow");
      assert.match(await page.innerText("#policies"), /数据盘 2/);
      assert.equal(plan.shares[0].exportSMB, false);
      assert.equal(plan.shares[0].target, "disk2");
      if (process.env.CAPTURE_DIR)
        await page.screenshot({
          path: path.join(process.env.CAPTURE_DIR, width + ".png"),
        });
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
