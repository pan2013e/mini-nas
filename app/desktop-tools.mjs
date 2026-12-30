// A desktop connection owns all its resources. Never persist capture state.
const MiB = 1024 * 1024;
const size = (n) =>
  n >= MiB
    ? (n / MiB).toFixed(1) + " MiB"
    : n >= 1024
      ? Math.ceil(n / 1024) + " KiB"
      : n + " B";
export function desktopTools(r, hideMenu) {
  if (!r.tools) return () => {};
  const { file, call, audio } = r.tools;
  const viewer = document.getElementById("viewer"),
    screen = document.getElementById("screen");
  const controller = new AbortController(),
    listen = (el, event, fn) =>
      el.addEventListener(event, fn, { signal: controller.signal });
  const trigger = document.createElement("button");
  trigger.id = "shareTools";
  trigger.type = "button";
  trigger.title = trigger.ariaLabel = "文件与声音";
  trigger.innerHTML =
    '<svg class="ico" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h18v12H3zM3 8V4h7l3 4M9 15l3-3 3 3m-3-3v6"/></svg><span>文件与声音</span><i hidden></i>';
  document.getElementById("deskOptions").before(trigger);
  const panel = document.createElement("dialog");
  panel.id = "sharePanel";
  panel.setAttribute("aria-label", "文件与声音");
  panel.innerHTML = `<div class="shareHead"><strong>文件与声音</strong><button data-close aria-label="关闭文件与声音">关闭</button></div>
 <nav><button data-tab="files">传文件</button><button data-tab="sound">听 Mac</button><button data-tab="mic">麦克风</button></nav>
 <section data-pane="files">
  <div class="shareDrop"><b>将文件发送到 Mac</b><small>可拖入文件，单个最多 256 MiB。</small>
  <button class="primary" data-pick>选择文件</button><button data-folder="received">打开 Mac 收件夹</button>
  <input type="file" multiple hidden></div>
  <div class="shareLine" data-job hidden><div><b></b><progress max="100"></progress></div><button>取消</button></div>
  <div class="shareLine"><b>从 Mac 取回</b><button data-folder="outgoing">打开 Mac 发件夹</button><button data-refresh>刷新</button></div>
  <div data-list></div><small>在 Mac 上将文件放入发件夹，再点刷新。</small>
 </section>
 <section data-pane="sound">
  <div class="shareLine"><div><b>播放 Mac 系统声音</b><small>首次开启需在 Mac 上确认。</small></div><button class="primary" data-voice="sound">开启</button></div>
  <label>本机收听音量 <output>60%</output><input type="range" value="60" min="0" max="100"></label>
  <small data-speaker hidden></small>
 </section>
 <section data-pane="mic">
  <div class="shareLine"><div><b>将浏览器麦克风发往 Mac</b><small>首次开启需在浏览器和 Mac 上授权。</small></div><button class="primary" data-voice="mic">开启</button></div>
  <p>在 Mac 应用的音频设置中，将输入选为 <b>Mini NAS Microphone</b>。如果没有声音，请重新打开该应用的语音输入。</p>
  <small>开启期间会成为 Mac 的默认输入，其他应用也可能听到，停止后恢复。</small>
 </section>
 <div role="status" aria-live="polite"></div>`;
  viewer.append(panel);
  const q = (sel) => panel.querySelector(sel),
    status = q("[role=status]"),
    busy = q("[data-job]"),
    pick = q("input[type=file]"),
    list = q("[data-list]");
  let disposed = false,
    job = null,
    tab = file ? "files" : "sound",
    refreshId = 0;
  const voices = new Map(),
    notes = {
      files: "",
      mic: "",
      sound: "",
    };
  const note = (key, text) => {
    notes[key] = text;
    if (key === tab) status.textContent = text;
  };
  r.refreshSpeaker = () => {
    const field = q("[data-speaker]");
    field.hidden = r.speakerMuted == null;
    field.textContent = r.speakerMuted
      ? "Mac 内置扬声器已静音。"
      : "未确认机身静音，请检查 Mac 的声音设置。";
  };
  r.refreshSpeaker();
  function indicate() {
    const mic = voices.has("mic"),
      sound = voices.has("sound");
    const labels = [
      mic ? "麦克风" : null,
      sound ? "收听" : null,
      job ? "传输" : null,
    ].filter(Boolean);
    trigger.dataset.mic = String(mic);
    trigger.setAttribute("aria-pressed", String(!!labels.length));
    trigger.querySelector("span").textContent =
      labels.join(" · ") || "文件与声音";
    trigger.querySelector("i").hidden = !labels.length;
    trigger.title = labels.length
      ? labels.join("、") + "中 · 点此管理"
      : "文件与声音";
  }
  function show(key) {
    hideMenu();
    r.cancelInput();
    tab = key;
    for (const el of panel.querySelectorAll("[data-pane]"))
      el.hidden = el.dataset.pane !== key;
    for (const el of panel.querySelectorAll("[data-tab]"))
      el.setAttribute("aria-pressed", String(el.dataset.tab === key));
    status.textContent = notes[key];
    if (!panel.open) panel.showModal();
    if (key === "files" && !job) refresh();
  }
  for (const el of panel.querySelectorAll("[data-tab]")) {
    el.hidden = el.dataset.tab === "files" ? !file : !audio;
    el.onclick = () => show(el.dataset.tab);
  }
  trigger.onclick = () => show(voices.has("mic") ? "mic" : tab);
  q("[data-close]").onclick = () => panel.close();
  panel.onclose = () => {
    if (!disposed) r.focus();
  };
  function request(op, name = "", data = null, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/desktop-file");
      xhr.responseType = op === "download" ? "blob" : "json";
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-Transfer", op);
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(name));
      file(xhr);
      if (onProgress)
        (op === "upload" ? xhr.upload : xhr).onprogress = (e) => {
          if (e.lengthComputable && e.total)
            onProgress((e.loaded * 100) / e.total);
        };
      xhr.onload = async () => {
        if(xhr.status===200)return resolve(xhr.response);
        let data=xhr.response;
        if(data instanceof Blob && data.size<65536){
          try{data=JSON.parse(await data.text())}catch{}
        }
        if(xhr.status===401){reject(Error("管理登录已过期"));location.reload();return;}
        reject(Error(data?.error||(xhr.status===403?"Mac 桌面授权已失效。":"传输失败，请刷新后再试。")));
      };
      xhr.onerror = () => reject(Error("连接中断，传输未完成。"));
      xhr.onabort = () => reject(Error("传输已取消。"));
      if (job) job.xhr = xhr;
      const abort = () => xhr.abort();
      controller.signal.addEventListener("abort", abort, { once: true });
      xhr.onloadend = () =>
        controller.signal.removeEventListener("abort", abort);
      xhr.send(data);
    });
  }
  async function refresh() {
    if (job || !file) return;
    const id = ++refreshId;
    try {
      const { files } = await request("list");
      if (id !== refreshId || disposed) return;
      list.replaceChildren();
      if (!files.length) list.textContent = "发件夹为空";
      for (const f of files) {
        const row = document.createElement("div");
        row.className = "shareLine";
        const info = document.createElement("div"),
          label = document.createElement("b"),
          detail = document.createElement("small"),
          button = document.createElement("button");
        label.textContent = f.name;
        detail.textContent = size(f.size);
        info.append(label, detail);
        button.textContent = f.size > 256 * MiB ? "超出上限" : "接收";
        button.disabled = f.size > 256 * MiB;
        button.onclick = () => transfer([f], false);
        row.append(info, button);
        list.append(row);
      }
    } catch (e) {
      if (id === refreshId) note("files", e.message);
    }
  }
  async function transfer(files, up = true) {
    if (job || !files.length || disposed) return;
    refreshId++;
    job = {};
    indicate();
    busy.hidden = false;
    let done = 0,
      last = "";
    try {
      for (const f of files) {
        if (disposed || job.cancelled) throw Error("已取消。");
        if (f.size > 256 * MiB) throw Error(f.name + " 超过 256 MiB。");
        busy.querySelector("b").textContent = f.name + " · " + size(f.size);
        const progress = busy.querySelector("progress");
        progress.value = 0;
        note(
          "files",
          (up ? "本机 → Mac" : "Mac → 本机") +
            "　" +
            (done + 1) +
            " / " +
            files.length,
        );
        const result = await request(
          up ? "upload" : "download",
          f.name,
          up ? f : null,
          (n) => (progress.value = n),
        );
        if (disposed) return;
        if (up) last = result.saved;
        else {
          const a = document.createElement("a");
          a.href = URL.createObjectURL(result);
          a.download = f.name;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        }
        done++;
      }
      note(
        "files",
        up
          ? done === 1
            ? "已送达 Mac · " + last
            : "已送达 Mac，共 " + done + " 个文件。"
          : "已交给浏览器保存，Mac 上保留原文件。",
      );
    } catch (e) {
      note("files", (done ? "已完成 " + done + " 个。" : "") + e.message);
    } finally {
      busy.hidden = true;
      job = null;
      indicate();
    }
  }
  busy.querySelector("button").onclick = () => {
    if (job) {
      job.cancelled = true;
      job.xhr?.abort();
    }
  };
  q("[data-refresh]").onclick = refresh;
  q("[data-pick]").onclick = () => pick.click();
  pick.onchange = () => {
    transfer([...pick.files]);
    pick.value = "";
  };
  for (const el of panel.querySelectorAll("[data-folder]"))
    el.onclick = async () => {
      try {
        await call("folder", el.dataset.folder);
        panel.close();
      } catch (e) {
        note("files", e.message);
      }
    };
  if (file) {
    for (const el of [screen, panel]) {
      listen(el, "dragover", (e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      });
      listen(el, "drop", async (e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation();
        if (job) return show("files");
        const files = [...e.dataTransfer.files];
        if (!files.length) return;
        show("files");
        if (await (window.miniConfirm||window.confirm)("发送 " + files.length + " 个文件到 Mac 收件夹？"))
          transfer(files);
      });
    }
  }
  const slider = q("[type=range]");
  slider.oninput = () => {
    q("output").textContent = slider.value + "%";
    const el = voices.get("sound")?.el;
    if (el) el.volume = slider.value / 100;
  };
  function stop(k, state, reason) {
    if (!state || voices.get(k) !== state) return;
    voices.delete(k);
    indicate();
    clearInterval(state.timer);
    clearTimeout(state.timeout);
    state.stream?.getTracks().forEach((t) => t.stop());
    state.pc?.close();
    if (state.el) {
      state.el.pause();
      state.el.srcObject = null;
      state.el.remove();
    }
    if (state.sent) call("audioStop", k).catch(() => {});
    state.btn.textContent = "开启";
    state.btn.setAttribute("aria-pressed", "false");
    note(k, reason);
    if (!disposed) r.inputWarning?.(reason);
  }
  // Informational only. This path never creates a media stream or a peer.
  const prompted = new Set();
  let hint = null,
    probeTimer,
    reading = false,
    dismissed = false;
  let expiry,
    micSince = null,
    suppressInput = false;
  const removeHint = () => {
    clearTimeout(expiry);
    hint?.remove();
    hint = null;
  };
  function dismiss() {
    dismissed = true;
    clearInterval(probeTimer);
    removeHint();
  }
  function hideFor(k) {
    prompted.add(k);
    if (hint?.dataset.kind === k) {
      removeHint();
    }
    if (prompted.size === 2) dismiss();
  }
  const visible = () =>
    !disposed &&
    !dismissed &&
    !document.hidden &&
    document.hasFocus() &&
    !viewer.hidden &&
    !panel.open &&
    !document.querySelector("dialog[open]") &&
    r._rfbConnectionState === "connected";
  async function checkStreams() {
    if (reading || hint || !visible()) return;
    reading = true;
    try {
      const status = await call("activity");
      if (!visible() || hint) return;
      if (status?.available === false) return dismiss();
      // Playback wins if a program opens input and output together. Do
      // not hand off to a mic prompt when that same playback session ends.
      if (status.mic !== true) {
        suppressInput = false;
        micSince = null;
      } else if (status.sound === true) {
        suppressInput = true;
        micSince = null;
      } else if (!suppressInput) micSince ??= performance.now();
      const stableInput =
        status.mic &&
        !suppressInput &&
        micSince != null &&
        performance.now() - micSince >= 1500;
      const k = ["sound", "mic"].find(
        (key) =>
          (key === "sound" ? status.sound === true : stableInput) &&
          !voices.has(key) &&
          !prompted.has(key),
      );
      if (!k) return;
      const mic = k === "mic";
      const notice = document.createElement("aside");
      notice.className = "audioNudge";
      notice.dataset.kind = k;
      notice.setAttribute("role", "status");
      notice.setAttribute("aria-live", "polite");
      const text = document.createElement("div"),
        heading = document.createElement("strong"),
        sub = document.createElement("small");
      heading.textContent = mic
        ? "Mac 上有应用正在使用音频输入"
        : "Mac 上有应用正在使用音频输出";
      sub.textContent = mic
        ? "开启后，本机麦克风会发送到 Mac，并暂时成为默认输入。"
        : "开启后可在此浏览器收听系统声音，机身保持静音保护。";
      text.append(heading, sub);
      const start = document.createElement("button"),
        no = document.createElement("button");
      start.type = no.type = "button";
      start.className = "primary";
      start.textContent = mic ? "启用本机麦克风" : "收听 Mac";
      no.textContent = "本次不再提醒";
      no.onclick = dismiss;
      start.onclick = (e) => {
        if (!e.isTrusted || notice !== hint || !visible() || voices.has(k))
          return;
        hideMenu();
        r.cancelInput();
        void toggle(q('[data-voice="' + k + '"]'));
      };
      notice.append(text, start, no);
      hint = notice;
      viewer.append(notice);
      let remaining = 8000,
        since = performance.now(),
        hovered = false,
        focused = false;
      function timer() {
        if (hint !== notice) return;
        if (hovered || focused) {
          if (expiry) remaining -= performance.now() - since;
          clearTimeout(expiry);
          expiry = null;
        } else if (!expiry) {
          since = performance.now();
          expiry = setTimeout(() => hideFor(k), Math.max(0, remaining));
        }
      }
      expiry = null;
      notice.onmouseenter = () => {
        hovered = true;
        timer();
      };
      notice.onmouseleave = () => {
        hovered = false;
        timer();
      };
      notice.onfocusin = () => {
        focused = true;
        timer();
      };
      notice.onfocusout = (e) => {
        focused = notice.contains(e.relatedTarget);
        timer();
      };
      timer();
    } catch {
      /* Old helpers or missing permissions must not disrupt the desktop. */
    } finally {
      reading = false;
    }
  }
  if (audio) {
    probeTimer = setInterval(checkStreams, 2000);
    listen(window, "focus", checkStreams);
    listen(document, "visibilitychange", checkStreams);
  }
  async function toggle(btn) {
    const k = btn.dataset.voice,
      mic = k === "mic";
    hideFor(k);
    if (voices.has(k)) return stop(k, voices.get(k), "已停止。");
    const s = { btn };
    const current = () => !disposed && voices.get(k) === s;
    const fail = (reason) => stop(k, s, reason);
    voices.set(k, s);
    indicate();
    btn.textContent = "取消";
    note(k, mic ? "请允许浏览器使用麦克风。" : "正在连接…");
    try {
      if (!window.RTCPeerConnection) throw Error("当前浏览器不支持 WebRTC。");
      const pc = (s.pc = new RTCPeerConnection({ iceServers: [] }));
      if (mic) {
        if (!navigator.mediaDevices?.getUserMedia)
          throw Error("请使用可信 HTTPS 入口访问麦克风。");
        s.timeout = setTimeout(() => fail("麦克风授权超时，已取消。"), 45000);
        const stream = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            channelCount: 1,
          },
        });
        if (!current()) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        clearTimeout(s.timeout);
        s.stream = stream;
        const track = stream.getAudioTracks()[0];
        track.onended = () => fail("麦克风已停止。");
        pc.addTransceiver(track, { direction: "sendonly" });
      } else {
        const el = (s.el = document.createElement("audio"));
        el.autoplay = true;
        el.volume = slider.value / 100;
        viewer.append(el);
        pc.addTransceiver("audio", { direction: "recvonly" });
        pc.ontrack = ({ track }) => {
          if (!current()) return;
          el.srcObject = new MediaStream([track]);
          el.play().catch(() => fail("浏览器阻止了播放，请允许本站播放声音。"));
        };
      }
      const opus =
        (mic?RTCRtpSender:RTCRtpReceiver).getCapabilities?.("audio")?.codecs.filter(
          (c) => c.mimeType.toLowerCase() === "audio/opus",
        ) || [];
      const transceiver = pc.getTransceivers()[0];
      if (opus.length && transceiver.setCodecPreferences)
        transceiver.setCodecPreferences(opus);
      pc.onconnectionstatechange = () => {
        if (!current()) return;
        if (pc.connectionState === "failed") return fail("声音直连失败。");
        if (pc.connectionState === "connected") {
          clearTimeout(s.timeout);
          btn.textContent = "停止";
          btn.setAttribute("aria-pressed", "true");
          note(
            k,
            mic ? "正在发送至 Mini NAS Microphone" : "正在收听 Mac 系统声音。",
          );
          r.inputWarning?.(notes[k]);
        }
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (!current()) return;
      panel.close();
      note(k, "正在连接声音…");
      r.inputWarning?.("正在连接声音，如有弹窗请在 Mac 确认");
      s.sent = true;
      const { sdp } = await call("audioStart", k, offer.sdp);
      if (!current()) return;
      s.timeout = setTimeout(() => fail("等待音频连接超时。"), 12000);
      await pc.setRemoteDescription({ type: "answer", sdp });
      if (!current()) return;
      s.timer = setInterval(async () => {
        if (!current() || s.checking) return;
        s.checking = true;
        try {
          const info = await call("audioAlive", k);
          if (!current()) return;
          if (info.speakerMuted != null) {
            r.speakerMuted = info.speakerMuted;
            r.refreshSpeaker();
          }
          if (mic && info.decoded != null) {
            const receiving = info.decoded > (s.lastDecoded ?? 0);
            s.lastDecoded = info.decoded;
            const source = receiving ? "Mac 正在接收音频" : "暂未收到新音频";
            const usage =
              info.micInUse == null
                ? ""
                : info.micInUse
                  ? " · 虚拟输入使用中"
                  : " · 暂无应用使用虚拟输入";
            const route =
              info.micDefault == null
                ? ""
                : info.micDefault
                  ? " · 已设为默认输入"
                  : " · 当前不是默认输入";
            note(k, source + route + usage);
          }
        } catch (e) {
          fail(e.message);
        } finally {
          s.checking = false;
        }
      }, 3000);
    } catch (e) {
      fail(
        e.name === "NotAllowedError"
          ? "麦克风未获授权，请在地址栏的网站设置中允许麦克风，再从「文件与声音」开启。"
          : e.message || "声音不可用。",
      );
    }
  }
  for (const btn of panel.querySelectorAll("[data-voice]"))
    btn.onclick = () => toggle(btn);
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    dismiss();
    r.refreshSpeaker = null;
    controller.abort();
    for (const [k, s] of voices) stop(k, s, "已断开。");
    panel.remove();
    trigger.remove();
  };
  listen(window, "pagehide", cleanup);
  return cleanup;
}

