// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/content/contentRaster.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * Shape layer raster (MM222, design APERTURE_CONTENT_LAYERS.md §7.2) and the content-layer
 * dispatch every renderer calls. Shapes ride the text pipeline: `shapePath.ts` computes the paths
 * in box-local pixels, the box's affine maps them to output pixels, and the same filler
 * (`fill.ts`) covers them over the layer's own region:
 *
 * - fill: the closed outline (non-zero), in one colour or a two-stop linear gradient whose colour
 *   AND alpha interpolate unpremultiplied (the Canvas 2D gradient rule), evaluated at each pixel
 *   centre and clamped past both ends;
 * - line: the stroke centrelines (round joins and caps, half width = width / 2) united with the
 *   marks (arrow heads, dots) as opaque coverage, `1 - (1 - a)(1 - b)`, then laid over the fill
 *   once in the stroke colour, so an arrow head never doubles the alpha where it meets its line.
 *
 * `scripts/server/photo_render.py` ports this file (`shape_draw_list`, `shape_region`,
 * `rasterize_shape_layer`); the WebGL preview draws the same list with Canvas 2D
 * (`canvasRaster.ts`).
 */
import type { ContentLayer, ShapeLayer } from '../photoTypes';
import { fillCoverage, strokeCoverage } from '../text/fill';
import { applyAffine, pathBounds } from '../text/glyphPath';
import { boxAffine, hexRgb, layerDrawList, layerRegion, rasterizeTextLayer, regionContours, type DrawItem, type LayerRaster } from '../text/raster';
import { shapeGeometry } from './shapePath';

export interface ShapeDrawList {
  /** The closed outline to fill (empty: no fill). */
  fill: DrawItem[];
  /** Stroke centrelines (open polylines once flattened; a closed outline ends on its start). */
  stroke: DrawItem[];
  /** Arrow heads and dots, filled in the stroke colour. */
  marks: DrawItem[];
  /** Half the stroke width in output pixels (0 = no stroke). */
  strokeR: number;
  /** The gradient's two ends in output pixels; null = a solid fill (or none). */
  gradient: { x0: number; y0: number; x1: number; y1: number } | null;
}

/** Stroke width in output pixels: 0 when there is no visible stroke (then no arrow heads or dots either). */
export const shapeStrokePx = (layer: ShapeLayer, H: number): number => {
  const st = layer.params.stroke;
  return st && st.alpha > 0 && st.width > 0 ? st.width * H : 0;
};

export function shapeDrawList(layer: ShapeLayer, W: number, H: number): ShapeDrawList | null {
  const p = layer.params;
  const B = boxAffine(layer, W, H);
  const bw = layer.box.w * W;
  const bh = layer.box.h * H;
  const sw = shapeStrokePx(layer, H);
  const g = shapeGeometry(p, bw, bh, sw);
  const fillVisible = !!p.fill && (p.fill.alpha > 0 || (!!p.fill.gradient && p.fill.gradient.alpha > 0));
  const fill: DrawItem[] = fillVisible && g.outline ? [{ cmds: g.outline, m: B }] : [];
  const stroke: DrawItem[] = g.stroke.length ? [{ cmds: g.stroke, m: B }] : [];
  const marks: DrawItem[] = g.marks.length ? [{ cmds: g.marks, m: B }] : [];
  if (!fill.length && !stroke.length && !marks.length) return null;
  let gradient: ShapeDrawList['gradient'] = null;
  if (fill.length && p.fill?.gradient) {
    const gr = p.fill.gradient;
    const [x0, y0] = applyAffine(B, -bw / 2 + gr.from.x * bw, -bh / 2 + gr.from.y * bh);
    const [x1, y1] = applyAffine(B, -bw / 2 + gr.to.x * bw, -bh / 2 + gr.to.y * bh);
    gradient = { x0, y0, x1, y1 };
  }
  return { fill, stroke, marks, strokeR: sw / 2, gradient };
}

/** The pixel region (integer, clipped to the output) the shape can touch, or null. */
export function shapeRegion(list: ShapeDrawList, W: number, H: number): { x0: number; y0: number; w: number; h: number } | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const grow = (items: DrawItem[], pad: number) => {
    for (const it of items) {
      const b = pathBounds(it.cmds, it.m);
      if (!b) continue;
      x0 = Math.min(x0, b[0] - pad);
      y0 = Math.min(y0, b[1] - pad);
      x1 = Math.max(x1, b[2] + pad);
      y1 = Math.max(y1, b[3] + pad);
    }
  };
  grow(list.fill, 1);
  grow(list.stroke, list.strokeR + 1);
  grow(list.marks, 1);
  if (x0 === Infinity) return null;
  const rx0 = Math.max(0, Math.floor(x0));
  const ry0 = Math.max(0, Math.floor(y0));
  const rx1 = Math.min(W, Math.ceil(x1));
  const ry1 = Math.min(H, Math.ceil(y1));
  if (rx1 <= rx0 || ry1 <= ry0) return null;
  return { x0: rx0, y0: ry0, w: rx1 - rx0, h: ry1 - ry0 };
}

