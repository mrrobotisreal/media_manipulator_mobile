/**
 * @jest-environment node
 *
 * MA82 (the phone side of MM143): masks are stored in source-image space (PhotoDoc version 2) and
 * stay on the picture through rotate, straighten, flip, perspective and crop.
 *
 * - The phone's version 1 → 2 upgrader (`phoneDocUpgrader`: Skia PNG encoder + decoder on real
 *   Skia, CanvasKit) converts the `mask-v1-rotate-brush` golden doc so that it renders like its
 *   version 1 golden, within the web's bound (`lib/photo/maskUpgrade.test.ts`: mean <= 0.05,
 *   max <= 2), and the Skia pipeline renders the converted doc like the golden too (§3.3 colour);
 *   every Skia object the conversion makes is released.
 * - The tools draw in the displayed frame and store in source space: a gradient / radial drawn on
 *   a rotated + flipped + cropped version 2 doc lands on the same picture point, the handles show
 *   it where it was drawn, a brush dab lands on the same source pixel, and red-eye stores its
 *   circle in source space. Version 1 docs keep drawing as stored.
 * - A geometry edit never touches a version 2 mask; undo is the same doc.
 */
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import {
  applyGeometryCPU,
  geometrySourcePoint,
  planGeometry,
  renderDocCPU,
  renderMaskCPU,
  toBytes,
  type FloatImage,
} from '../colorMath';
import { applyCrop, patchGeometry, rotateBy } from '../geometryOps';
import {
  GEOMETRY_BORDER_PX,
  GOLDEN_ASSETS,
  goldenDocPath,
  goldenPath,
  readImage,
} from '../goldens';
import { displayToSourcePoint, maskOfLayer, sourceToDisplayPoint, toolFrame } from '../maskOps';
import { makePhotoStore, mutate, photoActions } from '../photoStore';
import {
  canonicalPhotoDoc,
  newPhotoDoc,
  parsePhotoDoc,
  PHOTO_DOC_VERSION,
  type MaskComponent,
  type PhotoDoc,
} from '../photoTypes';
import { PhotoPipeline } from '../skia/pipeline';
import { countingApi } from '../skia/testing/countingApi';
import { brushAlphaSource, fixtureSource } from '../skia/testing/fixtureSource';
import { loadSkiaApi } from '../skia/testing/skiaTestApi';
import type { SkiaApi } from '../skia/shaderChain';
import { beginBrush, paintStroke } from '../tools/brush';
import { gradientComponent, radialComponent, redEyeAt } from '../tools/canvasMath';
import { brushFrame, frameOf, toDisplay, toSource } from '../tools/ToolOverlay';
import { makeDocUpgrader, phoneDocUpgrader, skiaBrushDecoder } from '../upgrade';

jest.mock('react-native-skia', () => ({}));
jest.mock('react-native-gesture-handler', () => ({ Gesture: {} }));
jest.setTimeout(120_000);

let api: SkiaApi;
beforeAll(async () => {
  api = await loadSkiaApi();
});

const SRC = { width: 400, height: 300 };

function v2(geometry: Record<string, unknown>, layers: unknown[] = []): PhotoDoc {
  const r = parsePhotoDoc({
    version: 2,
    source: { ...SRC, orientation: 1 },
    geometry,
    layers: [{ id: 'm', type: 'exposure', params: { ev: 1 } }, ...layers],
  });
  if (!r.ok) throw new Error(r.error);
  return r.doc;
}

/** Colour stats over the interior (the golden border excluded), like the web conversion test. */
function stats(a: ArrayLike<number>, b: ArrayLike<number>, w: number, h: number, border: number) {
  let sum = 0;
  let n = 0;
  let max = 0;
  for (let y = border; y < h - border; y += 1)
    for (let x = border; x < w - border; x += 1) {
      const i = (y * w + x) * 4;
      if ((b[i + 3] as number) === 0) continue;
      for (let k = 0; k < 3; k += 1) {
        const d = Math.abs((a[i + k] as number) - (b[i + k] as number));
        sum += d;
        n += 1;
        max = Math.max(max, d);
      }
    }
  return { mean: sum / Math.max(1, n), max };
}