// A lease belongs to one viewer, not a saved browser preference. Keep only
// a digest and a pasteboard version between checks. File and image payloads
// are never requested by this path.
export function textSync({ board, controls, trigger, busy, flash }) {
  const toggle = controls.querySelector("[data-sync]"),
    hint = controls.querySelector("[data-sync-note]");
  const off = "";
  if (!board) return { reset() {}, dispose() {} };
  const clip = navigator.clipboard;
  let generation = 0,
    enabled = false,
    pending = false,
    timer = 0,
    localKey = null,
    version = null;
  const conflict = "两端剪贴板都已变化，已关闭同步。请手动选择复制方向。";
  const active = () =>
    document.visibilityState === "visible" && document.hasFocus();
  function stop(message = off) {
    enabled = false;
    generation++;
    clearTimeout(timer);
    version = null;
    localKey = null;
    toggle.checked = false;
    hint.textContent = message;
    trigger.removeAttribute("data-syncing");
    trigger.title = "剪贴板";
    if (message !== off && !controls.open) flash(message);
  }
  const key = async (text) => {
    const bytes = new TextEncoder().encode(text.replace(/\r\n/g, "\n"));
    return Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    ).join(".");
  };
  async function local() {
    const items = await clip.read();
    if (!items.length) return { key: "empty" };
    if (
      items.length !== 1 ||
      items[0].types.some(
        (t) => t.startsWith("image/") || t === "text/uri-list",
      ) ||
      !items[0].types.includes("text/plain")
    )
      return { key: "other" };
    const blob = await items[0].getType("text/plain");
    if (!blob.size) return { key: "empty" };
    if (blob.size > 65536) return { key: "large" };
    const text = await blob.text();
    return { key: await key(text), text };
  }
  function schedule(ms = 1100) {
    clearTimeout(timer);
    if (enabled && active()) timer = setTimeout(check, ms);
  }
  async function check() {
    if (!enabled || !active()) return;
    if (pending || busy()) return schedule(350);
    pending = true;
    const id = generation;
    const valid = () => id === generation && enabled && active() && !busy();
    try {
      const current = await local();
      if (!valid()) return;
      if (version == null) {
        const stamp = await board("clipStamp");
        if (!valid()) return;
        if (!Number.isSafeInteger(stamp.change))
          throw Error("Mac 助手需更新。");
        version = stamp.change;
        localKey = current.key;
        hint.textContent = "同步已开启，图片需手动传送。";
        trigger.dataset.syncing = "on";
        return;
      }
      const mac = await board("clipPoll", version);
      if (!valid()) return;
      if (!Number.isSafeInteger(mac.change)) throw Error("Mac 剪贴板未响应。");
      const left = current.key !== localKey,
        right = mac.change !== version;
      if (!left && !right) return;
      const same =
        mac.text && current.text && (await key(mac.text)) === current.key;
      if (!valid()) return;
      if (left && right && !same) return stop(conflict);
      if (same) {
        localKey = current.key;
        version = mac.change;
        return;
      }
      if (left && current.text) {
        const again = await local();
        if (!valid() || again.key !== current.key) return;
        const result = await board("clipPush", version, current.text);
        if (!valid()) return;
        if (!Number.isSafeInteger(result.change))
          throw Error("写入 Mac 失败。");
        version = result.change;
        localKey = current.key;
        hint.textContent = "最近同步 · 本机 → Mac";
      } else if (right && mac.text) {
        if (current.key === "other" || current.key === "large")
          return stop("为保留本机非文本或超长内容，已停止同步。");
        const next = await key(mac.text);
        const again = await local();
        if (!valid()) return;
        if (again.key !== localKey) return stop(conflict);
        await clip.writeText(mac.text);
        if (!valid()) return;
        localKey = next;
        version = mac.change;
        hint.textContent = "最近同步 · Mac → 本机";
      } else {
        localKey = current.key;
        version = mac.change;
        hint.textContent = "已跳过图片、文件、空白或不可同步的内容。";
      }
    } catch (e) {
      if (valid())
        stop(
          e.name === "NotAllowedError"
            ? "浏览器拒绝剪贴板权限，已关闭同步。"
            : "同步已停止。" + e.message,
        );
    } finally {
      pending = false;
      schedule();
    }
  }
  const pause = () => {
    generation++;
    clearTimeout(timer);
    if (enabled) trigger.dataset.syncing = "paused";
  };
  const resume = () => {
    if (enabled && active()) {
      trigger.dataset.syncing = "on";
      schedule(60);
    }
  };
  const visibility = () => (active() ? resume() : pause());
  const changed = () => schedule(100);
  toggle.onchange = async () => {
    if (!toggle.checked) return stop();
    if (
      !clip?.read ||
      !clip?.writeText ||
      !navigator.permissions?.query ||
      !crypto.subtle
    )
      return stop("此浏览器不支持自动同步，请使用手动复制。");
    enabled = true;
    const id = ++generation;
    hint.textContent = "正在请求本机剪贴板权限…";
    trigger.title = "剪贴板 · 文本同步已开启";
    // Require a browser which supports persistent read permission. Avoid
    // repeated paste prompts on browsers requiring a gesture per read.
    try {
      const permission = await navigator.permissions.query({
        name: "clipboard-read",
      });
      if (!enabled || id !== generation) return;
      if (permission.state === "denied")
        return stop("浏览器已禁用剪贴板读取，请使用手动复制。");
      await check();
    } catch {
      if (id === generation) stop("浏览器不支持持续读取，请使用手动复制。");
    }
  };
  hint.textContent = off;
  window.addEventListener("focus", resume);
  window.addEventListener("blur", pause);
  document.addEventListener("visibilitychange", visibility);
  clip?.addEventListener?.("clipboardchange", changed);
  return {
    reset() {
      if (enabled) {
        generation++;
        version = null;
        localKey = null;
        schedule(100);
      }
    },
    dispose() {
      stop();
      toggle.onchange = null;
      window.removeEventListener("focus", resume);
      window.removeEventListener("blur", pause);
      document.removeEventListener("visibilitychange", visibility);
      clip?.removeEventListener?.("clipboardchange", changed);
    },
  };
}

