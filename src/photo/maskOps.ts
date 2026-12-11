// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/maskOps.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * Pure document edits for masks (MM98): attach / edit / remove components on a
 * layer's mask (inline or a named `doc.masks` entry), install brush and subject
 * results, the Lightroom-style "local adjustment" (three layers sharing one
 * named mask), and (MM143) the mapping between the frame the tools draw in
 * (the geometry-corrected display) and the source-image space a version 2
 * document stores masks in.
 */
import { geometryOutputPoint, geometrySourcePoint, planGeometry, sampleAlpha, type AlphaImage, type GeometryPlan } from './colorMath';
import { uniqueLayerId, newLayer } from './layerOps';
import {
  PHOTO_MAX_BRUSH_PNG_BYTES,
  PHOTO_MAX_BRUSH_PX,
  PHOTO_MAX_DOC_BYTES,
  PHOTO_MAX_MASK_COMPONENTS,
  isMaskRef,
  maskComponentSchema,
  maskSchema,
  type AdjustmentLayer,
  type LayerType,
  type PhotoLayer,
  type Mask,
  type MaskComponent,
  type PhotoDoc,
  masksInSourceSpace,
} from './photoTypes';

export type ComponentKind = MaskComponent['kind'];
export const MASK_KINDS: ComponentKind[] = ['gradient', 'radial', 'brush', 'luminosity', 'colorRange', 'subject'];
export const MAX_COLOR_TARGETS = 8;
export const BRUSH_DOC_WARN_BYTES = 6 * 1024 * 1024;

export const emptyMask = (): Mask => maskSchema.parse({});

/** A fresh component of `kind` with schema defaults; brush and subject need their payload. */
export function defaultComponent(kind: Exclude<ComponentKind, 'brush' | 'subject'>): MaskComponent {
  return maskComponentSchema.parse({ kind });
}

export const layerById = (doc: PhotoDoc, id: string): PhotoLayer | undefined => doc.layers.find((l) => l.id === id);

/** The mask a layer edits (resolved through a ref), or null. */
export function maskOfLayer(doc: PhotoDoc, id: string): Mask | null {
  const l = layerById(doc, id);
  if (!l?.mask) return null;
  return isMaskRef(l.mask) ? doc.masks?.[l.mask.ref] ?? null : l.mask;
}

/**
 * Apply `fn` to the mask a layer uses, creating an empty inline mask when it
 * has none. Edits through a ref change the shared named mask (every layer that
 * references it follows). Returns the same doc when `fn` changes nothing.
 */
export function editLayerMask(doc: PhotoDoc, layerId: string, fn: (m: Mask) => Mask): PhotoDoc {
  const layer = layerById(doc, layerId);
  if (!layer) return doc;
  if (layer.mask && isMaskRef(layer.mask)) {
    const ref = layer.mask.ref;
    const cur = doc.masks?.[ref];
    if (!cur) return doc;
    const next = fn(cur);
    if (next === cur) return doc;
    return { ...doc, masks: { ...doc.masks, [ref]: next } };
  }
  const cur = (layer.mask as Mask | null) ?? emptyMask();
  const next = fn(cur);
  if (next === layer.mask) return doc;
  return { ...doc, layers: doc.layers.map((l) => (l.id === layerId ? ({ ...l, mask: next } as PhotoLayer) : l)) };
}

