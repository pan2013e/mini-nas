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
      const errors = [];let mountPreview;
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
        chip:"Apple M4", cores:10, cpu:.18, gpu:.12, watts:12.8, cpuTemp:45.2, gpuTemp:42.3, ram: 16*2**30,
        used: 7*2**30,
        storage: {
          slots: {
            disk1: { physical:"disk4",online: true, free: 2000 * 2 ** 30, size: 2794 * 2 ** 30 },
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
        mount:{state:"online",held:false},
        ui: {
          desktop: true,
          refreshSeconds: 15,
          name: "Test",
          timeZone: "UTC",
          portal: [
            {name:"Immich",url:"https://photos.example.test/",note:"照片与视频",icon:"immich",container:"demo-web-1",scope:"any"},
            {name:"Meta-Harness",url:"https://mh.example.test/",note:"代码工作区",icon:"terminal",container:"",scope:"any"},
            {name:"Transmission",url:"https://bt.example.test/",note:"下载与做种",icon:"download-tray",container:"",scope:"tailnet"},
          ],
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
        disks: [{kind:"system",name:"内置 SSD",total:230*2**30,free:80*2**30}],
        notifications:{unread:2,counts:{warning:1}},
        links:{interfaces:[{name:"en0",rx:12500000,tx:12500,mbps:1000}]},
        dashboard:{trend:Array.from({length:60},(_,i)=>Object.fromEntries(["cpu","ram","temp","gpu","gpuTemp","watts","rx","tx","disk","reads","writes","running"].map((key,j)=>[key,30+Math.sin(i*.22+j)*12+i%4*3]).concat([["at",Date.now()-(59-i)*60000]])))},
        shortcuts: [],
        memory: 1,
        ram: 16e9,
        samples: [],
      };
      await page.context().route("**/*", (r) => {
        const u = new URL(r.request().url());
        if (u.origin !== "https://storage.test") return r.abort();
        const key = u.pathname.slice(1);
        if (r.request().method() === "POST") {
          if(key==="dashboard/layout"){
            status.dashboard.layout=r.request().postDataJSON().layout;
            return r.fulfill({json:status.dashboard});
          }
          if(key==="operations")return r.fulfill({json:{summary:status.notifications,active:[{level:"warning",title:"代理出口探测异常",since:Date.now()}],
            notices:Array.from({length:32},(_,i)=>({at:Date.now()-i*60000,title:"存储检查 "+i,level:"warning",read:i>1,state:i%2?"resolved":"alert"})),
            events:Array.from({length:34},(_,i)=>({at:Date.now()-i*60000,action:i%3?"login":"screen",ok:i%4!==0})),history:[{at:Date.now(),rx:12500000/1048576,tx:12500/1048576,reads:8,writes:3,peak:{rx:25000000/1048576}}],step:1}});
          if(key==="files/mount/status")return r.fulfill({json:{mount:status.mount}});
          if(key==="files/mount"){
            const q=r.request().postDataJSON();
            assert.equal(q.revision,plan.revision);
            if(q.action!=="preview")assert.equal(q.confirmation,"fixture-root");
            if(q.action==="pause")assert.equal(q.token,"a".repeat(64));
            const m=status.mount={id:"test-"+q.action,action:q.action,at:Date.now()/1000,
              state:({preview:"preview",pause:"paused",resume:"online"})[q.action],held:q.action==="pause",
              token:"a".repeat(64),containers:["demo-web-1","photo-db"],agents:["原生媒体服务"]};
            return r.fulfill({json:{mount:{...m,pending:true,state:"queued"}}});
          }
          if(key==="files/usage")return r.fulfill({json:{report:null}});
          if(key==="files/measure")return r.fulfill({json:{report:{name:r.request().postDataJSON().name,revision:plan.revision,at:Date.now()/1000,status:"done",bytes:65536,files:5,dirs:2}}});
          if (key==="settings" || key==="settings/save"){
            if (key==="settings/save"){
              const body=r.request().postDataJSON();
              if(!body.confirmation)return r.fulfill({status:428,json:{}});
              assert.equal(body.confirmation,"fixture-root");
              status.ui.skipRoutineReauth=body.skipRoutineReauth;
              status.ui.portal=body.portal;
            }
            return r.fulfill({json:{containers:[],uid:501,cachePath:"/example",cap:32,
              desktopAllowed:true,initial:false,network:status.network,
              ui:{sessionHours:8,cacheName:"NAS-Cache",locked:[],shortcuts:[],icons:{},...status.ui}}});
          }
          if(key==="docker/apps"){
            const b=r.request().postDataJSON();
            if(b.op==="preview"){
              mountPreview=b.spec;
              return r.fulfill({json:{compose:{name:"example-demo"},proof:"preview"}});
            }
            return r.fulfill({json:{enabled:true,custom:true,appFolders:true,lo:20000,hi:30000,prefix:"example",addresses:{local:"127.0.0.1"},
              ports:[],images:[{tags:["alpine:latest"],refs:["alpine@sha256:"+"a".repeat(64)],size:1024}],networks:[],records:[],volumes:[{name:"dbvol",native:true,location:"/var/lib/docker/volumes/dbvol/_data",users:[{container:"db",target:"/data",access:"rw"}]}],
              shares:[{name:"Photos",access:"ro"},{name:"AppData",access:"apps"}],
              templates:[{id:"static",title:"NGINX",port:80,image:"nginx@sha256:0123456789abcdef",ready:true,
                mountable:true,volume:"/usr/share/nginx/html",mountTargets:[{slot:"data",target:"/usr/share/nginx/html",readonly:true}]}]}});
          }
          if(key==="trust/list")return r.fulfill({json:{browsers:[]}});
          if (key==="save" && plan.apply) {
            const proposal=r.request().postDataJSON();
            if(!status.ui.skipRoutineReauth&&!proposal.confirmation)return r.fulfill({status:428,json:{}});
            plan.apply={id:"fixture",pending:true,state:"waiting",message:"仍有 SMB 连接，空闲后自动应用。",
              revision:plan.revision+1,proposal:[...plan.shares,proposal]};
            return r.fulfill({json:plan});
          }
          if(key==="files/cancel"){
            plan.apply={state:"cancelled",pending:false,message:"已取消"};
            return r.fulfill({json:plan});
          }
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
        if (key === "desktop") return r.fulfill({ contentType: "text/html", body: "<title>desktop</title>" });
        if (key === "health") return r.fulfill({ body: "ok" });
        if (!/^(dashboard|portal|storage|services|docker|[a-z-]+\.(m?js|css))$/.test(key))
          return r.abort();
        return r.fulfill({
          path: path.join(
            __dirname,
            "../app",
            ["dashboard","portal","storage", "services", "docker"].includes(key)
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
      const opened = page.context().waitForEvent("page", { timeout: 5000 });
      await page.click("#desktop");
      const remote = await opened;
      await remote.waitForURL("https://storage.test/desktop");
      assert.equal(await remote.evaluate(() => window.opener === null), true);
      assert.equal(page.url(), "https://storage.test/storage");
      await remote.close();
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
      await page.waitForSelector("#driveList .driveLine");
      assert(await page.isHidden("#verifyPanel"));
      assert(!/disk4/.test(await page.innerText("#driveList")));
      await page.click("#mountAction");
      await page.waitForSelector('#mountAction[data-action="pause"]:enabled');
      assert.match(await page.innerText("#mountScope"),/photo-db/);
      assert.match(await page.innerText("#mountScope"),/原生媒体服务/);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      for(const [action,next] of [["pause","resume"],["resume","preview"]]){
        await page.click("#mountAction");
        await page.click("#stepPassword");await page.fill("#stepPassword","fixture-root");
        await page.click("#stepUp .primary");
        await page.waitForSelector('#mountAction[data-action="'+next+'"]:enabled');
        assert.equal(await page.isDisabled("#new"),action==="pause");
        assert.equal(await page.locator("#mountGuard").evaluate(e=>e.inert),action==="pause");
      }
      await page.click("#new");
      assert.equal(await page.locator("#diskTarget option").count(),1);
      assert(await page.isHidden("#replica"));
      await page.click("#cancel");
      host.storage.slots.disk3={physical:"disk8",online:true,free:300e9,size:800e9};
      await page.reload();
      await page.waitForSelector("#driveList .driveLine");
      await page.click("#new");
      await page.check("#replica");
      await page.selectOption("#diskTarget", "auto");
      await page.click("#name");
      await page.fill("#name", "家庭照片");
      await page.selectOption("#diskTarget", "disk3");
      assert(await page.isVisible("#targetField"));
      assert.equal(await page.locator("#mode,#allocated,#threshold,#cacheGiB").count(),0);
      await page.check("#exportSMB");
      await page.waitForSelector("#members select");
      await page.uncheck("#exportSMB");
      await page.click("#edit .primary");
      await page.waitForSelector("#policies .shareRow");
      assert.match(await page.innerText("#policies"), /数据盘 3/);
      assert.equal(plan.shares[0].replica, true);
      assert.equal(plan.shares[0].exportSMB, false);
      assert.equal(plan.shares[0].target,"disk3");
      await page.click(".measureShare");await page.waitForFunction(()=>document.querySelector(".measureShare").textContent.includes("64 KiB"));
      await page.click("#home");
      assert.match(await page.innerText("#netLinks"),/1 Gbps/);
      for(const expected of ["100 Mbps","100 Kbps"])assert((await page.innerText("#netLinks")).includes(expected));
      assert.match(await page.innerText("#disks"),/数据盘 1/);
      if(process.env.NAS_SHOTS)await page.screenshot({path:path.join(process.env.NAS_SHOTS,"home"+width+".png"),fullPage:true});
      await page.click("#editHome");
      await page.uncheck('#metricChoices input[value="cpu"]');
      await page.check('#metricChoices input[value="running"]');
      await page.check('#metricChoices input[value="rx"]');
      await page.check('#metricChoices input[value="tx"]');
      await page.click("#homeForm .primary");
      await page.waitForFunction(()=>document.querySelector("#sensors").innerText.includes("运行中容器"));
      for(const expected of ["100 Mbps","100 Kbps"])assert((await page.innerText("#sensors")).includes(expected));
      await page.click("#opsTab");
      await page.waitForURL("https://storage.test/notifications");
      await page.waitForSelector("#opsNext");
      await page.click("#opsNext");assert.equal(await page.innerText("#opsPageNo"),"2 / 3");
      await page.selectOption("#opsKind","unread");assert.equal(await page.innerText("#opsPageNo"),"1 / 1");
      await page.click('[data-view="monitor"]');
      await page.waitForSelector(".opGraph");
      for(const expected of ["100 Mbps","100 Kbps","峰值 200 Mbps","8 MiB/s"])
        assert((await page.innerText("#opsPane")).includes(expected),expected);
      await page.click('[data-view="audit"]');
      await page.selectOption("#opsKind","all");await page.click("#opsNext");
      assert.equal(await page.innerText("#opsPageNo"),"2 / 3");
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.click("#shareTab");
      if (process.env.CAPTURE_DIR)
        await page.screenshot({
          path: path.join(process.env.CAPTURE_DIR, width + ".png"),
        });
      await page.click("#dockerTab");
      assert.equal(new URL(page.url()).pathname, "/services");
      await page.click("#portalTab");
      await page.waitForURL("https://storage.test/portal");
      assert.equal(await page.locator(".portalCard").count(),4);
      const bt=page.locator(".portalCard").nth(2);
      assert.match(await bt.innerText(),/仅 Tailnet/);
      assert.equal(await bt.getAttribute("target"),"_blank");
      assert.match(await bt.getAttribute("rel"),/noopener/);
      assert.equal(await bt.getAttribute("href"),"https://bt.example.test/");
      assert.match(await page.locator(".portalState").first().innerText(),/健康/);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.PORTAL_SHOTS)await page.screenshot({path:path.join(process.env.PORTAL_SHOTS,"portal-"+width+".png"),fullPage:true});
      await page.reload();
      await page.locator("#managePortal").click();
      await page.waitForSelector("#portalSettings");
      assert.equal(await page.locator(".portalEdit").count(),3);
      await page.click("#addPortal");
      let entry=page.locator(".portalEdit").last();
      await entry.locator("input").first().fill("Extra");
      await entry.locator("input[type=url]").fill("https://extra.example.test/");
      await entry.getByText("上移",{exact:true}).click();
      assert.equal(await page.locator(".portalEdit").nth(2).locator("input").first().inputValue(),"Extra");
      await page.locator(".portalEdit").nth(2).getByText("移除",{exact:true}).click();
      assert.equal(await page.locator(".portalEdit").count(),3);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.click("#apply");
      await page.click("#stepPassword");
      await page.fill("#stepPassword","fixture-root");
      await page.click("#stepUp .primary");
      await page.waitForFunction(()=>document.querySelector("#prefResult").textContent.includes("已保存"));
      assert.equal(status.ui.portal[2].url,"https://bt.example.test/");
      await page.click("#dockerTab");
      await page.click("#appCreate");
      await page.selectOption('.launchForm [name=template]',"custom");
      await page.selectOption('.customConfig [name=image]',{index:1});
      await page.fill('.launchForm [name=name]',"scratch");
      await page.locator(".customConfig .mountHead button").last().click();
      await page.fill(".customConfig [data-key=slot]","config");
      await page.fill(".customConfig [data-key=target]","/config");
      assert(await page.locator("#appSheet").evaluate(x=>x.scrollWidth<=x.clientWidth+1));
      if(process.env.NAS_SHOTS)await page.screenshot({path:path.join(process.env.NAS_SHOTS,"create"+width+".png")});
      await page.click("#sheetClose");await page.click("#appCreate");
      await page.fill('.launchForm [name=name]',"demo");
      await page.click(".appStorage .mountHead button");
      await page.click(".appStorage .mountHead button");
      const second=page.locator(".mountRow").nth(1);
      await second.locator("select").first().selectOption("AppData");
      await second.locator("input").fill("config");
      await second.locator("select").last().selectOption("rw");
      assert.match(await second.innerText(),/AppData\/example-demo\/config/);
      assert(await page.locator(".mountRow").first().locator("option[value=rw]").evaluate(x=>x.disabled));
      assert(await page.locator("#appSheet").evaluate(x=>x.scrollWidth<=x.clientWidth+1));
      if(process.env.CAPTURE_DIR)await page.screenshot({path:path.join(process.env.CAPTURE_DIR,"mounts-"+width+".png")});
      await page.click("#sheetActions .primary");
      await page.waitForSelector(".composePreview", { state: "attached" });
      assert.deepEqual(mountPreview.mounts,[{slot:"data",share:"Photos",access:"ro"},{slot:"config",share:"AppData",access:"rw"}]);
      await page.click("#sheetClose");
      await page.click("#resourceHub");
      await page.locator(".hubTabs button").filter({hasText:/^卷/}).click();
      assert.match(await page.innerText(".resourceList"),/dbvol\s+db · \/data · 读写/);
      await page.click("#sheetClose");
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
      host.storage.tasks = { revision: plan.revision, ready:true, backup:"expired" };
      await page.goto("https://storage.test/storage");
      await page.waitForSelector("#fileTaskStatus");
      assert.match(await page.innerText("#fileTaskStatus"), /已过期，未执行/);
      plan.apply={state:"idle",pending:false};
      await page.reload();

      await page.waitForSelector("#shareRollout");
      await page.click("#new");
      assert.equal(await page.innerText("#edit .primary"),"保存并应用");
      await page.click("#name");
      await page.fill("#name","收件箱");
      await page.click("#edit .primary");
      await page.click("#stepPassword");
      await page.fill("#stepPassword","example-only");
      await page.click("#stepUp .primary");
      await page.waitForSelector("#withdrawShare");
      assert.equal(await page.innerText("#sharePhase"),"等待空闲");
      assert(await page.isDisabled("#new"));
      await page.click("#shareDiff summary");
      assert.match(await page.innerText("#shareProposal"),/收件箱/);
      assert.equal(await page.locator("#policies .shareRow").count(),1);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.CAPTURE_DIR)await page.screenshot({path:path.join(process.env.CAPTURE_DIR,"waiting-"+width+".png")});
      await page.click("#withdrawShare");
      await page.waitForFunction(()=>document.querySelector("#sharePhase").textContent==="已取消");
      assert(await page.isEnabled("#new"));
      plan.apply={id:"fixture2",state:"switching",pending:true};
      await page.reload();
      await page.waitForSelector("#shareRollout");
      plan.apply={id:"fixture2",state:"done",revision:2,pending:false,published:["家庭照片"]};
      plan.revision=2;
      await page.waitForFunction(()=>document.querySelector("#sharePhase").textContent==="已应用");
      assert(await page.isEnabled("#new"));
      await page.click("#settingsTab");
      await page.waitForSelector("#skipRoutineReauth");
      assert(!await page.isChecked("#skipRoutineReauth"));
      await page.check("#skipRoutineReauth");
      await page.click("#apply");
      await page.click("#stepPassword");
      await page.fill("#stepPassword","fixture-root");
      await page.click("#stepUp .primary");
      await page.waitForFunction(()=>document.querySelector("#prefResult").textContent.includes("已保存"));
      assert.equal(status.ui.skipRoutineReauth,true);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.CAPTURE_DIR)
        await page.screenshot({path:path.join(process.env.CAPTURE_DIR,"settings-"+width+".png"),fullPage:true});
      await page.click("#shareTab");
      await page.click("#new");
      await page.click("#name");
      await page.fill("#name","无需再验证");
      await page.click("#edit .primary");
      await page.waitForSelector("#withdrawShare");
      assert(!await page.isVisible("#stepUp"));
      await page.click("#withdrawShare");
      await page.waitForFunction(()=>document.querySelector("#sharePhase").textContent==="已取消");
      if (width === 1280 && process.env.CAPTURE_DIR) {
        const gb=2**30;
        Object.assign(host,{ram:16*gb,used:6.1*gb,cpu:.15,gpu:.08,watts:8.4,fan:1720,
          swap:0,cpuTemp:46.2,gpuTemp:42.1,chip:"Apple M4",cores:10});
        delete host.storage.check;
        host.storage.tasks.backup="idle";
        host.storage.slots.disk1={online:true,free:1900*gb,size:2794*gb};
        Object.assign(host.storage.disks[0],{layout:"GPT",partitions:2});
        host.storage.disks[0].smart.model="NAS HDD";
        Object.assign(status.ui,{name:"Mini NAS",cacheName:"NAS-Cache",cacheMounted:true});
        Object.assign(status,{cpu:12,memory:2.6*gb,ram:8*gb,smb:true,up:387920,
          network:{hosts:[],lan:"192.0.2.10",tail:"100.64.0.10"},
          disks:[{name:"Macintosh HD",total:230*gb,free:107*gb},{name:"NAS-Cache",total:32*gb,free:28*gb}],
          samples:Array.from({length:60},(_,i)=>[12+4*Math.sin(i*.8)+19*Math.pow(Math.sin(i*.17),8),30+4*Math.sin(i*.21)])});
        status.containers=["console","photos","library"].flatMap(project=>
          ["web","worker","db"].map(service=>({...status.containers[0],name:project+"-"+service+"-1",project,service})));
        plan.apply.published=["家庭照片","影片"];
        plan.shares=[
          {name:"家庭照片",mode:"direct",exportSMB:true,target:"disk1",rw:"editor",ro:"family",size:16,minFreeGiB:4,hour:2},
          {name:"影片",mode:"direct",exportSMB:true,target:"disk1",rw:"editor",ro:"family",size:0},
          {name:"应用数据",mode:"direct",exportSMB:false,target:"disk1",size:8},
        ];
        for (const [route,filename,selector] of [["dashboard","dashboard","#simpleShares"],["storage","folders","#policies"]]){
          await page.goto("https://storage.test/"+route);
          await page.waitForSelector(selector+" .shareRow");
          await page.screenshot({path:path.join(process.env.CAPTURE_DIR,filename+".png"),fullPage:true,animations:"disabled"});
        }
      }
      if(width===390){
        await page.addInitScript(()=>Object.defineProperty(navigator,"standalone",{value:true}));
        await page.goto("https://storage.test/portal");
        await page.waitForSelector('.portalCard[href="/desktop"],.portalCard[href="https://storage.test/desktop"]');
        assert.equal(await page.getAttribute("#desktop","target"),"_self");
        assert.equal(await page.locator('.portalCard[href$="/desktop"]').getAttribute("target"),"_self");
        assert.equal(await page.locator('.portalCard[href^="https://bt."]').getAttribute("target"),"_blank");
        console.log("Home screen app keeps the desktop in its existing window");
      }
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
