const localStorage = {
  getItem(key){try{return window.localStorage.getItem(key)}catch{return null}},
  setItem(key,value){try{window.localStorage.setItem(key,value)}catch{}}
};
import { desktopTools, textSync, ContactFrames, touchCapability, matchedTouchDisplay } from "./desktop-tools.mjs?touch=2";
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
      window.miniCompatUntil=Date.now()+60000;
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

// Touch input and a mobile layout are independent. A narrow laptop window
// and a tablet in landscape must not switch layouts on resize.
export function mobileClient(nav=navigator,media=matchMedia.bind(window)){
  const hints=nav.userAgentData;
  const platform=hints?.platform||nav.platform||"";
  const ua=nav.userAgent||"";
  if(/^(Windows|Win32|Win64|CrOS|Chrome OS)/i.test(platform))return false;
  if(/^(iPhone|iPad|iPod|iOS|Android)/i.test(platform)||hints?.mobile===true)return true;
  if(/Android|iPhone|iPad|iPod/i.test(ua))return true;
  // iPadOS can request a Macintosh user agent. Do not classify Macs
  // with a fine primary pointer as mobile merely because they have touch.
  return /^Mac/i.test(platform)&&nav.maxTouchPoints>1&&
    (/Mobile\//i.test(ua)||(media("(pointer: coarse)").matches&&media("(hover: none)").matches));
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
    this.vncRate = "auto";
    this.pullCeiling = 60;
    this.lastPull = -Infinity;
    this.frameStart = null;
    this.pullTimer = null;
    this.bufferedMs = 0;
    this.addEventListener("disconnect", () => this.cancelPull(), {
      once: true,
    });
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
  // Request Apple's dialect only from an Apple peer for a touch viewer.
  // Keep noVNC's 3.8-compatible security negotiation and authentication.
  _negotiateProtocolVersion(){
    if(this._sock.rQwait("version",12))return false;
    const banner=String.fromCharCode(...this._sock.rQpeekBytes(12));
    this.appleServer=banner==="RFB 003.889\n";
    if(!this.appleServer||!navigator.maxTouchPoints||this.skipTouchInit||
       this._viewOnly||localStorage.getItem("mini-native-touch")==="compat")
      return super._negotiateProtocolVersion();
    this.appleVersion=true;
    this._sock.rQskipBytes(12);
    this._rfbVersion=3.8;
    this._sock.sQpushString(banner);
    this._sock.flush();
    this._rfbInitState="Security";
  }
  _initMsg(){
    if(this._rfbInitState==="ClientInitialisation" && this.appleVersion){
      this.touchInit=true;
      this._sock.sQpush8(0x81);
      this._sock.flush();
      this._rfbInitState="ServerInitialisation";
      return true;
    }
    return super._initMsg();
  }
  _negotiateServerInit(){
    if(this.touchInit){
      const sock=this._sock;
      if(sock.rQwait("Apple desktop header",24))return false;
      const bytes=sock.rQpeekBytes(24);
      const length=new DataView(bytes.buffer,bytes.byteOffset,24).getUint32(20);
      if(length>4096)return this._fail("Invalid desktop name size");
      if(sock.rQwait("Apple desktop name",24+length))return false;
      const name=sock.rQpeekBytes(24+length,false).subarray(24);
      this.touchSupport=touchCapability(name);
      if(this.touchSupport==="session")return this._fail("Unexpected session selection");
      // The binary prefix is not UTF-8. Leave the original span in place so
      // noVNC consumes exactly this field even with a coalesced first frame.
      if(this.touchSupport!=="plain")name.fill(32,0,22);
    }
    return super._negotiateServerInit();
  }
  _resize(width,height){
    super._resize(width,height);
    this.touchDisplayChanged?.();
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
  // Keep noVNC's flush-on-click semantics while shortening its 17 ms gate
  // on an uncongested socket. Coalesce moves only, never keys or buttons.
  _handleMouseMove(x, y) {
    if (!this.pipeline || this._sock._websocket?.bufferedAmount > 4096)
      return super._handleMouseMove(x, y);
    this._mousePos = { x, y };
    if (this._mouseMoveTimer != null) return;
    const wait = 8 - (Date.now() - this._mouseLastMoveTime);
    if (wait <= 0 || wait > 8) this._handleDelayedMouseMove();
    else
      this._mouseMoveTimer = setTimeout(
        () => this._handleDelayedMouseMove(),
        wait,
      );
  }
  _updateScale() {
    super._updateScale();
    if (this.touchZoom > 1 && this.scaleViewport)
      this._display.scale *= this.touchZoom;
  }
  _handleMouse(ev) {
    if(ev.sourceCapabilities?.firesTouchEvents || this.hideHardwareCursor)return;
    if (ev.type === "mousedown" || ev.type === "mouseup") this.stopWheel();
    super._handleMouse(ev);
  }
  _refreshCursor() {
    if (!this._canvas || !this._cursor?._target) return;
    if(this.hideHardwareCursor){
      if(this._cursor._canvas?.width)this._cursor.clear();
      this._canvas.style.cursor="none";
      return;
    }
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
    // In auto mode do not hold an input echo behind a scheduled update.
    if (this.vncRate === "auto" && this.pullTimer !== null) {
      queueMicrotask(() => {
        if (this.pullTimer !== null) this.requestNext(true);
      });
    }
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
          this.requestNext(this.vncRate === "auto");
          this.ahead = true;
        }
      });
    }
  }
  cancelPull() {
    clearTimeout(this.pullTimer);
    this.pullTimer = null;
  }
  get avoidPrefetch() {
    return this.vncRate === "auto" && this.overloaded;
  }
  get pullRate() {
    return this.vncRate === "auto" ? this.pullCeiling : Number(this.vncRate);
  }
  requestNext(urgent = false) {
    this.cancelPull();
    if (
      this.videoActive ||
      this._enabledContinuousUpdates ||
      this._rfbConnectionState !== "connected"
    )
      return;
    const now = performance.now();
    const delay = 1000 / this.pullRate - (now - this.lastPull);
    if (!urgent && this.pipeline && delay > 0) {
      this.pullTimer = setTimeout(() => this.requestNext(), Math.ceil(delay));
      return;
    }
    this.lastPull = now;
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
      !this.avoidPrefetch &&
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
    if (this.frameStart === null) this.frameStart = performance.now();
    if (
      this.wan &&
      this.pipeline &&
      !this.avoidPrefetch &&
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
    // Measure actual time between first byte and complete update. An idle
    // desktop waiting for a change should never count as slow transport.
    const ms = performance.now() - this.frameStart;
    this.frameStart = null;
    if (this.readyForAhead) {
      this.bufferedMs = 0.7 * this.bufferedMs + 0.3 * ms;
      this.pullCeiling =
        this.bufferedMs > 55 ? 15 : this.bufferedMs > 22 ? 30 : 60;
      if (this.bufferedMs > 85) this.overloaded = true;
      else if (this.bufferedMs < 38) this.overloaded = false;
    }
    if (!this._enabledContinuousUpdates && !this.ahead) this.requestNext();
    this.ahead = false;
    this.readyForAhead = true;
    this.updates++;
    return true;
  }
}
// Images and direct paste are manual. Text sync is opt-in per live viewer.
function textTools(r, button, choice) {
  const call = r.clipboardRequest;
  r.hasInputAPI = false;
  if (call)
    call({ op: "inputStatus" })
      .then((v) => {
        r.hasInputAPI = typeof v.authorized === "boolean";
        r.nativeText = v.authorized === true;
        r.pixelScroll=r.nativeText && v.pixelScroll===true;
      })
      .catch(() => {});

  let disposed = false,
    busy = false,
    quote = false,
    single = false;
  const controls = document.createElement("dialog");
  controls.className = "textBridge";
  controls.innerHTML = `<form method="dialog"><div class="row"><h2>剪贴板</h2><button aria-label="关闭">关闭</button></div>
 <textarea placeholder="可在这里粘贴中文、标点或多行文本" rows="6" spellcheck="false" autocomplete="off" aria-label="剪贴板文本"></textarea>
 <div class="clipPreview" hidden><img alt="剪贴板图片预览"><div class="clipActions"><button type="button" data-action="save">下载 PNG</button><button type="button" data-action="clear">移除预览</button></div></div>
 <div class="clipActions"><button type="button" data-action="read">读取 Mac 剪贴板</button><button type="button" data-action="local">复制到本机</button>
 <button type="button" data-action="write">写入 Mac</button><button type="button" data-action="insert" class="primary">发送并粘贴</button></div>
 <small role="status"></small>
 <div class="clipMarks"><p>点选标点直接粘贴到 Mac</p><div class="punctuation"></div></div>
 ${r.desktopBoard ? '<div class="clipAuto"><label><input type="checkbox" data-sync autocomplete="off">双向文本自动同步</label><small data-sync-note></small><small>仅在网页有焦点时同步。可能传输密码、验证码，或覆盖另一端的内容。</small></div>' : ""}</form>`;
  document.getElementById("viewer").append(controls);
  const field = controls.querySelector("textarea"),
    result = controls.querySelector("[role=status]");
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
    sync?.reset();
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
  let sync = null,
    picture = null;
  const preview = controls.querySelector(".clipPreview"),
    thumb = preview.querySelector("img");
  function clearPicture() {
    if (picture) URL.revokeObjectURL(thumb.src);
    thumb.removeAttribute("src");
    picture = null;
    preview.hidden = true;
    field.hidden = false;
    controls.querySelector(".clipMarks").hidden = false;
  }
  function showPicture(blob, source) {
    clearPicture();
    field.value = "";
    picture = blob;
    thumb.src = URL.createObjectURL(blob);
    preview.hidden = false;
    field.hidden = true;
    controls.querySelector(".clipMarks").hidden = true;
    status(source + " · PNG · " + Math.ceil(blob.size / 1024) + " KiB");
  }
  async function copyLocal() {
    if (disposed) return;
    const image = picture;
    try {
      if (image) {
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": image }),
        ]);
      } else {
        if (!field.value) return status("请输入文本或先读取 Mac 剪贴板。");
        await navigator.clipboard.writeText(field.value);
      }
      status(image ? "图片已复制到本机。" : "已复制到本机。");
      return true;
    } catch {
      if (disposed) return;
      if (image)
        dialog("浏览器未允许写入图片，请点击「复制到本机」重试或下载 PNG。");
      else {
        dialog("浏览器未允许写入。文本已选中，请用 Ctrl+C。");
        field.select();
      }
      return false;
    }
  }
  async function readMac(change) {
    if (!r.desktopBoard) return call({ op: "read", change });
    for (let n = 0; n < 4; n++) {
      const data = await r.desktopBoard("clipRead", change);
      if (disposed || !data.unchanged) return data;
      if (n < 3) await delay(150);
      if (disposed) return;
    }
    throw Error("未检测到新复制的内容。可在 Mac 复制后点「读取 Mac 剪贴板」。");
  }
  function previewMac(data) {
    if (data.image) showPicture(data.image, "来自 Mac");
    else {
      clearPicture();
      field.value = data.text;
      status("已读取。可点「复制到本机」。");
    }
  }
  const fromMac = () =>
    guarded(async () => {
      const initial = r.desktopBoard
        ? await r.desktopBoard("clipStamp")
        : await call({ op: "stamp" });
      if (disposed) return;
      r.shortcut(99, "KeyC");
      await delay(220);
      if (disposed) return;
      const data = await readMac(initial.change);
      if (disposed) return;
      previewMac(data);
      if ((await copyLocal()) && !controls.open && !disposed) {
        field.value = "";
        clearPicture();
        flash(data.image ? "图片已复制到本机" : "已复制到本机");
      }
    });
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
        showPicture(png, "来自本机");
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
    r.touchNotice?.(text);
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
      if (k === "save" && picture) {
        const a = document.createElement("a");
        a.href = thumb.src;
        a.download = "clipboard.png";
        a.click();
        return;
      }
      if (k === "clear") {
        clearPicture();
        status("");
        field.focus();
        return;
      }
      if (picture && (k === "write" || k === "insert"))
        return insertImage(picture, k === "insert");
      if (k === "read") {
        status("正在读取 Mac 剪贴板…");
        const response = await readMac();
        if (!disposed && controls.open) previewMac(response);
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
    const trigger = button("剪贴板", "剪贴板", () =>
      dialog(""),
    );
    sync = textSync({
      board: r.desktopBoard,
      controls,
      trigger,
      busy: () => busy,
      flash,
    });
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
  const dropdown = choice("标点与全角输入", modes, mode, async (v) => {
    if (
      v === "paste" &&
      !(await (window.miniConfirm||window.confirm)("将标点键作为粘贴快捷键，替换 Mac 剪贴板，仅本次连接生效。"))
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
  <textarea autocomplete="off" spellcheck="false" rows="4" aria-label="本地输入" placeholder="输入要发送到 Mac 的文字"></textarea>
  <div class="row"><select aria-label="快速输入格式"><option value="plain">保留原文</option><option value="unicode">中文标点</option><option value="full">全角字符</option></select><button type="button" class="sendText primary">发送到 Mac</button></div>
  <label class="draftRepeat"><input type="checkbox"> 发送后继续输入</label>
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
      "Enter 发送，Shift+Enter 换行。请勿输入密码。";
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
          "这段文字需要通过剪贴板发送，会覆盖 Mac 当前的剪贴板内容。";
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
    if (e.isComposing || e.keyCode===229) return;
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
    sync?.dispose();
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

// Keep the desktop's canvas geometry independent of transient controls.
function toolbarVisibility(r,choice,menu,hideMenu) {
  const viewer=document.getElementById("viewer"),tools=viewer.querySelector(".tools"),
    dock=document.getElementById("touchDock"),landscape=matchMedia("(orientation: landscape)"),
    mobile=mobileClient(),key=mobile?"mini-bars-mobile":"mini-bars-desktop";
  const abort=new AbortController();
  const on=(target,type,fn,options={})=>target.addEventListener(type,fn,{...options,signal:abort.signal});
  const handle=document.createElement("button");
  handle.type="button";handle.id="deskHandle";handle.hidden=true;
  tools.id="deskToolbar";
  handle.setAttribute("aria-controls",dock?"deskToolbar touchDock":"deskToolbar");
  handle.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M4 9h16M4 15h16"/></svg>';
  viewer.append(handle);
  let auto=(localStorage.getItem(key)??(mobile?"auto":"fixed"))==="auto";
  let enabled=false,expanded=true,timer,held=false,hover=false,move=null,moved=false;
  // Both coordinates are fractions of the whole viewer, including letterboxing.
  // Retain the previous edge preference until the first free drag.
  const positionKey=key+"-position";
  let position={x:0,y:.5},fadeTimer;
  const valid=n=>Number.isFinite(n)&&n>=0&&n<=1;
  try{
    const saved=JSON.parse(localStorage.getItem(positionKey));
    if(valid(saved?.y)){
      if(valid(saved.x))position={x:saved.x,y:saved.y};
      else if(typeof saved.right==="boolean")position={x:saved.right?1:0,y:saved.y};
    }
  }catch{}
  // In landscape, WebKit may reserve symmetric side gutters even though
  // only the center of one short edge contains the camera island.
  const phone=mobile&&/iPhone/i.test(navigator.platform+" "+navigator.userAgent);
  const viewport=phone&&document.querySelector('meta[name="viewport"]');
  const originalViewport=viewport?.content;
  let preview=position;
  function fitEdges(){
    if(!viewport)return;
    const next=enabled?originalViewport+",viewport-fit=cover":originalViewport;
    if(viewport.content!==next)viewport.content=next;
  }
  function avoidIsland(){
    if(!phone||!enabled||handle.hidden)return;
    const b=handle.getBoundingClientRect(),area=viewer.getBoundingClientRect();
    const center=b.top+b.height/2-area.top;
    // Safari's legacy orientation uses the opposite sign to ScreenOrientation.
    const legacy=window.orientation,angle=window.screen.orientation?.angle;
    const right=Math.abs(legacy)===90?legacy<0:angle===90?true:angle===270?false:null;
    const near=Math.abs(center-area.height/2)<(66+b.height/2);
    handle.classList.toggle("nearIsland",near&&(right===null||right===(preview.x>.5)));
    const screenWidth=Math.max(window.screen.width,window.screen.height);
    handle.classList.toggle("edgeToEdge",right!==null&&screenWidth>=812&&area.width>=screenWidth-2);
  }
  function place(next){
    preview=next;
    handle.classList.toggle("rightHalf",next.x>.5);
    handle.style.setProperty("--handleX",100*next.x+"%");
    handle.style.setProperty("--handleY",100*next.y+"%");
    avoidIsland();
  }
  place(position);
  function wake(){
    clearTimeout(fadeTimer);
    handle.classList.remove("faded");
    if(enabled&&!expanded&&!move)
      fadeTimer=setTimeout(()=>handle.classList.add("faded"),1800);
  }
  const typing=()=>viewer.classList.contains("typingNow");
  const busy=()=>typing()||!menu.hidden||held||hover||move||
    viewer.querySelector('dialog[open], [data-tap="drag"][aria-pressed="true"], .tools :focus-visible');
  function schedule(){
    clearTimeout(timer);
    if(!enabled||!expanded)return;
    timer=setTimeout(()=>{if(busy())schedule();else show(false)},5000);
  }
  function show(next){
    expanded=next||!enabled;
    if(!expanded){
      hideMenu();
      if(tools.contains(document.activeElement)||dock?.contains(document.activeElement))
        r.focus({preventScroll:true});
    }
    viewer.classList.toggle("barsFolded",!expanded);
    handle.setAttribute("aria-expanded",String(expanded));
    handle.title=expanded?"收起工具栏":"显示工具栏";
    handle.setAttribute("aria-label",handle.title);
    avoidIsland();wake();schedule();
  }
  function sync(){
    // A software keyboard changes the viewport aspect ratio on some phones.
    if(typing())return;
    const next=auto&&(!mobile||landscape.matches);
    if(next===enabled)return;
    enabled=next;
    hover=held=false;
    viewer.classList.toggle("floatingBars",enabled);
    handle.hidden=!enabled;
    fitEdges();
    show(!enabled||!!viewer.querySelector("dialog[open]"));
  }
  choice("工具栏",[["fixed","始终显示"],["auto",mobile?"横屏自动隐藏":"自动隐藏"]],
    auto?"auto":"fixed",value=>{
      auto=value==="auto";localStorage.setItem(key,value);sync();
    });
  on(landscape,"change",sync);
  if(phone){
    on(window,"resize",avoidIsland);
    on(window,"orientationchange",avoidIsland);
    if(window.screen.orientation)on(window.screen.orientation,"change",avoidIsland);
    const boundsObserver=new ResizeObserver(avoidIsland);
    boundsObserver.observe(viewer);
    abort.signal.addEventListener("abort",()=>boundsObserver.disconnect());
  }
  // Re-evaluate after the keyboard closes, even when no orientation event fired.
  const observer=new MutationObserver(()=>{sync();schedule()});
  observer.observe(viewer,{attributes:true,attributeFilter:["class"]});
  observer.observe(menu,{attributes:true,attributeFilter:["hidden"]});
  for(const el of [tools,dock].filter(Boolean)){
    on(el,"pointerenter",e=>{if(e.pointerType==="mouse"){hover=true;schedule()}});
    on(el,"pointerleave",e=>{if(e.pointerType==="mouse"){hover=false;schedule()}});
    on(el,"pointerdown",()=>{held=true;clearTimeout(timer)}, {capture:true});
    on(el,"click",schedule);
    on(el,"keydown",schedule);
  }
  const release=()=>{if(held){held=false;schedule()}};
  for(const type of ["pointerup","pointercancel","blur"])on(window,type,release,{capture:true});
  on(handle,"pointerdown",e=>{
    if(!e.isPrimary||e.button!==0)return;
    const rect=handle.getBoundingClientRect();
    moved=false;move={x:e.clientX,y:e.clientY,id:e.pointerId,
      dx:rect.left+rect.width/2-e.clientX,dy:rect.top+rect.height/2-e.clientY};
    wake();
    handle.setPointerCapture(e.pointerId);
    clearTimeout(timer);
  });
  on(handle,"pointermove",e=>{
    if(!move||e.pointerId!==move.id)return;
    if(!moved&&Math.hypot(e.clientX-move.x,e.clientY-move.y)<6)return;
    moved=true;
    handle.classList.add("moving");
    const rect=viewer.getBoundingClientRect();
    if(rect.height<=0||rect.width<=0)return;
    place({x:Math.max(0,Math.min(1,(e.clientX+move.dx-rect.left)/rect.width)),
      y:Math.max(0,Math.min(1,(e.clientY+move.dy-rect.top)/rect.height))});
  });
  on(handle,"pointerup",e=>{
    if(!moved||move?.id!==e.pointerId)return;
    // Keep the intended position, not the current camera or toolbar offset.
    position=preview;
    localStorage.setItem(positionKey,JSON.stringify(position));
  });
  on(handle,"lostpointercapture",()=>{
    move=null;handle.classList.remove("moving");place(position);wake();schedule();
  });
  on(handle,"pointerleave",e=>{if(e.pointerType==="mouse")wake()});
  on(handle,"click",e=>{
    if(moved&&e.detail){moved=false;return}
    if(!typing())show(!expanded);
  });
  // Keep Safari's rubber-band at the boundaries of the menu from panning the
  // page. In the interior, preserve normal native momentum and select controls.
  let lastY=null;
  on(menu,"touchstart",e=>{lastY=e.touches[0]?.clientY??null},{passive:true});
  on(menu,"touchmove",e=>{
    if(e.touches.length!==1||lastY===null)return;
    const y=e.touches[0].clientY,delta=y-lastY;
    lastY=y;
    if(e.cancelable&&((delta>0&&menu.scrollTop<=0)||
       (delta<0&&menu.scrollTop+menu.clientHeight>=menu.scrollHeight-1)))e.preventDefault();
  },{passive:false});
  sync();
  return ()=>{
    observer.disconnect();abort.abort();clearTimeout(timer);clearTimeout(fadeTimer);
    enabled=false;fitEdges();
    viewer.classList.remove("floatingBars","barsFolded");
    handle.remove();
    tools.removeAttribute("id");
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
          r.nativeText = v.authorized === true;
          status.textContent = v.authorized
            ? ""
            : "Mac 未授权直接输入，快速输入将改用剪贴板。";
        })
        .catch(() => (status.textContent = "Mac 输入组件不可用"));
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
  const rateKey = "mini-vnc-rate";
  const pullOptions = [
    ["auto", "自动 · 最高 60"],
    ["60", "60 次/秒"],
    ["30", "30 次/秒"],
    ["15", "15 次/秒"],
  ];
  try {
    const saved = localStorage.getItem(rateKey);
    if (pullOptions.some(([value]) => value === saved)) r.vncRate = saved;
  } catch {}
  const vncRate = choice("VNC 请求上限", pullOptions, r.vncRate, (value) => {
    r.vncRate = value;
    if (r.pullTimer !== null) r.requestNext();
    try {
      localStorage.setItem(rateKey, value);
    } catch {}
  });
  r.vncRateControl = vncRate;
  const clearVideo = videoControls(r, choice, menu, put);
  const clearDisplay = fitDisplay(r, choice, menu, put);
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
  const clearTools = desktopTools(r, hide);
  const clearTouch = touchControls(r,choice);
  const clearBars = toolbarVisibility(r,choice,menu,hide);
  choice(
    "鼠标样式",
    [
      ["auto", "自动 · 高清"],
      ["local", "系统箭头"],
      ["remote", "远端光标"],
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
  if (
    !document.getElementById("touchDock") &&
    navigator.keyboard?.lock &&
    document.fullscreenEnabled
  ) {
    capture = button(
      "捕获按键",
      "全屏，并将快捷键发送到 Mac。按 Esc 退出。",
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
    clearBars();
    clearTools();
    clearTouch();
    clearDisplay();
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

// Decisions use successive receiver reports, not HTTP latency or a whole-call
// loss average. A quiet screen is not a sign of congestion.
export class AdaptiveVideo {
  height = 1080;
  fps = 30;
  good = 0;
  poor = 0;
  cooldown = 0;
  behind = 0;
  retryDisplayAt = 0;
  constructor(startupMs = 0) {
    // Just a cold-start hint. Subsequent decisions use the actual video path.
    if (startupMs >= 115) this.height = 720;
    if (startupMs >= 150) this.fps = 15;
  }
  // 2160 requests native pixels inside a UHD box. The helper never upscales.
  // A little oversampling helps text. Small windows and phones can save work.
  ceiling(stats) {
    const extent = Math.max(stats.sourceHeight || 0, (stats.sourceWidth || 0) * 9/16);
    const pixels = stats.viewportPixels || Infinity;
    if (!extent) return 1440; // older helpers
    if (extent <= 720 || pixels <= 540) return 720;
    if (extent <= 1080 || pixels <= 800) return 1080;
    if (extent <= 1440 || pixels <= 900) return 1440;
    return 2160;
  }
  sample(now, prev, stats, autoSize = true, autoRate = true) {
    if (!prev || now.ssrc !== prev.ssrc) return;
    const ceiling = this.ceiling(stats);
    if (autoSize && this.height > ceiling) {
      this.height = ceiling;
      this.good = this.poor = 0;
      this.cooldown = 1;
      return;
    }
    const received = now.packetsReceived - prev.packetsReceived;
    if (!(received > 0)) return;
    const lost = Math.max(0, (now.packetsLost ?? 0) - (prev.packetsLost ?? 0));
    const loss = lost / (received + lost);
    // Respond to a stalled decoder or a saturated bottleneck immediately,
    // even during cooldown. Ignore idle screens and tiny sample artifacts.
    if (
      (received + lost >= 60 && loss >= 0.1) ||
      stats.buffered >= 400 ||
      (received >= 80 && now.framesDecoded === prev.framesDecoded)
    ) {
      if (autoSize) this.height = 720;
      if (autoRate) this.fps = 15;
      this.cooldown = 1;
      this.good = this.poor = 0;
      return;
    }
    if (now.framesDecoded <= prev.framesDecoded) return;
    if (this.cooldown > 0) {
      this.cooldown--;
      return;
    }
    const drops = Math.max(
      0,
      (now.framesDropped ?? 0) - (prev.framesDropped ?? 0),
    );
    const decoded = now.framesDecoded - prev.framesDecoded;
    // Detect sustained client-side presentation limits only when playback
    // also reports discarded frames. A hidden or idle tab is not congestion.
    const displayBound =
      autoRate &&
      this.fps === 60 &&
      stats.fps >= 48 &&
      stats.presented > 0 &&
      stats.presented < stats.fps * 0.68 &&
      stats.playbackDrops >= 8 &&
      drops < 3;
    this.behind = displayBound ? this.behind + 1 : 0;
    if (this.behind >= 3) {
      this.fps = 30;
      this.retryDisplayAt = now.timestamp + 30000;
      this.behind = this.poor = this.good = 0;
      this.cooldown = 2;
      return;
    }
    const nacks = Math.max(0, (now.nackCount ?? 0) - (prev.nackCount ?? 0));
    const jitterRise = stats.jitter - (prev.jitter ?? Infinity) * 1000;
    const lossBurst =
      (nacks >= 2 && stats.jitter >= 8 && jitterRise >= 4) ||
      (nacks >= 4 && stats.jitter >= 6 && jitterRise >= 3);
    // packetsLost is net of late arrivals. A sudden delay jump can stall
    // delivery even when the missing packet has already been retransmitted.
    const span = now.timestamp - prev.timestamp;
    const delayed =
      nacks > 0 &&
      stats.jitter >= 10 &&
      jitterRise >= 6 &&
      span >= 750 &&
      span <= 1500 &&
      decoded * 1000 < 48 * span;
    const frozen =
      (now.totalFreezesDuration ?? 0) - (prev.totalFreezesDuration ?? 0);
    if (
      autoRate &&
      this.fps === 60 &&
      (delayed || (lost > 0 && (frozen >= 0.18 || drops >= 6 || lossBurst)))
    ) {
      this.fps = 30;
      this.cooldown = 2;
      this.good = this.poor = 0;
      return;
    }
    // Receiver jitterBufferDelay is retrospective. Do not immediately downshift
    // again for delayed frames when fresh packets are arriving cleanly.
    const recovered =
      lost === 0 &&
      drops === 0 &&
      stats.jitter <= 6 &&
      stats.decoding != null &&
      stats.decoding < 10 &&
      decoded >= 8;
    const congested =
      (loss >= 0.03 && received + lost >= 25) ||
      stats.jitter >= 45 ||
      (stats.buffered >= 85 && !recovered) ||
      stats.decoding >= (this.fps === 60 ? 16 : 28) ||
      (drops >= 3 && drops / (drops + decoded) > 0.12);
    const freezes = (now.freezeCount ?? 0) - (prev.freezeCount ?? 0);
    const normalPromotion =
      this.height > 720 ||
      !autoSize ||
      stats.buffered < 35 ||
      stats.jitter < 8 ||
      (stats.estimateKbps >= 7000 && nacks === 0);
    // Do not probe 60 fps during short pauses between retransmission bursts.
    const retrying =
      autoRate &&
      this.fps === 30 &&
      (!autoSize || this.height >= 1440) &&
      stats.jitter >= 8 &&
      nacks > 0;
    const healthy =
      !retrying &&
      loss < 0.01 &&
      (lost === 0 || received >= 400) &&
      freezes === 0 &&
      stats.jitter < 22 &&
      stats.buffered != null &&
      (stats.buffered < 55 || (recovered && stats.buffered < 210)) &&
      stats.decoding != null &&
      stats.decoding <
        (autoRate && (!autoSize || this.height >= 1440) && this.fps === 30
          ? 12
          : 20) &&
      drops <= 1;
    const large = this.height > 1440;
    const pixels = stats.sourceWidth * stats.sourceHeight;
    const budget = Math.min(21000, pixels * 0.003);
    const saturated = large && ((stats.merged >= 5 && stats.encoderP95 > 1000 / this.fps) ||
      (stats.estimateKbps > 0 && stats.estimateKbps < budget * 0.55 && nacks > 0));
    this.poor = congested || saturated ? this.poor + 1 : 0;
    this.good = healthy && !saturated ? this.good + 1 : 0;
    // Change only one dimension at a time. Keep text sharp when the
    // network slows down, and never change an explicitly fixed dimension.
    if (this.poor >= 2) {
      if (autoRate && this.fps === 60) this.fps = 30;
      else if (autoSize && large) this.height = 1440;
      else if (autoSize && this.height > 720) this.height -= 360;
      else if (autoRate && this.fps === 30) this.fps = 15;
      else return;
    } else if (
      this.good >= (normalPromotion || (autoRate && this.fps === 15) ? 3 : 8)
    ) {
      if (autoRate && this.fps === 15) this.fps = 30;
      else if (autoSize && this.height < Math.min(1440, ceiling)) this.height += 360;
      else if (autoSize && ceiling > 1440 && !large &&
               stats.decoding < 12 && !nacks && !lost && stats.jitter < 14 &&
               !(stats.merged >= 5) &&
               (stats.estimateKbps >= budget * (this.fps === 60 ? 1.25 : 0.85) ||
                (decoded < 5 && stats.buffered < 30 && stats.jitter < 6))) {
        if (this.good < 5) return;
        this.height = 2160;
      }
      else if (
        autoRate &&
        this.fps === 30 &&
        decoded >= 8 &&
        (!large || (stats.estimateKbps >= budget * 1.25 && stats.decoding < 10 &&
          !(stats.merged >= 3) && !(stats.encoderP95 > 34))) &&
        (now.timestamp ?? 0) >= this.retryDisplayAt
      )
        this.fps = 60;
      else return;
    } else return;
    this.cooldown = 1;
    this.good = this.poor = 0;
  }
}

// Keep all keyboard and pointer events on the authenticated VNC canvas.
// Video is an optional, view-only overlay. Never stop VNC before first paint.
function fitDisplay(r, choice, menu, put) {
  if (!r.display) return () => {};
  const note = put(menu, document.createElement("small"));
  note.className = "displayInfo";
  let on = false,
    timeout,
    heartbeat,
    listener,
    working = false,
    dirty = false;
  function cancel() {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    listener?.disconnect();
    if (on) r.display("displayRestore").catch(() => {});
    on = false;
    note.textContent = "";
  }
  async function refresh() {
    if (!on) return;
    if (working) {
      dirty = true;
      return;
    }
    working = true;
    const screen = document.getElementById("screen");
    try {
      const result = await r.display(
        "displayFit",
        Math.max(200, screen.clientWidth),
        Math.max(160, screen.clientHeight),
      );
      if (on) note.textContent = result.text;
    } catch (e) {
      if (on) {
        cancel();
        mode.value = "off";
        r.inputWarning?.(e.message);
      }
    } finally {
      working = false;
      if (dirty && on) {
        dirty = false;
        changed();
      }
    }
  }
  const changed = () => {
    clearTimeout(timeout);
    timeout = setTimeout(refresh, 850);
  };
  const mode = choice(
    "虚拟屏幕",
    [
      ["off", "保持原分辨率"],
      ["fit", "跟随窗口 · 本次"],
    ],
    "off",
    async (v) => {
      if (v === "off") {
        cancel();
        return;
      }
      if (
        !(await (window.miniConfirm||window.confirm)(
          "临时调整 Mac 虚拟主屏幕分辨率，窗口可能移动。关闭选项或断开后恢复。",
        ))
      ) {
        mode.value = "off";
        return;
      }
      on = true;
      r.scaleViewport = true;
      listener = new ResizeObserver(changed);
      listener.observe(document.getElementById("screen"));
      heartbeat = setInterval(refresh, 6500);
      refresh();
    },
  );
  return cancel;
}
function videoControls(r, choice, menu, put) {
  if (!r.media || !globalThis.RTCPeerConnection) return () => {};
  // Persist only the rendering preference. Consent still belongs to the
  // authenticated login, and every connection starts with a working VNC path.
  // A one-time migration to the new default. Subsequent manual VNC choices win.
  const preference = "mini-desktop-transport-v2";
  let videoRetry,
    lastRetry = -Infinity;
  function prefersRTC() {
    try {
      return localStorage.getItem(preference) !== "vnc";
    } catch {
      return false;
    }
  }
  function remember(mode) {
    try {
      localStorage.setItem(preference, mode);
    } catch {
      r.inputWarning?.("浏览器无法保存传输偏好");
    }
  }
  const info = put(menu, document.createElement("small"));
  info.className = "mediaInfo";
  let active = null,
    disposed = false;
  const select = choice(
    "画面传输",
    [
      ["vnc", "VNC · 清晰"],
      ["rtc", "WebRTC · 低延迟"],
    ],
    "vnc",
    (mode) => {
      document.removeEventListener("visibilitychange", restore);
      if (mode === "rtc") launch();
      else {
        remember("vnc");
        stop();
      }
    },
  );
  const videoKey = "mini-webrtc-quality";
  const options = [
    ["auto", "自动 · 跟随屏幕与网络"],
    ["2160", "原生 · 最高 4K"],
    ["1440", "1440p · 文字优先"],
    ["1080", "1080p · 均衡"],
    ["720", "720p · 省流量"],
  ];
  const fpsKey = "mini-webrtc-fps";
  const rates = [
    ["auto", "自动 · 最高 60 fps"],
    ["60", "60 fps · 流畅"],
    ["30", "30 fps · 均衡"],
    ["15", "15 fps · 省流量"],
  ];
  function savedChoice(key, items) {
    try {
      const saved = localStorage.getItem(key);
      if (items.some(([value]) => value === saved)) return saved;
    } catch {}
    return "auto";
  }
  let quality = savedChoice(videoKey, options),
    frameRate = savedChoice(fpsKey, rates);
  const vncRow = document.getElementById("quality").parentElement;
  function profileForSession(startup = 0) {
    const profile = new AdaptiveVideo(startup);
    if (quality !== "auto") profile.height = Number(quality);
    else if (mobileClient() && Math.min(innerWidth,innerHeight)<=600)
      profile.height=720; // conservative first frame; promotion still follows real stats
    if (frameRate !== "auto") profile.fps = Number(frameRate);
    return profile;
  }
  function updateProfile(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      r.inputWarning?.("浏览器无法保存视频偏好");
    }
    if (active) {
      const next = profileForSession();
      if (key === fpsKey) next.height = active.auto.height;
      else next.fps = active.auto.fps;
      active.auto = next;
      if (r.videoActive) active.refresh();
    }
  }
  const videoQuality = choice("WebRTC 画质", options, quality, (value) => {
    quality = value;
    updateProfile(videoKey, value);
  });
  const videoFPS = choice("WebRTC 帧率", rates, frameRate, (value) => {
    frameRate = value;
    updateProfile(fpsKey, value);
  });
  function qualityRow(video) {
    vncRow.hidden = video;
    r.vncRateControl.parentElement.hidden = video;
    videoQuality.parentElement.hidden = !video;
    videoFPS.parentElement.hidden = !video;
  }
  qualityRow(false);
  const canvas = r._canvas;
  function launch(restoring = false) {
    clearTimeout(videoRetry);
    qualityRow(true);
    select.value = "rtc";
    start(restoring).catch(() => stop("当前浏览器无法启动 WebRTC。"));
  }
  function restore() {
    if (document.hidden) return;
    document.removeEventListener("visibilitychange", restore);
    if (
      !disposed &&
      !active &&
      r._rfbConnectionState === "connected" &&
      prefersRTC()
    )
      launch(true);
  }
  function stop(message = "") {
    clearTimeout(videoRetry);
    const s = active;
    active = null;
    select.value = "vnc";
    qualityRow(false);
    info.textContent = message;
    if (message && !disposed && prefersRTC()) {
      const reset = document.createElement("button");
      reset.type = "button";
      reset.textContent = "下次改用 VNC";
      reset.onclick = () => {
        remember("vnc");
        info.textContent = "下次连接使用 VNC。";
        r.focus();
      };
      info.append(" ", reset);
    }
    if (!s) return;
    clearTimeout(s.timeout);
    clearTimeout(s.firstCheck);
    s.playButton?.remove();
    clearInterval(s.timer);
    clearInterval(s.poll);
    s.clearVisibility?.();
    s.observer.disconnect();
    s.pc.close();
    s.video.srcObject = null;
    s.video.remove();
    r.videoStats = null;
    r.videoSize = null;
    r.encoderStats = null;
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
      r.inputWarning?.(message);
      menu.hidden = false;
      document
        .getElementById("deskOptions")
        .setAttribute("aria-expanded", "true");
    }
  }
  async function start(restoring) {
    if (active || disposed) return;
    const pc = new RTCPeerConnection({ iceServers: [] }),
      video = document.createElement("video");
    const s = (active = {
      pc,
      video,
      requested: false,
      observer: new ResizeObserver(position),
      auto: profileForSession(r.ticketRTT),
    });
    function position() {
      if (active !== s) return;
      const box = canvas.getBoundingClientRect();
      const viewport = r._screen.getBoundingClientRect();
      const crop = [
        viewport.top - box.top,
        box.right - viewport.right,
        box.bottom - viewport.bottom,
        viewport.left - box.left,
      ]
        .map((n) => Math.max(0, n) + "px")
        .join(" ");
      video.style.clipPath = "inset(" + crop + ")";
      Object.assign(video.style, {
        left: box.x + "px",
        top: box.y + "px",
        width: box.width + "px",
        height: box.height + "px",
      });
    }
    s.position = position;
    function fail(reason) {
      if (active !== s) return;
      if (/已有视频会话|视频已启动/.test(reason))
        reason = "WebRTC 正被占用。请在另一台设备或标签页切回 VNC，再在这里重试。";
      const resume =
        r.videoActive &&
        r.screenApproved &&
        prefersRTC() &&
        performance.now() - lastRetry > 60000;
      stop(reason);
      if (resume && !disposed) {
        lastRetry = performance.now();
        videoRetry = setTimeout(() => {
          if (document.hidden)
            document.addEventListener("visibilitychange", restore);
          else restore();
        }, 6500);
      }
    }
    let previous = null,
      failures = 0,
      lastProgress = performance.now();
    let displayed = 0,
      lastPaintTotal = 0,
      paintTime = 0,
      previousDropped = null;
    const resetDisplay = () => {
      previous = null;
      lastProgress = performance.now();
      paintTime = 0;
      lastPaintTotal = displayed;
      previousDropped = null;
      s.auto.behind = 0;
    };
    document.addEventListener("visibilitychange", resetDisplay);
    s.clearVisibility = () =>
      document.removeEventListener("visibilitychange", resetDisplay);

    // Sampling is local. Only the normal three-second lease and real profile
    // changes cross the network. Do not let stalled HTTP hide stalled media.
    s.refresh = () => {
      if (s.checking) s.refreshPending = true;
      else heartbeat();
    };
    async function heartbeat() {
      if (active !== s || s.checking) return;
      s.checking = true;
      try {
        const { height, fps } = s.auto;
        const response = await r.media("alive", undefined, height, fps);
        if (active !== s) return;
        failures = 0;
        r.encoderStats = response?.video;
        const source = r.encoderStats;
        if (source?.sourceWidth && source.sourceHeight)
          videoQuality.querySelector('option[value="2160"]').textContent =
            "原生 · " + source.sourceWidth + " × " + source.sourceHeight;
        s.limit = fps;
        s.showSize?.();
      } catch {
        if (++failures >= 2) fail("媒体助手连接中断，已恢复 VNC。");
      } finally {
        s.checking = false;
        if (s.refreshPending && active === s) {
          s.refreshPending = false;
          queueMicrotask(heartbeat);
        }
      }
    }
    async function poll() {
      if (active !== s || s.polling) return;
      s.polling = true;
      try {
        const reports = await pc.getStats();
        if (active !== s) return;
        const now = performance.now();
        if (document.hidden) {
          previous = null;
          lastProgress = now;
          return;
        }
        const transport = Array.from(reports.values()).find(
          (v) => v.type === "transport" && v.selectedCandidatePairId,
        );
        const pair = transport
          ? reports.get(transport.selectedCandidatePairId)
          : null;
        for (const v of reports.values()) {
          if (v.type !== "inbound-rtp" || (v.kind ?? v.mediaType) !== "video") continue;
          const old = previous?.ssrc === v.ssrc ? previous : null;
          const interval = (total, count) => {
            const n = v[count] - (old?.[count] ?? 0);
            const elapsed = v[total] - (old?.[total] ?? 0);
            return n > 0 && Number.isFinite(elapsed) && elapsed >= 0
              ? (1000 * elapsed) / n
              : null;
          };
          if (!old || (Number.isFinite(v.framesDecoded) && v.framesDecoded !== old.framesDecoded))
            lastProgress = now;
          const discarded =
            video.getVideoPlaybackQuality?.().droppedVideoFrames;
          r.videoStats = {
            playbackDrops:
              discarded != null && previousDropped != null
                ? Math.max(0, discarded - previousDropped)
                : 0,
            estimateKbps: r.encoderStats?.estimateKbps,
            sourceWidth: r.encoderStats?.sourceWidth,
            sourceHeight: r.encoderStats?.sourceHeight,
            merged: r.encoderStats?.merged,
            encoderP95: r.encoderStats?.encoderP95,
            viewportPixels: Math.max(video.clientHeight, video.clientWidth * 9/16) *
              (window.devicePixelRatio || 1),
            recovery: v.retransmittedPacketsReceived,
            presented: paintTime
              ? Math.round(
                  (1000 * (displayed - lastPaintTotal)) / (now - paintTime),
                )
              : null,
            mediaRTT:
              pair?.currentRoundTripTime != null
                ? Math.round(1000 * pair.currentRoundTripTime)
                : null,
            fps:
              old && v.timestamp > old.timestamp
                ? Math.max(
                    0,
                    Math.round(
                      (1000 * (v.framesDecoded - old.framesDecoded)) /
                        (v.timestamp - old.timestamp),
                    ),
                  )
                : null,
            bytes: v.bytesReceived,
            buffered: interval("jitterBufferDelay", "jitterBufferEmittedCount"),
            decoding: interval("totalDecodeTime", "framesDecoded"),
            jitter: Math.round(1000 * v.jitter),
            lost: v.packetsLost,
            at: now,
          };
          if (
            !s.refreshPending &&
            (quality === "auto" || frameRate === "auto")
          ) {
            const { height, fps } = s.auto;
            s.auto.sample(
              v,
              previous,
              r.videoStats,
              quality === "auto",
              frameRate === "auto",
            );
            if (s.auto.height !== height || s.auto.fps !== fps) s.refresh();
          }
          previousDropped = discarded;
          previous = v;
          paintTime = now;
          lastPaintTotal = displayed;
        }
        if (now - lastProgress > 6300) fail("视频停止更新，已恢复 VNC。");
      } catch {
        /* Optional statistics are independent of connection health. */
      } finally {
        s.polling = false;
      }
    }
    try {
      info.textContent = r.screenApproved
        ? "正在连接视频…"
        : "请在 Mac 确认屏幕传输，可选择信任 30 天。";
      r.inputWarning?.(
        r.screenApproved ? "正在连接视频…" : "请在 Mac 确认传输",
      );
      video.className = "wanVideo";
      // Some mobile WebKit versions won't present frames on display:none.
      // Keep layout active, but leave VNC visible until a frame is decoded.
      video.defaultMuted = video.muted = video.autoplay = video.playsInline = true;
      for (const key of ["muted","playsinline","webkit-playsinline","autoplay"])
        video.setAttribute(key,"");
      video.dataset.pending="";
      video.style.opacity = "0.001";
      document.getElementById("viewer").append(video);
      position();
      s.observer.observe(canvas);
      s.observer.observe(document.getElementById("screen"));
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed")
          fail("无法建立直连，请检查 Tailnet 或局域网。");
      };
      function askToPlay() {
        if (active !== s || s.playButton || r.videoActive) return;
        clearTimeout(s.timeout);
        s.timeout=setTimeout(()=>fail("等待点击播放超时，已保留 VNC。"),30000);
        const play = s.playButton = document.createElement("button");
        play.type="button";
        play.className="rtcPlay";
        play.textContent="点击播放 WebRTC";
        play.onclick=()=>{
          if (active!==s) return;
          video.play().then(()=>{ if(active===s) checkFirst(); })
            .catch(()=>fail("Safari 未允许播放，请检查自动播放或低电量模式。"));
        };
        info.textContent="浏览器需要一次点击才能播放。";
        info.append(" ",play);
        menu.hidden=false;
        document.getElementById("deskOptions").setAttribute("aria-expanded","true");
        r.inputWarning?.("请在选项里点击播放 WebRTC");
      }
      pc.ontrack = ({ track, streams }) => {
        if (active !== s || track.kind !== "video") return;
        track.onended = () => fail("视频轨道已关闭。");
        s.track=track;
        video.srcObject = streams?.[0] || new MediaStream([track]);
        video.play().catch((error) => {
          if(active!==s || r.videoActive)return;
          if(error.name==="NotAllowedError" || error.name==="AbortError")askToPlay();
          else fail("无法播放 WebRTC 视频 · "+error.name);
        });
      };
      const painted = () => {
        if (active !== s || video.paused) return;
        if (!r.videoActive) {
          if (!video.videoWidth || !video.videoHeight || !r._fbHeight || !r._fbWidth) return;
          if (
            Math.abs(
              video.videoWidth / video.videoHeight - r._fbWidth / r._fbHeight,
            ) > 0.02
          )
            return fail("主屏幕与 VNC 画面尺寸不匹配。");
          clearTimeout(s.timeout);
          clearTimeout(s.firstCheck);
          s.playButton?.remove();
          position();
          delete video.dataset.pending;
          video.style.opacity = "";
          r.videoActive = true;
          r.cancelPull();
          // Automatic fallback and teardown never overwrite a manual choice.
          remember("rtc");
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
          const showSize = () => {
            if (active !== s) return;
            r.videoSize = { w: video.videoWidth, h: video.videoHeight };
            info.textContent =
              "H.264 · " +
              video.videoWidth +
              " × " +
              video.videoHeight +
              " · 上限 " +
              s.limit +
              " fps";
          };
          s.showSize = showSize;
          video.onresize = showSize;
          showSize();
          lastProgress = performance.now();
          s.timer ??= setInterval(heartbeat, 3000);
          s.poll = setInterval(poll, 1000);
          heartbeat();
          poll();
        }
        lastProgress=performance.now();
        displayed++;
        r.visualUpdate();
      };
      // Do not depend on either frame callbacks or framesDecoded stats alone.
      // WebKit may advertise these but omit them for a MediaStream.
      function checkFirst() {
        if(active!==s || r.videoActive || video.paused || video.readyState<2) return;
        if(video.videoWidth && video.videoHeight)painted();
      }
      let frameCallbacks=false;
      if(typeof video.requestVideoFrameCallback==="function"){
        const frame=()=>{
          if(active!==s)return;
          frameCallbacks=true;
          painted();
          video.requestVideoFrameCallback(frame);
        };
        video.requestVideoFrameCallback(frame);
      }
      for(const event of ["loadeddata","canplay","playing","resize"])
        video.addEventListener(event,()=>{
          if(active!==s||r.videoActive)return;
          clearTimeout(s.firstCheck);
          s.firstCheck=setTimeout(checkFirst,180);
        });
      video.ontimeupdate=()=>{
        if(active!==s || video.paused || video.readyState<2)return;
        if(!r.videoActive) checkFirst();
        else if(!frameCallbacks && video.currentTime!==s.videoTime){
          lastProgress=performance.now();
          r.visualUpdate();
        }
        s.videoTime=video.currentTime;
      };
      const receiver = pc.addTransceiver("video", { direction: "recvonly" });
      // Codec preference APIs are optional. The offer, not a missing fmtp
      // property in capabilities, determines whether H.264 can be negotiated.
      let preferred=false;
      if(typeof receiver.setCodecPreferences==="function"){
        try {
          const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.("video")?.codecs || [];
          const baseline = c=>/profile-level-id=42/i.test(c.sdpFmtpLine);
          const h264=codecs.filter(c=>c.mimeType?.toLowerCase()==="video/h264" &&
            /packetization-mode\s*=\s*1(?:\s*;|\s*$)/i.test(c.sdpFmtpLine))
            .sort((a,b)=>Number(baseline(b))-Number(baseline(a)));
          if(h264.length){
            receiver.setCodecPreferences([
              ...h264,...codecs.filter(c=>c.mimeType?.toLowerCase()==="video/rtx")
            ]);
            preferred=true;
          }
        } catch { /* Use native offer ordering if this codec subset is rejected. */ }
      }
      let offer;
      try { offer=await pc.createOffer(); }
      catch(error){if(!preferred)throw error;}
      if(preferred && !offer?.sdp?.includes("H264/90000")){
        receiver.setCodecPreferences([]);
        offer=await pc.createOffer();
      }
      if(!offer.sdp?.includes("H264/90000"))throw Error("浏览器没有提供 H.264 视频编码。");
      await pc.setLocalDescription(offer);
      if (active !== s) return;
      s.requested = true;
      s.limit = s.auto.fps;
      const { sdp } = await r.media("start", offer.sdp, s.auto.height, s.limit);
      r.screenApproved = true;
      if (active !== s) return;
      s.timer=setInterval(heartbeat,3000);
      s.timeout = setTimeout(async () => {
        if(active!==s || r.videoActive || s.playButton)return;
        checkFirst();
        if(active!==s || r.videoActive)return;
        if(!["connected","completed"].includes(pc.iceConnectionState) && pc.connectionState!=="connected")
          return fail("WebRTC 未建立直连，请检查局域网或 Tailnet 的 UDP 连接。");
        if(video.paused && s.track)return askToPlay();
        let received=false;
        try {
          const reports=await pc.getStats();
          received=Array.from(reports.values()).some(v=>v.type==="inbound-rtp" && v.bytesReceived>0);
        }catch{}
        if(active!==s || r.videoActive || s.playButton)return;
        fail(received?"已收到画面，但 H.264 首帧未解码。请尝试 720p。":"已连接，但没有收到视频数据。");
      }, 10500);
      await pc.setRemoteDescription({ type: "answer", sdp });
    } catch (e) {
      fail(e.message || "WebRTC 不可用。");
    }
  }
  const scroll = () => {
    if (r.videoActive) active?.position();
  };
  r.positionVideo = scroll;
  if (prefersRTC()) {
    if (document.hidden) document.addEventListener("visibilitychange", restore);
    else queueMicrotask(restore);
  }
  document.getElementById("screen").addEventListener("scroll", scroll, true);
  return () => {
    disposed = true;
    r.positionVideo = null;
    vncRow.hidden = false;
    document.removeEventListener("visibilitychange", restore);
    stop();
    document
      .getElementById("screen")
      .removeEventListener("scroll", scroll, true);
  };
}

// Touch phones use a relative pad in the portrait letterbox and absolute
// positioning on the display. Keep a single pointer in framebuffer units.
function touchControls(r,choice) {
  if (!navigator.maxTouchPoints) return () => {};
  const mobile=mobileClient();
  const viewer = document.getElementById("viewer"),
    screen = document.getElementById("screen"),
    canvas = r._canvas,
    scroller = r._screen;
  const cleanup = new AbortController();
  const on = (el, event, fn, options = {}) =>
    el.addEventListener(event, fn, { ...options, signal: cleanup.signal });
  let dock,pad,field,typing,keys,actions,cursor,modeLabel,originalModeParent,originalModeNext;
  const mode = document.getElementById("widthMode");
  const button = (name) => dock.querySelector('[data-tap="' + name + '"]');
  const hint = document.createElement("div");
  hint.id = "touchNote";
  hint.hidden = true;
  hint.setAttribute("role", "status");
  viewer.append(hint);
  if(mobile){
    dock = document.createElement("section");
    dock.id = "touchDock";
    dock.setAttribute("aria-label", "触控操作");
    dock.innerHTML = `
      <div id="touchPad" aria-label="触控板">
        <svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
          <rect x="2.5" y="5" width="27" height="22" rx="4"/><path d="M3 21h26M16 21v6M13 16v-5m6 5v-5" stroke-linecap="round"/>
        </svg>
        <strong>触控板</strong>
        <span>单指移动 · 轻点左键 · 双指滚动</span>
        <span id="touchGuide"></span>
      </div>
      <div class="touchTyping" hidden>
        <input id="touchInput" aria-label="远程键盘输入" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" enterkeyhint="enter">
        <button data-tap="enter">回车</button>
        <button data-tap="done">收起</button>
      </div>
      <div class="touchKeys" hidden>
        <button data-tap="esc">Esc</button><button data-tap="tab">Tab</button>
        <button data-tap="cmd" aria-label="Command" aria-pressed="false">⌘</button>
        <button data-tap="left" aria-label="左">←</button><button data-tap="up" aria-label="上">↑</button>
        <button data-tap="down" aria-label="下">↓</button><button data-tap="right" aria-label="右">→</button>
        <button data-tap="erase" aria-label="退格">⌫</button>
      </div>
      <div class="touchActions">
        <button data-tap="surface" title="切换屏幕触控模式" aria-label="切换触控模式">直触</button>
        <button data-tap="primary">左键</button><button data-tap="secondary">右键</button>
        <button data-tap="drag" aria-pressed="false">拖动</button>
        <button data-tap="zoom" aria-label="缩放画面">1×</button>
        <button data-tap="keyboard"><svg width="18" height="16" viewBox="0 0 24 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="1" y="2" width="22" height="16" rx="3"/><path d="M5 7h2m2 0h2m2 0h2m2 0h2M5 10h2m2 0h2m2 0h2m2 0h2M8 14h8"/></svg>键盘</button>
      </div>`;
    pad = dock.querySelector("#touchPad");
    field = dock.querySelector("input");
    typing = dock.querySelector(".touchTyping");
    keys = dock.querySelector(".touchKeys");
    actions = dock.querySelector(".touchActions");
    cursor = document.createElement("div");
    cursor.id = "touchPointer";
    cursor.innerHTML =
      '<svg viewBox="0 0 24 28" width="22" height="26" aria-hidden="true"><path d="M2 2 21 15l-9 1-5 8Z" fill="#fff" stroke="#141820" stroke-width="2" stroke-linejoin="round"/></svg>';
    viewer.append(dock, cursor);
    viewer.classList.add("touchViewer");
    originalModeParent=mode.parentElement;originalModeNext=mode.nextElementSibling;
    modeLabel = document.createElement("label");
    modeLabel.textContent = "标点与全角输入";
    modeLabel.append(mode);
    document.getElementById("deskFields").append(modeLabel);
  }else viewer.classList.add("touchDesktop");
  let x = 0.5,
    y = 0.5,
    gesture = null,
    drag = false,
    zoom = 1,
    cmd = false,
    ime = false,
    blurTimer,
    noticeTimer;
  const clamp = (v, min = 0, max = 1) => Math.max(min, Math.min(max, v));
  const box = () => canvas.getBoundingClientRect();
  const coords = () => [
    Math.min(r._fbWidth - 1, Math.floor(x * r._fbWidth)),
    Math.min(r._fbHeight - 1, Math.floor(y * r._fbHeight)),
  ];
  // There is only one pointer owner. Native fingers never generate VNC
  // hover, and a physical mouse never has a second mobile arrow over it.
  let owner=mobile?"pad":"hardware",primaryTouch=null;
  function paint() {
    if(!mobile)return;
    if(owner!=="pad"){cursor.hidden=true;return}
    const b = box(),
      v = screen.getBoundingClientRect();
    const px = b.left + x * b.width,
      py = b.top + y * b.height;
    cursor.hidden =
      !b.width || px < v.left || px > v.right || py < v.top || py > v.bottom;
    // The SVG arrow tip is at (2,2).
    cursor.style.transform = "translate3d(" + (px-2) + "px," + (py-2) + "px,0)";
  }
  function own(next){
    if(next===owner)return;
    owner=next;
    r.hideHardwareCursor=next!=="hardware";
    r._refreshCursor();
    paint();
  }
  function padPointer(){
    if(!mobile||owner==="pad")return;
    const fromNative=owner==="native";
    own("pad");
    // Only synchronize the hidden pointer when the pad actually takes over.
    if(fromNative)pointer(0);
  }
  function hardware(e){
    if(!e.isTrusted||e.sourceCapabilities?.firesTouchEvents||
       (e.pointerType && !["mouse","pen"].includes(e.pointerType)))return;
    if(owner!=="hardware"){
      reset();
      own("hardware");
    }
    absolute(e.clientX,e.clientY);
  }
  for(const type of window.PointerEvent?["pointermove","pointerdown","wheel"]:["mousemove","mousedown","wheel"])
    on(canvas,type,hardware,{capture:true,passive:true});
  cleanup.signal.addEventListener("abort",()=>{
    r.hideHardwareCursor=false;
    r._refreshCursor();
  });
  function notice(text,duration=2300) {
    clearTimeout(noticeTimer);
    hint.textContent = text;
    hint.hidden = false;
    noticeTimer = setTimeout(() => (hint.hidden = true), duration);
  }
  r.touchNotice = notice;
  let direct = !mobile || localStorage.getItem("mini-touch-mode")!=="pad", holdTimer;
  function surface() {
    button("surface").textContent=direct?"直触":"指针";
    button("surface").setAttribute("aria-pressed",String(direct));
    dock.querySelector("#touchGuide").textContent=direct?
      "画面上单指滚动 · 按住后拖动 · 双指缩放":"画面上单指移鼠标 · 双指滚动或缩放";
  }
  if(mobile){
    surface();
    if(direct && r.touchSupport==="supported")own("native");
  }
  function absolute(u,v){
    const b=box();
    if(!b.width||!b.height)return;
    x=clamp((u-b.x)/b.width);y=clamp((v-b.y)/b.height);paint();
  }
  function pointer(mask) {
    if (r._rfbConnectionState !== "connected" || r._viewOnly) return;
    const [px, py] = coords();
    RFB.messages.pointerEvent(r._sock, px, py, mask);
  }
  function dragging(next) {
    if (drag === next) return;
    drag = next;
    r.stopWheel();
    pointer(next ? 1 : 0);
    if(!mobile){hint.hidden=true;return}
    button("drag").setAttribute("aria-pressed", String(next));
    button("drag").textContent = next ? "松开" : "拖动";
    cursor.classList.toggle("dragging", next);
    if (next) notice("已按住左键，移动后点「松开」");
    else hint.hidden = true;
  }
  function click(mask) {
    r.stopWheel();
    if (drag) {
      dragging(false);
      return;
    }
    pointer(mask);
    pointer(0);
  }
  let pendingX=0,pendingY=0,pixelTimer,postedAt=-100;
  function flushPixels(){
    pixelTimer=null;
    if(!r.pixelScroll||r._rfbConnectionState!=="connected"||r._viewOnly)return;
    const dx=clamp(Math.round(pendingX),-512,512),dy=clamp(Math.round(pendingY),-512,512);
    pendingX-=Math.round(pendingX);pendingY-=Math.round(pendingY);
    if(!dx&&!dy)return;
    postedAt=performance.now();
    r.orderedInput({op:"scroll",dx,dy});
  }
  function endPixels(){
    clearTimeout(pixelTimer);pixelTimer=null;pendingX=pendingY=0;
  }
  function scroll(dx, dy) {
    if (drag) return;
    if (!dx && !dy) return;
    const b = box();
    r.markInput();
    if(r.pixelScroll&&r.orderedInput&&!r._viewOnly&&gesture){
      if(!gesture.anchored){
        pointer(0);gesture.anchored=true;
      }
      const factor=Math.min(4,Math.max(1,r._fbWidth/Math.max(1,b.width)))*r.wheelSpeed/24;
      pendingX-=dx*factor;pendingY-=dy*factor;
      if(!pixelTimer)pixelTimer=setTimeout(flushPixels,Math.max(0,20-(performance.now()-postedAt)));
      return;
    }
    // The wheel queue applies the selected speed and accumulates substeps.
    // Both touch surfaces supply raw CSS pixels, just like a trackpad wheel.
    r._handleWheel({
      stopPropagation() {},
      preventDefault() {},
      clientX: b.x + x * b.width,
      clientY: b.y + y * b.height,
      buttons: 0,
      deltaMode: 0,
      // Touch only. Keep physical mouse and trackpad wheel units unchanged.
      deltaX: dx * 1.5,
      deltaY: dy * 1.5,
    });
  }
  function magnify(level, point, target) {
    const old = zoom;
    zoom = r.touchZoom = clamp(level, 1, 4);
    if (old !== zoom) {
      // Viewport changes can race the noVNC resize observer. Compute the
      // absolute fit from the live viewport, not the old orientation's scale.
      const view = screen.getBoundingClientRect();
      r._display.scale =
        zoom * Math.min(view.width / r._fbWidth, view.height / r._fbHeight);
    }
    button("zoom").textContent = Number(zoom.toFixed(1)) + "×";
    const b = box();
    scroller.scrollLeft += b.left + point.x * b.width - target.x;
    scroller.scrollTop += b.top + point.y * b.height - target.y;
    paint();
    r.positionVideo?.();
  }
  const mid = ([a, b]) => ({
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
  });
  // Local toolbar and pad always stay local. Decide once at contact start,
  // never replay an unfinished native gesture as a click after a mode change.
  let nativeFrame=null,display=0,checked=0,probingTimer;
  let displayEpoch=0,pendingEpoch=null,misses=0;
  let nativeEnabled=localStorage.getItem("mini-native-touch")!=="compat";
  let nativeAfter=performance.now()+2200, blocked=false;
  const touchStatus=document.createElement("small");
  touchStatus.id="nativeTouchStatus";
  touchStatus.setAttribute("role","status");
  document.getElementById("deskFields").append(touchStatus);
  const retryTouch=document.createElement("button");
  retryTouch.id="retryNativeTouch";
  retryTouch.type="button";
  retryTouch.textContent="重连并尝试原生触摸";
  retryTouch.hidden=true;
  touchStatus.after(retryTouch);
  on(retryTouch,"click",()=>r.retryNative?.());
  const selector=choice("触摸输入",[["auto","优先原生 · 实验性"],["compat","兼容 · 鼠标和滚动"]],
    nativeEnabled?"auto":"compat",value=>{
      reset();
      nativeEnabled=value==="auto";
      localStorage.setItem("mini-native-touch",value);
      if(nativeEnabled){
        if(direct&&r.touchSupport==="supported")own("native");
        checkScreen();
      }else if(owner==="native")own(mobile?"pad":"hardware");
      describe();
      notice(touchStatus.textContent);
    });
  const capable=()=>nativeEnabled && r.touchSupport==="supported" && !r._viewOnly &&
    !!display && performance.now()-checked<16000 && performance.now()>=nativeAfter;
  function describe(){
    retryTouch.hidden=!(nativeEnabled&&r.appleServer&&!r.touchInit&&r.retryNative);
    const reason=!nativeEnabled?"手动选择":r.skipTouchInit?"扩展协商连续失败，本次使用兼容模式":
      !r.touchInit?(r.appleServer?"重连后尝试原生":"标准 VNC"):
      r.touchSupport==="plain"?"Apple 889 未返回扩展能力":
      r.touchSupport==="restricted"?"未获得控制权限":
      r.touchSupport!=="supported"?"Mac 未声明触摸支持":
      !display?"未确认可用的单一触摸屏":!direct?"指针模式":
      performance.now()<nativeAfter?"正在等待 Mac 就绪":"等待显示器确认";
    touchStatus.textContent=capable()&&direct?"Apple 889 · 已协商原生触摸 · 校准版 2 · 最多 5 指":"兼容输入 · "+reason;
    if(mobile){
      const label=capable()&&direct?"原生✓":direct?"直触":"指针";
      button("surface").textContent=label;
      if(direct)dock.querySelector("#touchGuide").textContent=capable()?
        "画面手势发送到 Mac · 使用倍数按钮缩放本地画面":"画面上单指滚动 · 按住后拖动 · 双指缩放";
    }
  }
  function emit(bytes){
    if(r._rfbConnectionState!=="connected"||r._viewOnly||r._sock.readyState!=="open")return false;
    r._sock.sQpushBytes(bytes);
    r._sock.flush();
    return true;
  }
  function cancelNative(){
    if(nativeFrame){
      if(nativeFrame.active)emit(nativeFrame.cancel());
      nativeFrame=null;
      blocked=true;
    }
  }
  async function checkScreen(){
    if(!nativeEnabled||r.touchSupport!=="supported"||pendingEpoch===displayEpoch||
       !r.clipboardRequest||document.hidden||cleanup.signal.aborted)return;
    const epoch=pendingEpoch=displayEpoch;
    clearTimeout(probingTimer);
    const width=r._fbWidth,height=r._fbHeight;
    let next=0;
    try {
      const info=await r.clipboardRequest({op:"inputStatus"});
      if(width===r._fbWidth&&height===r._fbHeight)
        next=matchedTouchDisplay(info.touch,width,height);
    } catch {}
    // Discard a reply from before a rotation, session change or suspension.
    if(cleanup.signal.aborted||displayEpoch!==epoch)return;
    pendingEpoch=null;
    if(!nativeEnabled||document.hidden)return;
    if(next!==display)cancelNative();
    checked=performance.now();
    display=next;
    describe();
    // A newly resumed Mac may still be publishing its virtual digitizer.
    if(next)misses=0;
    const delay=next?10000:([450,1200,2500][misses++]??10000);
    probingTimer=setTimeout(checkScreen,delay);
  }
  function nativeInput(e){
    const pts=Array.from(e.targetTouches);
    if(e.type==="touchstart"&&pts.length===e.changedTouches.length)blocked=false;
    if(blocked)return true;
    const b=box();
    if(!nativeFrame){
      if(e.type!=="touchstart"||pts.length!==e.changedTouches.length||!capable()||
          !direct||drag||gesture||document.querySelector("#viewer dialog[open]"))return false;
      if(pts.some(t=>t.clientX<b.left||t.clientX>b.right||t.clientY<b.top||t.clientY>b.bottom)){
        blocked=true;return true;
      }
      if(mobile&&!typing.hidden)keyboard(false);
      r.stopWheel();
      endPixels();
      r.focus({preventScroll:true});
      clearTimeout(r._mouseMoveTimer);
      r._mouseMoveTimer=null;
      primaryTouch=pts[0]?.identifier;
      own("native");
      nativeFrame=new ContactFrames(display);
    }
    if(!capable()||!b.width||!b.height||e.type==="touchcancel"||pts.length>5){
      cancelNative();return true;
    }
    try {
      // Remember just the primary finger, including the final lift. Secondary
      // fingers must not teleport the pad pointer during a pinch or pan.
      const anchor=[...pts,...e.changedTouches].find(t=>t.identifier===primaryTouch);
      if(anchor){
        x=clamp((anchor.clientX-b.left)/b.width);
        y=clamp((anchor.clientY-b.top)/b.height);
        if(e.type==="touchend"&&!pts.some(t=>t.identifier===primaryTouch))primaryTouch=null;
      }
      const frame=nativeFrame.frame(pts.map(t=>({
        id:t.identifier,x:clamp((t.clientX-b.left)/b.width),y:clamp((t.clientY-b.top)/b.height)
      })));
      r.markInput();
      if(!emit(frame))cancelNative();
      if(!pts.length)nativeFrame=null;
    }catch{
      cancelNative();nativeEnabled=false;selector.value="compat";describe();
    }
    return true;
  }
  function resetDisplay(){
    cancelNative();
    clearTimeout(probingTimer);
    displayEpoch++;
    misses=0;
    display=0;
    describe();void checkScreen();
  }
  r.touchDisplayChanged=resetDisplay;
  const warmup=setTimeout(describe,2250);
  if(r.touchSupport==="supported"){
    void checkScreen();
    on(document,"visibilitychange",resetDisplay);
  }
  describe();
  cleanup.signal.addEventListener("abort",()=>{
    clearTimeout(probingTimer);clearTimeout(warmup);
    retryTouch.remove();
    r.touchDisplayChanged=null;
    touchStatus.remove();
  });
  function handle(e) {
    if (!e.isTrusted) return;
    if (e.cancelable) e.preventDefault();
    e.stopImmediatePropagation();
    const points = Array.from(e.touches),
      onPad = e.currentTarget === pad;
    if(owner==="hardware"&&r._mouseButtonMask)return;
    if(!onPad&&nativeInput(e))return;
    if(onPad&&nativeFrame){cancelNative();return}
    if (e.type === "touchcancel" || points.length > 2) {
      reset();
      return;
    }
    if (e.type === "touchstart") {
      if(onPad||!direct)padPointer();
      else if(owner==="native"||mobile)own(mobile?"pad":"hardware");
      clearTimeout(holdTimer);
      endPixels();
      r.stopWheel();
      if ((!mobile||typing.hidden) && !document.querySelector("#viewer dialog[open]"))
        r.focus({ preventScroll: true });
      const b = box();
      if (!b.width || !b.height) return;
      if (points.length === 2) {
        if(gesture?.autoDrag)dragging(false);
        const p = mid(points);
        gesture = {
          multi: true, since: performance.now(), noTap: !!gesture?.moved || drag,
          start: p,
          last: p,
          level: zoom,
          anchor: { x: (p.x - b.x) / b.width, y: (p.y - b.y) / b.height },
        };
      } else {
        const { clientX: u, clientY: v } = points[0];
        if (
          !onPad &&
          (u < b.left || v < b.top || u > b.right || v > b.bottom)
        ) {
          gesture = null;
          return;
        }
        const g=gesture={u,v,start:performance.now(),px:x,py:y,lastX:u,lastY:v,
          relative:onPad||!direct, screenTouch:!onPad&&direct&&!drag};
        if(g.screenTouch){
          holdTimer=setTimeout(()=>{
            if(gesture===g&&!g.moved){
              absolute(u,v);
              notice("移动以拖动，松开显示右键菜单");
            }
          },450);
        }
      }
      return;
    }
    const g = gesture;
    if (!g) return;
    if (g.multi) {
      if (points.length < 2) {
        gesture = null;
        if(!g.kind&&!g.noTap&&e.type==="touchend"&&performance.now()-g.since<300){
          if(!onPad&&direct)absolute(g.start.x,g.start.y);
          click(4);
        }
        return;
      }
      const p = mid(points);
      if (!g.kind) {
        const dx = Math.abs(p.x - g.start.x),
          dy = Math.abs(p.y - g.start.y),
          travel = Math.hypot(dx, dy),
          spread = Math.abs(p.d - g.start.d);
        if (!onPad && spread > 9 && spread > travel) g.kind = mobile ? "zoom" : "ignore";
        else if (travel >= (onPad ? 2 : 4) && (onPad || spread <= travel))
          g.kind = !onPad && zoom > 1 ? "pan" : "scroll";
        else return;
      }
      if (g.kind === "ignore") return;
      if (g.kind === "scroll") {
        const dx = g.last.x - p.x, dy = g.last.y - p.y;
        if(!onPad&&direct&&!g.anchored)absolute(g.start.x,g.start.y);
        // Ignore incidental cross-axis drift, without locking the direction
        // for the rest of a gesture or losing intentional diagonal scrolling.
        scroll(Math.abs(dx) * 3 < Math.abs(dy) ? 0 : dx,
               Math.abs(dy) * 3 < Math.abs(dx) ? 0 : dy);
      } else
        magnify(
          g.kind === "zoom"
            ? (g.level * p.d) / Math.max(g.start.d, 1)
            : g.level,
          g.anchor,
          p,
        );
      g.last = p;
      return;
    }
    const pt = points[0] || e.changedTouches[0];
    if (!pt) return;
    const b = box(),
      dx = pt.clientX - g.u,
      dy = pt.clientY - g.v;
    if (!g.moved && Math.hypot(dx,dy)>6) {
      g.moved=true;
      clearTimeout(holdTimer);
      if(g.screenTouch){
        absolute(g.u,g.v);
        if(performance.now()-g.start>=450){
          g.autoDrag=true;
          dragging(true);
          notice("拖动中 · 松开手指放下");
        } else g.scrolling=true;
      }
    }
    if(g.scrolling){
      const sx=g.lastX-pt.clientX,sy=g.lastY-pt.clientY;
      // Anchor the wheel to the control under the initial contact.
      scroll(Math.abs(sx)*3<Math.abs(sy)?0:sx,Math.abs(sy)*3<Math.abs(sx)?0:sy);
      g.lastX=pt.clientX;g.lastY=pt.clientY;
      if(e.type==="touchend")gesture=null;
      return;
    }
    if (!g.relative) {
      x = clamp((pt.clientX - b.x) / b.width);
      y = clamp((pt.clientY - b.y) / b.height);
    } else if (g.moved) {
      x = clamp(g.px + (dx * 1.28) / b.width);
      y = clamp(g.py + (dy * 1.28) / b.height);
      // Keep the pointer in view when moving beyond a zoomed edge.
      const v = screen.getBoundingClientRect();
      const u = b.x + x * b.width,
        t = b.y + y * b.height;
      scroller.scrollLeft += u - clamp(u, v.left + 12, v.right - 12);
      scroller.scrollTop += t - clamp(t, v.top + 12, v.bottom - 12);
    }
    paint();
    if (g.moved) {
      pointer(drag ? 1 : 0);
    }
    if (e.type === "touchend") {
      gesture = null;
      clearTimeout(holdTimer);
      if(g.autoDrag)dragging(false);
      if(!g.moved){
        if(g.screenTouch)hint.hidden=true;
        click(performance.now()-g.start>=(g.screenTouch?450:500)?4:1);
      }
    }
  }
  for (const el of mobile ? [screen, pad] : [screen]) {
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"])
      on(el, type, handle, { capture: true, passive: false });
    on(el, "contextmenu", (e) => e.preventDefault(), { capture: true });
  }
  const commands = {
    enter: 0xff0d,
    tab: 0xff09,
    esc: 0xff1b,
    erase: 0xff08,
    left: 0xff51,
    up: 0xff52,
    right: 0xff53,
    down: 0xff54,
  };
  function modifier(value) {
    cmd = value;
    if(mobile)button("cmd").setAttribute("aria-pressed", String(value));
  }
  function sendKey(code) {
    r.markInput();
    if (cmd) r.sendKey(r.command, "MetaLeft", true);
    r.typeTap(code);
    if (cmd) {
      r.sendKey(r.command, "MetaLeft", false);
      modifier(false);
    }
  }
  function sendText(text) {
    if (!text) return;
    if (text.length > 256) {
      notice("长文本请使用快速输入");
      return;
    }
    for (const c of text) {
      if (c === "\r" || c === "\n") {
        sendKey(commands.enter);
        continue;
      }
      const code = c.codePointAt(0);
      if (code < 32 || code === 127) continue;
      if (code <= 126 || cmd) {
        sendKey(code <= 126 ? code : 0x01000000 + code);
        continue;
      }
      r.markInput();
      if (r.orderedInput && r.nativeText)
        r.orderedInput({ op: "type", text: c, original: 32 });
      else r.typeTap(0x01000000 + code);
    }
  }
  if(mobile){
    // Keep a sentinel so empty-field backspace still creates a deletion.
    const empty = "\u200b";
    function clear() {
      field.value = empty;
      field.setSelectionRange(1, 1);
    }
    function keyboard(open, refocus = true) {
      if (open === !typing.hidden) return;
      dragging(false);
      modifier(false);
      ime = false;
      typing.hidden = keys.hidden = !open;
      actions.hidden = open;
      viewer.classList.toggle("typingNow", open);
      if (open) {
        clear();
        field.focus({ preventScroll: true });
        clear();
      } else {
        field.value = "";
        field.blur();
        if (refocus) r.focus({ preventScroll: true });
      }
    }
    on(field, "compositionstart", () => (ime = true));
    on(field, "compositionend", (e) => {
      ime = false;
      // Consume the committed value once, after the final input event.
      setTimeout(() => {
        if (
          typing.hidden ||
          cleanup.signal.aborted ||
          ime ||
          field.value === empty
        )
          return;
        sendText(field.value.replaceAll(empty, ""));
        clear();
      });
    });
    on(field, "keydown", (e) => {
      if (ime || e.isComposing || e.keyCode === 229) return;
      const special = {
        Backspace: "erase",
        Enter: "enter",
        Escape: "esc",
        Tab: "tab",
        ArrowLeft: "left",
        ArrowUp: "up",
        ArrowRight: "right",
        ArrowDown: "down",
      }[e.key];
      if (special) {
        e.preventDefault();
        sendKey(commands[special]);
        clear();
      }
    });
    on(field, "beforeinput", (e) => {
      if (ime || e.isComposing || !e.cancelable) return;
      if (
        ["insertParagraph", "insertLineBreak", "deleteContentBackward"].includes(
          e.inputType,
        )
      ) {
        e.preventDefault();
        sendKey(
          e.inputType === "deleteContentBackward"
            ? commands.erase
            : commands.enter,
        );
        clear();
      }
    });
    on(field, "input", (e) => {
      if (ime || e.isComposing || typing.hidden || !e.isTrusted) return;
      if (e.inputType === "deleteContentBackward") sendKey(commands.erase);
      else sendText(field.value.replaceAll(empty, ""));
      clear();
    });
    on(field, "blur", () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (!dock.contains(document.activeElement)) keyboard(false, false);
      }, 80);
    });
    on(dock, "pointerdown", (e) => {
      if (!typing.hidden && e.target.closest("button")) e.preventDefault();
    });
    on(dock, "click", (e) => {
      const name = e.target.closest("button")?.dataset.tap;
      if (!name) return;
      cancelNative();
      if (name === "keyboard" || name === "done") {
        keyboard(name === "keyboard");
        return;
      }
      if(name==="surface"){
        reset();direct=!direct;
        if(!direct)padPointer();
        else if(capable())own("native");
        surface();describe();
        localStorage.setItem("mini-touch-mode",direct?"direct":"pad");
        notice(dock.querySelector("#touchGuide").textContent);
        return;
      }
      if(["primary","secondary","drag"].includes(name))padPointer();
      if (name === "cmd") modifier(!cmd);
      else if (commands[name]) sendKey(commands[name]);
      else if (name === "drag") dragging(!drag);
      else if (name === "zoom") {
        const v = screen.getBoundingClientRect();
        magnify(
          zoom > 1 ? 1 : 2,
          { x, y },
          { x: v.x + v.width / 2, y: v.y + v.height / 2 },
        );
      } else click(name === "secondary" ? 4 : 1);
      if (!typing.hidden) field.focus({ preventScroll: true });
    });
  }
  function reset() {
    cancelNative();
    endPixels();
    clearTimeout(holdTimer);
    gesture = null;
    dragging(false);
    r.stopWheel();
    modifier(false);
  }
  on(window, "blur", reset);
  on(window, "orientationchange", reset);
  on(window, "resize", cancelNative);
  on(document, "visibilitychange", reset);
  on(
    viewer,
    "pointerdown",
    (e) => {
      if (e.target.closest(".tools,#deskHandle")) reset();
    },
    { capture: true },
  );
  if(!mobile)return ()=>{
    reset();
    cleanup.abort();
    clearTimeout(noticeTimer);
    r.touchNotice=null;
    viewer.classList.remove("touchDesktop");
    hint.remove();
  };
  on(scroller, "scroll", paint, { passive: true });
  const viewport = window.visualViewport;
  function resize() {
    const h = viewport?.height || innerHeight;
    viewer.style.setProperty("--viewH", h + "px");
    viewer.style.setProperty("--viewY", (viewport?.offsetTop || 0) + "px");
    viewer.classList.toggle(
      "hasPad",
      h > innerWidth * 0.57 + 255 && innerWidth <= 1024,
    );
    paint();
    r.positionVideo?.();
  }
  if (viewport) {
    on(viewport, "resize", resize);
    on(viewport, "scroll", resize);
  }
  on(window, "resize", resize);
  for(const event of ["fullscreenchange","webkitfullscreenchange"])
    on(document,event,()=>{reset();resize()});
  const ro = new ResizeObserver(() => {
    paint();
    r.positionVideo?.();
  });
  ro.observe(canvas);
  ro.observe(screen);
  resize();
  return () => {
    reset();
    cleanup.abort();
    clearTimeout(blurTimer);
    clearTimeout(noticeTimer);
    r.touchNotice = null;
    ro.disconnect();
    field.value = "";
    viewer.classList.remove("touchViewer", "hasPad", "typingNow");
    viewer.style.removeProperty("--viewH");
    viewer.style.removeProperty("--viewY");
    dock.remove();
    cursor.remove();
    hint.remove();
    originalModeParent.insertBefore(mode,originalModeNext?.parentElement===originalModeParent?originalModeNext:null);
    modeLabel.remove();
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
  const playback = document.createElement("div");
  playback.className = "playbackTiming";
  playback.hidden = true;
  const note = document.createElement("p");
  note.textContent = "等待画面更新";
  output.before(panel);
  panel.append(heading, output, metrics, playback, note);
  panel.ontoggle = () => {
    if(!panel.open)return;
    const menu=document.getElementById("deskMenu");
    const bounds=menu.getBoundingClientRect(),details=panel.getBoundingClientRect();
    if(details.bottom>bounds.bottom)
      menu.scrollTop+=Math.min(details.top-bounds.top-menu.querySelector(".deskHeading").offsetHeight,
        details.bottom-bounds.bottom+6);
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
    for (const k of ["engine", "wait", "paint", "peak", "flip", "decode"]) {
      fields[k].hidden = fields[k].previousElementSibling.hidden =
        !!r.videoActive;
    }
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
          ? "上次采样 " + sampleTime
          : "");
    }
    r.wan = latency > 45 || r.slow > 0;
    playback.hidden = !r.videoActive;
    if (r.videoActive) {
      const v = r.videoStats;
      const ms = (n) => (Number.isFinite(n) ? n.toFixed(1) + " ms" : "—");
      playback.textContent =
        "视频缓冲 " + ms(v?.buffered) + " · 解码 " + ms(v?.decoding);
      if (v && (!prevVideo || v.at !== prevVideo.at)) {
        if (prevVideo)
          v.rate = Math.max(
            0,
            ((v.bytes - prevVideo.bytes) * 8) / 1000 / (v.at - prevVideo.at),
          );
        prevVideo = v;
      }
      const enc = r.encoderStats;
      if (enc) playback.textContent += " · 编码 P95 " + ms(enc.encoderP95);
      if (v)
        playback.textContent +=
          "\n媒体往返 " +
          (v.mediaRTT == null ? "—" : v.mediaRTT + " ms") +
          " · 呈现回调 " +
          (v.presented ?? "—") +
          " 次/秒";
      if (enc?.estimateKbps)
        playback.textContent +=
          "\n拥塞控制建议 " + (enc.estimateKbps / 1000).toFixed(1) + " Mbps";
      if (v?.recovery != null)
        playback.textContent += "\n累计收到重传 " + v.recovery + " 包";
      note.textContent = v
        ? (enc
            ? "在编峰值 " +
              enc.peak +
              " 帧 · 合并 " +
              enc.merged +
              " 帧 · 目标 " +
              (enc.targetKbps / 1000).toFixed(1) +
              " Mbps。"
            : "") +
          "视频抖动 " +
          v.jitter +
          " ms · 累计丢包 " +
          v.lost
        : "等待 WebRTC 统计…";
      output.textContent =
        "WebRTC · H.264" +
        (r.videoSize ? " · " + r.videoSize.w + "×" + r.videoSize.h : "") +
        (v
          ? " · " +
            (v.fps ?? "—") +
            " fps" +
            (v.rate !== undefined ? " · " + v.rate.toFixed(1) + " Mb/s" : "")
          : "");
      return;
    }
    prevVideo = null;
    r.vncRateControl.disabled = !r.pipeline || r._enabledContinuousUpdates;
    playback.hidden = false;
    playback.textContent = !r.pipeline
      ? "兼容模式 · 原始请求节奏"
      : r._enabledContinuousUpdates
        ? "服务端连续推送"
        : "VNC 请求上限 " +
          r.pullRate +
          " 次/秒 · 增量处理 " +
          Math.round(r.bufferedMs) +
          " ms";
    if (r.mode === "auto") {
      const slow =
        r.bufferedMs > 35 ||
        (latency > 90 && mbps > 8) ||
        (m.rects > 0 && m.wait / m.rects > 24);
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
  }, 1500);
  return () => {
    detach();
    stopped = true;
    clearInterval(ping);
    clearInterval(sampling);
    panel.replaceWith(output);
    output.textContent = "";
  };
}
