// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/text/raster.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * Text layer geometry and compositing (MM221, design APERTURE_CONTENT_LAYERS.md
 * §5.3-§5.5, §6.2-§6.3, §10.2). The reference every renderer mirrors:
 *
 * - `layerDrawList` turns a layer's stored `shaped` block and its box into
 *   path elements with affine maps into OUTPUT pixels (y down). Nothing is
 *   re-shaped: the browser shaped once and stored glyph outlines.
 * - `rasterizeTextLayer` fills them with `fill.ts` into the layer's own
 *   region (the rotated box's bounds plus outline/shadow margins, clipped to
 *   the output), never a full-frame buffer, and composites background, shadow,
 *   outline and fill into a premultiplied RGBA layer.
 * - `compositeContentPixel` puts that layer onto the image: content blend
 *   modes (normal | multiply | screen | overlay), opacity × mask, and the
 *   image's alpha composited with source-over (W3C compositing).
 *
 * Units: box x/y/w/h are fractions of the output width/height (x, y = the box
 * centre); every other length is in H units (fractions of the output height).
 * `scripts/server/photo_render.py` ports this file function for function; the
 * WebGL preview fills the same draw list with Canvas 2D (`canvasRaster.ts`).
 */
import type { TextLayer } from '../photoTypes';
import { fillCoverage, strokeCoverage } from './fill';
import { rectPath } from '../content/shapePath';
import { flattenPath, parseGlyphPath, pathBounds, type Affine, type PathCmd } from './glyphPath';

/** cos/sin in degrees, exact at multiples of 90 (colorMath `trig`, inlined to avoid an import cycle). */
export function trigDeg(deg: number): [number, number] {
  const r = (deg * Math.PI) / 180;
  const snap = (v: number) => (Math.abs(v) < 1e-12 ? 0 : Math.abs(Math.abs(v) - 1) < 1e-12 ? Math.sign(v) : v);
  return [snap(Math.cos(r)), snap(Math.sin(r))];
}

export const compose = (p: Affine, q: Affine): Affine => [
  p[0] * q[0] + p[2] * q[1],
  p[1] * q[0] + p[3] * q[1],
  p[0] * q[2] + p[2] * q[3],
  p[1] * q[2] + p[3] * q[3],
  p[0] * q[4] + p[2] * q[5] + p[4],
  p[1] * q[4] + p[3] * q[5] + p[5],
];

/** One element to fill: path commands and the map from their units to output pixels. */
export interface DrawItem {
  cmds: PathCmd[];
  m: Affine;
}

export interface TextDrawList {
  glyphs: DrawItem[];
  /** Background boxes (already rect paths). */
  bg: DrawItem[];
  /** Outline half-width in output pixels (0 = none). */
  strokeR: number;
  /** Shadow offset (output pixels, output frame) and Gaussian sigma (pixels); null = none. */
  shadow: { dx: number; dy: number; sigma: number } | null;
}

const parsedCache = new Map<string, PathCmd[]>();
function parsedPath(d: string): PathCmd[] {
  let hit = parsedCache.get(d);
  if (!hit) {
    hit = parseGlyphPath(d);
    if (parsedCache.size > 4000) parsedCache.clear();
    parsedCache.set(d, hit);
  }
  return hit;
}

/** Box-local (pixels from the box centre, y down) → output pixels: rotate about the centre, then translate. */
export function boxAffine(layer: Pick<TextLayer, 'box'>, W: number, H: number): Affine {
  const [c, s] = trigDeg(layer.box.rotate);
  return [c, s, -s, c, layer.box.x * W, layer.box.y * H];
}

/** The anchor point (where the shaped positions hang) in box-local pixels. */
export function anchorPx(layer: Pick<TextLayer, 'box' | 'shaped'>, W: number, H: number): [number, number] {
  const a = layer.shaped?.anchor ?? { x: 0, y: 0 };
  return [(a.x * layer.box.w * W) / 2, (a.y * layer.box.h * H) / 2];
}

/** Shadow blur sigma in pixels for `blur` in H units (like the blur layer: sigma = radius / 2). */
export const shadowSigma = (blur: number, H: number): number => (blur * H) / 2;

