// Adapter for the pinned noVNC 1.7 client. The handshake, authentication,
// keyboard and mouse handling remain in noVNC. No display mode changes.
import RFB from "/novnc/core/rfb.js";
import { encodingName } from "/novnc/core/encodings.js";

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
  tune(mode) {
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
export function monitor(r, output) {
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
    stopped = true;
    clearInterval(ping);
    clearInterval(sampling);
    output.textContent = "";
  };
}
