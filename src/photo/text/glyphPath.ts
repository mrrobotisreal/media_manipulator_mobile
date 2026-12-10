// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/text/glyphPath.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * Glyph outline paths (MM221, design APERTURE_CONTENT_LAYERS.md §6.2, §6.6).
 *
 * A stored outline is an SVG-style command list in FONT UNITS, y up (the
 * font's own coordinate system): `[MLQCZ]` commands, numbers with at most two
 * decimals, pairs separated by `,` and points by a space, e.g.
 * `M678,1118L20,964Q240,1364 285.5,1429Z`. The grammar is checked by
 * `validGlyphPath` (photoTypes.ts) and by the Go sanitizer; the server
 * conformance check compares it with the server's TTFs.
 *
 * Pure and DOM-free: shared by the shaper, the CPU filler, the Canvas preview
 * and (by a line-for-line port) scripts/server/photo_render.py.
 */

export type PathOp = 'M' | 'L' | 'Q' | 'C' | 'Z';
export interface PathCmd {
  op: PathOp;
  /** 0, 2, 4 or 6 numbers. */
  v: number[];
}

const ARITY: Record<PathOp, number> = { M: 2, L: 2, Q: 4, C: 6, Z: 0 };

/** Parse a stored outline. Throws on a malformed path (the schema refuses those first). */
export function parseGlyphPath(d: string): PathCmd[] {
  const out: PathCmd[] = [];
  let i = 0;
  while (i < d.length) {
    const op = d[i] as PathOp;
    const n = ARITY[op];
    if (n === undefined) throw new Error(`bad path op ${d[i]}`);
    i += 1;
    let j = i;
    while (j < d.length && ARITY[d[j] as PathOp] === undefined) j += 1;
    const body = d.slice(i, j);
    const v = body === '' ? [] : body.split(/[ ,]/).map(Number);
    if (v.length !== n || v.some((x) => !Number.isFinite(x))) throw new Error(`bad path arguments for ${op}`);
    out.push({ op, v });
    i = j;
  }
  return out;
}

/** A number as the grammar stores it: two decimals at most, no exponent, no `-0`. */
export function pathNumber(v: number): string {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) || r === 0 ? '0' : String(r);
}

export function formatGlyphPath(cmds: readonly PathCmd[]): string {
  let s = '';
  for (const c of cmds) {
    s += c.op;
    for (let k = 0; k < c.v.length; k += 2) {
      if (k > 0) s += ' ';
      s += `${pathNumber(c.v[k])},${pathNumber(c.v[k + 1])}`;
    }
  }
  return s;
}

/** harfbuzzjs `Font.glyphToJson` commands → the stored form (rounded, Z kept). */
export function pathFromCommands(cmds: readonly { type: string; values: number[] }[]): string {
  const out: PathCmd[] = [];
  for (const c of cmds) {
    const op = c.type.toUpperCase() as PathOp;
    if (ARITY[op] === undefined || c.values.length !== ARITY[op]) continue;
    out.push({ op, v: c.values.map((x) => Math.round(x * 100) / 100) });
  }
  return formatGlyphPath(out);
}

/** A 2-D affine map x' = a·x + c·y + e, y' = b·x + d·y + f. */
export type Affine = readonly [number, number, number, number, number, number];
export const applyAffine = (m: Affine, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Flattening tolerance in output pixels (the max distance of the polyline from the curve). */
export const FLATTEN_TOLERANCE = 0.05;
const MAX_STEPS = 256;

function steps(dev: number, tol: number): number {
  if (!(dev > tol)) return 1;
  return Math.min(MAX_STEPS, Math.ceil(Math.sqrt(dev / tol)));
}

/**
 * Map a path through `m` and flatten it into closed polylines (x0,y0,x1,y1,…),
 * one per contour. Curves are evaluated after mapping (affine maps keep
 * Béziers), so the tolerance is in output pixels. A contour is closed by an
 * implicit segment back to its first point.
 */
export function flattenPath(cmds: readonly PathCmd[], m: Affine, tol = FLATTEN_TOLERANCE): number[][] {
  const contours: number[][] = [];
  let cur: number[] | null = null;
  let px = 0;
  let py = 0;
  const close = () => {
    if (cur && cur.length >= 6) contours.push(cur);
    cur = null;
  };
  for (const c of cmds) {
    if (c.op === 'M') {
      close();
      [px, py] = applyAffine(m, c.v[0], c.v[1]);
      cur = [px, py];
    } else if (c.op === 'L') {
      if (!cur) cur = [px, py];
      [px, py] = applyAffine(m, c.v[0], c.v[1]);
      cur.push(px, py);
    } else if (c.op === 'Q') {
      if (!cur) cur = [px, py];
      const [x1, y1] = applyAffine(m, c.v[0], c.v[1]);
      const [x2, y2] = applyAffine(m, c.v[2], c.v[3]);
      const n = steps(Math.hypot(px - 2 * x1 + x2, py - 2 * y1 + y2) / 4, tol);
      for (let k = 1; k <= n; k += 1) {
        const t = k / n;
        const u = 1 - t;
        cur.push(u * u * px + 2 * u * t * x1 + t * t * x2, u * u * py + 2 * u * t * y1 + t * t * y2);
      }
      px = x2;
      py = y2;
    } else if (c.op === 'C') {
      if (!cur) cur = [px, py];
      const [x1, y1] = applyAffine(m, c.v[0], c.v[1]);
      const [x2, y2] = applyAffine(m, c.v[2], c.v[3]);
      const [x3, y3] = applyAffine(m, c.v[4], c.v[5]);
      const dev = 0.75 * Math.max(Math.hypot(px - 2 * x1 + x2, py - 2 * y1 + y2), Math.hypot(x1 - 2 * x2 + x3, y1 - 2 * y2 + y3));
      const n = steps(dev, tol);
      for (let k = 1; k <= n; k += 1) {
        const t = k / n;
        const u = 1 - t;
        const a = u * u * u;
        const b = 3 * u * u * t;
        const cc = 3 * u * t * t;
        const d = t * t * t;
        cur.push(a * px + b * x1 + cc * x2 + d * x3, a * py + b * y1 + cc * y2 + d * y3);
      }
      px = x3;
      py = y3;
    } else {
      if (cur) {
        px = cur[0];
        py = cur[1];
      }
      close();
    }
  }
  close();
  return contours;
}

/** The mapped control points' bounds (curves lie inside their control polygon). */
export function pathBounds(cmds: readonly PathCmd[], m: Affine): [number, number, number, number] | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const c of cmds) {
    for (let k = 0; k < c.v.length; k += 2) {
      const [x, y] = applyAffine(m, c.v[k], c.v[k + 1]);
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  return x0 === Infinity ? null : [x0, y0, x1, y1];
}

/** Cubic constant for a quarter circle (design §7.2): one implementation everywhere. */
export const KAPPA = 0.5523;

/** A rounded rectangle as path commands (x, y top-left, y down), corners as cubics. */
export function roundRectPath(x: number, y: number, w: number, h: number, r: number): PathCmd[] {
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