export function layerDrawList(layer: TextLayer, W: number, H: number): TextDrawList | null {
  const sh = layer.shaped;
  if (!sh) return null;
  const B = boxAffine(layer, W, H);
  const [ax, ay] = anchorPx(layer, W, H);
  const glyphs: DrawItem[] = [];
  for (const run of sh.runs) {
    const font = sh.fonts[run.font];
    if (!font) continue;
    const s = (run.size * H) / font.upem;
    for (const [key, dx, dy] of run.items) {
      const d = sh.glyphs[key];
      if (!d) continue;
      const cmds = parsedPath(d);
      if (cmds.length === 0) continue;
      const X = ax + (run.x0 + dx) * H;
      const Y = ay + (run.y0 + dy) * H;
      glyphs.push({ cmds, m: compose(B, [s, 0, 0, -s, X, Y]) });
    }
  }
  const p = layer.params;
  const bg: DrawItem[] = [];
  if (p.background && p.background.alpha > 0) {
    const mb = compose(B, [H, 0, 0, H, ax, ay]);
    for (const [x, y, w, h, r] of sh.bg) bg.push({ cmds: rectPath(x, y, w, h, r), m: mb });
  }
  const strokeR = p.outline && p.outline.alpha > 0 && p.outline.width > 0 ? p.outline.width * H : 0;
  const shadow = p.shadow && p.shadow.alpha > 0 ? { dx: p.shadow.dx * H, dy: p.shadow.dy * H, sigma: shadowSigma(p.shadow.blur, H) } : null;
  return { glyphs, bg, strokeR, shadow };
}

/** The pixel region (integer, clipped to the output) the layer can touch, or null when it is off-image or empty. */
export function layerRegion(list: TextDrawList, W: number, H: number): { x0: number; y0: number; w: number; h: number } | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const grow = (items: DrawItem[], pad: number, ox = 0, oy = 0) => {
    for (const it of items) {
      const b = pathBounds(it.cmds, it.m);
      if (!b) continue;
      x0 = Math.min(x0, b[0] + ox - pad);
      y0 = Math.min(y0, b[1] + oy - pad);
      x1 = Math.max(x1, b[2] + ox + pad);
      y1 = Math.max(y1, b[3] + oy + pad);
    }
  };
  const glyphPad = list.strokeR + 1;
  grow(list.bg, 1);
  grow(list.glyphs, glyphPad);
  if (list.shadow) grow(list.glyphs, glyphPad + Math.ceil(3 * list.shadow.sigma) + 1, list.shadow.dx, list.shadow.dy);
  if (x0 === Infinity) return null;
  const rx0 = Math.max(0, Math.floor(x0));
  const ry0 = Math.max(0, Math.floor(y0));
  const rx1 = Math.min(W, Math.ceil(x1));
  const ry1 = Math.min(H, Math.ceil(y1));
  if (rx1 <= rx0 || ry1 <= ry0) return null;
  return { x0: rx0, y0: ry0, w: rx1 - rx0, h: ry1 - ry0 };
}

/** Flatten items into region pixels (translated by the region origin and an extra output-frame offset); `open` keeps stroke centrelines open. */
export function regionContours(items: DrawItem[], rx: number, ry: number, ox = 0, oy = 0, open = false): number[][] {
  const out: number[][] = [];
  for (const it of items) {
    const m: Affine = [it.m[0], it.m[1], it.m[2], it.m[3], it.m[4] + ox - rx, it.m[5] + oy - ry];
    for (const c of flattenPath(it.cmds, m, undefined, open)) out.push(c);
  }
  return out;
}

