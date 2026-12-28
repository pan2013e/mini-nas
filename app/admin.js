// The browser edits application settings only. Host bindings and the broker's
// maximum permissions remain deployment decisions.
export function admin({ $, put, el, api, icon, applied, stepUp, routinePrompt, eraseMac }) {
  const sessionStorage={
    getItem(k){try{return window.sessionStorage.getItem(k)}catch{return null}},
    setItem(k,v){try{window.sessionStorage.setItem(k,v)}catch{}},
    removeItem(k){try{window.sessionStorage.removeItem(k)}catch{}}
  };
  let users = [],
    account,
    model,
    dirty = false;
  const row = (...children) => {
    const x = el("div", "", "row");
    x.append(...children);
    return x;
  };
  const button = (text, click) => {
    const x = el("button", text);
    x.type = "button";
    x.onclick = click;
    return x;
  };
  const message = (id, text, error = false) => {
    put(id, text);
    $(id).className = error ? "failed" : "success";
  };
  function identity(u) {
    account = u;
    $("identityForm").reset();
    const root = u === "root";
    put(
      "accountTitle",
      root ? "修改 root 密码" : u ? "编辑 SMB 用户" : "新建 SMB 用户",
    );
    for (const field of ["loginField", "labelField", "toggleField"])
      $(field).hidden = root;
    $("currentField").hidden = !root;
    $("currentPassword").required = root;
    $("smbLogin").required = !root;
    $("smbLogin").value = u?.login || "";
    $("smbLogin").dataset.fixed = String(!!u);
    for (const input of $("identityForm").querySelectorAll("[data-manual]"))
      input.readOnly = true;
    $("smbLogin").disabled = $("smbLabel").disabled = root;
    $("currentPassword").disabled = !root;
    $("smbLabel").value = u?.label || "";
    $("smbEnabled").checked = u?.enabled ?? true;
    $("newPassword").required = $("confirmPassword").required = root || !u;
    put(
      "identityHelp",
      (root
        ? "保存后所有管理会话将退出。"
        : u
          ? "账号名固定。密码留空则沿用原密码。"
          : "账号以小写字母开头，可含数字、短横线和下划线。") +
        "新密码至少 8 个字符。",
    );
    put("identityError", "");
    $("identity").showModal();
  }
  $("identity").onclose = () => $("identityForm").reset();
  $("cancelIdentity").onclick = () => $("identity").close();
  $("addUser").onclick = () => identity(null);
  $("changeRoot").onclick = $("prefPassword").onclick = () => identity("root");
  $("identityForm").onsubmit = async (e) => {
    e.preventDefault();
    const password = $("newPassword").value;
    if (password !== $("confirmPassword").value)
      return put("identityError", "两次密码输入不一致。");
    $("saveIdentity").disabled = true;
    try {
      if (account === "root") {
        await api("password", {
          current: $("currentPassword").value,
          password,
        });
        sessionStorage.setItem("passwordChanged", "yes");
        location.reload();
        return;
      }
      const result = await api("users/save", {
        create: !account,
        login: $("smbLogin").value,
        label: $("smbLabel").value.trim(),
        enabled: $("smbEnabled").checked,
        password,
      });
      users = result.users;
      showUsers();
      message("accountNote", "已保存到 Samba 账号库。");
      $("identity").close();
    } catch (e) {
      put("identityError", e.message);
    } finally {
      $("saveIdentity").disabled = false;
    }
  };
  if (sessionStorage.getItem("passwordChanged")) {
    sessionStorage.removeItem("passwordChanged");
    put("error", "密码已更新，请重新登录。");
  }
  function showUsers() {
    put("numUsers", users.length + " 个");
    $("directory").replaceChildren(
      ...users.map((u) => {
        const name = el("div", "");
        name.append(el("b", u.login), el("small", u.label || "SMB 专用"));
        const state = el(
          "span",
          u.enabled ? "已启用" : "已禁用",
          u.enabled ? "good" : "stopped",
        );
        const line = row(
          name,
          el("small", "UID " + u.uid),
          state,
          button("编辑", () => identity(u)),
        );
        line.classList.add("userLine");
        return line;
      }),
    );
    if (!users.length)
      $("directory").append(
        el(
          "div",
          "新建账号后，在「存储与共享」分配权限。",
          "empty",
        ),
      );
  }
  async function loadUsers() {
    put("accountNote", "");
    put("directory", "正在读取 Samba 账号…");
    put("numUsers", "");
    try {
      users = (await api("users")).users;
      showUsers();
    } catch (e) {
      put("directory", "账号库暂不可用");
      message("accountNote", e.message, true);
    }
  }
  async function members(r, valid) {
    const dest = $("members");
    dest.replaceChildren();
    $("edit").querySelector(".primary").disabled = true;
    try {
      users = (await api("users")).users;
      if (!valid()) return;
      const set = () => {
        for (const k of ["rw", "ro"])
          $(k).value = Array.from(dest.querySelectorAll("select"))
            .filter((x) => x.value === k)
            .map((x) => x.dataset.login)
            .join(", ");
      };
      for (const u of users) {
        const sel = el("select", "");
        sel.dataset.login = u.login;
        sel.setAttribute("aria-label", u.login);
        sel.add(new Option("无权限", ""));
        sel.add(new Option("只读", "ro"));
        sel.add(new Option("读写", "rw"));
        sel.value =
          ["rw", "ro"].find((k) =>
            (r[k] || "").split(/[,，\s]+/).includes(u.login),
          ) || "";
        sel.onchange = set;
        dest.append(
          row(el("span", u.login + (u.enabled ? "" : " · 已禁用")), sel),
        );
      }
      if (!users.length)
        dest.append(
          button("先创建 SMB 用户", () => {
            $("editor").close();
            $("userTab").click();
          }),
        );
      set();
      $("edit").querySelector(".primary").disabled = !users.length;
    } catch (e) {
      if (valid()) put("alert", e.message);
    }
  }
  const choices = Array.from(
    document.querySelectorAll('symbol[id^="i-"]'),
    (x) => x.id.slice(2),
  );
  function field(title, value, type = "text") {
    const label = el("label", title);
    const x = type === "icon" ? el("select", "") : el("input", "");
    if (type === "icon") for (const k of choices) x.add(new Option(k, k));
    else {
      x.type = type;
      x.autocomplete = "off";
    }
    x.value = value;
    label.append(x);
    return [label, x];
  }
  function mark() {
    dirty = true;
    $("apply").classList.add("primary");
    $("apply").hidden=false;
    message("prefResult", "有未保存的更改");
  }
  $("prefForm").oninput = (e) => {
    if (!$("net").hidden) return;
    mark();
  };
  $("prefForm").onchange = (e) => {
    if (!$("net").hidden) return;
    mark();
  };
  function linkRow(s) {
    const x = el("div", "", "linkForm");
    const defs = [
      ["名称", s.name],
      ["端口", s.port, "number"],
      ["健康检查路径", s.healthPath || ""],
      ["图标", s.icon || "box", "icon"],
    ];
    for (const a of defs) x.append(field(...a)[0]);
    x.dataset.endpoint=JSON.stringify([Number(s.port),s.healthPath||""]);
    for(const field of [...x.querySelectorAll("input,select")].slice(1,3))field.disabled=true;
    x.append(
      button("移除", () => {
        x.remove();
        mark();
      }),
    );
    $("linkRows").append(x);
  }
  $("addLink").onclick = () => {
    const next=(model.approvedProbes||[]).find(s=>![...$("linkRows").children].some(x=>x.dataset.endpoint===JSON.stringify([s.port,s.healthPath||""])));
    if(!next)return message("prefResult","没有其他已批准的目标，请先在宿主配置中添加。",true);
    linkRow(next);
    mark();
  };
  function dockerRows() {
    $("dockerPrefs").replaceChildren();
    for (const c of model.containers) {
      const d = el("details", "", "dockerEdit"),
        title = el("summary", "");
      const a = model.ui.icons[c.name] || ["", "box", "#42779e"];
      title.append(
        icon(a[1], a[2]),
        el("b", c.name),
        el("small", c.manage ? "可设只读" : "受保护"),
        icon("chevron-down"),
      );
      const fields = el("div", "", "fields"),
        [nl, n] = field("显示名称", a[0]),
        [il, i] = field("图标", a[1], "icon"),
        [cl, color] = field("颜色", a[2], "color");
      n.placeholder = c.service;
      fields.append(nl, il, cl);
      const lock = el("input", "");
      lock.type = "checkbox";
      lock.checked = !c.manage || model.ui.locked.includes(c.name);
      lock.disabled = !c.manage;
      const line = row(el("span", "仅可查看"), lock);
      d.append(title, fields, line);
      $("dockerPrefs").append(d);
      d.read = (ui) => {
        if (n.value.trim() || i.value!=="box" || color.value.toLowerCase()!=="#42779e")
          ui.icons[c.name] = [n.value.trim()||c.name, i.value, color.value];
        else delete ui.icons[c.name];
        if (c.manage) {
          ui.locked = ui.locked.filter((x) => x !== c.name);
          if (lock.checked) ui.locked.push(c.name);
        }
      };
    }
  }
  let vaultPending = false;
  async function vault(op = "list", name) {
    if (vaultPending) return;
    vaultPending = true;
    $("makeBackup").disabled = true;
    $("exportKey").disabled = true;
    $("vaultRows").replaceChildren();
    put(
      "vaultNote",
      op === "verify" ? "正在校验…" : op === "create" ? "正在生成并校验…" : "",
    );
    try {
      const data = await api("backup", { op, name });
      const rows = $("vaultRows");
      rows.replaceChildren();
      if (!data.enabled) {
        put("vaultSummary", "尚未启用备份组件");
        return;
      }
      put(
        "vaultSummary",
        data.count
          ? "已保存 " +
              data.count +
              " 份 · 最近 " +
              new Date(data.items[0].at).toLocaleString("zh-CN")
          : "尚无备份",
      );
      put(
        "vaultNote",
        data.checked
          ? (op === "create" ? "备份已创建并通过校验" : "完整性校验通过") +
              " · " +
              data.checked
          : "最新 30 份 · 仅保存在本机",
      );
      const example = name || data.items[0]?.name;
      put(
        "restoreExample",
        example
          ? 'node scripts/vault.mjs restore "$HOME/Library/Application Support/Mini NAS/Archives/' +
              example +
              '" ./recovered --new-volume'
          : "",
      );
      for (const f of data.items) {
        const x = el("div");
        x.append(
          el("b", new Date(f.at).toLocaleString("zh-CN")),
          el("small", f.name + " · " + Math.ceil(f.bytes / 1024) + " KiB"),
        );
        rows.append(
          row(
            x,
            button("下载", () => download(f.name)),
            button("校验", () => vault("verify", f.name)),
          ),
        );
      }
      $("exportKey").disabled = false;
      $("makeBackup").disabled = data.count >= 366;
    } catch (e) {
      put("vaultNote", e.message);
      $("makeBackup").disabled = true;
    } finally {
      vaultPending = false;
    }
  }
  async function download(name) {
    const key = name === "console.key";
    const current = await (key?stepUp:routinePrompt)(
      key ? "下载恢复密钥" : "下载加密备份",
      key
        ? "该密钥能解密所有本机备份。请单独保管，勿存放在同步目录或共享电脑上。"
        : "核对管理员身份后下载 " + name,
    );
    if (current===null || current==="") return;
    try {
      const blob = await api("backup/download", { name, current });
      if (!(blob instanceof Blob) || !blob.size || (key && blob.size !== 32))
        throw Error("下载校验失败。");
      const link = el("a");
      link.href = URL.createObjectURL(blob);
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 15000);
      put(
        "vaultNote",
        key
          ? "恢复密钥已交给浏览器保存，请立即妥善保管。"
          : "已交给浏览器保存。",
      );
    } catch (e) {
      put("vaultNote", e.message);
    }
  }
  $("exportKey").onclick = () => download("console.key");
  $("makeBackup").onclick = () => vault("create");
  function select(id) {
    $("apply").hidden = id === "net" && !dirty;
    if (id === "backup") vault();
    for (const b of $("menu").children) {
      const yes = b.dataset.section === id;
      b.classList.toggle("selected", yes);
      $(b.dataset.section).hidden = !yes;
    }
  }
  for (const zone of new Set([
    "UTC",
    ...(Intl.supportedValuesOf?.("timeZone") || []),
  ]))
    $("zones").append(new Option(zone, zone));
  const levels = { info: "提示", warning: "警告", critical: "严重" };
  const limitLabels = {
    temperature: "CPU 温度 (°C)",
    memory: "内存占用 (%)",
    storage: "系统盘占用 (%)",
  };
  const sources = {
    docker: "Docker 服务",
    container: "容器异常",
    host: "Mac 主机采样",
    service: "服务探测",
    health: "外部健康检查",
    backup: "自动备份失败",
    badLogin: "多次登录失败",
  };
  function selectValue(options, value) {
    const field = el("select");
    for (const [k, title] of Object.entries(options))
      field.add(new Option(title, k));
    field.value = value;
    return field;
  }
  function addOverride(type = "healthIssues", name = "", severity = "warning") {
    const line = el("div", "", "alarmLine");
    const source = selectValue(
      { healthIssues: "健康检查", containers: "容器" },
      type,
    );
    const key = el("input");
    key.setAttribute("list", "alarmSuggestions");
    key.setAttribute("aria-label", "匹配名称");
    key.placeholder = "检查项标识或容器名";
    key.value = name;
    const choice = selectValue(levels, severity);
    line.append(
      source,
      key,
      choice,
      button("移除", () => {
        line.remove();
        mark();
      }),
    );
    line.read = () => [source.value, key.value.trim(), choice.value];
    $("alarmOverrides").append(line);
  }
  $("addException").onclick = () => {
    addOverride();
    mark();
  };
  function monitors(m) {
    if (!m) return;
    $("alarmLimits").replaceChildren();
    for (const [name, title] of Object.entries(limitLabels)) {
      const line = el("div", "", "alarmLimit");
      line.append(el("b", title));
      for (const [i, label] of ["警告", "严重"].entries()) {
        const field = el("input");
        field.type = "number";
        field.min = "1";
        field.max = name === "temperature" ? "125" : "100";
        field.id = name + "Level" + i;
        field.value = m[name][i];
        const container = el("label", label);
        container.append(field);
        line.append(container);
      }
      $("alarmLimits").append(line);
    }
    $("alarmLevels").replaceChildren();
    for (const [key, title] of Object.entries(sources)) {
      const label = el("label", title);
      const field = selectValue(levels, m[key]);
      field.id = "alarm-" + key;
      label.append(field);
      $("alarmLevels").append(label);
    }
    $("alarmOverrides").replaceChildren();
    for (const type of ["healthIssues", "containers"])
      for (const [k, v] of Object.entries(m[type])) addOverride(type, k, v);
    $("alarmSuggestions").replaceChildren(
      ...[
        ...(model.health?.issues || []),
        ...model.containers.map((c) => c.name),
      ].map((x) => new Option(x, x)),
    );
    for (const key of ["expectedHost", "expectedHealth"])
      $(key).checked = m[key];
  }
  function readMonitors(m) {
    if (!m) return;
    for (const key of Object.keys(limitLabels))
      m[key] = [0, 1].map((i) => Number($(key + "Level" + i).value));
    for (const key of Object.keys(sources)) m[key] = $("alarm-" + key).value;
    m.healthIssues = {};
    m.containers = {};
    for (const row of $("alarmOverrides").children) {
      const [type, key, value] = row.read();
      if (
        !key ||
        !/^([a-z0-9][a-z0-9_.-]{0,127})$/i.test(key) ||
        Object.hasOwn(m[type], key)
      )
        throw Error("例外名称无效或重复。");
      m[type][key] = value;
    }
    for (const key of ["expectedHost", "expectedHealth"])
      m[key] = $(key).checked;
  }
  function populate() {
    const { ui, cap, network } = model;
    monitors(ui.monitoring);
    $("machineName").value = ui.name;
    document.title = ui.name + " · 管理中心";
    for (const k of [
      "timeZone",
      "refreshSeconds",
      "sessionHours",
      "cacheName",
      "cacheGiB",
    ])
      $(k).value = ui[k];
    $("desktopOn").checked = ui.desktop;
    $("skipRoutineReauth").checked=ui.skipRoutineReauth===true;
    $("skipRoutineReauth").disabled=model.initial;
    if ($("autoConsoleBackup"))
      $("autoConsoleBackup").checked = ui.autoConsoleBackup === true;
    $("desktopOn").disabled = !model.desktopAllowed;
    put(
      "desktopHint",
      model.desktopAllowed
        ? "关闭会断开所有网页桌面。"
        : "部署层已关闭远程桌面。",
    );
    put(
      "passHint",
      model.initial
        ? "仍在使用初始管理口令。"
        : "仅用于管理中心。",
    );
    $("cacheGiB").max = cap;
    put(
      "cacheHint",
      "部署上限 " + cap + " GiB。调整预算不会改变 APFS 配额或现有文件。",
    );
    $("linkRows").replaceChildren();
    ui.shortcuts.forEach(linkRow);
    dockerRows();
    $("bindIP").value = network.lan;
    $("tailIP").value = network.tail || "";
    $("hosts").value = network.hosts.join("\n");
    $("hostUid").value = model.uid;
    $("cachePath").value = model.cachePath;
    put(
      "healthDetail",
      model.health
        ? (model.health.label || model.health.status) +
            " · " +
            ((model.health.details || model.health.issues).join("、") ||
              "检查正常")
        : "未接入可选健康检查。",
    );
    dirty = false;
    $("apply").classList.remove("primary");
  }
  async function leave() {
    if (
      !$("preferences").hidden &&
      dirty &&
      !await window.miniConfirm("离开将放弃未保存的更改，继续吗？")
    )
      return false;
    dirty = false;
    return true;
  }
  function showBrowsers({ browsers = [] }) {
    const list = $("trustedRows");
    list.replaceChildren();
    if (!browsers.length) list.textContent = "暂无跨登录授权";
    for (const record of browsers) {
      const detail = el("div");
      detail.append(
        el("b", record.label + (record.current ? " · 当前浏览器" : "")),
        el("small", record.host),
      );
      for (const [scope, date] of Object.entries(record.until)) {
        detail.append(
          el(
            "small",
            {
              screen: "画面",
              sound: "听 Mac",
              mic: "麦克风",
              desktop: "自动登录 Mac",
            }[scope] +
              " · " +
              new Date(date).toLocaleString("zh-CN") +
              " 到期",
          ),
        );
      }
      const revoke = button("撤销", async () => {
        if (!await window.miniConfirm("撤销这个浏览器的授权，并断开其网页桌面？")) return;
        try {
          showBrowsers(await api("trust/revoke", { id: record.id }));
          if (record.current) await eraseMac();
        } catch (e) {
          message("prefResult", e.message, true);
        }
      });
      list.append(row(detail, revoke));
    }
  }
  async function loadSettings(stillHere) {
    model = null;
    $("prefForm").hidden = true;
    $("apply").disabled = true;
    const data = await api("settings");
    if (!stillHere()) return;
    model = data;
    populate();
    api("trust/list")
      .then(showBrowsers)
      .catch(() => put("trustedRows", "暂时无法读取授权。"));
    $("prefForm").hidden = false;
    $("apply").disabled = false;
    message("prefResult", "");
    put("dbStatus", "检查中…");
    api("users")
      .then((x) => put("dbStatus", "已连接 · " + x.users.length + " 个账号"))
      .catch(() => put("dbStatus", "暂时不可用"));
  }
  $("apply").onclick = async () => {
    if (!$("net").hidden && !dirty) return;
    $("apply").disabled = true;
    try {
      const ui = structuredClone(model.ui);
      readMonitors(ui.monitoring);
      ui.name = $("machineName").value.trim();
      ui.desktop = $("desktopOn").checked;
      ui.skipRoutineReauth=$("skipRoutineReauth").checked;
      if ($("autoConsoleBackup"))
        ui.autoConsoleBackup = $("autoConsoleBackup").checked;
      for (const k of ["timeZone", "cacheName"]) ui[k] = $(k).value.trim();
      for (const k of ["refreshSeconds", "sessionHours", "cacheGiB"])
        ui[k] = Number($(k).value);
      ui.shortcuts = Array.from($("linkRows").children, (x) => {
        const [name, port, path, icon] = Array.from(
          x.querySelectorAll("input,select"),
          (f) => f.value.trim(),
        );
        return { name, port: Number(port), healthPath: path, icon };
      });
      for (const d of $("dockerPrefs").children) d.read(ui);
      model = { ...model, ...(await api("settings/save", ui)) };
      populate();
      applied(model.ui);
      message("prefResult", "设置已保存");
    } catch (e) {
      message("prefResult", e.message, true);
    } finally {
      $("apply").disabled = false;
    }
  };
  $("planShares").onclick = () => $("shareTab").click();
  $("exportEnv").onclick = () => {
    const hosts = $("hosts").value.split(/\s+/).filter(Boolean);
    const ip = (x) =>
      /^\d{1,3}(\.\d{1,3}){3}$/.test(x) &&
      x.split(".").every((n) => Number(n) <= 255);
    const cache = $("cachePath").value,
      tail = $("tailIP").value,
      lan = $("bindIP").value,
      uid = $("hostUid").value;
    if (
      !ip(lan) ||
      lan === "0.0.0.0" ||
      (tail && !ip(tail)) ||
      !/^\d+$/.test(uid) ||
      !hosts.length ||
      hosts.some((h) => !/^([a-z0-9.-]+)(:\d{1,5})?$/.test(h)) ||
      !/^([.]\/|\/)[\p{L}\p{N}_. /-]*$/u.test(cache)
    )
      return message("prefResult", "请检查绑定地址、主机名或目录格式。", true);
    const content =
      [
        "MAC_UID=" + uid,
        "LAN_IP=" + lan,
        "TAIL_IP=" + tail,
        "CONSOLE_HOSTS=" + hosts.join(","),
        "CACHE_STATS=" + cache,
      ].join("\n") + "\n";
    const a = el("a", "");
    a.href = URL.createObjectURL(new Blob([content]));
    a.download = "mini-nas.env";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    message("prefResult", "已导出，尚未应用");
  };
  return {
    members,
    leave,
    loadSettings,
    loadUsers,
    select,
    ready: () => !!model,
  };
}