export function addComponent(doc: PhotoDoc, layerId: string, comp: MaskComponent): PhotoDoc {
  return editLayerMask(doc, layerId, (m) => (m.components.length >= PHOTO_MAX_MASK_COMPONENTS ? m : { ...m, components: [...m.components, comp] }));
}
export function updateComponent(doc: PhotoDoc, layerId: string, index: number, patch: Partial<MaskComponent>): PhotoDoc {
  return editLayerMask(doc, layerId, (m) => {
    const c = m.components[index];
    if (!c) return m;
    const next = maskComponentSchema.parse({ ...c, ...patch });
    return { ...m, components: m.components.map((x, i) => (i === index ? next : x)) };
  });
}
export function removeComponent(doc: PhotoDoc, layerId: string, index: number): PhotoDoc {
  return editLayerMask(doc, layerId, (m) => (index < 0 || index >= m.components.length ? m : { ...m, components: m.components.filter((_, i) => i !== index) }));
}
export function moveComponent(doc: PhotoDoc, layerId: string, from: number, to: number): PhotoDoc {
  return editLayerMask(doc, layerId, (m) => {
    if (from === to || from < 0 || to < 0 || from >= m.components.length || to >= m.components.length) return m;
    const c = [...m.components];
    const [x] = c.splice(from, 1);
    c.splice(to, 0, x);
    return { ...m, components: c };
  });
}
export function setMaskProps(doc: PhotoDoc, layerId: string, patch: Partial<Pick<Mask, 'feather' | 'invert' | 'opacity'>>): PhotoDoc {
  return editLayerMask(doc, layerId, (m) => maskSchema.parse({ ...m, ...patch }));
}
/** Remove a layer's mask entirely (a ref is dropped; an unreferenced named mask is garbage-collected). */
export function clearLayerMask(doc: PhotoDoc, layerId: string): PhotoDoc {
  const next = { ...doc, layers: doc.layers.map((l) => (l.id === layerId ? ({ ...l, mask: null } as PhotoLayer) : l)) };
  return pruneMasks(next);
}

/** Drop `doc.masks` entries no layer references (an empty record becomes absent). */
export function pruneMasks(doc: PhotoDoc): PhotoDoc {
  if (!doc.masks) return doc;
  const used = new Set(doc.layers.map((l) => (isMaskRef(l.mask) ? l.mask.ref : '')).filter(Boolean));
  const keep = Object.entries(doc.masks).filter(([k]) => used.has(k));
  if (keep.length === Object.keys(doc.masks).length) return doc;
  const { masks: _drop, ...rest } = doc;
  void _drop;
  return keep.length === 0 ? (rest as PhotoDoc) : { ...doc, masks: Object.fromEntries(keep) };
}

export function uniqueMaskId(doc: Pick<PhotoDoc, 'masks'>, base = 'mask'): string {
  const used = new Set(Object.keys(doc.masks ?? {}));
  const stem = base.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30) || 'mask';
  if (!used.has(stem)) return stem;
  for (let i = 2; i < 10_000; i += 1) if (!used.has(`${stem}-${i}`)) return `${stem}-${i}`;
  return `${stem}-${Date.now()}`;
}

/** Move a layer's inline mask into `doc.masks` and reference it (so other layers can share it). */
export function shareLayerMask(doc: PhotoDoc, layerId: string): { doc: PhotoDoc; ref: string | null } {
  const layer = layerById(doc, layerId);
  if (!layer?.mask) return { doc, ref: null };
  if (isMaskRef(layer.mask)) return { doc, ref: layer.mask.ref };
  const ref = uniqueMaskId(doc, layer.name || layer.type || layer.kind);
  return {
    ref,
    doc: { ...doc, masks: { ...doc.masks, [ref]: layer.mask }, layers: doc.layers.map((l) => (l.id === layerId ? ({ ...l, mask: { ref } } as PhotoLayer) : l)) },
  };
}

/**
 * "Local adjustment": a layer of `type` with an empty mask. With
 * `combo === 'localBasic'` three layers (exposure + tone + saturation) share ONE
 * named mask (`{ref}`), the Lightroom-style brush with sliders.
 */
export function addLocalAdjustment(doc: PhotoDoc, type: LayerType | 'localBasic'): { doc: PhotoDoc; layerId: string; layerIds: string[] } {
  const types: LayerType[] = type === 'localBasic' ? ['exposure', 'tone', 'vibranceSaturation'] : [type];
  let cur = doc;
  const ids: string[] = [];
  let ref: string | null = null;
  if (type === 'localBasic') {
    ref = uniqueMaskId(cur, 'local');
    cur = { ...cur, masks: { ...cur.masks, [ref]: emptyMask() } };
  }
  for (const t of types) {
    const base = newLayer(cur, t);
    const layer = { ...base, id: uniqueLayerId(cur, t), mask: ref ? { ref } : emptyMask() } as AdjustmentLayer;
    cur = { ...cur, layers: [...cur.layers, layer] };
    ids.push(layer.id);
  }
  return { doc: cur, layerId: ids[0], layerIds: ids };
}

