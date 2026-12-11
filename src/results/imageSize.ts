/**
 * MA79 item 4: an image result's real pixel size, read from the file's header. The viewer's decoded
 * `onLoad` size is the display decode (expo-image downsamples a large file to the view), so a
 * 3000 × 3000 export showed "996 × 996". The API returns no result dimensions, so the header is the
 * source of truth. Pure: the caller reads the first bytes of the file.
 *
 * PNG (IHDR), JPEG (the first SOFn), GIF (logical screen), WebP (VP8 / VP8L / VP8X) and BMP. Not
 * HEIC, AVIF, TIFF, ICO or SVG (null: the viewer shows the decoded size, as before).
 *
 * JPEG: the SOF holds the stored size; an EXIF orientation 5–8 swaps the displayed width and height,
 * so the caller may pass `exifSwap` (read with the same bytes) to match what a viewer shows.
 */
export interface PixelSize {
  width: number;
  height: number;
}

/** How many leading bytes `imageSizeOf` needs at most for these formats (a large EXIF may exceed it). */
export const IMAGE_HEADER_BYTES = 256 * 1024;

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) =>
  ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const i32le = (b: Uint8Array, i: number) =>
  b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24);
const ascii = (b: Uint8Array, i: number, s: string) =>
  [...s].every((c, k) => b[i + k] === c.charCodeAt(0));

const ok = (width: number, height: number): PixelSize | null =>
  width > 0 && height > 0 ? { width, height } : null;

function png(b: Uint8Array): PixelSize | null {
  if (b.length < 24 || !ascii(b, 12, 'IHDR')) return null;
  return ok(u32be(b, 16), u32be(b, 20));
}

function gif(b: Uint8Array): PixelSize | null {
  if (b.length < 10) return null;
  return ok(u16le(b, 6), u16le(b, 8));
}

function bmp(b: Uint8Array): PixelSize | null {
  if (b.length < 26) return null;
  return ok(Math.abs(i32le(b, 18)), Math.abs(i32le(b, 22)));
}

function webp(b: Uint8Array): PixelSize | null {
  if (b.length < 30) return null;
  if (ascii(b, 12, 'VP8X')) return ok(u24le(b, 24) + 1, u24le(b, 27) + 1);
  if (ascii(b, 12, 'VP8L')) {
    if (b[20] !== 0x2f) return null;
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
    return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (ascii(b, 12, 'VP8 ')) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return ok(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
  }
  return null;
}

/** EXIF orientation (1–8) from an APP1 segment's payload, or 1. */
function exifOrientation(b: Uint8Array, start: number, end: number): number {
  if (end - start < 14 || !ascii(b, start, 'Exif\0\0')) return 1;
  const t = start + 6;
  const le = b[t] === 0x49 && b[t + 1] === 0x49;
  const r16 = (i: number) => (le ? u16le(b, i) : u16be(b, i));
  const r32 = (i: number) => (le ? (u16le(b, i) | (u16le(b, i + 2) << 16)) >>> 0 : u32be(b, i));
  const ifd = t + r32(t + 4);
  if (ifd + 2 > end) return 1;
  const n = r16(ifd);
  for (let k = 0; k < n; k += 1) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > end) return 1;
    if (r16(e) === 0x0112) {
      const v = r16(e + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

function jpeg(b: Uint8Array): PixelSize | null {
  let i = 2;
  let orientation = 1;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    let m = b[i + 1]!;
    // Fill bytes before a marker.
    while (m === 0xff && i + 2 < b.length) {
      i += 1;
      m = b[i + 1]!;
    }
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      i += 2;
      continue;
    }
    if (m === 0xd9 || m === 0xda) return null; // end, or scan data before any SOF
    const len = u16be(b, i + 2);
    if (len < 2) return null;
    if (m === 0xe1) orientation = exifOrientation(b, i + 4, Math.min(b.length, i + 2 + len));
    // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const h = u16be(b, i + 5);
      const w = u16be(b, i + 7);
      return orientation >= 5 ? ok(h, w) : ok(w, h);
    }
    i += 2 + len;
  }
  return null;
}

/**
 * The pixel size an image file declares in its header (as displayed: JPEG EXIF rotations applied),
 * or null when the format is not one of these or the bytes are too short.
 */
export function imageSizeOf(b: Uint8Array): PixelSize | null {
  if (b.length < 10) return null;
  if (b[0] === 0x89 && ascii(b, 1, 'PNG')) return png(b);
  if (b[0] === 0xff && b[1] === 0xd8) return jpeg(b);
  if (ascii(b, 0, 'GIF8')) return gif(b);
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return webp(b);
  if (ascii(b, 0, 'BM')) return bmp(b);
  return null;
}
