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
  <div class="shareDrop"><b>将文件发送到 Mac</b><small>可拖入文件，单个最多 256 MiB。重名自动编号。</small>
  <button class="primary" data-pick>选择文件</button><button data-folder="received">打开 Mac 收件夹</button>
  <input type="file" multiple hidden></div>
  <div class="shareLine" data-job hidden><div><b></b><progress max="100"></progress></div><button>取消</button></div>
  <div class="shareLine"><b>从 Mac 取回</b><button data-folder="outgoing">打开 Mac 发件夹</button><button data-refresh>刷新</button></div>
  <div data-list></div><small>将文件放入 Mac 发件夹后点刷新。传输完成后请自行整理，收件夹限 2 GiB。</small>
 </section>
 <section data-pane="sound">
  <div class="shareLine"><div><b>播放 Mac 系统声音</b><small>包含应用声音、通知和通话。请在 Mac 确认。</small></div><button class="primary" data-voice="sound">开启</button></div>
  <label>本机收听音量 <output>60%</output><input type="range" value="60" min="0" max="100"></label>
  <small>仅调节这台浏览器的收听音量。若浏览器限制音量，请使用本机音量键。</small>
  <small data-speaker hidden></small>
 </section>
 <section data-pane="mic">
  <div class="shareLine"><div><b>将浏览器麦克风发往 Mac</b><small>浏览器授权后，还需在 Mac 确认。</small></div><button class="primary" data-voice="mic">开启</button></div>
  <ol>
    <li>在这台电脑或手机上允许浏览器使用麦克风。</li>
    <li>在远端 Mac 点击「允许本次」。</li>
    <li>进入 Mac 通话或录音应用的音频设置，将输入选为 <b>Mini NAS Microphone</b>，对着手边设备说话，查看应用的输入电平。</li>
  </ol>
  <small>安装专用驱动后，授权时会临时切换默认输入，停止后恢复。使用默认输入的其他应用也可能听到声音。</small>
  <small>先开启麦克风，再让 Skydive 或通话应用开始收听。若应用已打开，请关闭再开启它的语音输入。</small>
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
      files: "仅限此次登录的 Mac 桌面。",
      mic: "麦克风默认关闭。",
      sound: "重新连接后需手动开启。",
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
      xhr.onload = () =>
        xhr.status === 200
          ? resolve(xhr.response)
          : reject(
              Error(
                xhr.response?.error ||
                  (xhr.status === 403
                    ? "Mac 桌面授权已失效。"
                    : "传输失败，请刷新后再试。"),
              ),
            );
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
      listen(el, "drop", (e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation();
        if (job) return show("files");
        const files = [...e.dataTransfer.files];
        if (!files.length) return;
        show("files");
        if (confirm("发送 " + files.length + " 个文件到 Mac 收件夹？"))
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
  async function toggle(btn) {
    const k = btn.dataset.voice,
      mic = k === "mic";
    if (voices.has(k)) return stop(k, voices.get(k), "已停止。");
    const s = { btn };
    const current = () => !disposed && voices.get(k) === s;
    const fail = (reason) => stop(k, s, reason);
    voices.set(k, s);
    indicate();
    btn.textContent = "取消";
    note(k, mic ? "请允许浏览器使用麦克风。" : "正在协商系统声音…");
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
        RTCRtpReceiver.getCapabilities("audio")?.codecs.filter(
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
      note(k, "请在 Mac 确认。");
      r.inputWarning?.("请在 Mac 确认声音传输");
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
          ? "浏览器未允许使用麦克风。"
          : e.message || "声音不可用。",
      );
    }
  }
  for (const btn of panel.querySelectorAll("[data-voice]"))
    btn.onclick = () => toggle(btn);
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    r.refreshSpeaker = null;
    controller.abort();
    for (const [k, s] of voices) stop(k, s, "已断开。");
    panel.remove();
    trigger.remove();
  };
  listen(window, "pagehide", cleanup);
  return cleanup;
}