/**
 * "Add red-eye": a `redEye` layer with a radial mask on a click (normalized x,y of the displayed
 * frame, radius as a fraction of its long side). `frame` (MM143): the document's display ↔ source
 * mapping; a version 2 document stores the circle in source space.
 */
export function addRedEye(doc: PhotoDoc, x: number, y: number, radiusFrac: number, outW: number, outH: number, frame: GeometryPlan | null = null): { doc: PhotoDoc; layerId: string } {
  const long = Math.max(outW, outH);
  const base = newLayer(doc, 'redEye');
  const shown = maskSchema.parse({
    components: [{ kind: 'radial', center: { x, y }, rx: (radiusFrac * long) / outW, ry: (radiusFrac * long) / outH, feather: 0.45 }],
  });
  const mask = frame ? { ...shown, components: shown.components.map((c) => componentToSource(c, frame)) } : shown;
  const layer = { ...base, mask } as AdjustmentLayer;
  return { doc: { ...doc, layers: [...doc.layers, layer] }, layerId: layer.id };
}

/** Add one colour target (eyedropper); a 9th is refused. `replace` swaps the list (plain click), shift adds. */
export function addColorTarget(doc: PhotoDoc, layerId: string, index: number, rgb: { r: number; g: number; b: number }, add: boolean): PhotoDoc {
  return editLayerMask(doc, layerId, (m) => {
    const c = m.components[index];
    if (!c || c.kind !== 'colorRange') return m;
    const colors = add ? (c.colors.length >= MAX_COLOR_TARGETS ? c.colors : [...c.colors, rgb]) : [rgb];
    return { ...m, components: m.components.map((x, i) => (i === index ? { ...c, colors } : x)) };
  });
}

// ---------------------------------------------------------------------------
// Brush payloads
// ---------------------------------------------------------------------------

export const dataUriBytes = (uri: string): number => Math.floor(((uri.length - (uri.indexOf(',') + 1)) * 3) / 4);

/** Total bytes of every brush PNG the doc carries (inline and named masks). */
export function docBrushBytes(doc: PhotoDoc): number {
  let n = 0;
  const count = (m: Mask) => m.components.forEach((c) => c.kind === 'brush' && (n += dataUriBytes(c.png)));
  doc.layers.forEach((l) => l.mask && !isMaskRef(l.mask) && count(l.mask));
  Object.values(doc.masks ?? {}).forEach(count);
  return n;
}
export const brushBudget = (doc: PhotoDoc): { bytes: number; warn: boolean; full: boolean } => {
  const bytes = docBrushBytes(doc);
  return { bytes, warn: bytes >= BRUSH_DOC_WARN_BYTES, full: bytes >= PHOTO_MAX_DOC_BYTES - 512 * 1024 };
};

/** Replace (or append) the layer's brush component with a baked PNG. */
export function setBrushComponent(doc: PhotoDoc, layerId: string, png: string, width: number, height: number, index?: number): PhotoDoc {
  return editLayerMask(doc, layerId, (m) => {
    const comp = maskComponentSchema.parse({ kind: 'brush', png, width, height });
    const at = index ?? m.components.findIndex((c) => c.kind === 'brush');
    if (at >= 0 && m.components[at]?.kind === 'brush') return { ...m, components: m.components.map((c, i) => (i === at ? { ...comp, mode: c.mode } : c)) as MaskComponent[] };
    return m.components.length >= PHOTO_MAX_MASK_COMPONENTS ? m : { ...m, components: [...m.components, comp] };
  });
}
export const brushPngTooBig = (png: string): boolean => dataUriBytes(png) > PHOTO_MAX_BRUSH_PNG_BYTES;

