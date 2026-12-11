// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/text/fill.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * The TypeScript path filler (MM221, design APERTURE_CONTENT_LAYERS.md §6.5
 * item 3): the reference that renders the `text_*` goldens and the CPU
 * preview. The browser preview fills the same paths with Canvas 2D and the
 * server with Skia; all three produce a coverage map per region, and the
 * compositing that follows (raster.ts) is shared code.
 *
 * - `fillCoverage`: area coverage of closed polylines under the non-zero
 *   winding rule. Each pixel row is sampled on 16 sub-scanlines; on each, the
 *   edge crossings are sorted, the spans where the winding is not zero are
 *   found, and each span adds its exact horizontal extent to the pixels it
 *   crosses. Exact in x, within 1/32 in y. Overlapping contours (joined Arabic
 *   letters, composite glyphs, the shadow of an outline) are their union, never
 *   a sum.
 * - `strokeCoverage`: a round-join stroke of half width `r`: the set of
 *   points within `r` of the contours. Pixels whose centre is far inside or
 *   outside are 1 or 0; the edge band is area-sampled on a 4×4 grid, each
 *   sample smoothed over its own quarter pixel, so two strokes meeting inside
 *   one pixel cover it as their union does (a single centre distance would
 *   leave a half-covered seam there).
 *
 * Coordinates are region pixels: pixel (i, j) covers [i, i+1] x [j, j+1].
 */

/** Sub-scanlines per pixel row for `fillCoverage`. */
export const FILL_SUBSCANLINES = 16;

/** Non-zero area coverage (0..1) of closed contours over a `w`×`h` region. */
export function fillCoverage(contours: readonly number[][], w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  // Edges as (top y, bottom y, x at top, dx/dy, winding), sorted by top y.
  const ey0: number[] = [];
  const ey1: number[] = [];
  const ex: number[] = [];
  const eslope: number[] = [];
  const edir: number[] = [];
  for (const c of contours) {
    const n = c.length / 2;
    for (let k = 0; k < n; k += 1) {
      const j = (k + 1) % n;
      let x0 = c[k * 2];
      let y0 = c[k * 2 + 1];
      let x1 = c[j * 2];
      let y1 = c[j * 2 + 1];
      if (y0 === y1) continue;
      let dir = 1;
      if (y0 > y1) {
        [x0, y0, x1, y1] = [x1, y1, x0, y0];
        dir = -1;
      }
      if (y1 <= 0 || y0 >= h) continue;
      ey0.push(y0);
      ey1.push(y1);
      ex.push(x0);
      eslope.push((x1 - x0) / (y1 - y0));
      edir.push(dir);
    }
  }
  const order = ey0.map((_, i) => i).sort((a, b) => ey0[a] - ey0[b]);
  const SS = FILL_SUBSCANLINES;
  const wt = 1 / SS;
  const part = new Float64Array(w + 1);
  const diff = new Float64Array(w + 1);
  let active: number[] = [];
  let next = 0;
  const xs: number[] = [];
  const ds: number[] = [];
  const span = (xa: number, xb: number) => {
    if (xa < 0) xa = 0;
    if (xb > w) xb = w;
    if (xb <= xa) return;
    const ia = Math.floor(xa);
    const ib = Math.floor(xb);
    if (ia === ib) {
      part[ia] += (xb - xa) * wt;
      return;
    }
    part[ia] += (ia + 1 - xa) * wt;
    diff[ia + 1] += wt;
    diff[ib] -= wt;
    if (ib < w) part[ib] += (xb - ib) * wt;
  };
  for (let y = 0; y < h; y += 1) {
    part.fill(0);
    diff.fill(0);
    let any = false;
    for (let k = 0; k < SS; k += 1) {
      const sy = y + (k + 0.5) * wt;
      while (next < order.length && ey0[order[next]] <= sy) active.push(order[next++]);
      if (active.length === 0) continue;
      active = active.filter((e) => ey1[e] > sy);
      xs.length = 0;
      ds.length = 0;
      for (const e of active) {
        if (ey0[e] > sy) continue;
        const x = ex[e] + (sy - ey0[e]) * eslope[e];
        // insertion sort by x (a handful of crossings per sub-scanline)
        let i = xs.length;
        xs.push(x);
        ds.push(edir[e]);
        while (i > 0 && xs[i - 1] > x) {
          xs[i] = xs[i - 1];
          ds[i] = ds[i - 1];
          i -= 1;
        }
        xs[i] = x;
        ds[i] = edir[e];
      }
      let wind = 0;
      let from = 0;
      for (let i = 0; i < xs.length; i += 1) {
        const before = wind;
        wind += ds[i];
        if (before === 0 && wind !== 0) from = xs[i];
        else if (before !== 0 && wind === 0) {
          span(from, xs[i]);
          any = true;
        }
      }
    }
    if (!any) continue;
    let run = 0;
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      run += diff[x];
      const v = run + part[x];
      out[row + x] = v > 1 ? 1 : v < 0 ? 0 : v;
    }
  }
  return out;
}