describe('version 1 → 2 on the phone (Skia encoder and decoder)', () => {
  const v1Golden = () => {
    const r = parsePhotoDoc(readFileSync(goldenDocPath('mask-v1-rotate-brush'), 'utf8'));
    if (!r.ok) throw new Error(r.error);
    return r.doc;
  };

  it('the Skia decoder reads a brush PNG the same as the golden helper', async () => {
    const d = v1Golden();
    const brush = maskOfLayer(d, 'dodge')!.components.find((c) => c.kind === 'brush');
    if (brush?.kind !== 'brush') throw new Error('no brush');
    const a = await skiaBrushDecoder(api)(brush.png);
    const b = GOLDEN_ASSETS.brush!(brush.png)!;
    expect([a!.width, a!.height]).toEqual([b.width, b.height]);
    expect(Array.from(a!.alpha)).toEqual(Array.from(b.alpha));
    expect(await skiaBrushDecoder(api)('not a data uri')).toBeNull();
  });

  it('golden: mask-v1-rotate-brush converts to version 2 and renders like its version 1 golden (CPU and Skia)', async () => {
    const d1 = v1Golden();
    expect(d1.version).toBe(1);
    const up = await phoneDocUpgrader(api)(d1);
    expect(up.version).toBe(2);
    // Canonical and valid (what a save would send once the API knows version 2).
    const again = parsePhotoDoc(canonicalPhotoDoc(up));
    expect(again.ok).toBe(true);
    expect(await phoneDocUpgrader(api)(up)).toBe(up);
    const gold = PNG.sync.read(readFileSync(goldenPath('mask-v1-rotate-brush', 'photo')));
    const border = GEOMETRY_BORDER_PX['mask-v1-rotate-brush'] ?? 2;
    // CPU reference (the web's bound for the conversion golden).
    const cpu = toBytes(renderDocCPU(up, readImage('photo'), GOLDEN_ASSETS));
    const c = stats(cpu, gold.data, gold.width, gold.height, border);
    expect([c.mean <= 0.05, c.max <= 2, c]).toEqual([true, true, c]);
    // The Skia pipeline on the converted doc (design §3.3 colour bound).
    const pipe = new PhotoPipeline(api, brushAlphaSource(api));
    const r = await pipe.readPixels(fixtureSource(api, 'photo'), up);
    expect([r!.width, r!.height]).toEqual([gold.width, gold.height]);
    const s = stats(r!.pixels, gold.data, gold.width, gold.height, border);
    expect([s.mean <= 1, s.max <= 4, s]).toEqual([true, true, s]);
    pipe.dispose();
  });

  it('the conversion releases every Skia object it makes', async () => {
    const c = countingApi(api);
    const up = await phoneDocUpgrader(c.api)(v1Golden());
    expect(up.version).toBe(2);
    expect(c.total()).toBe(0);
  });

  it('a conversion that fails keeps the version 1 doc (drawn as stored, never misplaced)', async () => {
    const failing = makeDocUpgrader(async () => {
      throw new Error('encode');
    }, skiaBrushDecoder(api));
    const d1 = v1Golden();
    expect(await failing(d1)).toBe(d1);
  });

  it('a version 1 doc without geometry only changes the version', async () => {
    const d1 = { ...newPhotoDoc(400, 300), version: 1 as const };
    const up = await phoneDocUpgrader(api)(d1);
    expect(up).toEqual({ ...d1, version: 2 });
    expect(PHOTO_DOC_VERSION).toBe(2);
    expect(newPhotoDoc(4, 3).version).toBe(2);
  });
});