// https://github.com/TuringSoftware/Marionette/blob/main/Docs/protocol/apple-screen-sharing.md#touches-0x26
// The caller supplies a single display and normalized coordinates from its canvas.
const coordinate = n => {
  if (!Number.isFinite(n)||n<0||n>1) throw RangeError("outside display");
  // The 16-bit fields hold logical digitizer units. Measured on macOS
  // 27.3.1: a value of 32768 lands at ~82% of both display dimensions.
  return Math.round(n*40000);
};
export class ContactFrames {
  #slots=new Map();
  #display;
  constructor(display){
    if(!Number.isInteger(display)||display<1||display>0xffffffff)throw RangeError("display ID");
    this.#display=display;
  }
  // Each sample includes every live contact. One final sample retains each
  // lifted contact's coordinates and ID, with the two contact flags cleared.
  frame(contacts){
    const next=new Map();
    const occupied=new Set(Array.from(this.#slots.values(),p=>p.slot));
    for(const {id,x,y} of contacts){
      if(!Number.isSafeInteger(id)||next.has(id))throw RangeError("contact ID");
      const slot=this.#slots.get(id)?.slot??[0,1,2,3,4].find(i=>!occupied.has(i));
      if(slot===undefined)throw RangeError("five contact limit including releases");
      occupied.add(slot);
      next.set(id,{slot,x:coordinate(x),y:coordinate(y)});
    }
    const bytes=new Uint8Array(78),v=new DataView(bytes.buffer);
    bytes[0]=0x26;
    v.setUint16(2,74,true);
    v.setUint16(4,1,true);
    v.setUint32(14,this.#display,true);
    v.setUint16(18,58,true);
    bytes.set([9,occupied.size,5],20);
    let offset=23;
    const ordered=Array.from(new Map([...this.#slots,...next])).sort((a,b)=>a[1].slot-b[1].slot);
    for(const [id,p] of ordered){
      bytes[offset]=p.slot|(next.has(id)?0xc0:0);
      v.setUint16(offset+1,p.x,true);
      v.setUint16(offset+3,p.y,true);
      offset+=5;
    }
    this.#slots=next;
    return bytes;
  }
  get active(){return this.#slots.size>0}
  cancel(){
    const count=this.#slots.size,bytes=this.frame([]);
    // Last of seven five-bit groups in the digitizer report, in slot order.
    for(let i=0;i<count;i++)bytes[73+((30+i)>>3)]|=1<<((30+i)&7);
    return bytes;
  }
}

// ServerInit's name may begin with two zero bytes, flags and a 128-bit
// message map. RFB message 38 is bit 1 of the fifth octet (MSB first).
export function touchCapability(field){
  if(field.length<22||field[0]||field[1])return "plain";
  const flags=new DataView(field.buffer,field.byteOffset,field.byteLength).getUint32(2);
  if(flags&4)return "session";
  if((flags&0x1f)!==0x12)return "restricted";
  return field[10]&2?"supported":"unsupported";
}
export function matchedTouchDisplay(screen,w,h){
  return screen&&Number.isInteger(screen.id)&&screen.id>0&&screen.id<=0xffffffff&&
    Number.isInteger(screen.width)&&Number.isInteger(screen.height)&&
    screen.width>0&&screen.height>0&&w>0&&h>0&&
    ((screen.width===w&&screen.height===h)||(screen.width*2===w&&screen.height*2===h))?screen.id:0;
}
