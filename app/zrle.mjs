// A native worker should be ready after one fetch. Fetching noVNC and
// pako again here can lose the race against the first framebuffer update.
const nativeWorker =
  typeof document === "undefined" && typeof DecompressionStream !== "undefined";
let inflate, Inflate;
if (!nativeWorker) {
  [{ inflate }, { default: Inflate }] = await Promise.all([
    import("/novnc/vendor/pako/lib/zlib/inflate.js"),
    import("/novnc/core/inflator.js"),
  ]);
}
// Keep the server's single ZRLE zlib history for the connection. Inflate each
// rectangle in bulk, unpack 64px tiles into strips and issue one blit per strip.
export function fastZRLE(base) {
  const decoder = base._inflator;
  let length = null,
    buffer = new Uint8Array(128 * 1024),
    pixels = new Uint32Array(0);
  const palette = new Uint32Array(128);
  const little = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  return {
    decodeRect(x, y, w, h, sock, display, depth) {
      if (depth !== 24 || !little || (!sock.inflated && !decoder?.strm))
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
      let total = 0;
      if (sock.inflated) {
        buffer = sock.inflated;
        total = buffer.length;
      } else {
        decoder.setInput(input);
        const z = decoder.strm;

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
      }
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

// Generated by node scripts/build-zrle.mjs from wasm/unpack.c.
const simdBinary =
  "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";
export function simdArena() {
  try {
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 3072 });
    const wasm = new WebAssembly.Instance(
      new WebAssembly.Module(
        Uint8Array.from(atob(simdBinary), (c) => c.charCodeAt(0)),
      ),
      {
        env: {
          __linear_memory: memory,
          __indirect_function_table: new WebAssembly.Table({
            initial: 0,
            element: "anyfunc",
          }),
        },
      },
    );
    // Bytes 1024..1535 hold the palette. The input follows at 4096, then
    // one aligned output strip. Growing memory detaches all previous views.
    const base = 4096;
    function reserve(n) {
      if (n > memory.buffer.byteLength)
        memory.grow(Math.ceil((n - memory.buffer.byteLength) / 65536));
    }
    return {
      input(size) {
        reserve(base + size);
        return new Uint8Array(memory.buffer, base, size);
      },
      draw(bytes, w, h, blit) {
        const len = bytes.length;
        if (
          bytes.buffer !== memory.buffer ||
          bytes.byteOffset !== base ||
          !w ||
          !h ||
          w > 65535 ||
          h > 65535 ||
          w * h > 33554432
        )
          throw Error("Invalid SIMD input");
        const out = (base + len + 15) & ~15;
        reserve(out + Math.min(h, 256) * w * 4);
        let pos = 0;
        for (let y = 0; y < h; y += 256) {
          const rows = Math.min(h - y, 256);
          const n = wasm.exports.unpack(
            base + pos,
            len - pos,
            out,
            1024,
            w,
            rows,
          );
          if (n <= 0 || pos + n > len) throw Error("Invalid ZRLE strip");
          pos += n;
          blit(0, y, w, rows, new Uint8Array(memory.buffer, out, w * rows * 4));
        }
        if (pos !== len) throw Error("Invalid ZRLE size");
      },
    };
  } catch {
    // Unsupported SIMD, memory constraints, or a stricter worker CSP.
    return null;
  }
}

// The native deflate stream preserves the ZRLE dictionary across rectangles.
// A write may finish before output reaches the reader. Scan the tile lengths
// to determine the boundary instead of relying on event loop timing.
export function nativeStream(arena = null) {
  const stream = new DecompressionStream("deflate");
  const reader = stream.readable.getReader(),
    writer = stream.writable.getWriter();
  let capacity = 131072;
  let bytes = arena ? arena.input(capacity) : new Uint8Array(capacity);
  return async (data, max, w, h) => {
    if (arena && !bytes.byteLength) bytes = arena.input(capacity);
    let used = 0,
      pos = 0;
    const writing = writer.write(data);
    writing.catch(() => {});
    async function more(need) {
      if (need > max) throw Error("Invalid ZRLE tile length");
      while (used < need) {
        const { done, value } = await reader.read();
        if (done || used + value.length > max) throw Error("Invalid ZRLE data");
        if (used + value.length > bytes.length) {
          capacity = Math.min(
            max,
            Math.max(bytes.length * 2, used + value.length),
          );
          if (arena) bytes = arena.input(capacity);
          else {
            const next = new Uint8Array(capacity);
            next.set(bytes.subarray(0, used));
            bytes = next;
          }
        }
        bytes.set(value, used);
        used += value.length;
      }
    }
    for (let y = 0; y < h; y += 64)
      for (let x = 0; x < w; x += 64) {
        if (pos >= used) await more(pos + 1);
        const kind = bytes[pos++],
          tw = Math.min(w - x, 64),
          th = Math.min(h - y, 64);
        if (kind === 0) pos += tw * th * 3;
        else if (kind === 1) pos += 3;
        else if (kind <= 16)
          pos +=
            3 * kind +
            th * Math.ceil((tw * (kind === 2 ? 1 : kind <= 4 ? 2 : 4)) / 8);
        else if (kind === 128 || kind >= 130) {
          pos += 3 * (kind - 128);
          let left = tw * th;
          while (left > 0) {
            if (kind === 128) pos += 3;
            if (pos >= used) await more(pos + 1);
            const tag = kind === 128 ? 128 : bytes[pos++];
            left--;
            if (tag >= 128) {
              let n;
              do {
                if (pos >= used) await more(pos + 1);
                n = bytes[pos++];
                left -= n;
              } while (n === 255 && left >= 0);
            }
          }
          if (left !== 0) throw Error("Invalid run size");
        } else throw Error("ZRLE subencoding not supported");
      }
    if (pos > used) await more(pos);
    await writing;
    if (pos !== used) throw Error("Inconsistent ZRLE length");
    return bytes.subarray(0, used);
  };
}
// One worker per active session preserves the server's deflate dictionary.
// Return transferable bitmaps. The noVNC render queue owns paint ordering.
if (typeof document === "undefined") {
  const native = nativeWorker;
  const decoder = fastZRLE({ _inflator: native ? null : new Inflate() });
  let canvas, ctx;
  const arena = native ? simdArena() : null;
  const decode = native ? nativeStream(arena) : null;
  let queue = Promise.resolve(),
    failed = false;
  self.onmessage = ({ data }) => {
    // One response for adjacent small rectangles, preserving dictionary order.
    queue = queue.then(async () => {
      if (failed) return;
      const done = [];
      try {
        for (const item of Array.isArray(data) ? data : [data])
          done.push(await processRect(item));
        self.postMessage(
          Array.isArray(data) ? done : done[0],
          done.map((r) => r.bitmap),
        );
      } catch {
        failed = true;
        for (const item of done) item.bitmap.close();
        self.postMessage({ error: true });
      }
    });
  };
  async function processRect({ id, w, h, buffer }) {
    const start = performance.now();
    let paint = 0;
    if (
      !Number.isInteger(w) ||
      !Number.isInteger(h) ||
      w <= 0 ||
      h <= 0 ||
      w > 65535 ||
      h > 65535 ||
      w * h > 33554432
    )
      throw Error("Invalid dimensions");
    if (!canvas || canvas.width !== w || canvas.height !== h) {
      canvas = new OffscreenCanvas(w, h);
      ctx = canvas.getContext("2d", { alpha: false });
    }
    const payload = new Uint8Array(buffer);
    const limit = Math.min(
      128 * 1024 * 1024,
      4 * w * h + Math.ceil(w / 64) * Math.ceil(h / 64) * 384 + 65536,
    );
    let inflated = null;
    if (decode) {
      let timeout;
      try {
        inflated = await Promise.race([
          decode(payload, limit, w, h),
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(Error("Incomplete ZRLE block")),
              6000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    const blitImage = (x, y, width, height, p) => {
      const t = performance.now();
      ctx.putImageData(
        new ImageData(
          new Uint8ClampedArray(p.buffer, p.byteOffset, p.byteLength),
          width,
          height,
        ),
        x,
        y,
      );
      paint += performance.now() - t;
    };
    if (arena) arena.draw(inflated, w, h, blitImage);
    else
      decoder.decodeRect(
        0,
        0,
        w,
        h,
        {
          inflated,
          rQwait: () => false,
          rQshift32: () => payload.length,
          rQshiftBytes: () => payload,
        },
        { blitImage },
        24,
      );
    const t = performance.now();
    const bitmap = canvas.transferToImageBitmap();
    const end = performance.now();
    paint += end - t;
    return { id, bitmap, decode: end - start - paint, paint };
  }
  self.postMessage({ ready: true, simd: !!arena });
}
