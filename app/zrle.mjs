import { inflate } from "/novnc/vendor/pako/lib/zlib/inflate.js";
import Inflate from "/novnc/core/inflator.js";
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

// One worker per active session preserves the server's deflate dictionary.
// Return transferable bitmaps. The noVNC render queue owns paint ordering.
if (typeof document === "undefined") {
  const decoder = fastZRLE({ _inflator: new Inflate() });
  let canvas, ctx;
  self.onmessage = ({ data: { id, w, h, buffer } }) => {
    try {
      if (w <= 0 || h <= 0 || w * h > 33554432)
        throw Error("Invalid dimensions");
      if (!canvas || canvas.width !== w || canvas.height !== h) {
        canvas = new OffscreenCanvas(w, h);
        ctx = canvas.getContext("2d", { alpha: false });
      }
      const payload = new Uint8Array(buffer);
      decoder.decodeRect(
        0,
        0,
        w,
        h,
        {
          rQwait: () => false,
          rQshift32: () => payload.length,
          rQshiftBytes: () => payload,
        },
        {
          blitImage(x, y, width, height, p) {
            ctx.putImageData(
              new ImageData(
                new Uint8ClampedArray(p.buffer, p.byteOffset, p.byteLength),
                width,
                height,
              ),
              x,
              y,
            );
          },
        },
        24,
      );
      const bitmap = canvas.transferToImageBitmap();
      self.postMessage({ id, bitmap }, [bitmap]);
    } catch {
      self.postMessage({ id, error: true });
    }
  };
  self.postMessage({ ready: true });
}
