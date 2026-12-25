// Adapter for the pinned noVNC 1.7 client. The handshake, authentication,
// and desktop resolution remain unchanged. Input settings are local to this browser.
import RFB from "/novnc/core/rfb.js";
import { encodingName } from "/novnc/core/encodings.js";

import { inflate } from "/novnc/vendor/pako/lib/zlib/inflate.js";
import { clientToElement } from "/novnc/core/util/element.js";

// Keep the server's single ZRLE zlib history for the connection. Inflate each
// rectangle in bulk, unpack 64px tiles into strips and issue one blit per strip.
function fastZRLE(base) {
  const decoder = base._inflator;
  let length = null,
    buffer = new Uint8Array(128 * 1024),
    pixels = new Uint32Array(0);
  const palette = new Uint32Array(128);
  const little = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  return {
    decodeRect(x, y, w, h, sock, display, depth) {
      if (depth !== 24 || !little || !decoder?.strm)
        return base.decodeRect(x, y, w, h, sock, display, depth);
      if (length === null) {
        if (sock.rQwait("ZRLE length", 4)) return false;
        length = sock.rQshift32();
      }
      if (sock.rQwait("ZRLE payload", length)) return false;
      const input = sock.rQshiftBytes(length, false);
      length = null;
      const tiles = Math.ceil(w / 64) * Math.ceil(h / 64);
      const max = Math.min(128 * 1024 * 1024, w * h * 4 + tiles * 384 + 65536);
      if (!w || !h || w * h > 33554432)
        throw Error("Invalid desktop rectangle");
      decoder.setInput(input);
      const z = decoder.strm;
      let total = 0;
      do {
        if (total === buffer.length) {
          if (total >= max) throw Error("ZRLE output exceeds bounds");
          const bigger = new Uint8Array(Math.min(max, 2 * total));
          bigger.set(buffer);
          buffer = bigger;
        }
        z.output = buffer;
        z.next_out = total;
        z.avail_out = Math.min(max, buffer.length) - total;
        const before = z.avail_in;
        const ret = inflate(z, 0);
        if (ret < 0 || (total === z.next_out && before === z.avail_in))
          throw Error("Invalid ZRLE stream");
        total = z.next_out;
        if (total >= max && z.avail_in) throw Error("Oversized ZRLE stream");
      } while (z.avail_in);
      decoder.setInput(null);
      let pos = 0;
      const byte = () => {
        if (pos >= total) throw Error("Incomplete tile");
        return buffer[pos++];
      };
      const color = () => byte() | (byte() << 8) | (byte() << 16) | 0xff000000;
      const run = () => {
        let n = 1,
          k;
        do {
          k = byte();
          n += k;
          if (n > 4096) throw Error("Invalid run");
        } while (k === 255);
        return n;
      };
      const size = Math.min(h, 256) * w;
      if (pixels.length < size) pixels = new Uint32Array(size);
      for (let strip = 0; strip < h; strip += 256) {
        const rows = Math.min(h - strip, 256);
        for (let top = 0; top < rows; top += 64) {
          const th = Math.min(rows - top, 64);
          for (let left = 0; left < w; left += 64) {
            const tw = Math.min(w - left, 64),
              kind = byte(),
              start = top * w + left;
            if (kind === 0) {
              if (pos + tw * th * 3 > total) throw Error("Truncated raw tile");
              for (let j = 0; j < th; j++) {
                let dest = start + j * w;
                for (let i = 0; i < tw; i++, pos += 3)
                  pixels[dest++] =
                    buffer[pos] |
                    (buffer[pos + 1] << 8) |
                    (buffer[pos + 2] << 16) |
                    0xff000000;
              }
            } else if (kind === 1) {
              const value = color();
              for (let t = start; t < start + th * w; t += w)
                pixels.fill(value, t, t + tw);
            } else if (kind <= 16) {
              for (let i = 0; i < kind; i++) palette[i] = color();
              const bits = kind === 2 ? 1 : kind <= 4 ? 2 : 4,
                mask = (1 << bits) - 1;
              for (let j = 0; j < th; j++) {
                let dest = start + j * w,
                  packed = 0,
                  remaining = 0;
                for (let i = 0; i < tw; i++) {
                  if (!remaining) {
                    packed = byte();
                    remaining = 8;
                  }
                  remaining -= bits;
                  const key = (packed >> remaining) & mask;
                  if (key >= kind) throw Error("Invalid palette index");
                  pixels[dest++] = palette[key];
                }
              }
            } else if (kind === 128 || kind >= 130) {
              const count = kind - 128;
              for (let i = 0; i < count; i++) palette[i] = color();
              let col = 0,
                row = 0;
              while (row < th) {
                const tag = count ? byte() : 128;
                if (count && (tag & 127) >= count)
                  throw Error("Invalid palette run");
                const value = count ? palette[tag & 127] : color();
                let n = tag & 128 ? run() : 1;
                if (n > (th - row) * tw - col)
                  throw Error("ZRLE run beyond tile");
                while (n) {
                  const amount = Math.min(n, tw - col),
                    d = start + row * w + col;
                  if (amount === 1) pixels[d] = value;
                  else pixels.fill(value, d, d + amount);
                  n -= amount;
                  col += amount;
                  if (col === tw) {
                    col = 0;
                    row++;
                  }
                }
              }
            } else throw Error("Unknown ZRLE tile type");
          }
        }
        display.blitImage(
          x,
          y + strip,
          w,
          rows,
          new Uint8Array(pixels.buffer, 0, w * rows * 4),
          0,
        );
      }
      if (pos !== total) throw Error("ZRLE tile data mismatch");
      return true;
    },
  };
}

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
    this.scrollRemainder = [0, 0];
    const speed = Number(localStorage.getItem("mini-wheel"));
    this.wheelSpeed = [1, 2, 4, 6, 8, 12].includes(speed) ? speed : 4;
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
    const emit = (mask) => {
      this._sock.sQpush8(5);
      this._sock.sQpush8(mask & 127);
      this._sock.sQpush16(px);
      this._sock.sQpush16(py);
    };
    this._flushMouseMoveTimer(x, y);
    let sent = false;
    for (let axis = 0; axis < 2; axis++) {
      if (delta[axis] * this.scrollRemainder[axis] < 0)
        this.scrollRemainder[axis] = 0;
      const total = this.scrollRemainder[axis] + delta[axis] * this.wheelSpeed;
      const ticks = Math.trunc(total / 100);
      this.scrollRemainder[axis] = total % 100;
      const wheel = axis ? (ticks < 0 ? 8 : 16) : ticks < 0 ? 32 : 64;
      for (let i = 0; i < Math.min(Math.abs(ticks), 16); i++) {
        emit(held | wheel);
        emit(held);
        sent = true;
      }
    }
    if (sent) this._sock.flush();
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
        this._decoders[16] = fastZRLE(this._decoders[16]);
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
    [1, 2, 4, 6, 8, 12].map((v) => [v, "滚轮 " + v + "×"]),
    r.wheelSpeed,
    (v) => {
      r.wheelSpeed = Number(v);
      r.scrollRemainder = [0, 0];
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
      r.encoding,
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
