// Expand a strip of 64x64 ZRLE tiles. The caller supplies disjoint regions in
// linear memory for the input, output (width * rows pixels) and 128 colors.
#include <wasm_simd128.h>

typedef unsigned char Byte;
typedef unsigned int Pixel;

static inline Pixel color(const Byte *p) {
  return 0xff000000u | p[0] | p[1] << 8 | p[2] << 16;
}

static inline void fill(Pixel *p, int n, Pixel value) {
  v128_t v = wasm_i32x4_splat(value);
  for (; n >= 4; n -= 4, p += 4)
    wasm_v128_store(p, v);
  for (; n; n--)
    *p++ = value;
}

// Return the number of input bytes consumed or -1 on invalid tile data.
__attribute__((export_name("unpack")))
int unpack(const Byte *src, int len, Pixel *out, Pixel *palette, int w, int h) {
  if (w < 1 || w > 65535 || h < 1 || h > 256 || len < 1)
    return -1;
  const Byte *p = src, *end = src + len;
  for (int y = 0; y < h; y += 64) {
    for (int x = 0; x < w; x += 64) {
      int tw = w - x < 64 ? w - x : 64;
      int th = h - y < 64 ? h - y : 64;
      Pixel *row = out + y * w + x;
      if (p >= end) return -1;
      int kind = *p++;
      if (kind == 0) {
        if (end - p < 3 * tw * th) return -1;
        for (int j = 0; j < th; j++) {
          int i = 0;
          // Four RGB triples per vector. Never read beyond the payload,
          // even when the last 12 bytes would fit the output exactly.
          for (; i + 4 <= tw && end - p >= 16; i += 4, p += 12) {
            v128_t v = wasm_v128_load(p);
            wasm_v128_store(row + j * w + i, wasm_i8x16_shuffle(
                v, wasm_i8x16_splat(-1), 0, 1, 2, 16, 3, 4, 5, 16,
                6, 7, 8, 16, 9, 10, 11, 16));
          }
          for (; i < tw; i++, p += 3) row[j * w + i] = color(p);
        }
        continue;
      }
      if (kind == 1) {
        if (end - p < 3) return -1;
        Pixel value = color(p);
        p += 3;
        for (int j = 0; j < th; j++) fill(row + j * w, tw, value);
        continue;
      }
      if ((kind > 16 && kind < 128) || kind == 129) return -1;
      int count = kind & 127;
      if (end - p < 3 * count) return -1;
      for (int i = 0; i < count; i++, p += 3) palette[i] = color(p);
      if (kind <= 16) {
        int bits = count == 2 ? 1 : count <= 4 ? 2 : 4;
        int mask = (1 << bits) - 1;
        if (end - p < th * ((tw * bits + 7) / 8)) return -1;
        for (int j = 0; j < th; j++) {
          int rem = 0, packed = 0;
          for (int i = 0; i < tw; i++) {
            if (!rem) {
              packed = *p++;
              rem = 8;
            }
            rem -= bits;
            int key = (packed >> rem) & mask;
            if (key >= count) return -1;
            row[j * w + i] = palette[key];
          }
        }
        continue;
      }
      // Plain and palette RLE. Runs may cross rows but never tile boundaries.
      int left = tw * th, col = 0;
      while (left) {
        int tag = 128, run = 1;
        Pixel value;
        if (count) {
          if (p >= end) return -1;
          tag = *p++;
          if ((tag & 127) >= count) return -1;
          value = palette[tag & 127];
        } else {
          if (end - p < 3) return -1;
          value = color(p);
          p += 3;
        }
        if (tag & 128) {
          int v;
          do {
            if (p >= end) return -1;
            v = *p++;
            run += v;
            if (run > left) return -1;
          } while (v == 255);
        }
        left -= run;
        while (run) {
          int n = run < tw - col ? run : tw - col;
          fill(row + col, n, value);
          col += n;
          run -= n;
          if (col == tw) {
            col = 0;
            if (left || run) row += w;
          }
        }
      }
    }
  }
  return p - src;
}