describe('the tools draw in the displayed frame and store in source space', () => {
  const g = { rotate: 90, flipH: true, crop: { x: 0.1, y: 0.05, width: 0.8, height: 0.9 } };
  const close = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    expect(a.x).toBeCloseTo(b.x, 6);
    expect(a.y).toBeCloseTo(b.y, 6);
  };

  it('frameOf: null for version 1 or no geometry, the plan otherwise', () => {
    expect(frameOf(v2({}), SRC)).toBeNull();
    expect(frameOf({ ...v2(g), version: 1 }, SRC)).toBeNull();
    const f = frameOf(v2(g), SRC)!;
    expect([f.w0, f.h0]).toEqual([400, 300]);
  });

  it('a gradient and a radial drawn on screen are stored at the picture point under the finger; handles show them where drawn', () => {
    const d = v2(g);
    const f = frameOf(d, SRC)!;
    const grad = gradientComponent({ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.7 })!;
    const rad = radialComponent({ x: 0.4, y: 0.5 }, { x: 0.5, y: 0.6 })!;
    for (const c of [grad, rad]) {
      const stored = toSource(c, f);
      const shown = toDisplay(stored, f);
      if (c.kind === 'gradient' && stored.kind === 'gradient' && shown.kind === 'gradient') {
        close(stored.from, displayToSourcePoint(f, c.from));
        close(stored.to, displayToSourcePoint(f, c.to));
        close(shown.from, c.from);
        close(shown.to, c.to);
      }
      if (c.kind === 'radial' && stored.kind === 'radial' && shown.kind === 'radial') {
        close(stored.center, displayToSourcePoint(f, c.center));
        close(shown.center, c.center);
        expect(shown.rx).toBeCloseTo(c.rx, 6);
        expect(shown.ry).toBeCloseTo(c.ry, 6);
      }
    }
    // Version 1: stored as drawn.
    expect(toSource(grad, frameOf({ ...d, version: 1 }, SRC))).toBe(grad);
  });

  it('the stored radial renders on the same picture content as on screen (CPU, the displayed pixel = its source point)', () => {
    const d = v2(g);
    const f = frameOf(d, SRC)!;
    const drawn = radialComponent({ x: 0.3, y: 0.4 }, { x: 0.4, y: 0.5 })!;
    const doc = v2(g, [
      {
        id: 'r',
        type: 'exposure',
        params: { ev: 1 },
        mask: { components: [toSource(drawn, f)] },
      },
    ]);
    const grey: FloatImage = {
      width: SRC.width,
      height: SRC.height,
      data: new Float32Array(SRC.width * SRC.height * 4).fill(0.25),
    };
    const out = applyGeometryCPU(grey, doc.geometry);
    const shownMask = renderMaskCPU(
      maskOfLayer(doc, 'r')!,
      out,
      {},
      planGeometry(doc.geometry, 400, 300),
    );
    // The same radial in the displayed frame, as a version 1 doc would draw it.
    const asShown = renderMaskCPU({ ...maskOfLayer(doc, 'r')!, components: [drawn] }, out);
    let max = 0;
    for (let i = 0; i < shownMask.length; i += 1)
      max = Math.max(max, Math.abs(shownMask[i]! - asShown[i]!));
    expect(max).toBeLessThan(1e-3);
  });

  it('a brush dab on screen lands on the same source pixel (source-sized raster)', () => {
    const d = v2(g);
    const bf = brushFrame(d, SRC);
    expect([bf.width, bf.height]).toEqual([400, 300]);
    const s = beginBrush(bf.width, bf.height, null, undefined, bf.toRaster);
    expect([s.raster.width, s.raster.height]).toEqual([400, 300]);
    const tap = { x: 0.25, y: 0.7 };
    paintStroke(s, [tap], { size: 20, hardness: 100, flow: 100, erase: false });
    const f = frameOf(d, SRC)!;
    const src = displayToSourcePoint(f, tap);
    const at = (p: { x: number; y: number }) =>
      s.raster.alpha[Math.floor(p.y * 300) * 400 + Math.floor(p.x * 400)]!;
    expect(at(src)).toBeGreaterThan(0.9);
    // The same normalized point read without the mapping is elsewhere on the picture.
    expect(at(tap)).toBe(0);
    // The displayed pixel's own source point (geometrySourcePoint) agrees.
    const plan = planGeometry(d.geometry, 400, 300);
    const [sx, sy] = geometrySourcePoint(plan, tap.x * plan.wo - 0.5, tap.y * plan.ho - 0.5);
    expect(at({ x: sx / 400, y: sy / 300 })).toBeGreaterThan(0.9);
    // Version 1: the output frame, no mapping.
    const v1 = brushFrame({ ...d, version: 1 }, SRC);
    expect(v1.toRaster).toBeUndefined();
    expect([v1.width, v1.height]).toEqual([plan.wo, plan.ho]);
  });

  it('red-eye on a rotated photo stores the tap in source space; a circle stays a circle', () => {
    const d = v2({ rotate: 90 });
    const f = frameOf(d, SRC)!;
    const r = redEyeAt(d, { x: 0.25, y: 0.75 }, 2, 300, 400, f)!;
    const c = maskOfLayer(r.doc, r.layerId)!.components[0] as MaskComponent;
    if (c.kind !== 'radial') throw new Error('radial');
    close(c.center, displayToSourcePoint(f, { x: 0.25, y: 0.75 }));
    expect(c.rx * 400).toBeCloseTo(8, 6);
    expect(c.ry * 300).toBeCloseTo(8, 6);
    close(sourceToDisplayPoint(f, c.center)!, { x: 0.25, y: 0.75 });
  });
});

describe('geometry edits never touch a version 2 mask', () => {
  it('rotate, straighten, flip, perspective and crop keep the mask; undo back to the start is the same doc', () => {
    const d0 = v2({}, [
      {
        id: 'r',
        type: 'exposure',
        params: { ev: 1 },
        mask: {
          components: [{ kind: 'radial', center: { x: 0.3, y: 0.35 }, rx: 0.1, ry: 0.15 }],
        },
      },
    ]);
    const store = makePhotoStore();
    store.dispatch(photoActions.loaded({ projectId: 'p', doc: d0 }));
    const mask0 = maskOfLayer(d0, 'r');
    mutate(store, 'rotate', (d) => rotateBy(d, 90));
    mutate(store, 'straighten', (d) => patchGeometry(d, { rotate: d.geometry.rotate + 7 }));
    mutate(store, 'flip', (d) => patchGeometry(d, { flipH: true }));
    mutate(store, 'perspective', (d) =>
      patchGeometry(d, {
        perspective: {
          tl: { x: 0.05, y: 0 },
          tr: { x: 0, y: 0 },
          br: { x: 0, y: 0 },
          bl: { x: 0, y: 0.03 },
        },
      }),
    );
    mutate(store, 'crop', (d) => applyCrop(d, { x: 0.1, y: 0.1, width: 0.6, height: 0.7 }));
    const edited = store.getState().doc!;
    expect(maskOfLayer(edited, 'r')).toBe(mask0);
    expect(toolFrame(edited)).not.toBeNull();
    for (let i = 0; i < 5; i += 1) store.dispatch(photoActions.undone());
    expect(store.getState().doc).toBe(d0);
  });
});
