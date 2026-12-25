// Adapter for the pinned noVNC 1.7 client. The handshake, authentication,
// and desktop resolution remain unchanged. Input settings are local to this browser.
import RFB from "/novnc/core/rfb.js";
import { encodingName } from "/novnc/core/encodings.js";

import { fastZRLE } from "/zrle.mjs";
import { clientToElement } from "/novnc/core/util/element.js";

// If the worker is unavailable at first use, use the synchronous decoder
// for the entire connection. Switching a live zlib stream loses its history.
function workerZRLE(client, base) {
  const sync = fastZRLE(base);
  if (
    !globalThis.Worker ||
    !globalThis.OffscreenCanvas ||
    !client._display.videoFrame
  )
    return sync;
  let worker;
  try {
    worker = new Worker("/zrle.mjs", { type: "module" });
  } catch {
    return sync;
  }
  const tasks = new Map();
  let initialized = false,
    serial = 0,
    length = null,
    started = false,
    closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    worker.terminate();
    tasks.clear();
  };
  const fail = () => {
    close();
    if (started && client._rfbConnectionState === "connected") {
      localStorage.setItem("mini-desktop-quality", "compat");
      client._fail("ZRLE worker failed");
    }
  };
  client.addEventListener("disconnect", close, { once: true });
  worker.onerror = fail;
  worker.onmessage = ({ data }) => {
    if (data.ready) {
      initialized = true;
      return;
    }
    const job = tasks.get(data.id);
    if (!job) {
      data.bitmap?.close();
      return;
    }
    if (data.error) {
      fail();
      return;
    }
    tasks.delete(data.id);
    job.frame = data.bitmap;
    job.ready = true;
    job.resolve();
  };
  return {
    decodeRect(x, y, w, h, sock, display, depth) {
      if (!started && (!initialized || closed || depth !== 24)) {
        close();
        return sync.decodeRect(x, y, w, h, sock, display, depth);
      }
      started = true;
      if (length === null) {
        if (sock.rQwait("ZRLE size", 4)) return false;
        length = sock.rQshift32();
      }
      if (sock.rQwait("ZRLE payload", length)) return false;
      const input = sock.rQshiftBytes(length, true);
      length = null;
      const id = ++serial,
        job = { ready: false };
      job.promise = new Promise((resolve) => (job.resolve = resolve));
      tasks.set(id, job);
      display.videoFrame(x, y, w, h, job);
      worker.postMessage({ id, w, h, buffer: input.buffer }, [input.buffer]);
      client.usedWorker = true;
      return true;
    },
  };
}
const speeds = [1, 2, 4, 6, 8, 12, 16, 20, 24, 32, 48, 64, 96, 128];
export function profile(mode, slow = false) {
  const level = mode === "auto" ? (slow ? 3 : 6) : Number(mode);
  return { quality: level, compression: level === 9 ? 1 : level <= 3 ? 4 : 2 };
}

// Paint whole runs of available scanlines instead of one canvas call per row.
function rawRuns(fallback) {
  let line = 0;
  return {
    decodeRect(x, y, w, h, sock, display, depth) {
      if (depth !== 24)
        return fallback.decodeRect(x, y, w, h, sock, display, depth);
      if (!w || !h) return true;
      const stride = w * 4;
      while (line < h) {
        const lines = Math.min(
          h - line,
          Math.floor(sock.rQlen() / stride),
          128,
        );
        if (lines === 0) return false;
        const pixels = sock.rQshiftBytes(stride * lines, display.pending());
        for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
        display.blitImage(x, y + line, w, lines, pixels, 0);
        line += lines;
      }
      line = 0;
      return true;
    },
  };
}

