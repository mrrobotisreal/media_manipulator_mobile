// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/content/shapePath.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * Shape geometry (MM222, design APERTURE_CONTENT_LAYERS.md §7): the ONE reference that turns a
 * shape layer's params into paths. `scripts/server/photo_render.py` ports it function for function
 * (`shape_geometry` and helpers), and `lib/photo/fixtures/shape-paths.json` holds both to the same
 * numbers (within 1e-6). Nothing here is stored: the doc keeps a few params, every renderer
 * recomputes the outline.
 *
 * Coordinates are BOX-LOCAL PIXELS: origin at the box centre, y down, unrotated (the renderers map
 * them to output pixels with the box's rotation and centre, `boxAffine`). Box-local points in the
 * doc (0..1 of the box) become `-bw/2 + x·bw`. Lengths are pixels, so a dash or an arrow head keeps
 * its size whatever the box.
 *
 * - `rectPath`: a rectangle with cubic corners (KAPPA); also MM221's text background box.
 * - `ellipsePath`: four cubic Béziers with KAPPA = 0.5523, never a renderer's own ellipse.
 * - Strokes are centrelines stroked with round joins and caps (half width = sw / 2). Dashes are
 *   split HERE, on a polyline flattened by the same rule on both sides, so every renderer strokes
 *   the same pieces; dots are filled circles (`marks`) rather than zero-length strokes.
 * - Arrow heads are filled triangles in the stroke colour (`marks`); the line stops halfway into
 *   each head so the two overlap and no seam shows.
 *
 * All closed paths built here wind the same way (positive shoelace with y down), so overlapping
 * marks fill as a union under the non-zero rule. Pure and DOM-free (synced to the phone).
 */
import type { ShapeParams } from '../photoTypes';
import type { PathCmd } from '../text/glyphPath';

/** Cubic constant for a quarter circle (design §7.2): one implementation everywhere. */
export const KAPPA = 0.5523;

/** Dash pattern in stroke widths: a dash's centreline length and the gap between centrelines (round caps add half a width at each end). */
export const DASH_ON = 2;
export const DASH_OFF = 3;
/** Dots: one filled circle of the stroke width every DOT_STEP widths along the path. */
export const DOT_STEP = 2;
/** Arrow head length and half width, in stroke widths. */
export const ARROW_LENGTH = 4;
export const ARROW_HALF_WIDTH = 2.5;
/** Flattening tolerance (px) for dashing; matches the fillers' FLATTEN_TOLERANCE. */
export const DASH_FLATTEN_TOLERANCE = 0.05;
const MAX_STEPS = 256;

/** A rounded rectangle as path commands (x, y top-left, y down), corners as cubics. */
export function rectPath(x: number, y: number, w: number, h: number, r: number): PathCmd[] {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  if (rr <= 0) {
    return [
      { op: 'M', v: [x, y] },
      { op: 'L', v: [x + w, y] },
      { op: 'L', v: [x + w, y + h] },
      { op: 'L', v: [x, y + h] },
      { op: 'Z', v: [] },
    ];
  }
  const k = rr * KAPPA;
  return [
    { op: 'M', v: [x + rr, y] },
    { op: 'L', v: [x + w - rr, y] },
    { op: 'C', v: [x + w - rr + k, y, x + w, y + rr - k, x + w, y + rr] },
    { op: 'L', v: [x + w, y + h - rr] },
    { op: 'C', v: [x + w, y + h - rr + k, x + w - rr + k, y + h, x + w - rr, y + h] },
    { op: 'L', v: [x + rr, y + h] },
    { op: 'C', v: [x + rr - k, y + h, x, y + h - rr + k, x, y + h - rr] },
    { op: 'L', v: [x, y + rr] },
    { op: 'C', v: [x, y + rr - k, x + rr - k, y, x + rr, y] },
    { op: 'Z', v: [] },
  ];
}

/** An ellipse centred on (cx, cy) with radii rx, ry: four cubics, starting at the right. */
export function ellipsePath(cx: number, cy: number, rx: number, ry: number): PathCmd[] {
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return [
    { op: 'M', v: [cx + rx, cy] },
    { op: 'C', v: [cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry] },
    { op: 'C', v: [cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy] },
    { op: 'C', v: [cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry] },
    { op: 'C', v: [cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy] },
    { op: 'Z', v: [] },
  ];
}

/** A box-local point (0..1 of the box) in box-local pixels. */
const local = (p: { x: number; y: number }, bw: number, bh: number): [number, number] => [-bw / 2 + p.x * bw, -bh / 2 + p.y * bh];

/** The line's two ends in box-local pixels (absent points: corner to corner). */
export function lineEnds(params: Pick<ShapeParams, 'points'>, bw: number, bh: number): [[number, number], [number, number]] {
  const pts = params.points && params.points.length === 2 ? params.points : [{ x: 0, y: 0 }, { x: 1, y: 1 }];
  return [local(pts[0], bw, bh), local(pts[1], bw, bh)];
}

/** The shape's own path: closed for rect, ellipse and polygon; the open centreline for a line. */
export function basePath(params: ShapeParams, bw: number, bh: number): { cmds: PathCmd[]; closed: boolean } {
  switch (params.shape) {
    case 'ellipse':
      return { cmds: ellipsePath(0, 0, bw / 2, bh / 2), closed: true };
    case 'line': {
      const [a, b] = lineEnds(params, bw, bh);
      return { cmds: [{ op: 'M', v: a }, { op: 'L', v: b }], closed: false };
    }
    case 'polygon': {
      const pts = (params.points ?? []).map((p) => local(p, bw, bh));
      if (pts.length < 3) return { cmds: [], closed: true };
      const cmds: PathCmd[] = [{ op: 'M', v: pts[0] }];
      for (let i = 1; i < pts.length; i += 1) cmds.push({ op: 'L', v: pts[i] });
      cmds.push({ op: 'Z', v: [] });
      return { cmds, closed: true };
    }
    default:
      return { cmds: rectPath(-bw / 2, -bh / 2, bw, bh, (params.radius ?? 0) * Math.min(bw, bh)), closed: true };
  }
}

const len = (dx: number, dy: number) => Math.sqrt(dx * dx + dy * dy);

function steps(dev: number, tol: number): number {
  if (!(dev > tol)) return 1;
  return Math.min(MAX_STEPS, Math.ceil(Math.sqrt(dev / tol)));
}

/**
 * Flatten one M/L/C/Z contour into a polyline (x0,y0,x1,y1,…); a closed path ends back on its
 * first point. The deviation bound and the curve evaluation are spelled out (no Math.hypot) so the
 * Python port lands on the same points.
 */
export function flattenLocal(cmds: readonly PathCmd[], closed: boolean, tol = DASH_FLATTEN_TOLERANCE): number[] {
  const out: number[] = [];
  let px = 0;
  let py = 0;
  for (const c of cmds) {
    const v = c.v;
    if (c.op === 'M') {
      px = v[0];
      py = v[1];
      out.push(px, py);
    } else if (c.op === 'L') {
      px = v[0];
      py = v[1];
      out.push(px, py);
    } else if (c.op === 'C') {
      const dev = 0.75 * Math.max(len(px - 2 * v[0] + v[2], py - 2 * v[1] + v[3]), len(v[0] - 2 * v[2] + v[4], v[1] - 2 * v[3] + v[5]));
      const n = steps(dev, tol);
      for (let k = 1; k <= n; k += 1) {
        const t = k / n;
        const u = 1 - t;
        const a = u * u * u;
        const b = 3 * u * u * t;
        const cc = 3 * u * t * t;
        const d = t * t * t;
        out.push(a * px + b * v[0] + cc * v[2] + d * v[4], a * py + b * v[1] + cc * v[3] + d * v[5]);
      }
      px = v[4];
      py = v[5];
    }
  }
  if (closed && out.length >= 2 && (out[out.length - 2] !== out[0] || out[out.length - 1] !== out[1])) out.push(out[0], out[1]);
  return out;
}

/** Cumulative arc length at each polyline vertex. */
function cumulative(pts: readonly number[]): number[] {
  const cum = [0];
  for (let i = 2; i < pts.length; i += 2) cum.push(cum[cum.length - 1] + len(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]));
  return cum;
}

