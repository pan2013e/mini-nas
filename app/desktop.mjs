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
  let batch = [],
    pixels = 0,
    batches = false;
  const sendBatch = () => {
    if (!batch.length || closed) return;
    const items = batch;
    batch = [];
    worker.postMessage(
      items.length === 1 ? items[0] : items,
      items.map((item) => item.buffer),
    );
  };
  const close = () => {
    if (closed) return;
    closed = true;
    worker.terminate();
    batch = [];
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
      batches = typeof data.simd === "boolean";
      client.simd = data.simd;
      return;
    }
    if (data.error) {
      fail();
      return;
    }
    const now = performance.now();
    for (const item of Array.isArray(data) ? data : [data]) {
      const job = tasks.get(item.id);
      if (!job) {
        item.bitmap?.close();
        continue;
      }
      client.timings.peak = Math.max(client.timings.peak, tasks.size);
      tasks.delete(item.id);
      pixels -= job.pixels;
      const m = client.timings;
      m.rects++;
      m.decode += item.decode || 0;
      m.paint += item.paint || 0;
      m.wait += Math.max(
        0,
        now - job.start - (item.decode || 0) - (item.paint || 0),
      );
      job.frame = item.bitmap;
      job.ready = true;
      job.resolve();
    }
  };
  return {
    decodeRect(x, y, w, h, sock, display, depth) {
      if (!started && (!initialized || closed || depth !== 24)) {
        close();
        return sync.decodeRect(x, y, w, h, sock, display, depth);
      }
      started = true;
      // noVNC already waits between framebuffer updates. Bound the work
      // within a *single* large update as well. Leave the next rectangle
      // intact in the socket, including its length, until we resume.
      if (
        length === null &&
        (tasks.size >= 8 || (tasks.size && pixels + w * h > 6 * 1024 * 1024))
      ) {
        sendBatch();
        client._flushing = true;
        client.timings.pauses++;
        display.flush().then(() => {
          if (closed || client._rfbConnectionState !== "connected") return;
          client._flushing = false;
          if (sock.rQlen()) client._handleMessage();
        });
        return false;
      }
      if (length === null) {
        if (sock.rQwait("ZRLE size", 4)) return false;
        length = sock.rQshift32();
      }
      if (sock.rQwait("ZRLE payload", length)) return false;
      const input = sock.rQshiftBytes(length, true);
      length = null;
      const id = ++serial,
        job = { ready: false, start: performance.now(), pixels: w * h };
      job.promise = new Promise((resolve) => (job.resolve = resolve));
      tasks.set(id, job);
      display.videoFrame(x, y, w, h, job);
      pixels += job.pixels;
      client.timings.peak = Math.max(client.timings.peak, tasks.size);
      const small = batches && w * h <= 65536;
      if (!small) sendBatch();
      batch.push({ id, w, h, buffer: input.buffer });
      // Only combine packets already available in this turn. Never hold an
      // isolated input echo until another network packet or animation tick.
      if (!small || batch.length >= 4) sendBatch();
      else if (batch.length === 1) queueMicrotask(sendBatch);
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

function timings() {
  return {
    rects: 0,
    decode: 0,
    paint: 0,
    wait: 0,
    peak: 0,
    pauses: 0,
    flips: 0,
    submit: 0,
  };
}

export class Desktop extends RFB {
  constructor(target, ws) {
    super(target, ws, { shared: true });
    this.windows = /^Win/.test(
      navigator.userAgentData?.platform || navigator.platform,
    );
    this.winHeld = new Set();
    this.inputEpoch = 0;
    this.pendingKeys = 0;
    this.inputQueue = Promise.resolve();
    this.fastKeys = new Set();
    this.cursorMode = localStorage.getItem("mini-cursor") || "auto";
    this.fastTyping = localStorage.getItem("mini-fast-typing") !== "off";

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
    this.timings = timings();
    const d = this._display;
    const flip = d.flip.bind(d);
    d.flip = (queued) => {
      if (!queued && d.pending()) return flip(queued);
      const start = performance.now();
      flip(queued);
      this.timings.submit += performance.now() - start;
      this.timings.flips++;
      if (!this.videoActive) this.visualUpdate();
    };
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
  _refreshCursor() {
    if (!this._canvas || !this._cursor?._target) return;
    const image = this._cursorImage;
    const mode = this.cursorMode || "auto";
    if (
      mode === "remote" &&
      image?.w &&
      image.h &&
      !this._shouldShowDotCursor()
    ) {
      super._refreshCursor();
      return;
    }
    if (this._cursor._canvas?.width) this._cursor.clear();
    this._canvas.style.cursor =
      mode === "local"
        ? "default"
        : this.shapeHint || this.remoteShape || "default";
  }
  _updateCursor(rgba, hx, hy, w, h) {
    // For standard VNC cursor updates classify common shapes using their
    // masks, then let the browser paint a high-DPI pointer with a native hotspot.
    let l = w,
      t = h,
      right = -1,
      bottom = -1;
    for (let i = 0; i < w * h; i++) {
      if (rgba[i * 4 + 3] < 96) continue;
      const x = i % w,
        y = Math.floor(i / w);
      l = Math.min(l, x);
      t = Math.min(t, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
    const width = right - l + 1,
      height = bottom - t + 1;
    this.remoteShape = "default";
    if (width > 0 && height > 0) {
      const dx = (hx - l) / width,
        dy = (hy - t) / height;
      if (dx > 0.2 && dx < 0.8 && dy > 0.2 && dy < 0.8) {
        if (width < height * 0.62) this.remoteShape = "text";
        else if (width > height * 1.5) this.remoteShape = "ew-resize";
        else this.remoteShape = "crosshair";
      } else if (dx > 0.22 && dx < 0.76 && dy < 0.23)
        this.remoteShape = "pointer";
    }
    this.shapeHint = null;
    super._updateCursor(rgba, hx, hy, w, h);
  }
  // Physical keys are kept on RFB. Only ordinary unmodified typing
  // is sent as down/up pairs; chords, held keys and navigation keep their timing.
  typeTap(sym) {
    if (this._rfbConnectionState !== "connected" || this._viewOnly) return;
    for (const state of [1, 0]) {
      this._sock.sQpush8(4);
      this._sock.sQpush8(state);
      this._sock.sQpush16(0);
      this._sock.sQpush32(sym);
    }
    this._sock.flush();
  }
  queueInput(action) {
    const epoch = this.inputEpoch;
    this.pendingKeys++;
    const run = async () => {
      if (epoch === this.inputEpoch && this._rfbConnectionState === "connected")
        await action();
    };
    this.inputQueue = this.inputQueue
      .then(run)
      .catch(() => {
        this.inputWarning?.("发送失败，请重试");
      })
      .finally(() => {
        this.pendingKeys--;
      });
  }
  cancelInput() {
    this.inputEpoch++;
    this.fastKeys.clear();
    this.releaseKeys();
  }

  _handleKeyEvent(sym, code, down, num, caps) {
    if (!down && this.fastKeys.delete(code)) return;
    if (
      this.fastTyping &&
      this.windows &&
      !this._qemuExtKeyEventSupported &&
      down &&
      /^(Key[A-Z]|Digit[0-9])$/.test(code) &&
      sym >= 32 &&
      sym <= 126 &&
      !this.commandLatched &&
      !this.winHeld.size &&
      !Object.keys(this._keyboard._keyDownList).some((k) =>
        /^(Shift|Control|Alt|Meta|OS)/.test(k),
      )
    ) {
      this.fastKeys.add(code);
      if (this.pendingKeys) this.queueInput(() => this.typeTap(sym));
      else this.typeTap(sym);
      return;
    }
    if (this.pendingKeys && !this.releasing) {
      this.queueInput(() => this.ordinaryKey(sym, code, down, num, caps));
      return;
    }
    this.ordinaryKey(sym, code, down, num, caps);
  }
  ordinaryKey(sym, code, down, num, caps) {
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
    this.releasing = true;
    this._keyboard._allKeysUp();
    this.releasing = false;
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
  visualUpdate() {
    if (this.keyTime) {
      const ms = performance.now() - this.keyTime;
      if (ms < 3000) this.keyResponse = ms;
      this.keyTime = 0;
    }
  }
  markInput() {
    const now = performance.now();
    if (!this.keyTime || now - this.keyTime > 3000) this.keyTime = now;
    // While a large rectangle is arriving, overlap the next incremental
    // request with the current update. At most one outstanding prefetch.
    if (
      this.wan &&
      this._FBU.rects > 0 &&
      this.readyForAhead &&
      !this.ahead &&
      this.pipeline &&
      !this.videoActive &&
      !this._enabledContinuousUpdates &&
      !document.hidden
    ) {
      queueMicrotask(() => {
        if (
          this._rfbConnectionState === "connected" &&
          this._FBU.rects > 0 &&
          !this.ahead &&
          !this.videoActive &&
          !this._enabledContinuousUpdates
        ) {
          this.requestNext();
          this.ahead = true;
        }
      });
    }
  }
  requestNext() {
    if (this.videoActive) return;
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
      !this.videoActive &&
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
    if (
      this.wan &&
      this.pipeline &&
      !this.ahead &&
      !this.videoActive &&
      this.readyForAhead &&
      !this._enabledContinuousUpdates &&
      !document.hidden &&
      !this._display.pending() &&
      (continuing || this._sock.rQlen() >= 3)
    ) {
      this.requestNext();
      this.ahead = true;
    }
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
  r.hasInputAPI = false;
  if (call)
    call({ op: "inputStatus" })
      .then((v) => {
        r.hasInputAPI = typeof v.authorized === "boolean";
      })
      .catch(() => {});

  let disposed = false,
    busy = false,
    quote = false,
    single = false;
  const controls = document.createElement("dialog");
  controls.className = "textBridge";
  controls.innerHTML = `<form method="dialog"><div class="row"><h2>剪贴板</h2><button aria-label="关闭">关闭</button></div>
 <p>发送会替换 Mac 剪贴板。文本最多 64 KiB。${r.sendImage ? "可在下方直接粘贴图片，PNG 最多 8 MiB。" : ""}</p>
 <textarea placeholder="可在这里粘贴中文、标点或多行文本" rows="6" spellcheck="false" autocomplete="off" aria-label="剪贴板文本"></textarea>
 <div class="clipPreview" hidden><img alt="待发送图片"><button type="button" data-action="clear">移除图片</button></div>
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
  let picture = null;
  const preview = controls.querySelector(".clipPreview"),
    thumb = preview.querySelector("img");
  function clearPicture() {
    if (picture) URL.revokeObjectURL(thumb.src);
    thumb.removeAttribute("src");
    picture = null;
    preview.hidden = true;
    field.hidden = false;
    for (const node of controls.querySelectorAll(
      '[data-action="local"],[data-action="read"],.punctuation',
    ))
      node.hidden = false;
  }
  async function asPNG(blob) {
    if (
      !blob ||
      !["image/png", "image/jpeg", "image/webp"].includes(blob.type) ||
      blob.size > 8 * 1024 * 1024
    )
      throw Error("请粘贴 8 MiB 以内的 PNG、JPEG 或 WebP 图片。");
    const bitmap = await createImageBitmap(blob);
    try {
      if (
        bitmap.width > 8192 ||
        bitmap.height > 8192 ||
        bitmap.width * bitmap.height > 16777216
      )
        throw Error("图片过大，最多 1600 万像素。");
      if (blob.type === "image/png") return blob;
      const c = document.createElement("canvas");
      c.width = bitmap.width;
      c.height = bitmap.height;
      c.getContext("2d").drawImage(bitmap, 0, 0);
      const png = await new Promise((resolve) =>
        c.toBlob(resolve, "image/png"),
      );
      if (!png || png.size > 8 * 1024 * 1024)
        throw Error("转换为 PNG 后超过 8 MiB。");
      return png;
    } finally {
      bitmap.close();
    }
  }
  async function insertImage(blob, paste) {
    if (disposed) return;
    const fromPanel = controls.open;
    if (fromPanel) status("正在发送图片…");
    else flash("正在发送图片…");
    await r.sendImage(blob);
    if (disposed || (fromPanel && !controls.open)) return;
    if (paste && !document.hidden && document.hasFocus()) {
      if (controls.open) controls.close();
      r.shortcut(118, "KeyV");
      flash("图片已发送");
    } else if (controls.open) status("图片已写入 Mac 剪贴板。");
    else flash("图片已写入 Mac，可手动粘贴");
  }
  if (r.sendImage)
    controls.addEventListener("paste", (event) => {
      const file = Array.from(event.clipboardData?.files || []).find((f) =>
        f.type.startsWith("image/"),
      );
      if (!file) return;
      event.preventDefault();
      guarded(async () => {
        const png = await asPNG(file);
        if (disposed || !controls.open) return;
        clearPicture();
        picture = png;
        thumb.src = URL.createObjectURL(png);
        preview.hidden = false;
        field.hidden = true;
        for (const node of controls.querySelectorAll(
          '[data-action="local"],[data-action="read"],.punctuation',
        ))
          node.hidden = true;
        status("图片 · " + Math.ceil(png.size / 1024) + " KiB · 仅发送至 Mac");
      });
    });
  const toMac = () =>
    guarded(async () => {
      let value, image;
      try {
        if (r.sendImage && navigator.clipboard?.read) {
          const items = await navigator.clipboard.read();
          const entry = items.find((item) => item.types.includes("image/png"));
          if (entry) image = await entry.getType("image/png");
          else {
            const item = items.find((i) => i.types.includes("text/plain"));
            if (item) value = await (await item.getType("text/plain")).text();
          }
        } else value = await navigator.clipboard.readText();
      } catch {
        dialog("请按 Ctrl+V 粘贴到此处，再点「发送并粘贴」。");
        return;
      }
      if (image) return insertImage(await asPNG(image), true);
      if (!value) {
        dialog("未找到支持的剪贴板内容。");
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
    clearPicture();
    field.value = "";
    status("");
    if (!disposed) r.focus();
  });
  controls.addEventListener("click", (e) => {
    const k = e.target.dataset.action;
    if (!k) return;
    guarded(async () => {
      if (k === "clear") {
        clearPicture();
        status("");
        field.focus();
        return;
      }
      if (picture && (k === "write" || k === "insert"))
        return insertImage(picture, k === "insert");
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
    button("剪贴板", "手动传送剪贴板内容", () =>
      dialog("快捷键 Ctrl+Shift+C / Ctrl+Shift+V，仅在远程画面内有效。"),
    );
    button("复制", "复制 Mac 中的选区到本机 · Ctrl+Shift+C", fromMac);
    button("粘贴", "将本机剪贴板粘贴到 Mac · Ctrl+Shift+V", toMac);
  }
  const modes = [
    ["native", "跟随 Mac"],
    ["unicode", "中文标点"],
    ["full", "全角字符"],
    ["plain", "半角直通"],
  ];
  if (call) modes.push(["paste", "标点粘贴"]);
  let mode = localStorage.getItem("mini-punctuation");
  if (!modes.some(([k]) => k === mode) || mode === "paste") mode = "native";
  const dropdown = choice("标点与全角输入", modes, mode, (v) => {
    if (
      v === "paste" &&
      !confirm("将标点键作为粘贴快捷键，替换 Mac 剪贴板，仅本次连接生效。")
    ) {
      dropdown.value = mode;
      return;
    }
    mode = v;
    if (v !== "paste") localStorage.setItem("mini-punctuation", v);
  });
  dropdown.id = "widthMode";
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
    "^": "……",
    _: "——",
  };
  const full = (c) =>
    c === " "
      ? "　"
      : /^[!-~]$/.test(c)
        ? String.fromCharCode(c.charCodeAt(0) + 0xfee0)
        : c;
  // Only remember whether the immediately preceding input was a digit.
  // Don't read the remote field or retain a typing history.
  let afterDigit = false;
  const isDigit = (c) => /^\p{Nd}$/u.test(c);
  const decimal = (c, previous) => previous && [".", "。", "．"].includes(c);
  function clearDigit() {
    afterDigit = false;
  }
  function convert(c, style, previous = false) {
    if (style !== "plain" && decimal(c, previous)) return ".";
    if (style === "full") return full(c);
    if (style === "plain") return c;
    if (c === '"') {
      quote = !quote;
      return quote ? "“" : "”";
    }
    if (c === "'") {
      single = !single;
      return single ? "‘" : "’";
    }
    return Object.hasOwn(marks, c) ? marks[c] : c;
  }
  const panel = document.createElement("dialog");
  panel.className = "quickType";
  panel.innerHTML = `<div class="row"><h2>快速输入</h2><button type="button" aria-label="取消输入">取消</button></div>
  <textarea autocomplete="off" spellcheck="false" rows="4" aria-label="本地输入" placeholder="先在这里输入或选字，再一次发送到 Mac"></textarea>
  <div class="row"><select aria-label="快速输入格式"><option value="plain">保留原文</option><option value="unicode">中文标点</option><option value="full">全角字符</option></select><button type="button" class="sendText primary">发送到 Mac</button></div>
  <label class="draftRepeat"><input type="checkbox"> 连续输入，发送后保留本地输入框</label>
  <small role="status"></small>`;
  document.getElementById("viewer").append(panel);
  const draft = panel.querySelector("textarea"),
    format = panel.querySelector("select"),
    feedback = panel.querySelector("small"),
    send = panel.querySelector(".sendText");
  function compose() {
    if (panel.open) return;
    format.value =
      mode === "full" ? "full" : mode === "unicode" ? "unicode" : "plain";
    feedback.textContent =
      "本地即时输入，Enter 发送，Shift+Enter 换行。请勿输入密码。";
    send.textContent = "发送到 Mac";
    panel.showModal();
    draft.focus();
  }
  panel.querySelector("button").onclick = () => panel.close();
  panel.onclose = () => {
    draft.value = "";
    if (!disposed) r.focus();
  };
  let pasteInstead = false;
  const resetSend = () => {
    pasteInstead = false;
    send.textContent = "发送到 Mac";
  };
  draft.oninput = format.onchange = resetSend;
  async function commit() {
    if (!draft.value || send.disabled || !call) return;
    const save = [quote, single];
    quote = false;
    single = false;
    const characters = Array.from(draft.value);
    const text = characters
      .map((c, i) =>
        convert(c, format.value, i > 0 && isDigit(characters[i - 1])),
      )
      .join("");
    [quote, single] = save;
    send.disabled = true;
    draft.readOnly = true;
    try {
      if (!pasteInstead) {
        if (
          !r.hasInputAPI ||
          /[\r\n\t]/.test(text) ||
          new TextEncoder().encode(text).length > 4096
        ) {
          pasteInstead = true;
        } else {
          const result = await call({ op: "type", text });
          if (disposed || !panel.open) return;
          if (result.authorized) {
            if (panel.querySelector(".draftRepeat input")?.checked) {
              draft.value = "";
              draft.focus();
              feedback.textContent = "已发送，可继续输入。Esc 退出。";
              return;
            }
            panel.close();
            return;
          }
          pasteInstead = true;
        }
        send.textContent = "确认粘贴";
        feedback.textContent =
          "多行、长文本或未获辅助功能权限时需要通过 Mac 剪贴板发送。再次点击会覆盖远端剪贴板。";
        return;
      }
      await insert(text);
      panel.close();
    } catch (e) {
      feedback.textContent = e.message;
    } finally {
      draft.readOnly = false;
      send.disabled = false;
    }
  }
  send.onclick = commit;
  draft.onkeydown = (e) => {
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.isComposing &&
      e.keyCode !== 229
    ) {
      e.preventDefault();
      if (!e.repeat && !pasteInstead) commit();
    }
  };
  if (call)
    button("输入", "本地快速输入 · Ctrl+Shift+Enter", () => {
      resetSend();
      compose();
    });
  // The normal Ctrl+V still belongs to the remote app. This hint never
  // reads clipboard data, synthesizes an input event or takes keyboard focus.
  let hintTimer;
  const hint = document.createElement("div");
  hint.id = "pasteHint";
  hint.hidden = true;
  hint.setAttribute("role", "status");
  hint.setAttribute("aria-atomic", "true");
  hint.innerHTML =
    "<span>从本机粘贴到 Mac</span><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>V</kbd>";
  if (call) document.getElementById("viewer").append(hint);
  function hideHint() {
    clearTimeout(hintTimer);
    hint.hidden = true;
  }
  r._canvas.addEventListener("blur", hideHint);
  r.inputWarning = flash;
  const handled = new Set();
  const keydown = (e) => {
    if (!e.isTrusted) return;
    if (
      !e.repeat &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      (e.key.length === 1 || ["Enter", "Backspace", "Delete"].includes(e.key))
    )
      r.markInput();
    const previous = afterDigit;
    afterDigit =
      !e.isComposing &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !r.commandLatched &&
      !r.winHeld.size &&
      isDigit(e.key);
    if (e.isComposing) return;
    if (
      call &&
      e.code === "KeyV" &&
      e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !r.commandLatched &&
      !r.winHeld.size &&
      !e.repeat
    ) {
      hideHint();
      if (!e.shiftKey) {
        hint.hidden = false;
        hintTimer = setTimeout(hideHint, 3200);
      }
    }
    if (
      call &&
      e.ctrlKey &&
      e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      ["KeyC", "KeyV", "Enter"].includes(e.code)
    ) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handled.add(e.code);
      if (!e.repeat) {
        r.releaseKeys();
        if (e.code === "Enter") {
          resetSend();
          compose();
        } else if (e.code === "KeyC") fromMac();
        else toMac();
      }
      return;
    }
    if (
      mode === "plain" ||
      e.ctrlKey ||
      e.altKey ||
      e.metaKey ||
      r.commandLatched ||
      r.winHeld.size ||
      e.code.startsWith("Numpad")
    )
      return;
    if (mode === "native" && (!call || !r.hasInputAPI)) return;
    const original = e.key;
    const ch = convert(original, mode, previous);
    const point = decimal(original, previous);
    if ((ch === original && !point) || original.length !== 1) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    handled.add(e.code);
    const captured = mode;
    if (e.shiftKey) r.releaseKeys();
    if (point) {
      if (r.pendingKeys) r.queueInput(() => r.typeTap(46));
      else r.typeTap(46);
      return;
    }
    if (!call || (!r.hasInputAPI && captured !== "paste")) {
      for (const c of ch) r.typeTap(0x01000000 | c.codePointAt(0));
      return;
    }
    if (
      captured !== "paste" &&
      r.orderedInput &&
      !r.pendingKeys &&
      original.charCodeAt(0) >= 32 &&
      original.charCodeAt(0) <= 126
    ) {
      r.orderedInput({
        op: captured === "native" ? "punctuation" : "type",
        text: ch,
        original: original.charCodeAt(0),
      });
      return;
    }
    r.queueInput(async () => {
      if (disposed) return;
      if (captured === "paste") {
        await call({ op: "write", text: ch });
        if (!disposed) {
          r.shortcut(118, "KeyV");
          await delay(60);
        }
        return;
      }
      const result = await call({
        op: captured === "native" ? "punctuation" : "type",
        text: ch,
      });
      if (disposed) return;
      if (captured === "native" && result.chinese === false)
        r.typeTap(original.charCodeAt(0));
      else if (!result.authorized) {
        flash("请授权辅助功能");
        for (const c of ch) r.typeTap(0x01000000 | c.codePointAt(0));
      }
    });
  };
  const keyup = (e) => {
    if (handled.delete(e.code)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  const resets = ["pointerdown", "blur", "compositionstart", "paste", "wheel"];
  for (const event of resets)
    r._canvas.addEventListener(event, clearDigit, true);
  window.addEventListener("blur", clearDigit);
  r._canvas.addEventListener("keydown", keydown, true);
  r._canvas.addEventListener("keyup", keyup, true);
  return () => {
    disposed = true;
    clearTimeout(note);
    field.value = "";
    clearPicture();
    controls.remove();
    draft.value = "";
    panel.remove();
    r.inputWarning = null;
    hideHint();
    r._canvas.removeEventListener("blur", hideHint);
    hint.remove();
    for (const event of resets)
      r._canvas.removeEventListener(event, clearDigit, true);
    window.removeEventListener("blur", clearDigit);
    r._canvas.removeEventListener("keydown", keydown, true);
    r._canvas.removeEventListener("keyup", keyup, true);
  };
}

function controls(r, anchor) {
  const row = document.getElementById("deskActions");
  const bar = document.getElementById("deskFields");
  const extras = document.getElementById("deskExtras");
  const copies = document.getElementById("deskClipboard");
  const menu = document.getElementById("deskMenu");
  const openButton = document.getElementById("deskOptions");
  const inserted = [];
  const put = (parent, el) => {
    parent.append(el);
    inserted.push(el);
    return el;
  };
  const hide = () => {
    menu.hidden = true;
    openButton.setAttribute("aria-expanded", "false");
  };
  function dismiss(e) {
    if (
      !menu.hidden &&
      !menu.contains(e.target) &&
      !openButton.contains(e.target)
    )
      hide();
  }
  const escape = (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      hide();
      r.focus();
    }
  };
  document.addEventListener("pointerdown", dismiss, true);
  document.addEventListener("keydown", escape, true);
  openButton.onclick = () => {
    if (!menu.hidden) {
      hide();
      r.focus();
      return;
    }
    menu.hidden = false;
    openButton.setAttribute("aria-expanded", "true");
    if (r.clipboardRequest) {
      r.clipboardRequest({ op: "inputStatus" })
        .then((v) => {
          r.hasInputAPI = typeof v.authorized === "boolean";
          status.textContent = v.authorized
            ? "Mac 直接输入已授权"
            : "Mac 直接输入未授权";
        })
        .catch(() => (status.textContent = "输入助手不可用"));
    }
  };
  document.getElementById("closeOptions").onclick = () => {
    hide();
    r.focus();
  };
  const status = put(menu, document.createElement("small"));
  status.className = "statusInput";
  function button(label, title, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => {
      hide();
      fn();
    };
    if (label === "⌘") b.id = "cmdLatch";
    if (label === "输入") {
      b.id = "quickInput";
      b.textContent = "快速输入";
    }
    if (label === "剪贴板") b.id = "clipboardMenu";
    const parent = ["⌘", "输入", "剪贴板"].includes(label)
      ? row
      : label === "捕获按键"
        ? extras
        : copies;
    put(parent, b);
    return b;
  }
  function choice(title, options, value, fn) {
    const s = document.createElement("select");
    s.title = title;
    s.setAttribute("aria-label", title);
    for (const [id, label] of options) s.add(new Option(label, id));
    s.value = String(value);
    s.onchange = () => {
      fn(s.value);
      hide();
      r.focus();
    };
    if (title === "标点与全角输入") put(row, s);
    else {
      const label = document.createElement("label");
      label.textContent = title.startsWith("Windows")
        ? "Win 键映射"
        : title === "直接发送快捷键"
          ? "快捷键"
          : title;
      label.append(s);
      put(bar, label);
    }
    return s;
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
  const clearVideo = videoControls(r, choice, menu, put);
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
  choice(
    "鼠标样式",
    [
      ["auto", "自动 · 高清"],
      ["local", "系统箭头"],
      ["remote", "VNC 原始光标"],
    ],
    r.cursorMode,
    (v) => {
      r.cursorMode = v;
      r.shapeHint = null;
      r._refreshCursor();
      localStorage.setItem("mini-cursor", v);
    },
  );
  choice(
    "打字模式",
    [
      ["on", "快速轻触"],
      ["off", "原始按键"],
    ],
    r.fastTyping ? "on" : "off",
    (v) => {
      r.cancelInput();
      r.fastTyping = v === "on";
      localStorage.setItem("mini-fast-typing", v);
    },
  );
  const release = () => r.cancelInput();
  let cursorTimer = null,
    cursorBusy = false,
    lastProbe = 0;
  const shapes = new Set([
    "default",
    "text",
    "pointer",
    "grab",
    "grabbing",
    "ew-resize",
    "ns-resize",
    "crosshair",
    "copy",
    "alias",
    "not-allowed",
  ]);
  async function cursorProbe() {
    cursorTimer = null;
    if (
      disposed ||
      cursorBusy ||
      r.cursorMode !== "auto" ||
      !r.clipboardRequest ||
      document.hidden
    )
      return;
    cursorBusy = true;
    lastProbe = performance.now();
    try {
      const hint = await r.clipboardRequest({ op: "cursor" });
      if (!disposed && r.cursorMode === "auto") {
        r.shapeHint = shapes.has(hint.cursor) ? hint.cursor : null;
        r._refreshCursor();
      }
    } catch {
    } finally {
      cursorBusy = false;
    }
  }
  const move = () => {
    if (
      !r.hasInputAPI ||
      !r.clipboardRequest ||
      r.cursorMode !== "auto" ||
      cursorTimer !== null
    )
      return;
    cursorTimer = setTimeout(
      cursorProbe,
      Math.max(44, 135 - (performance.now() - lastProbe)),
    );
  };
  r._canvas.addEventListener("mousemove", move);
  r._canvas.addEventListener("mousedown", move);
  r._refreshCursor();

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
    clearVideo();
    clearText();
    clearTimeout(cursorTimer);
    r._canvas.removeEventListener("mousemove", move);
    r._canvas.removeEventListener("mousedown", move);
    document.removeEventListener("pointerdown", dismiss, true);
    document.removeEventListener("keydown", escape, true);
    openButton.onclick = null;
    document.getElementById("closeOptions").onclick = null;
    hide();
    inserted.forEach((el) => el.remove());
  };
}

// Keep all keyboard and pointer events on the authenticated VNC canvas.
// Video is an optional, view-only overlay. Never stop VNC before first paint.
function videoControls(r, choice, menu, put) {
  if (!r.media || !globalThis.RTCPeerConnection) return () => {};
  const info = put(menu, document.createElement("small"));
  info.className = "mediaInfo";
  let active = null,
    disposed = false;
  const select = choice(
    "画面传输",
    [
      ["vnc", "VNC · 清晰"],
      ["rtc", "WebRTC · 外网"],
    ],
    "vnc",
    (mode) => {
      if (mode === "rtc") start();
      else stop();
    },
  );
  const canvas = r._canvas;
  function stop(message = "") {
    const s = active;
    active = null;
    select.value = "vnc";
    info.textContent = message;
    if (!s) return;
    clearTimeout(s.timeout);
    clearInterval(s.timer);
    s.observer.disconnect();
    s.pc.close();
    s.video.srcObject = null;
    s.video.remove();
    r.videoStats = null;
    if (s.requested) r.media("stop").catch(() => {});
    if (r.videoActive) {
      r.videoActive = false;
      if (!disposed && r._rfbConnectionState === "connected") {
        r.ahead = false;
        RFB.messages.fbUpdateRequest(
          r._sock,
          false,
          0,
          0,
          r._fbWidth,
          r._fbHeight,
        );
      }
    }
    if (message && !disposed) {
      r.inputWarning?.("已返回 VNC");
      menu.hidden = false;
      document
        .getElementById("deskOptions")
        .setAttribute("aria-expanded", "true");
    }
  }
  async function start() {
    if (active || disposed) return;
    const pc = new RTCPeerConnection({ iceServers: [] }),
      video = document.createElement("video");
    const s = (active = {
      pc,
      video,
      requested: false,
      observer: new ResizeObserver(position),
    });
    function position() {
      if (active !== s) return;
      const box = canvas.getBoundingClientRect();
      Object.assign(video.style, {
        left: box.x + "px",
        top: box.y + "px",
        width: box.width + "px",
        height: box.height + "px",
      });
    }
    function fail(reason) {
      if (active === s) stop(reason);
    }
    let last = 0,
      bad = 0,
      failures = 0;
    async function heartbeat() {
      if (active !== s || s.checking) return;
      s.checking = true;
      try {
        await r.media("alive");
        failures = 0;
        const reports = await pc.getStats();
        for (const v of reports.values())
          if (v.type === "inbound-rtp" && v.kind === "video") {
            if (!document.hidden && last && v.framesDecoded === last) bad++;
            else bad = 0;
            last = v.framesDecoded;
            if (bad >= 2) return fail("视频停止更新，已恢复 VNC。");
            if (active === s)
              r.videoStats = {
                w: v.frameWidth,
                h: v.frameHeight,
                fps: v.framesPerSecond || 0,
                bytes: v.bytesReceived,
                jitter: Math.round(1000 * v.jitter),
                lost: v.packetsLost,
                at: performance.now(),
              };
          }
      } catch {
        if (++failures >= 2) fail("媒体助手连接中断，已恢复 VNC。");
      } finally {
        s.checking = false;
      }
    }
    try {
      info.textContent = r.screenApproved
        ? "正在连接视频…"
        : "请在 Mac 确认本次登录期间的屏幕传输。";
      r.inputWarning?.(
        r.screenApproved ? "正在连接视频…" : "请在 Mac 确认传输",
      );
      video.className = "wanVideo";
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      video.hidden = true;
      document.getElementById("viewer").append(video);
      s.observer.observe(canvas);
      s.observer.observe(document.getElementById("screen"));
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed")
          fail("无法建立直连，请检查 Tailnet 或局域网。");
      };
      pc.ontrack = ({ track }) => {
        if (active !== s) return;
        track.onended = () => fail("视频轨道已关闭。");
        video.srcObject = new MediaStream([track]);
        video.play().catch(() => fail("浏览器不允许播放视频。"));
      };
      const painted = () => {
        if (active !== s) return;
        if (!r.videoActive) {
          if (
            !video.videoWidth ||
            Math.abs(
              video.videoWidth / video.videoHeight - r._fbWidth / r._fbHeight,
            ) > 0.02
          )
            return fail("主屏幕与 VNC 画面尺寸不匹配。");
          clearTimeout(s.timeout);
          position();
          video.hidden = false;
          r.videoActive = true;
          if (r._enabledContinuousUpdates) {
            RFB.messages.enableContinuousUpdates(
              r._sock,
              false,
              0,
              0,
              r._fbWidth,
              r._fbHeight,
            );
            r._enabledContinuousUpdates = false;
          }
          info.textContent = "WebRTC · H.264 · 直连";
          s.timer = setInterval(heartbeat, 3000);
          heartbeat();
        }
        r.visualUpdate();
        video.requestVideoFrameCallback(painted);
      };
      video.requestVideoFrameCallback(painted);
      const receiver = pc.addTransceiver("video", { direction: "recvonly" });
      const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs || [];
      const h264 = codecs.filter(
        (c) =>
          c.mimeType.toLowerCase() === "video/h264" &&
          c.sdpFmtpLine?.includes("packetization-mode=1"),
      );
      if (!h264.length) throw Error("浏览器缺少 H.264 支持。");
      receiver.setCodecPreferences([
        ...h264,
        ...codecs.filter((c) => c.mimeType === "video/rtx"),
      ]);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (active !== s) return;
      s.requested = true;
      const { sdp } = await r.media("start", offer.sdp);
      r.screenApproved = true;
      if (active !== s) return;
      s.timeout = setTimeout(() => fail("视频首帧超时，已保留 VNC。"), 10500);
      await pc.setRemoteDescription({ type: "answer", sdp });
    } catch (e) {
      fail(e.message || "WebRTC 不可用。");
    }
  }
  const scroll = () => {
    if (active && r.videoActive) {
      const b = canvas.getBoundingClientRect();
      active.video.style.left = b.x + "px";
      active.video.style.top = b.y + "px";
    }
  };
  document.getElementById("screen").addEventListener("scroll", scroll, true);
  return () => {
    disposed = true;
    stop();
    document
      .getElementById("screen")
      .removeEventListener("scroll", scroll, true);
  };
}

export function monitor(r, output) {
  const detach = controls(r, output);
  const panel = document.createElement("details");
  panel.id = "deskMetrics";
  const heading = document.createElement("summary");
  heading.textContent = "性能诊断";
  const metrics = document.createElement("dl");
  const fields = {};
  for (const [key, label] of Object.entries({
    size: "桌面分辨率",
    network: "HTTP 往返",

    engine: "ZRLE 解码器",
    decode: "解压与解码 / 块",
    paint: "位图绘制 / 块",
    wait: "排队与传递 / 块",
    flip: "画面提交 / 次",
    peak: "队列峰值 / 限流次数",
    response: "按键至下一次更新",
    input: "标点输入",
  })) {
    const term = document.createElement("dt"),
      value = document.createElement("dd");
    term.textContent = label;
    fields[key] = value;
    value.textContent = "—";
    metrics.append(term, value);
  }
  const note = document.createElement("p");
  note.textContent = "等待画面更新";
  panel.append(heading, metrics, note);
  output.after(panel);
  panel.ontoggle = () => {
    if (panel.open) panel.scrollIntoView({ block: "nearest" });
  };
  const avg = (sum, count) => (count ? (sum / count).toFixed(2) + " ms" : "—");
  let sampleTime = "",
    prevVideo = null;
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
      latency = res.ok ? Math.round(performance.now() - start) : null;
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
    const m = r.timings;
    r.timings = timings();
    if (document.hidden) return;
    fields.size.textContent = r._fbWidth + " × " + r._fbHeight;
    fields.network.textContent =
      latency === null ? "暂不可用" : latency + " ms";
    fields.response.textContent =
      r.keyResponse === undefined ? "—" : Math.round(r.keyResponse) + " ms";
    fields.input.textContent = r.orderedInput ? "WebSocket" : "HTTP / VNC";
    fields.engine.textContent = r.usedWorker
      ? r.simd
        ? "WASM SIMD"
        : "JS · 后台线程"
      : r.encoding === "ZRLE"
        ? "JS · 主线程"
        : "—";
    if (m.flips || m.rects) {
      if (m.flips) fields.flip.textContent = avg(m.submit, m.flips);
      if (m.rects) {
        fields.decode.textContent = avg(m.decode, m.rects);
        fields.paint.textContent = avg(m.paint, m.rects);
        fields.wait.textContent = avg(m.wait, m.rects);
        fields.peak.textContent = m.peak + " 块 / " + m.pauses + " 次";
        sampleTime =
          new Date().toLocaleTimeString("zh-CN", { hour12: false }) +
          " · " +
          m.rects +
          " 块";
      }
      note.textContent =
        (sampleTime
          ? "上次 ZRLE 采样 " + sampleTime
          : "分块计时仅适用于 ZRLE 后台解码") +
        "。耗时取最近活跃时段均值，不含屏幕刷新。";
    }
    r.wan = latency > 45 || r.slow > 0;
    if (r.videoActive) {
      const v = r.videoStats;
      if (v && (!prevVideo || v.at !== prevVideo.at)) {
        if (prevVideo)
          v.rate = Math.max(
            0,
            ((v.bytes - prevVideo.bytes) * 8) / 1000 / (v.at - prevVideo.at),
          );
        prevVideo = v;
      }
      fields.engine.textContent = "暂停";
      for (const k of ["wait", "paint", "peak", "flip", "decode"])
        fields[k].textContent = "—";
      note.textContent = v
        ? "视频抖动 " +
          v.jitter +
          " ms · 累计丢包 " +
          v.lost +
          "。按键至更新为近似值。"
        : "等待 WebRTC 统计…";
      output.textContent =
        "WebRTC · H.264" +
        (v
          ? " · " +
            v.w +
            "×" +
            v.h +
            " · " +
            v.fps +
            " fps" +
            (v.rate !== undefined ? " · " + v.rate.toFixed(1) + " Mb/s" : "")
          : "");
      output.title = "视频接收速率与解码帧率";
      return;
    }
    prevVideo = null;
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
      r.encoding === "ZRLE" && r.usedWorker
        ? r.simd
          ? "ZRLE · WASM"
          : "ZRLE · 并行"
        : r.encoding,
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
    panel.remove();
    output.textContent = "";
  };
}