export class Desktop extends RFB {
  constructor(target, ws) {
    super(target, ws, { shared: true });
    this.windows = /^Win/.test(
      navigator.userAgentData?.platform || navigator.platform,
    );
    this.winHeld = new Set();
    this.commandLatched = false;
    const key = Number(localStorage.getItem("mini-command"));
    this.command = [0xffeb, 0xffe7, 0xffe9].includes(key) ? key : 0xffeb;
    this.wheelHeld = 0;
    this.stopWheel();
    const speed = Number(localStorage.getItem("mini-wheel"));
    this.wheelSpeed = speeds.includes(speed) ? speed : 24;
    this.updates = 0;
    this.received = 0;
    this.encoding = "";
    this.pipeline = true;
    this.ahead = false;
    this.readyForAhead = false;
    this.mode = "auto";
    this.slow = 0;
    this.resizeSession = false;
    this.scaleViewport = true;
    this.showDotCursor = true;
    ws.addEventListener("message", (e) => {
      this.received += e.data.byteLength || 0;
    });
    const d = this._display;
    if (this._decoders[0]) this._decoders[0] = rawRuns(this._decoders[0]);
    // Keep the noVNC render queue in order, without forming base64 strings.
    const native = d.imageRect.bind(d);
    d.imageRect = (x, y, width, height, mime, data) => {
      if (!width || !height) return;
      if (!this.pipeline || !URL.createObjectURL || !d._renderQPush)
        return native(x, y, width, height, mime, data);
      const img = new Image(),
        url = URL.createObjectURL(new Blob([data], { type: mime }));
      const release = () => URL.revokeObjectURL(url);
      img.addEventListener("load", release, { once: true });
      img.addEventListener("error", release, { once: true });
      img.src = url;
      d._renderQPush({ type: "img", img, x, y, width, height });
    };
  }
  _handleWheel(ev) {
    if (this._rfbConnectionState !== "connected" || this._viewOnly) return;
    ev.stopPropagation();
    ev.preventDefault();
    const { x, y } = clientToElement(ev.clientX, ev.clientY, this._canvas);
    const held = RFB._convertButtonMask(ev.buttons);
    const unit = ev.deltaMode === 1 ? 32 : ev.deltaMode === 2 ? 500 : 1;
    // Preserve sub-step deltas from touchpads; one Windows notch is usually
    // around 100 CSS pixels. Group all steps into a single websocket write.
    const delta = [ev.deltaX * unit, ev.deltaY * unit];
    const px = this._display.absX(x),
      py = this._display.absY(y);
    this._flushMouseMoveTimer(x, y);
    if (this.wheelHeld !== held) this.stopWheel();
    this.wheelHeld = held;
    this.wheelPoint = [px, py];
    for (let axis = 0; axis < 2; axis++) {
      if (!delta[axis]) continue;
      if (delta[axis] * (this.owed[axis] || this.scrollRemainder[axis]) < 0) {
        this.owed[axis] = 0;
        this.scrollRemainder[axis] = 0;
      }
      const total = this.scrollRemainder[axis] + delta[axis] * this.wheelSpeed;
      const ticks = Math.trunc(total / 100);
      this.scrollRemainder[axis] = total % 100;
      // Bound the maximum queue on trackpad flings, but preserve whole
      // notches at all supported settings, sending them in paced groups.
      this.owed[axis] = Math.min(256, Math.max(-256, this.owed[axis] + ticks));
    }
    if (!this.wheelTimer) this.drainWheel();
  }
  stopWheel() {
    clearTimeout(this.wheelTimer);
    this.wheelTimer = null;
    this.owed = [0, 0];
    this.scrollRemainder = [0, 0];
  }
  drainWheel() {
    this.wheelTimer = null;
    if (
      this._rfbConnectionState !== "connected" ||
      this._viewOnly ||
      document.hidden
    ) {
      this.stopWheel();
      return;
    }
    const [x, y] = this.wheelPoint;
    const emit = (mask) => {
      this._sock.sQpush8(5);
      this._sock.sQpush8(mask & 127);
      this._sock.sQpush16(x);
      this._sock.sQpush16(y);
    };
    let sent = false;
    for (let axis = 0; axis < 2; axis++) {
      const dir = Math.sign(this.owed[axis]),
        n = Math.min(8, Math.abs(this.owed[axis]));
      const bit = axis ? (dir < 0 ? 8 : 16) : dir < 0 ? 32 : 64;
      for (let j = 0; j < n; j++) {
        emit(this.wheelHeld | bit);
        emit(this.wheelHeld);
        sent = true;
      }
      this.owed[axis] -= dir * n;
    }
    if (sent) this._sock.flush();
    if (this.owed.some(Boolean))
      this.wheelTimer = setTimeout(() => this.drainWheel(), 7);
  }
  _handleMouse(ev) {
    if (ev.type === "mousedown" || ev.type === "mouseup") this.stopWheel();
    super._handleMouse(ev);
  }
  _handleKeyEvent(sym, code, down, num, caps) {
    if (this.windows) {
      // Normalize both Windows keys to the selected macOS Command keysym.
      // Keep Ctrl as Ctrl, including terminal shortcuts.
      if (/^(Meta|OS)(Left|Right)$/.test(code)) {
        if (down) this.winHeld.add(code);
        else this.winHeld.delete(code);
        if (this.winHeld.size > 1 || (!down && this.winHeld.size)) return;
        this.sendKey(this.command, "MetaLeft", down);
        return;
      }
      if (/^Alt(Left|Right)$/.test(code) && sym !== 0xfe03) {
        sym = this.command === 0xffe9 ? 0xffe7 : 0xffe9;
      }
    }
    super._handleKeyEvent(sym, code, down, num, caps);
    if (!down && this.commandLatched && !/^(Shift|Meta|Alt|Control)/.test(code))
      this.latch(false);
  }
  latch(on) {
    if (this.commandLatched === on) return;
    this.commandLatched = on;
    this.sendKey(this.command, "MetaLeft", on);
    this.onLatch?.(on);
  }
  releaseKeys() {
    this.stopWheel();
    this._keyboard._allKeysUp();
    this.winHeld.clear();
    this.latch(false);
  }
  shortcut(key, code) {
    this.releaseKeys();
    this.sendKey(this.command, "MetaLeft", true);
    this.sendKey(key, code);
    this.sendKey(this.command, "MetaLeft", false);
    this.focus();
  }
  tune(mode) {
    if (!this.zrleInitialized) {
      this.zrleInitialized = true;
      if (mode !== "compat" && this._decoders[16])
        this._decoders[16] = workerZRLE(this, this._decoders[16]);
    }
    this.mode = mode;
    this.pipeline = mode !== "compat";
    const p = profile(this.pipeline ? mode : "6", this.slow > 0);
    this.qualityLevel = p.quality;
    this.compressionLevel = p.compression;
  }
  requestNext() {
    RFB.messages.fbUpdateRequest(
      this._sock,
      true,
      0,
      0,
      this._fbWidth,
      this._fbHeight,
    );
  }
  _handleDataRect() {
    this.encoding = encodingName(this._FBU.encoding);
    // Overlap one incremental request with decoding this frame. Do not queue
    // more requests for the same frame or interfere with continuous updates.
    if (
      this.pipeline &&
      this.readyForAhead &&
      !this.ahead &&
      !this._enabledContinuousUpdates &&
      !this._display.pending() &&
      !document.hidden
    ) {
      this.requestNext();
      this.ahead = true;
    }
    return super._handleDataRect();
  }
  _normalMsg() {
    const continuing = this._FBU.rects > 0;
    if (!continuing && this._sock.rQpeek8() !== 0) return super._normalMsg();
    if (!continuing) this._sock.rQshift8();
    if (!this._framebufferUpdate()) return false;
    if (!this._enabledContinuousUpdates && !this.ahead) this.requestNext();
    this.ahead = false;
    this.readyForAhead = true;
    this.updates++;
    return true;
  }
}
// Explicit clipboard actions are scoped to a live authenticated viewer.
// No local clipboard polling, automatic browser writes, or system-wide handlers.
function textTools(r, button, choice) {
  const call = r.clipboardRequest;
  let disposed = false,
    busy = false,
    quote = false,
    single = false;
  const controls = document.createElement("dialog");
  controls.className = "textBridge";
  controls.innerHTML = `<form method="dialog"><div class="row"><h2>文本剪贴板</h2><button aria-label="关闭">关闭</button></div>
 <p>仅手动传递文本，最多 64 KiB。发送会替换远端 Mac 剪贴板。</p>
 <textarea placeholder="可在这里粘贴中文、标点或多行文本" rows="6" spellcheck="false" autocomplete="off" aria-label="剪贴板文本"></textarea>
 <div class="clipActions"><button type="button" data-action="read">读取 Mac 剪贴板</button><button type="button" data-action="local">复制到本机</button>
 <button type="button" data-action="write">写入 Mac</button><button type="button" data-action="insert" class="primary">发送并粘贴</button></div>
 <p>点选标点直接粘贴到 Mac</p><div class="punctuation"></div>
 <small role="status"></small></form>`;
  document.getElementById("viewer").append(controls);
  const field = controls.querySelector("textarea"),
    result = controls.querySelector("small");
  const status = (text) => {
    result.textContent = text;
  };
  const dialog = (message) => {
    if (disposed) return;
    if (!controls.open) controls.showModal();
    status(message);
    field.focus();
  };
  const delay = (n) => new Promise((ok) => setTimeout(ok, n));
  async function guarded(fn) {
    if (busy || disposed) return;
    busy = true;
    try {
      await fn();
    } catch (e) {
      dialog(e.message);
    } finally {
      busy = false;
    }
  }
  async function insert(text, action = true) {
    if (disposed || !text) return;
    await call({ op: "write", text });
    if (disposed) return;
    if (action) {
      if (controls.open) controls.close();
      r.shortcut(118, "KeyV");
    } else status("已写入 Mac。");
  }
  async function copyLocal() {
    try {
      await navigator.clipboard.writeText(field.value);
      status("已复制到本机。");
    } catch {
      dialog("浏览器未允许写入。文本已选中，请用 Ctrl+C。");
      field.select();
    }
  }
  const fromMac = () =>
    guarded(async () => {
      const initial = await call({ op: "stamp" });
      if (disposed) return;
      r.shortcut(99, "KeyC");
      await delay(260);
      if (disposed) return;
      const data = await call({ op: "read", change: initial.change });
      if (disposed) return;
      field.value = data.text;
      await copyLocal();
      if (!controls.open) {
        field.value = "";
        flash("已复制到本机");
      }
    });
  const toMac = () =>
    guarded(async () => {
      let value;
      try {
        value = await navigator.clipboard.readText();
      } catch {
        dialog("请按 Ctrl+V 把文本粘贴到此处，再点「发送并粘贴」。");
        return;
      }
      if (!value) {
        dialog("本机剪贴板没有文本。");
        return;
      }
      await insert(value);
    });
  let note;
  function flash(text) {
    clearTimeout(note);
    const state = document.getElementById("state");
    state.textContent = text;
    note = setTimeout(() => {
      if (!disposed) state.textContent = "已连接";
    }, 1800);
  }
  controls.addEventListener("close", () => {
    field.value = "";
    status("");
    if (!disposed) r.focus();
  });
  controls.addEventListener("click", (e) => {
    const k = e.target.dataset.action;
    if (!k) return;
    guarded(async () => {
      if (k === "read") {
        const response = await call({ op: "read" });
        if (!disposed && controls.open) {
          field.value = response.text;
          status("已读取。可点「复制到本机」。");
        }
      } else if (k === "local") await copyLocal();
      else if (k === "write" || k === "insert")
        await insert(field.value, k === "insert");
    });
  });
  for (const char of "，。？！、：；“”‘’（）【】《》…—") {
    const key = document.createElement("button");
    key.type = "button";
    key.textContent = char;
    key.onclick = () => guarded(() => insert(char));
    controls.querySelector(".punctuation").append(key);
  }
  if (call) {
    button("剪贴板", "手动读取或发送纯文本", () =>
      dialog("快捷键 Ctrl+Shift+C / Ctrl+Shift+V，仅在远程画面内有效。"),
    );
    button("复制", "复制 Mac 中的选区到本机 · Ctrl+Shift+C", fromMac);
    button("粘贴", "将本机文本粘贴到 Mac · Ctrl+Shift+V", toMac);
  }
  const modes = [
    ["native", "跟随 Mac"],
    ["unicode", "中文标点"],
  ];
  if (call) modes.push(["paste", "标点快捷粘贴"]);
  let mode =
    localStorage.getItem("mini-punctuation") === "unicode"
      ? "unicode"
      : "native";
  const dropdown = choice("Windows 英文键盘输入中文标点", modes, mode, (v) => {
    if (
      v === "paste" &&
      !confirm(
        "将常用标点键作为粘贴快捷键，每次只把对应的中文标点写入 Mac 剪贴板并粘贴。会覆盖 Mac 剪贴板，仅在本次连接启用。",
      )
    ) {
      dropdown.value = mode;
      return;
    }
    mode = v;
    if (mode !== "paste") localStorage.setItem("mini-punctuation", mode);
  });
  const marks = {
    ",": "，",
    ".": "。",
    "?": "？",
    "!": "！",
    ":": "：",
    ";": "；",
    "(": "（",
    ")": "）",
    "[": "【",
    "]": "】",
    "<": "《",
    ">": "》",
    "\\": "、",
    $: "￥",
  };
  const handled = new Set();
  const keydown = (e) => {
    if (!e.isTrusted || e.isComposing) return;
    if (
      call &&
      e.ctrlKey &&
      e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      ["KeyC", "KeyV"].includes(e.code)
    ) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handled.add(e.code);
      if (!e.repeat) {
        r.releaseKeys();
        if (e.code === "KeyC") fromMac();
        else toMac();
      }
      return;
    }
    if (
      mode === "native" ||
      e.ctrlKey ||
      e.altKey ||
      e.metaKey ||
      r.commandLatched ||
      r.winHeld.size ||
      e.code.startsWith("Numpad")
    )
      return;
    let ch = marks[e.key];
    if (e.key === '"') {
      quote = !quote;
      ch = quote ? "“" : "”";
    }
    if (e.key === "'") {
      single = !single;
      ch = single ? "‘" : "’";
    }
    if (!ch) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    handled.add(e.code);
    // Don't pass a held Shift through to a Unicode symbol or to Command-V.
    r.releaseKeys();
    if (mode === "paste") {
      if (!busy) guarded(() => insert(ch));
      else flash("粘贴中，请稍后再按");
    } else r.sendKey(0x01000000 | ch.codePointAt(0), "Unidentified");
  };
  const keyup = (e) => {
    if (handled.delete(e.code)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  r._canvas.addEventListener("keydown", keydown, true);
  r._canvas.addEventListener("keyup", keyup, true);
  return () => {
    disposed = true;
    clearTimeout(note);
    field.value = "";
    controls.remove();
    r._canvas.removeEventListener("keydown", keydown, true);
    r._canvas.removeEventListener("keyup", keyup, true);
  };
}

function controls(r, anchor) {
  const bar = document.createElement("span");
  bar.className = "inputTools";
  anchor.after(bar);
  function button(label, title, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = fn;
    bar.append(b);
    return b;
  }
  function choice(title, options, value, fn) {
    const select = document.createElement("select");
    select.title = title;
    select.setAttribute("aria-label", title);
    for (const [id, label] of options) select.add(new Option(label, id));
    select.value = String(value);
    select.onchange = () => {
      fn(select.value);
      r.focus();
    };
    bar.append(select);
    return select;
  }
  choice(
    "滚轮速度",
    speeds.map((v) => [v, "滚轮 " + v + "×"]),
    r.wheelSpeed,
    (v) => {
      r.wheelSpeed = Number(v);
      r.stopWheel();
      localStorage.setItem("mini-wheel", v);
    },
  );
  const cmd = button("⌘", "单击后按下一个键，或再次点击取消", () => {
    r.latch(!r.commandLatched);
    r.focus();
  });
  r.onLatch = (on) => cmd.setAttribute("aria-pressed", String(on));
  r.onLatch(false);
  const combos = [
    ["", "发送组合键"],
    ["Tab", "⌘ Tab · 切换应用"],
    ["Space", "⌘ 空格 · 搜索"],
    ["c", "⌘ C · 复制"],
    ["v", "⌘ V · 粘贴"],
    ["x", "⌘ X · 剪切"],
    ["a", "⌘ A · 全选"],
    ["z", "⌘ Z · 撤销"],
    ["s", "⌘ S · 保存"],
    ["w", "⌘ W · 关闭窗口"],
    ["t", "⌘ T · 新标签页"],
    ["l", "⌘ L · 地址栏"],
    ["r", "⌘ R · 刷新"],
    ["release", "释放全部按键"],
  ];
  const chooser = choice("直接发送快捷键", combos, "", (v) => {
    chooser.value = "";
    if (!v || v === "release") {
      r.releaseKeys();
      return;
    }
    if (v === "Tab") r.shortcut(0xff09, "Tab");
    else if (v === "Space") r.shortcut(32, "Space");
    else r.shortcut(v.charCodeAt(0), "Key" + v.toUpperCase());
  });
  if (r.windows)
    choice(
      "Windows 键映射到 ⌘。如果没有生效，请试另一种 Mac 键码。Ctrl 保持为 Control。",
      [
        [0xffeb, "Win → ⌘"],
        [0xffe7, "Win → ⌘ · Meta"],
        [0xffe9, "Win → ⌘ · Alt"],
      ],
      r.command,
      (v) => {
        r.releaseKeys();
        r.command = Number(v);
        localStorage.setItem("mini-command", v);
      },
    );
  const clearText = textTools(r, button, choice);
  const release = () => r.releaseKeys();
  const visibility = () => {
    if (document.hidden) release();
  };
  const focusKey = (e) => {
    if (!r.windows) return;
    // Windows can consume the key-up of a shell shortcut. Release on the
    // next event without a physical Windows modifier.
    if (!e.metaKey && r.winHeld.size && !/^(Meta|OS)/.test(e.code || ""))
      r.releaseKeys();
  };
  r._canvas.addEventListener("blur", release);
  window.addEventListener("blur", release);
  document.addEventListener("visibilitychange", visibility);
  for (const event of ["keydown", "mousedown"])
    r._canvas.addEventListener(event, focusKey, true);
  let locked = false,
    disposed = false;
  const fullscreen = () => {
    if (!document.fullscreenElement) unlock();
  };
  function unlock() {
    if (locked) navigator.keyboard?.unlock?.();
    locked = false;
    if (capture) {
      capture.textContent = "捕获按键";
      capture.setAttribute("aria-pressed", "false");
    }
  }
  let capture = null;
  if (navigator.keyboard?.lock && document.fullscreenEnabled) {
    capture = button(
      "捕获按键",
      "进入全屏并请求浏览器将支持的快捷键发送到远端。Esc 可退出全屏。",
      async () => {
        if (locked) {
          unlock();
          r.focus();
          return;
        }
        try {
          if (!document.fullscreenElement)
            await document.getElementById("viewer").requestFullscreen();
          if (disposed) return;
          await navigator.keyboard.lock([
            "MetaLeft",
            "MetaRight",
            "Tab",
            "Space",
            "KeyC",
            "KeyV",
            "KeyX",
            "KeyS",
            "KeyA",
            "KeyW",
            "KeyT",
            "KeyR",
            "KeyL",
            "KeyZ",
          ]);
          locked = true;
          if (disposed || !document.fullscreenElement) {
            unlock();
            return;
          }
          capture.textContent = "取消捕获";
          capture.setAttribute("aria-pressed", "true");
          r.focus();
        } catch {
          unlock();
          capture.textContent = "未获授权";
          r.focus();
        }
      },
    );
    document.addEventListener("fullscreenchange", fullscreen);
  }
  return () => {
    disposed = true;
    unlock();
    release();
    r._canvas.removeEventListener("blur", release);
    window.removeEventListener("blur", release);
    document.removeEventListener("visibilitychange", visibility);
    document.removeEventListener("fullscreenchange", fullscreen);
    for (const event of ["keydown", "mousedown"])
      r._canvas.removeEventListener(event, focusKey, true);
    clearText();
    bar.remove();
  };
}

export function monitor(r, output) {
  const detach = controls(r, output);
  let last = performance.now(),
    bytes = r.received,
    updates = r.updates,
    latency = null,
    stopped = false;
  const measure = async () => {
    if (document.hidden || stopped) return;
    const start = performance.now();
    try {
      const res = await fetch("/health", {
        cache: "no-store",
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) latency = Math.round(performance.now() - start);
    } catch {
      latency = null;
    }
  };
  measure();
  const ping = setInterval(measure, 5000);
  const sampling = setInterval(() => {
    const now = performance.now(),
      elapsed = (now - last) / 1000;
    const mbps = ((r.received - bytes) * 8) / elapsed / 1000000;
    const fps = Math.round((r.updates - updates) / elapsed);
    last = now;
    bytes = r.received;
    updates = r.updates;
    if (document.hidden) return;
    if (r.mode === "auto") {
      const slow = latency > 65 || mbps > 25;
      const next = slow ? 6 : Math.max(0, r.slow - 1);
      const change = !!r.slow !== !!next;
      r.slow = next;
      if (change) r.tune("auto");
    }
    output.textContent = [
      latency === null ? "测量中" : latency + " ms",
      fps + " 更新/s",
      mbps.toFixed(1) + " Mb/s",
      r.encoding === "ZRLE" && r.usedWorker ? "ZRLE · 并行" : r.encoding,
    ]
      .filter(Boolean)
      .join(" · ");
    output.title =
      r._fbWidth +
      " × " +
      r._fbHeight +
      " · HTTP 往返时间、每秒完成的画面更新数、解压后的协议速率与最近编码。静止画面可为 0。";
  }, 1500);
  return () => {
    detach();
    stopped = true;
    clearInterval(ping);
    clearInterval(sampling);
    output.textContent = "";
  };
}