/** The point at arc length s along the polyline (s clamped to the ends). */
function pointAt(pts: readonly number[], cum: readonly number[], s: number): [number, number] {
  const n = cum.length;
  if (s <= 0) return [pts[0], pts[1]];
  if (s >= cum[n - 1]) return [pts[(n - 1) * 2], pts[(n - 1) * 2 + 1]];
  let i = 1;
  while (i < n - 1 && cum[i] < s) i += 1;
  const seg = cum[i] - cum[i - 1];
  const f = seg > 0 ? (s - cum[i - 1]) / seg : 0;
  return [pts[(i - 1) * 2] + (pts[i * 2] - pts[(i - 1) * 2]) * f, pts[(i - 1) * 2 + 1] + (pts[i * 2 + 1] - pts[(i - 1) * 2 + 1]) * f];
}

/** The open sub-polyline between arc lengths s0 < s1, as M/L commands. */
function piece(pts: readonly number[], cum: readonly number[], s0: number, s1: number): PathCmd[] {
  const out: PathCmd[] = [{ op: 'M', v: pointAt(pts, cum, s0) }];
  for (let i = 1; i < cum.length - 1; i += 1) if (cum[i] > s0 && cum[i] < s1) out.push({ op: 'L', v: [pts[i * 2], pts[i * 2 + 1]] });
  out.push({ op: 'L', v: pointAt(pts, cum, s1) });
  return out;
}