// ---------------------------------------------------------------------------
// Mask space (MM143). A version 2 document stores masks in SOURCE-image space;
// the tools draw in the displayed (geometry-corrected) frame. `GeometryPlan`
// (`planGeometry(doc.geometry, w0, h0)`) is the mapping: display → source with
// `geometrySourcePoint`, source → display with `geometryOutputPoint`.
// ---------------------------------------------------------------------------

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Pt = { x: number; y: number };
/** A point map in pixels of one frame → pixels of the other (null: no image there). */
type PixelMap = (x: number, y: number) => [number, number] | null;

/** The geometry plan of a document's own source size (the frame its masks are normalised to). */
export const docFrame = (doc: Pick<PhotoDoc, 'geometry' | 'source'>, w0 = doc.source.width, h0 = doc.source.height): GeometryPlan => planGeometry(doc.geometry, w0, h0);

/** The frame the tools must map through, or null when masks are drawn as stored (version 1, or no geometry). */
export function toolFrame(doc: Pick<PhotoDoc, 'geometry' | 'source' | 'version'>, w0 = doc.source.width, h0 = doc.source.height): GeometryPlan | null {
  if (!masksInSourceSpace(doc)) return null;
  const g = doc.geometry;
  if (g.rotate === 0 && !g.flipH && !g.flipV && !g.perspective && !g.crop) return null;
  return docFrame(doc, w0, h0);
}

const displayToSourcePx = (p: GeometryPlan): PixelMap => (x, y) => geometrySourcePoint(p, x - 0.5, y - 0.5);
const sourceToDisplayPx = (p: GeometryPlan): PixelMap => (x, y) => {
  const q = geometryOutputPoint(p, x, y);
  return q && Number.isFinite(q[0]) && Number.isFinite(q[1]) ? q : null;
};

/** A normalized display point (0..1 of the output frame) → normalized source. */
export function displayToSourcePoint(p: GeometryPlan, pt: Pt): Pt {
  const [sx, sy] = geometrySourcePoint(p, pt.x * p.wo - 0.5, pt.y * p.ho - 0.5);
  return { x: sx / p.w0, y: sy / p.h0 };
}
/** A normalized source point → normalized display, or null (behind a perspective horizon). */
export function sourceToDisplayPoint(p: GeometryPlan, pt: Pt): Pt | null {
  const q = sourceToDisplayPx(p)(pt.x * p.w0, pt.y * p.h0);
  return q ? { x: q[0] / p.wo, y: q[1] / p.ho } : null;
}

/** Mapped values are rounded to 1e-9 (no float noise in the stored document), then clamped to the schema. */
const tidy = (v: number) => Math.round(v * 1e9) / 1e9 || 0;
const clampPt = (v: number) => Math.max(-1, Math.min(2, tidy(v)));
const clampR = (v: number) => Math.max(0, Math.min(2, tidy(v)));
const wrapDeg = (d: number) => {
  let a = d;
  while (a > 180) a -= 360;
  while (a <= -180) a += 360;
  return Math.abs(a) < 1e-9 ? 0 : a;
};

/**
 * Re-express one parametric component (gradient, radial) from frame A (fw × fh pixels) in
 * frame B (tw × th) through a pixel map A → B. Gradient: both end points are mapped (exact for
 * rotate, flip and crop: the projection `t` is preserved by an isometry; under a perspective it
 * is the end points that stay on the picture). Radial: the centre is mapped and the two semi-axis
 * vectors go through the map's Jacobian at the centre, which keeps each axis (exact for rotate,
 * flip and crop; the local linear approximation under a perspective). Other kinds pass through.
 */