/** Sub-sample grid per side for the stroke's edge band, and the half-extent of a sub-sample's smoothing. */
const STROKE_SS = 4;
const STROKE_SMOOTH = 0.5 / STROKE_SS;
/** Distance from a pixel centre to its farthest sub-sample, plus the smoothing: beyond it the pixel is uniform. */
const STROKE_BAND = Math.SQRT2 * (0.5 - 0.5 / STROKE_SS) + STROKE_SMOOTH;

/**
 * Round-join stroke coverage: the area of each pixel within `r` of an edge (exact away from the
 * edge band, 4×4 area samples in it). Contours are closed unless `closed` is false (MM222: open
 * polylines with round caps; a one-point contour is a dot).
 */
export function strokeCoverage(contours: readonly number[][], r: number, w: number, h: number, closed = true): Float32Array {
  const out = new Float32Array(w * h);
  if (r <= 0) return out;
  const reach = r + STROKE_BAND;
  const cell = Math.max(8, Math.ceil(reach * 2));
  const gw = Math.ceil(w / cell) + 1;
  const gh = Math.ceil(h / cell) + 1;
  const bins: number[][] = Array.from({ length: gw * gh }, () => []);
  const segs: number[] = [];
  for (const c of contours) {
    const n = c.length / 2;
    const segCount = closed ? n : Math.max(1, n - 1);
    for (let k = 0; k < segCount; k += 1) {
      const j = closed ? (k + 1) % n : Math.min(k + 1, n - 1);
      const x0 = c[k * 2];
      const y0 = c[k * 2 + 1];
      const x1 = c[j * 2];
      const y1 = c[j * 2 + 1];
      const lo = (v: number, max: number) => Math.max(0, Math.min(max - 1, Math.floor(v / cell)));
      const cx0 = lo(Math.min(x0, x1) - reach, gw);
      const cx1 = lo(Math.max(x0, x1) + reach, gw);
      const cy0 = lo(Math.min(y0, y1) - reach, gh);
      const cy1 = lo(Math.max(y0, y1) + reach, gh);
      if (Math.max(x0, x1) + reach < 0 || Math.min(x0, x1) - reach > w || Math.max(y0, y1) + reach < 0 || Math.min(y0, y1) - reach > h) continue;
      const id = segs.length / 4;
      segs.push(x0, y0, x1, y1);
      for (let gy = cy0; gy <= cy1; gy += 1) for (let gx = cx0; gx <= cx1; gx += 1) bins[gy * gw + gx].push(id);
    }
  }
  const dist2 = (list: number[], px: number, py: number): number => {
    let best = Infinity;
    for (const id of list) {
      const o = id * 4;
      const ax = segs[o];
      const ay = segs[o + 1];
      const vx = segs[o + 2] - ax;
      const vy = segs[o + 3] - ay;
      const len2 = vx * vx + vy * vy;
      let t = len2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = px - (ax + t * vx);
      const dy = py - (ay + t * vy);
      const d2 = dx * dx + dy * dy;
      if (d2 < best) best = d2;
    }
    return best;
  };
  const inner = r - STROKE_BAND;
  const inner2 = inner > 0 ? inner * inner : -1;
  const outer2 = reach * reach;
  const inv = 1 / (2 * STROKE_SMOOTH);
  for (let y = 0; y < h; y += 1) {
    const py = y + 0.5;
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5;
      const list = bins[Math.floor(py / cell) * gw + Math.floor(px / cell)];
      if (list.length === 0) continue;
      const d2 = dist2(list, px, py);
      if (d2 >= outer2) continue;
      if (d2 <= inner2) {
        out[y * w + x] = 1;
        continue;
      }
      let acc = 0;
      for (let sy = 0; sy < STROKE_SS; sy += 1) {
        const qy = y + (sy + 0.5) / STROKE_SS;
        for (let sx = 0; sx < STROKE_SS; sx += 1) {
          const v = (r + STROKE_SMOOTH - Math.sqrt(dist2(list, x + (sx + 0.5) / STROKE_SS, qy))) * inv;
          acc += v <= 0 ? 0 : v >= 1 ? 1 : v;
        }
      }
      out[y * w + x] = acc / (STROKE_SS * STROKE_SS);
    }
  }
  return out;
}