/**
 * Dash pieces along a polyline, the pattern stretched so it fits whole: around a closed path n
 * periods exactly; along an open one a dash at each end.
 */
export function dashPieces(pts: readonly number[], closed: boolean, sw: number): PathCmd[] {
  const cum = cumulative(pts);
  const L = cum[cum.length - 1];
  const on = DASH_ON * sw;
  const off = DASH_OFF * sw;
  const out: PathCmd[] = [];
  if (!(L > 0)) return out;
  if (closed) {
    const n = Math.max(1, Math.round(L / (on + off)));
    const k = L / (n * (on + off));
    for (let i = 0; i < n; i += 1) out.push(...piece(pts, cum, i * (on + off) * k, (i * (on + off) + on) * k));
    return out;
  }
  if (L <= on) return piece(pts, cum, 0, L);
  const n = Math.max(1, Math.round((L + off) / (on + off)));
  const k = n > 1 ? L / (n * on + (n - 1) * off) : 1;
  const onK = n > 1 ? on * k : L;
  for (let i = 0; i < n; i += 1) {
    const s0 = i * (on + off) * k;
    out.push(...piece(pts, cum, s0, Math.min(L, s0 + onK)));
  }
  return out;
}

/** Dot centres along a polyline: evenly spaced, one at each end of an open path. */
export function dotCentres(pts: readonly number[], closed: boolean, sw: number): [number, number][] {
  const cum = cumulative(pts);
  const L = cum[cum.length - 1];
  const step = DOT_STEP * sw;
  if (!(L > 0)) return [[pts[0], pts[1]]];
  if (closed) {
    const n = Math.max(1, Math.round(L / step));
    return Array.from({ length: n }, (_, i) => pointAt(pts, cum, (i * L) / n));
  }
  const n = Math.max(1, Math.round(L / step));
  return Array.from({ length: n + 1 }, (_, i) => pointAt(pts, cum, (i * L) / n));
}

/** A filled arrow head with its tip at (tx, ty) pointing along the unit vector (ux, uy). */
export function arrowHead(tx: number, ty: number, ux: number, uy: number, sw: number): PathCmd[] {
  const hl = ARROW_LENGTH * sw;
  const hw = ARROW_HALF_WIDTH * sw;
  const bx = tx - ux * hl;
  const by = ty - uy * hl;
  const nx = -uy;
  const ny = ux;
  return [
    { op: 'M', v: [tx, ty] },
    { op: 'L', v: [bx + nx * hw, by + ny * hw] },
    { op: 'L', v: [bx - nx * hw, by - ny * hw] },
    { op: 'Z', v: [] },
  ];
}

export interface ShapeGeometry {
  /** The closed outline to fill (rect, ellipse, polygon); null for a line. */
  outline: PathCmd[] | null;
  /** Stroke centrelines (half width sw / 2, round joins and caps): the closed outline, the open line, or dash pieces. */
  stroke: PathCmd[];
  /** Filled in the stroke colour: arrow heads and dots. */
  marks: PathCmd[];
}

/**
 * Every path of a shape in box-local pixels for a box of bw × bh pixels and a stroke `sw` pixels
 * wide (0 = no stroke, so no arrow heads or dots either).
 */
export function shapeGeometry(params: ShapeParams, bw: number, bh: number, sw: number): ShapeGeometry {
  const base = basePath(params, bw, bh);
  const outline = base.closed && base.cmds.length ? base.cmds : null;
  const stroke: PathCmd[] = [];
  const marks: PathCmd[] = [];
  if (!(sw > 0) || base.cmds.length === 0) return { outline, stroke, marks };
  let centre = base.cmds;
  if (params.shape === 'line') {
    let [[ax, ay], [bx, by]] = lineEnds(params, bw, bh);
    const L = len(bx - ax, by - ay);
    const arrow = params.arrow ?? 'none';
    if (L > 0 && arrow !== 'none') {
      const ux = (bx - ax) / L;
      const uy = (by - ay) / L;
      const cut = Math.min((ARROW_LENGTH * sw) / 2, L / 2);
      marks.push(...arrowHead(bx, by, ux, uy, sw));
      if (arrow === 'both') {
        marks.push(...arrowHead(ax, ay, -ux, -uy, sw));
        ax += ux * cut;
        ay += uy * cut;
      }
      bx -= ux * cut;
      by -= uy * cut;
    }
    centre = [{ op: 'M', v: [ax, ay] }, { op: 'L', v: [bx, by] }];
  }
  const dash = params.stroke?.dash ?? 'solid';
  if (dash === 'solid') {
    stroke.push(...centre);
  } else {
    const pts = flattenLocal(centre, base.closed);
    if (dash === 'dash') stroke.push(...dashPieces(pts, base.closed, sw));
    else for (const [cx, cy] of dotCentres(pts, base.closed, sw)) marks.push(...ellipsePath(cx, cy, sw / 2, sw / 2));
  }
  return { outline, stroke, marks };
}