function mapComponent(c: MaskComponent, map: PixelMap, fw: number, fh: number, tw: number, th: number): MaskComponent {
  const mp = (q: Pt): Pt | null => {
    const r = map(q.x * fw, q.y * fh);
    return r ? { x: r[0] / tw, y: r[1] / th } : null;
  };
  if (c.kind === 'gradient') {
    const f = mp(c.from);
    const t = mp(c.to);
    if (!f || !t) return c;
    return { ...c, from: { x: clampPt(f.x), y: clampPt(f.y) }, to: { x: clampPt(t.x), y: clampPt(t.y) } };
  }
  if (c.kind === 'radial') {
    const cx = c.center.x * fw;
    const cy = c.center.y * fh;
    const o = map(cx, cy);
    if (!o) return c;
    const h = 0.5;
    const ax = map(cx + h, cy);
    const bx = map(cx - h, cy);
    const ay = map(cx, cy + h);
    const by = map(cx, cy - h);
    if (!ax || !bx || !ay || !by) return c;
    // Jacobian columns: d(target)/dx and d(target)/dy, in target pixels per source pixel.
    const jx = [(ax[0] - bx[0]) / (2 * h), (ax[1] - bx[1]) / (2 * h)];
    const jy = [(ay[0] - by[0]) / (2 * h), (ay[1] - by[1]) / (2 * h)];
    const rad = (c.rotate * Math.PI) / 180;
    const cs = Math.cos(rad);
    const sn = Math.sin(rad);
    const u = [cs * c.rx * fw, sn * c.rx * fw]; // the rx semi-axis, frame A pixels
    const v = [-sn * c.ry * fh, cs * c.ry * fh];
    const a1 = [jx[0] * u[0] + jy[0] * u[1], jx[1] * u[0] + jy[1] * u[1]];
    const a2 = [jx[0] * v[0] + jy[0] * v[1], jx[1] * v[0] + jy[1] * v[1]];
    const rot = (Math.atan2(a1[1], a1[0]) * 180) / Math.PI;
    const snapped = Math.abs(rot - Math.round(rot)) < 1e-7 ? Math.round(rot) : tidy(rot);
    return {
      ...c,
      center: { x: clampPt(o[0] / tw), y: clampPt(o[1] / th) },
      rx: clampR(Math.hypot(a1[0], a1[1]) / tw),
      ry: clampR(Math.hypot(a2[0], a2[1]) / th),
      rotate: wrapDeg(snapped),
    };
  }
  return c;
}

/** A component drawn in the displayed frame → source space. */
export const componentToSource = (c: MaskComponent, p: GeometryPlan): MaskComponent => mapComponent(c, displayToSourcePx(p), p.wo, p.ho, p.w0, p.h0);
/** A source-space component → the displayed frame (handles, Medi's digest). */
export const componentToDisplay = (c: MaskComponent, p: GeometryPlan): MaskComponent => mapComponent(c, sourceToDisplayPx(p), p.w0, p.h0, p.wo, p.ho);

/** Mask-level feather is relative to the mask space's long side: keep its width in pixels across frames. */
const featherTo = (f: number, fromLong: number, toLong: number) => Math.max(0, Math.min(100, (f * fromLong) / Math.max(1, toLong)));

/**
 * Every mask of the document (inline and named) through `fn`; the same doc when nothing changed.
 */
export function mapDocMasks(doc: PhotoDoc, fn: (m: Mask) => Mask): PhotoDoc {
  let changed = false;
  const fix = (m: Mask) => {
    const n = fn(m);
    if (n !== m) changed = true;
    return n;
  };
  const layers = doc.layers.map((l) => (l.mask && !isMaskRef(l.mask) ? ({ ...l, mask: fix(l.mask) } as PhotoLayer) : l));
  const masks = doc.masks ? Object.fromEntries(Object.entries(doc.masks).map(([k, m]) => [k, fix(m)])) : undefined;
  if (!changed) return doc;
  return { ...doc, layers, ...(masks ? { masks } : {}) };
}

/**
 * Version 1 → 2, parametric part (MM143): gradient and radial components and the mask feather go
 * from the geometry-corrected frame to source space; brush rasters are re-sampled separately
 * (async, `upgradePhotoDoc` in `geometryOps.ts`, with `brushToSource`); luminosity and colour
 * range are pixel-driven and subject masks are already source-space PNGs (the server computes
 * them from the original or the heal base). An identity geometry changes nothing but the version.
 */