/** Coverage planes over the region: the fill, and the line (stroke ∪ marks). */
export function shapeCoverages(list: ShapeDrawList, region: { x0: number; y0: number; w: number; h: number }) {
  const { x0, y0, w, h } = region;
  const fill = list.fill.length ? fillCoverage(regionContours(list.fill, x0, y0), w, h) : null;
  let line: Float32Array | null = list.stroke.length && list.strokeR > 0 ? strokeCoverage(regionContours(list.stroke, x0, y0, 0, 0, true), list.strokeR, w, h, false) : null;
  if (list.marks.length) {
    const m = fillCoverage(regionContours(list.marks, x0, y0), w, h);
    if (!line) line = m;
    else for (let i = 0; i < line.length; i += 1) line[i] = line[i] + m[i] - line[i] * m[i];
  }
  return { fill, line };
}

/** The gradient parameter (0..1) at output pixel centre (px, py). */
export function gradientT(g: NonNullable<ShapeDrawList['gradient']>, px: number, py: number): number {
  const dx = g.x1 - g.x0;
  const dy = g.y1 - g.y0;
  const l2 = dx * dx + dy * dy;
  if (!(l2 > 1e-12)) return 0;
  const t = ((px - g.x0) * dx + (py - g.y0) * dy) / l2;
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

export function rasterizeShapeLayer(layer: ShapeLayer, W: number, H: number): LayerRaster | null {
  const list = shapeDrawList(layer, W, H);
  if (!list) return null;
  const region = shapeRegion(list, W, H);
  if (!region) return null;
  const cov = shapeCoverages(list, region);
  const p = layer.params;
  const n = region.w * region.h;
  const rgba = new Float32Array(n * 4);
  const put = (i: number, r: number, g: number, b: number, a: number) => {
    if (a <= 0) return;
    const k = 1 - a;
    const o = i * 4;
    rgba[o] = r * a + rgba[o] * k;
    rgba[o + 1] = g * a + rgba[o + 1] * k;
    rgba[o + 2] = b * a + rgba[o + 2] * k;
    rgba[o + 3] = a + rgba[o + 3] * k;
  };
  if (p.fill && cov.fill) {
    const [r0, g0, b0] = hexRgb(p.fill.color);
    const a0 = p.fill.alpha;
    const gr = p.fill.gradient;
    if (gr && list.gradient) {
      const [r1, g1, b1] = hexRgb(gr.color);
      const a1 = gr.alpha;
      for (let y = 0; y < region.h; y += 1) {
        for (let x = 0; x < region.w; x += 1) {
          const i = y * region.w + x;
          const c = cov.fill[i];
          if (c <= 0) continue;
          const t = gradientT(list.gradient, region.x0 + x + 0.5, region.y0 + y + 0.5);
          put(i, r0 + (r1 - r0) * t, g0 + (g1 - g0) * t, b0 + (b1 - b0) * t, (a0 + (a1 - a0) * t) * c);
        }
      }
    } else {
      for (let i = 0; i < n; i += 1) put(i, r0, g0, b0, a0 * cov.fill[i]);
    }
  }
  if (p.stroke && cov.line) {
    const [r, g, b] = hexRgb(p.stroke.color);
    for (let i = 0; i < n; i += 1) put(i, r, g, b, p.stroke.alpha * cov.line[i]);
  }
  return { ...region, rgba };
}

/** Any content layer's premultiplied raster over its region (text waits for its outlines). */
export function rasterizeContentLayer(layer: ContentLayer, W: number, H: number): LayerRaster | null {
  return layer.kind === 'shape' ? rasterizeShapeLayer(layer, W, H) : rasterizeTextLayer(layer, W, H);
}

/** The region a content layer can touch (the bounds the `text` tolerance class is measured over). */
export function contentLayerRegion(layer: ContentLayer, W: number, H: number): { x0: number; y0: number; w: number; h: number } | null {
  if (layer.kind === 'shape') {
    const list = shapeDrawList(layer, W, H);
    return list ? shapeRegion(list, W, H) : null;
  }
  const list = layerDrawList(layer, W, H);
  return list ? layerRegion(list, W, H) : null;
}
