import { layers } from "/projects.mjs";
export function serviceTools({
  $,
  el,
  api,
  icon,
  stepUp,
  refresh,
  getContainers,
  item,
  label,
  okay,
  detail,
  nativeDetail,
  states,
}) {
  function button(text, fn, cls = "") {
    const b = el("button", text, cls);
    b.type = "button";
    b.onclick = fn;
    return b;
  }
  function tag(text, symbol, color) {
    const x = el("span", text, "appTag");
    x.prepend(icon(symbol, color));
    return x;
  }
  let view = "list";
  const closed = new Set(),
    area = $("topology");
  function setView(k) {
    if (k == null)
      try {
        k = localStorage.getItem("serviceView");
      } catch {}
    view = k === "map" ? "map" : "list";
    try {
      localStorage.setItem("serviceView", view);
    } catch {}
    $("showMap").setAttribute("aria-pressed", view === "map");
    $("showList").setAttribute("aria-pressed", view !== "map");
    area.hidden = view !== "map";
    $("listSurface").hidden = view === "map";
  }
  const ns = "http://www.w3.org/2000/svg";
  const resize = new ResizeObserver((entries) => {
    for (const { target } of entries) requestAnimationFrame(()=>target.paint?.());
  });
  function diagram(project, rows, query) {
    const native = rows[0].native === true;
    const panel = el("details", "", "flowPanel"),
      head = el("summary"),
      flow = el("div", "", "appFlow");
    const ranks = layers(rows),
      nodes = new Map(),
      edges = [];
    const healthy = (r) =>
      r.native
        ? !["failed", "off", "stopped", "unloaded"].includes(r.state)
        : okay(r);
    const count = rows.filter(healthy).length;
    const kind = native ? "本机" : "Docker";
    head.append(
      icon(native ? "monitor" : "docker", native ? "#557287" : "#2177ba"),
      el("b", project.replace(/^macOS · /, "")),
      el("small", kind, "typeTag"),
      el(
        "small",
        count + " / " + rows.length + " 正常",
        count === rows.length ? "good" : "stopped",
      ),
      icon("chevron-down"),
    );
    panel.open = query || !closed.has(kind + project);
    panel.ontoggle = () => {
      if (!panel.isConnected) return;
      if (!query) {
        if (panel.open) closed.delete(kind + project);
        else closed.add(kind + project);
      }
      if (panel.open) requestAnimationFrame(flow.paint);
    };
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("aria-hidden", "true");
    flow.append(svg);
    const root = el("div", "", "flowRoot");
    root.append(
      icon(native ? "apple" : "layers"),
      el("b", native ? "macOS" : "Compose"),
      el("small", rows.length + " 个服务"),
    );
    flow.append(root);
    const ranksDeep = ranks.length > 1;
    for (const [j, items] of ranks.entries()) {
      const col = el("div", "", "flowLane");
      if (!ranksDeep) col.classList.add("single");
      for (const { row: r, from } of items) {
        const [name, sym, color] = native
          ? [r.name, r.mode === "定时" ? "activity" : "server", "#53788d"]
          : item(r);
        const card = button(
          "",
          () => (native ? nativeDetail(r) : detail(r)),
          "flowNode",
        );
        card.classList.toggle("warn", !healthy(r));
        const line = el("div", "", "nodeHeading"),
          state = el("small", native ? states(r) : label(r), "nodeState");
        line.append(icon(sym, color), el("b", name));
        if (!r.manage) line.append(icon("lock"));
        const endpoint = r.endpoints?.find((p) => p[3] === "tcp");
        const hint = native
          ? r.mode
          : endpoint
            ? "TCP " + endpoint[1] + " → " + endpoint[2]
            : (r.networks?.[0] === "none"
                ? "无网络"
                : r.networks?.join(" · ")) || r.service;
        const caption = el("div", "", "nodeCaption");
        caption.append(state, el("small", hint));
        card.append(line, caption);
        const links = from.map(a=>native?a.name:item(a)[0]).join("、");
        card.onmouseenter=card.onfocus=()=>{
          for(const [other,node] of nodes)node.classList.toggle("related",
            other===r||from.includes(other)||edges.some(([up,down])=>up===r&&down===other));
        };
        card.onmouseleave=card.onblur=()=>{for(const node of nodes.values())node.classList.remove("related")};
        if (links) card.append(el("small", "依赖 " + links, "parentLabels"));
        card.title =
          (native ? r.description : r.name) +
          (links ? " · 依赖 " + links : "") +
          (r.manage ? "" : " · 受保护");
        card.setAttribute(
          "aria-label",
          name + " · " + state.textContent + (r.manage ? "" : " · 受保护"),
        );
        col.append(card);
        nodes.set(r, card);
        edges.push(...(from.length ? from : [null]).map((src) => [src, r]));
      }
      flow.append(col);
    }
    flow.style.setProperty("--lanes", ranks.length);
    flow.classList.toggle("independent", !ranksDeep);
    flow.paint = () => {
      if (!flow.isConnected || !panel.open) return;
      const rect = flow.getBoundingClientRect();
      svg.replaceChildren();
      svg.setAttribute("width","0");svg.setAttribute("height","0");
      svg.setAttribute("width", flow.scrollWidth);
      svg.setAttribute("height", flow.scrollHeight);
      const vertical = getComputedStyle(flow).flexDirection === "column";
      if (vertical || !ranksDeep) return;
      for (const [src, dest] of edges) {
        const a = (src ? nodes.get(src) : root).getBoundingClientRect(),
          b = nodes.get(dest).getBoundingClientRect();
        const x = a.right - rect.left + flow.scrollLeft,
          y = a.top + a.height / 2 - rect.top,
          x2 = b.left - rect.left + flow.scrollLeft,
          y2 = b.top + b.height / 2 - rect.top;
        if(x2-x>120)continue;
        const p = document.createElementNS(ns, "path"),
          mid = x + Math.min(24, (x2 - x) / 2);
        p.setAttribute(
          "d",
          "M " + x + " " + y + " H " + mid + " V " + y2 + " H " + x2,
        );
        if (src) p.classList.add("dependency");
        svg.append(p);
      }
    };
    panel.append(head, flow);
    resize.observe(flow);
    return panel;
  }
  function draw(groups, q) {
    resize.disconnect();
    const legend = el("div", "", "flowLegend");
    legend.append(
      tag("分组", "layers", "#768091"),
      tag("启动依赖 →", "workflow", "#d9581c"),
      tag("受保护", "lock", "#637082"),
    );
    const toggle = button("全部折叠", () => {
      const panels = [...area.querySelectorAll("details")],
        open = panels.every((p) => !p.open);
      for (const p of panels) p.open = open;
      toggle.textContent = open ? "全部折叠" : "全部展开";
    });
    legend.append(toggle);
    area.replaceChildren(legend, ...groups.map(([p, r]) => diagram(p, r, q)));
    if (!groups.length) area.append(el("p", "暂无匹配的服务"));
    if (!area.querySelector("details[open]")) toggle.textContent = "全部展开";
    area.append(
      el(
        "p",
        "层级按 Compose 声明的 depends_on 绘制。未声明依赖的服务并列显示，连线不代表实时流量。",
        "mapNote",
      ),
    );
  }
  const sheet = $("appSheet"),
    body = $("sheetBody"),
    actions = $("sheetActions"),
    notice = $("sheetMessage");
  const request = (op, options = {}) => api("docker/apps", { op, ...options });
  const moods = {
    create: "创建容器",
    update: "更新配置",
    rollback: "回滚配置",
    restore: "恢复应用",
    lock: "开启保护",
    unlock: "解除保护",
    remove: "移除容器",
    start: "启动",
    stop: "停止",
    restart: "重启",
  };
  const scopeText = { local: "仅本机", lan: "局域网", tail: "Tailnet" };
  let data,
    serial = 0,
    processing = false;
  // Saved form presets contain only approved scalar fields, never credentials.
  const localKey = "mini.launch.presets";
  function presets() {
    try {
      const a = JSON.parse(localStorage.getItem(localKey) || "[]");
      return Array.isArray(a)
        ? a
            .filter((v) => v && typeof v.name === "string" && find(v.template))
            .slice(0, 20)
        : [];
    } catch {
      return [];
    }
  }
  function keep(spec, remove = false) {
    try {
      const rows = presets().filter((v) => v.name !== spec.name);
      if (!remove) rows.unshift(spec);
      localStorage.setItem(localKey, JSON.stringify(rows.slice(0, 20)));
      if (remove) hub("presets");
      else {
        notice.className = "";
        notice.textContent = "模板已保存到此浏览器";
      }
    } catch {
      error(Error("浏览器未允许本地存储"));
    }
  }
  const find = (id) => data.templates.find((x) => x.id === id);
  function title(t) {
    $("sheetTitle").textContent = t;
    body.replaceChildren();
    actions.replaceChildren();
    notice.textContent = "";
  }
  function error(e) {
    notice.textContent = e.message || "操作未完成";
    notice.className = "error";
  }
  function close() {
    if (!processing) sheet.close();
  }
  $("sheetClose").onclick = close;
  sheet.oncancel = (e) => {
    if (processing) e.preventDefault();
  };
  sheet.onclose = () => {
    serial++;
    data = null;
    body.replaceChildren();
    actions.replaceChildren();
  };
  async function load(draw) {
    if (processing) return;
    const token = ++serial;
    title("Docker 资源");
    if (!sheet.open) sheet.showModal();
    notice.className = "";
    notice.textContent = "正在读取本机 Docker…";
    try {
      const inv = await request("inventory");
      if (token !== serial || !sheet.open) return;
      data = inv;
      draw();
    } catch (e) {
      error(e);
    }
  }
  function download(name, value) {
    const a = el("a");
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify(value, null, 2) + "\n"], {
        type: "application/json",
      }),
    );
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }
  function entry(r) {
    return { project: r.project, revision: r.rev };
  }
  function line(head, text) {
    const div = el("div", "", "resourceLine"),
      left = el("div");
    left.append(el("b", head), el("small", text));
    div.append(left);
    return div;
  }
  function hub(tab = "records") {
    title("Docker 资源");
    data.presets = presets();
    const tabs = el("div", "", "hubTabs"),
      list = el("div", "", "resourceList");
    for (const [k, t] of [
      ["records", "托管应用"],
      ["presets", "我的模板"],
      ["images", "镜像"],
      ["networks", "网络"],
      ["volumes", "卷"],
    ]) {
      const b = button(t + " " + data[k].length, () => hub(k));
      b.setAttribute("aria-pressed", k === tab);
      tabs.append(b);
    }
    body.append(tabs, list);
    if (tab === "records") {
      for (const r of data.records) {
        const row = line(
          r.project,
          (r.pending
            ? "需核对"
            : r.removed
              ? "已移除，保留配置"
              : r.locked
                ? "受保护"
                : "可管理") +
            " · " +
            r.spec.template +
            " · " +
            r.spec.port,
        );
        row.append(button("查看", () => managePage(r)));
        list.append(row);
      }
      if (!data.records.length)
        list.append(
          el(
            "p",
            "还没有托管应用。在这里创建的应用可独立更新和回滚。现有项目保留原有管理方式。",
            "launchNote",
          ),
        );
    } else if (tab === "presets") {
      for (const preset of data.presets) {
        const row = line(
          preset.name,
          find(preset.template).title + " · 当前浏览器",
        );
        row.append(
          button("使用", () =>
            editor({ ...preset, name: "", port: 0, scope: "local" }),
          ),
          button("移除", () => keep(preset, true)),
        );
        list.append(row);
      }
      if (!data.presets.length)
        list.append(
          el(
            "p",
            "创建时可在预览页保存为模板，或从已有托管应用保存。模板仅保存在此浏览器。",
            "launchNote",
          ),
        );
    } else if (tab === "images") {
      for (const x of data.images)
        list.append(
          line(
            x.tags.join(" · ") || "未标记",
            x.id + " · " + (x.size / 1048576).toFixed(1) + " MiB",
          ),
        );
    } else
      for (const x of data[tab])
        list.append(line(x.name, x.driver + (x.internal ? " · 内部网络" : "")));
    if (!list.childElementCount) list.append(el("p", "暂无资源"));
    actions.append(button("刷新", () => load(() => hub(tab))));
    if (data.enabled)
      actions.append(button("创建容器", () => editor(), "primary"));
    else body.append(el("p", "本机未启用受限部署。", "launchNote"));
  }
  async function change(op, r, extra = {}) {
    if (processing) return;
    const subject = r?.project || extra.spec?.name || extra.template;
    const info = {
      remove: "将停止并删除容器，保留配置和数据卷。",
      unlock: "允许通过本页面更新、启停和移除该应用。",
      rollback: "只回退 Compose 配置，不回退卷中数据。",
      update: "会重建容器，完成后重新开启保护。",
      create: "只使用批准的镜像和独立网络，创建后自动保护。",
    };
    const current = await stepUp(
      moods[op],
      subject + " · " + (info[op] || "确认应用变更。"),
      ["remove","unlock","rollback","restore"].includes(op),
    );
    if (current===null || current==="" || !sheet.open) return;
    processing = true;
    notice.className = "";
    notice.textContent = "正在" + moods[op] + "…";
    const original=[...sheet.querySelectorAll("button:not(:disabled)")];
    original.forEach(b=>b.disabled=true);
    const version=serial;
    try {
      const answer = await request(op, {
        ...(r ? entry(r) : {}),
        ...extra,
        current,
      });
      if(!sheet.open||version!==serial)return;
      title("操作完成");
      body.append(
        tag(moods[op] + "成功", "circle-check", "#078363"),
        line(
          answer.project,
          op === "remove"
            ? "配置与原数据卷已保留。"
            : answer.locked
              ? "保护已开启。"
              : "已提交到本机 Docker。",
        ),
      );
      actions.append(
        button("托管应用", () => load(() => hub())),
        button("完成", close, "primary"),
      );
      await refresh();
    } catch (e) {
      error(e);
      if(sheet.open&&version===serial&&!actions.querySelector("[data-retry]")){
        const retry=button("重新读取状态",()=>load(()=>hub()));
        retry.dataset.retry="";actions.append(retry);
      }
    } finally {
      original.forEach(b=>b.disabled=false);
      processing = false;
      $("sheetClose").disabled = false;
    }
  }
  function managePage(r) {
    title(r.project);
    const t = find(r.spec.template);
    body.append(
      tag(
        r.pending
          ? "中断待核对"
          : r.removed
            ? "已移除"
            : r.locked
              ? "受保护"
              : "可管理",
        r.locked ? "lock" : "container",
      ),
      line(t?.title || r.spec.template, t?.image || "模板已停用"),
      line(
        "连接",
        scopeText[r.spec.scope] +
          " · " +
          data.addresses[r.spec.scope] +
          ":" +
          r.spec.port +
          " → " +
          t?.port,
      ),
      line(
        "资源",
        r.spec.cpu + " CPU · " + r.spec.memory + " MiB · " + r.spec.restart,
      ),
      line(
        "存储",
        t?.volume ? r.project + "-data → " + t.volume : "无持久化卷",
      ),
    );
    actions.append(button("返回", () => hub()));
    if (r.pending || !data.enabled || (!t && r.removed)) {
      body.append(
        el("p", "该配置需要本机管理员核对，不会自动重试。", "launchNote"),
      );
      return;
    }
    const chips = el("div", "", "opActions");
    chips.append(
      button("存为模板", () => keep(r.spec)),
      button("复制配置", () => editor({ ...r.spec, name: "", port: 0 })),
      button("导出模板", () => download(r.project + ".recipe.json", r.spec)),
    );
    body.append(chips);
    if (r.removed) {
      actions.append(
        button("恢复应用", () => review(r.spec, r, "restore"), "primary"),
      );
      return;
    }
    const active = (getContainers() || []).find(
      (c) => c.managed?.project === r.project,
    );
    if (!active) {
      body.append(
        el("p", "未找到匹配的容器，已阻止修改。请刷新服务状态。", "launchNote"),
      );
      return;
    }
    if (t?.web && active.state === "running" && r.spec.scope === "local") {
      const address = "http://127.0.0.1:" + r.spec.port + "/";
      chips.append(
        button("复制 Mac 本机地址", async () => {
          try {
            await navigator.clipboard.writeText(address);
            notice.textContent = "已复制 " + address;
          } catch {
            notice.textContent = address;
          }
        }),
      );
    }
    if (t?.web && active.state === "running" && r.spec.scope !== "local") {
      const link = el("a", "打开服务 ↗");
      link.href =
        "http://" + data.addresses[r.spec.scope] + ":" + r.spec.port + "/";
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      chips.append(link);
    }
    if (r.locked) {
      actions.append(button("解除保护", () => change("unlock", r)));
      return;
    }
    if (!active.manage) {
      notice.textContent = "设置中已限制操作。";
      return;
    }
    if(!t){
      if(active.state==="running")actions.append(button("停止",()=>change("stop",r)));
      actions.append(button("移除容器",()=>change("remove",r),"danger"),button("开启保护",()=>change("lock",r)));
      return;
    }
    for (const op of active.state === "running"
      ? ["restart", "stop"]
      : ["start"])
      chips.append(button(moods[op], () => change(op, r)));
    if (r.previous)
      chips.append(button("回滚配置", () => review(r.previous, r, "rollback")));
    actions.append(
      button("移除容器", () => change("remove", r), "danger"),
      button("开启保护", () => change("lock", r)),
      button("编辑配置", () => editor(r.spec, r), "primary"),
    );
  }
  function editor(initial = {}, r) {
    title(r ? "编辑配置" : "创建容器");
    if (!data.enabled || !data.templates.length) {
      body.append(el("p", "部署层未启用应用创建或暂时没有批准的模板。"));
      return;
    }
    const form = el("form", "", "launchForm");
    form.autocomplete = "off";
    const grid = el("div", "", "launchGrid");
    function field(label, id, start, options) {
      const wrap = el("label", label),
        x = el(options ? "select" : "input");
      if (options) for (const [v, t] of options) x.add(new Option(t, v));
      x.name = id;
      x.required = true;
      x.autocomplete = "off";
      x.value = start;
      wrap.append(x);
      grid.append(wrap);
      return x;
    }
    const tpl = field(
      "应用模板",
      "template",
      initial.template || data.templates[0]?.id,
      data.templates.map((t) => [
        t.id,
        t.title + (t.ready ? "" : " · 镜像未就绪"),
      ]),
    );
    const name = field("应用名称", "name", initial.name || "");
    name.placeholder = "示例  my-tools";
    name.pattern = "[a-z][a-z0-9\\-]{0,30}";
    name.maxLength = 31;
    if (r) tpl.disabled = name.disabled = true;
    let next = data.lo;
    while (data.ports.includes(next) && next < data.hi) next++;
    const port = field("宿主机端口", "port", initial.port || next);
    port.type = "number";
    port.min = data.lo;
    port.max = data.hi;
    const scope = field(
      "访问范围",
      "scope",
      initial.scope || "local",
      Object.entries(data.addresses).map(([k, x]) => [
        k,
        scopeText[k] + " · " + x,
      ]),
    );
    const cpu = field(
      "CPU 上限",
      "cpu",
      initial.cpu || 0.5,
      [0.25, 0.5, 1, 2].map((n) => [n, n + " 核"]),
    );
    const memory = field(
      "内存上限",
      "memory",
      initial.memory || 256,
      [128, 256, 512, 1024, 2048].map((n) => [n, n + " MiB"]),
    );
    const restart = field(
      "重启策略",
      "restart",
      initial.restart || "unless-stopped",
      [
        ["unless-stopped", "除手动停止外自动重启"],
        ["on-failure:3", "失败时重试 3 次"],
        ["no", "不自动重启"],
      ],
    );
    const tz = field(
      "时区 · TZ",
      "timezone",
      initial.timezone ||
        Intl.DateTimeFormat().resolvedOptions().timeZone ||
        "UTC",
    );
    const summary = el("div", "", "launchSummary"),
      tip = el("p", "", "launchNote");
    const update = () => {
      const t = find(tpl.value);
      if (!t) return;
      scope.disabled = !!t.localOnly;
      if (t.localOnly) scope.value = "local";
      const card = el("div");
      card.append(
        el("b", t.description || t.title),
        el(
          "small",
          t.image.split("@")[0] + " · " + t.image.split("@")[1].slice(0, 19),
        ),
        el(
          "small",
          "TCP " +
            (port.value || "—") +
            " → " +
            t.port +
            " · " +
            (t.volume
              ? "专用卷 " + t.volume + (t.readonly ? "（只读）" : "")
              : "无数据卷"),
        ),
      );
      summary.replaceChildren(
        icon(t.web ? "globe" : "database", "#dc5724"),
        card,
      );
      tip.textContent =
        "独立桥接网络，可向外联网。" +
        (scope.value === "local"
          ? "入口仅供 Mac 本机访问。"
          : "请确认所在网络可信。") +
        "部署后自动保护。";
      if (!t.ready)
        tip.textContent =
          "本机尚未准备此镜像。请由主机管理员按登记的摘要下载。";
    };
    form.oninput = update;
    form.onchange = update;
    update();
    form.append(grid, summary, tip);
    body.append(form);
    if (!r) {
      const input = el("input");
      input.type = "file";
      input.accept = ".json";
      input.hidden = true;
      input.onchange = async () => {
        try {
          const file = input.files[0];
          if (!file) return;
          if (file.size > 8192) throw Error("模板不能超过 8 KiB");
          const v = JSON.parse(await file.text());
          if (
            !find(v?.template) ||
            Object.keys(v).some(
              (k) =>
                ![
                  "name",
                  "template",
                  "port",
                  "scope",
                  "cpu",
                  "memory",
                  "restart",
                  "timezone",
                ].includes(k),
            )
          )
            throw Error("请使用从此页面导出的受限模板 JSON");
          editor(v);
        } catch (e) {
          error(e);
        }
      };
      body.append(input);
      actions.append(button("导入模板", () => input.click()));
    }
    const read = () => ({
      template: tpl.value,
      name: name.value,
      port: Number(port.value),
      scope: scope.value,
      cpu: Number(cpu.value),
      memory: Number(memory.value),
      restart: restart.value,
      timezone: tz.value,
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      review(read(), r, r ? "update" : "create");
    };
    actions.append(
      button("取消", close),
      button("预览配置", () => form.requestSubmit(), "primary"),
    );
  }
  async function review(spec, r, op) {
    const token = ++serial;
    try {
      const { compose, proof } = await request("preview", {
        spec,
        ...(r ? entry(r) : {}),
      });
      if (token !== serial || !sheet.open) return;
      title(moods[op] + " · 核对配置");
      body.append(
        line(
          compose.name,
          "受保护 · " +
            scopeText[spec.scope] +
            " · TCP " +
            spec.port +
            " · " +
            spec.memory +
            " MiB",
        ),
        el("pre", JSON.stringify(compose, null, 2), "composePreview"),
      );
      actions.append(
        button("存为模板", () => keep(spec)),
        button("返回", () =>
          ["rollback", "restore"].includes(op)
            ? managePage(r)
            : editor(spec, r),
        ),
        button("导出 Compose", () =>
          download(compose.name + ".compose.json", compose),
        ),
        button(moods[op], () => change(op, r, { spec, proof }), "primary"),
      );
    } catch (e) {
      error(e);
    }
  }
  $("appCreate").onclick = () => load(() => editor());
  $("resourceHub").onclick = () => load(() => hub());
  return {
    setView,
    mode: () => view,
    draw,
    manage: (p) =>
      load(() => {
        const r = data.records.find((x) => x.project === p);
        if (r) managePage(r);
        else hub();
      }),
  };
}