export function masksToSourceSpace(doc: PhotoDoc): PhotoDoc {
  if (doc.version === 2) return doc;
  const g = doc.geometry;
  if (g.rotate === 0 && !g.flipH && !g.flipV && !g.perspective && !g.crop) return { ...doc, version: 2 };
  const p = docFrame(doc);
  const out = mapDocMasks(doc, (m) => ({
    ...m,
    feather: m.feather > 0 ? featherTo(m.feather, Math.max(p.wo, p.ho), Math.max(p.w0, p.h0)) : m.feather,
    components: m.components.map((c) => componentToSource(c, p)),
  }));
  return { ...out, version: 2 };
}

/**
 * A version 1 brush raster (covering the geometry-corrected frame of `p`) re-sampled once into
 * source space (MM143): each source texel reads the old raster where its picture point is shown,
 * bilinear with texel centres; a point the frame did not show (cropped away, the fill area of a
 * rotation) is 0, except within one old texel of the frame edge (edge-clamped, as the old render
 * sampled it). Raster size: `brushRasterSize` of the source (long side ≤ 1024).
 */
export function brushToSource(img: AlphaImage, p: GeometryPlan): AlphaImage {
  const scale = Math.min(1, PHOTO_MAX_BRUSH_PX / Math.max(p.w0, p.h0, 1)); // brushRasterSize (brushEngine imports this module)
  const r = { width: Math.max(1, Math.round(p.w0 * scale)), height: Math.max(1, Math.round(p.h0 * scale)) };
  const out = new Uint8Array(r.width * r.height);
  const fwd = sourceToDisplayPx(p);
  const mx = 1 / img.width;
  const my = 1 / img.height;
  for (let j = 0; j < r.height; j += 1) {
    for (let i = 0; i < r.width; i += 1) {
      const q = fwd(((i + 0.5) / r.width) * p.w0, ((j + 0.5) / r.height) * p.h0);
      if (!q) continue;
      const nx = q[0] / p.wo;
      const ny = q[1] / p.ho;
      if (nx < -mx || ny < -my || nx > 1 + mx || ny > 1 + my) continue;
      out[j * r.width + i] = Math.round(sampleAlpha(img, nx, ny) * 255);
    }
  }
  return { width: r.width, height: r.height, alpha: out };
}

/** Every brush component in the doc (inline then named), with a setter path for re-baking. */
export function listBrushes(doc: PhotoDoc): { where: { layerId: string } | { maskId: string }; index: number; png: string; width: number; height: number }[] {
  const out: ReturnType<typeof listBrushes> = [];
  doc.layers.forEach((l) => {
    if (l.mask && !isMaskRef(l.mask)) l.mask.components.forEach((c, index) => c.kind === 'brush' && out.push({ where: { layerId: l.id }, index, png: c.png, width: c.width, height: c.height }));
  });
  Object.entries(doc.masks ?? {}).forEach(([maskId, m]) => m.components.forEach((c, index) => c.kind === 'brush' && out.push({ where: { maskId }, index, png: c.png, width: c.width, height: c.height })));
  return out;
}
export function replaceBrushPng(doc: PhotoDoc, where: { layerId: string } | { maskId: string }, index: number, png: string, width: number, height: number): PhotoDoc {
  const swap = (m: Mask): Mask => ({ ...m, components: m.components.map((c, i) => (i === index && c.kind === 'brush' ? { ...c, png, width, height } : c)) });
  if ('maskId' in where) return doc.masks?.[where.maskId] ? { ...doc, masks: { ...doc.masks, [where.maskId]: swap(doc.masks[where.maskId]) } } : doc;
  return { ...doc, layers: doc.layers.map((l) => (l.id === where.layerId && l.mask && !isMaskRef(l.mask) ? ({ ...l, mask: swap(l.mask) } as PhotoLayer) : l)) };
}