/** Separable Gaussian with edge replication (colorMath `blurMask`, the server's `gauss`). */
export function gaussBlur(m: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma < 1e-3) return m;
  const r = Math.ceil(3 * sigma);
  const taps = new Float64Array(2 * r + 1);
  let sum = 0;
  for (let k = -r; k <= r; k += 1) {
    taps[k + r] = Math.exp(-(k * k) / (2 * sigma * sigma));
    sum += taps[k + r];
  }
  for (let i = 0; i < taps.length; i += 1) taps[i] /= sum;
  const tmp = new Float32Array(m.length);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let acc = 0;
      for (let k = -r; k <= r; k += 1) {
        const xx = x + k < 0 ? 0 : x + k >= w ? w - 1 : x + k;
        acc += taps[k + r] * m[y * w + xx];
      }
      tmp[y * w + x] = acc;
    }
  }
  const out = new Float32Array(m.length);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let acc = 0;
      for (let k = -r; k <= r; k += 1) {
        const yy = y + k < 0 ? 0 : y + k >= h ? h - 1 : y + k;
        acc += taps[k + r] * tmp[yy * w + x];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

export function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** A rasterised text layer: premultiplied RGBA (4 floats per pixel) over its region. */
export interface LayerRaster {
  x0: number;
  y0: number;
  w: number;
  h: number;
  rgba: Float32Array;
}

/**
 * The coverage planes of a layer's elements over its region (background,
 * shadow, outline, fill). Exposed so the server port can be checked plane by
 * plane; `rasterizeTextLayer` composites them.
 */
export function textCoverages(list: TextDrawList, region: { x0: number; y0: number; w: number; h: number }) {
  const { x0, y0, w, h } = region;
  const glyphC = regionContours(list.glyphs, x0, y0);
  const fill = fillCoverage(glyphC, w, h);
  const stroke = list.strokeR > 0 ? strokeCoverage(glyphC, list.strokeR, w, h) : null;
  const bg = list.bg.length ? fillCoverage(regionContours(list.bg, x0, y0), w, h) : null;
  let shadow: Float32Array | null = null;
  if (list.shadow) {
    const sc = regionContours(list.glyphs, x0, y0, list.shadow.dx, list.shadow.dy);
    const base = fillCoverage(sc, w, h);
    if (list.strokeR > 0) {
      const st = strokeCoverage(sc, list.strokeR, w, h);
      for (let i = 0; i < base.length; i += 1) if (st[i] > base[i]) base[i] = st[i];
    }
    shadow = gaussBlur(base, w, h, list.shadow.sigma);
  }
  return { fill, stroke, bg, shadow };
}

export function rasterizeTextLayer(layer: TextLayer, W: number, H: number): LayerRaster | null {
  const list = layerDrawList(layer, W, H);
  if (!list) return null;
  const region = layerRegion(list, W, H);
  if (!region) return null;
  const cov = textCoverages(list, region);
  const p = layer.params;
  const n = region.w * region.h;
  const rgba = new Float32Array(n * 4);
  const over = (plane: Float32Array | null, color: string, alpha: number) => {
    if (!plane) return;
    const [r, g, b] = hexRgb(color);
    for (let i = 0; i < n; i += 1) {
      const a = alpha * plane[i];
      if (a <= 0) continue;
      const k = 1 - a;
      const o = i * 4;
      rgba[o] = r * a + rgba[o] * k;
      rgba[o + 1] = g * a + rgba[o + 1] * k;
      rgba[o + 2] = b * a + rgba[o + 2] * k;
      rgba[o + 3] = a + rgba[o + 3] * k;
    }
  };
  if (p.background) over(cov.bg, p.background.color, p.background.alpha);
  if (p.shadow) over(cov.shadow, p.shadow.color, p.shadow.alpha);
  if (p.outline) over(cov.stroke, p.outline.color, p.outline.alpha);
  over(cov.fill, p.fill.color, p.fill.alpha);
  return { ...region, rgba };
}

/** Content blend of a source colour channel over a backdrop channel. */
export function contentBlend(mode: TextLayer['blend'], cb: number, cs: number): number {
  switch (mode) {
    case 'multiply':
      return cb * cs;
    case 'screen':
      return cb + cs - cb * cs;
    case 'overlay':
      return cb <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
    default:
      return cs;
  }
}

/**
 * Composite one premultiplied layer pixel (`pr,pg,pb,pa`) onto the image pixel
 * `c` (RGB, 0..1) with image alpha `A` (1 when the image has none), scaled by
 * `k` = opacity × mask. Returns [r, g, b, alpha]. W3C compositing: the blend
 * applies where the backdrop is opaque, the source colour where it is not,
 * then source-over.
 */
export function compositeContentPixel(
  mode: TextLayer['blend'],
  c0: number,
  c1: number,
  c2: number,
  A: number,
  pr: number,
  pg: number,
  pb: number,
  pa: number,
  k: number,
): [number, number, number, number] {
  const a = pa * k;
  if (a <= 0 || pa <= 0) return [c0, c1, c2, A];
  const s0 = pr / pa;
  const s1 = pg / pa;
  const s2 = pb / pa;
  const outA = a + A * (1 - a);
  const mix = (cb: number, cs: number) => {
    const blended = (1 - A) * cs + A * contentBlend(mode, cb, cs);
    return outA > 0 ? (a * blended + A * (1 - a) * cb) / outA : cb;
  };
  return [mix(c0, s0), mix(c1, s1), mix(c2, s2), outA];
}
