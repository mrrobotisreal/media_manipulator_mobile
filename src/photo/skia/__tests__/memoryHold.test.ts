/**
 * @jest-environment node
 *
 * MA80 (S25, preview build vc17): what Aperture keeps after renders it no longer needs.
 * - The mask cache drops masks of earlier geometries during a crop / rotate / perspective drag (each
 *   tick makes new keys; the plain cap-12 LRU kept up to 12 dead full-preview masks alive).
 * - The detail-input cache keeps three detail layers' inputs at once (cap 2 re-baked all three on
 *   every render) and drops an upstream drag's dead inputs.
 * - Nothing a render still uses is dropped while it runs; a slider drag reuses its masks.
 * - `trimCaches()` (backgrounded app) keeps nothing; `trimJsRecorder` allocates, snaps and disposes
 *   its probes (the nudge that lets Skia free what the editor disposed).
 */
import { newPhotoDoc, parsePhotoDoc, type PhotoDoc } from '../../photoTypes';
import { trimJsRecorder, TRIM_PROBES } from '../gpuTrim';
import { MASK_KEEP_CALLS, PhotoPipeline, RecentCache } from '../pipeline';
import { countingApi, type Counts } from '../testing/countingApi';
import { fixtureSource } from '../testing/fixtureSource';
import { loadSkiaApi } from '../testing/skiaTestApi';
import type { SkiaApi } from '../shaderChain';

jest.setTimeout(120_000);

let base: SkiaApi;
beforeAll(async () => {
  base = await loadSkiaApi();
});

const ZERO: Counts = {
  surfaces: 0,
  images: 0,
  pictures: 0,
  shaders: 0,
  paints: 0,
  imageFilters: 0,
};

function source(c: ReturnType<typeof countingApi>) {
  const src = fixtureSource(base, 'photo');
  c.watch(src.image);
  c.watch(src.split!.color);
  c.watch(src.split!.alpha);
  return src;
}

const gradientMask = {
  components: [{ kind: 'gradient', mode: 'add', start: { x: 0.5, y: 0 }, end: { x: 0.5, y: 1 } }],
  feather: 10,
};
const radialMask = {
  components: [{ kind: 'radial', mode: 'add', center: { x: 0.5, y: 0.5 }, rx: 0.3, ry: 0.3 }],
  feather: 20,
};

function maskedDoc(rotate: number, ev = 0.5, extra: unknown[] = []): PhotoDoc {
  const r = parsePhotoDoc({
    ...newPhotoDoc(256, 256),
    geometry: {
      rotate: 0,
      flipH: false,
      flipV: false,
      perspective: null,
      crop: { x: 0.02 * (rotate % 5), y: 0, w: 0.8, h: 0.8 },
      fill: 'transparent',
    },
    layers: [
      { id: 'a', type: 'exposure', params: { ev, offset: 0, gamma: 1 }, mask: gradientMask },
      { id: 'b', type: 'exposure', params: { ev: -0.5, offset: 0, gamma: 1 }, mask: radialMask },
      ...extra,
    ],
  });
  if (!r.ok) throw new Error(r.error);
  return r.doc;
}

function detailDoc(ev: number): PhotoDoc {
  const r = parsePhotoDoc({
    ...newPhotoDoc(256, 256),
    layers: [
      { id: 'e', type: 'exposure', params: { ev, offset: 0, gamma: 1 } },
      { id: 'n', type: 'noiseReduction', params: { luminance: 40, color: 0, detail: 50 } },
      { id: 'c', type: 'clarity', params: { amount: 40 } },
      { id: 'd', type: 'dehaze', params: { amount: 32 } },
    ],
  });
  if (!r.ok) throw new Error(r.error);
  return r.doc;
}

describe('RecentCache (MA80)', () => {
  it('keeps the cap like an LRU and drops what recent calls did not use', () => {
    const gone: string[] = [];
    const c = new RecentCache<string>(3, 2, (v) => gone.push(v));
    c.get('a', () => 'A', 1);
    c.get('b', () => 'B', 1);
    c.get('a', () => 'X', 2); // hit: used at 2
    c.sweep(2); // keeps calls 1 and 2
    expect(gone).toEqual([]);
    c.sweep(3); // keeps calls 2..3: b (last used 1) goes
    expect(gone).toEqual(['B']);
    expect(c.size).toBe(1);
    c.get('c', () => 'C', 3);
    c.get('d', () => 'D', 3);
    c.get('e', () => 'E', 3); // over cap 3: the least recently used (a) goes
    expect(gone).toEqual(['B', 'A']);
    expect(c.computes).toBe(5);
  });

  it('never drops an entry a call still in flight looked up', () => {
    const gone: string[] = [];
    const c = new RecentCache<string>(10, 1, (v) => gone.push(v));
    c.get('old', () => 'OLD', 1);
    c.sweep(9, 1); // call 1 is still running
    expect(gone).toEqual([]);
    c.sweep(9);
    expect(gone).toEqual(['OLD']);
    c.get('x', () => 'X', 9);
    c.clear();
    expect(gone).toEqual(['OLD', 'X']);
  });
});

describe('pipeline caches after renders it no longer needs (MA80)', () => {
  it('a geometry drag on a doc with two masks keeps only the current masks alive', async () => {
    const c = countingApi(base);
    const pipe = new PhotoPipeline(c.api, undefined, { feather: 'skia' });
    const src = source(c);
    const live: number[] = [];
    let shown: { release: () => void } | null = null;
    // 15 crop ticks: every tick is a new geometry, so two new mask keys per tick.
    for (let i = 0; i < 15; i += 1) {
      const r = await pipe.render(src, maskedDoc(i));
      shown?.release();
      shown = r;
      const n = c.live();
      live.push(n.surfaces + n.images + n.pictures);
    }
    expect(pipe.maskComputes).toBe(30);
    // split (2) + geometry (2) + the masks of the last MASK_KEEP_CALLS calls (2 each); the plain
    // cap-12 LRU kept 12 masks alive here.
    expect(Math.max(...live)).toBeLessThanOrEqual(4 + 2 * MASK_KEEP_CALLS);
    expect(live[14]).toBeLessThanOrEqual(live[5]!);
    shown?.release();
    pipe.dispose();
    expect(c.live()).toEqual(ZERO);
  });

  it('a slider drag on a masked layer still reuses its masks (no recompute)', async () => {
    const pipe = new PhotoPipeline(base, undefined, { feather: 'skia' });
    const src = fixtureSource(base, 'photo');
    (await pipe.render(src, maskedDoc(0, 0))).release();
    const computes = pipe.maskComputes;
    for (let i = 1; i <= 2 * MASK_KEEP_CALLS + 2; i += 1)
      (await pipe.render(src, maskedDoc(0, i / 10))).release();
    expect(pipe.maskComputes).toBe(computes);
    pipe.dispose();
  });

  it('three detail layers keep their inputs (no re-bake per render on the GPU cap)', async () => {
    const c = countingApi(base);
    const pipe = new PhotoPipeline(c.api, undefined, { gpu: true });
    const src = source(c);
    let shown: { release: () => void } | null = null;
    // Same doc twice: the second render reuses every detail input (MA60's GPU cap of 2 re-baked
    // all three inputs here on every render).
    shown = await pipe.render(src, detailDoc(0.5));
    expect(pipe.detailComputes).toBe(3);
    const r2 = await pipe.render(src, detailDoc(0.5));
    shown.release();
    shown = r2;
    expect(pipe.detailComputes).toBe(3);
    // Inputs (3) + the shown render's own intermediates (NR 4, clarity 1, dehaze 2).
    expect(c.live().images).toBeLessThanOrEqual(3 + 7);
    // An upstream drag: each tick makes three new inputs; the dead ones go within a few calls.
    const live: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const r = await pipe.render(src, detailDoc(0.5 + i / 10));
      shown.release();
      shown = r;
      live.push(c.live().images);
    }
    // The GPU cap of 4 inputs + the shown render's intermediates (7) + the next one's (the fixture's
    // split is not counted: it is the caller's).
    expect(Math.max(...live)).toBeLessThanOrEqual(4 + 2 * 7);
    // The first tick (ev 0.5) is the doc already rendered: 5 new upstream values, three inputs each.
    expect(pipe.detailComputes).toBe(3 + 3 * 5);
    expect(live[5]).toBeLessThanOrEqual(live[2]!);
    shown.release();
    pipe.trimCaches();
    // No detail input or mask survives a trim once nothing is in flight.
    expect(c.live().images).toBe(0);
    pipe.dispose();
    expect(c.live()).toEqual(ZERO);
  });

  it('trimCaches keeps what a render in flight looked up', async () => {
    const c = countingApi(base);
    const pipe = new PhotoPipeline(c.api, undefined, { feather: 'skia' });
    const src = source(c);
    const pending = pipe.render(
      src,
      maskedDoc(1, 0.5, [{ id: 'd', type: 'dehaze', params: { amount: 20 } }]),
    );
    pipe.trimCaches(); // the render above is still awaiting its dehaze readback
    const r = await pending;
    // The render finished with its masks intact (a disposed mask would have thrown in the chain).
    expect(r.width).toBeGreaterThan(0);
    r.release();
    pipe.trimCaches();
    pipe.dispose();
    expect(c.live()).toEqual(ZERO);
  });
});

describe('trimJsRecorder (MA80)', () => {
  it('draws, flushes and disposes each probe, leaving nothing alive', () => {
    const c = countingApi(base);
    const flushes: number[] = [];
    const api = new Proxy(c.api, {
      get(t, k, r) {
        if (k !== 'Surface') return Reflect.get(t, k, r);
        const S = Reflect.get(t, k, r) as SkiaApi['Surface'];
        return {
          ...S,
          MakeOffscreen: (w: number, h: number) => {
            const s = S.MakeOffscreen(w, h);
            if (s) {
              const f = s.flush.bind(s);
              s.flush = () => {
                flushes.push(w);
                f();
              };
            }
            return s;
          },
        };
      },
    }) as SkiaApi;
    trimJsRecorder(api);
    // A distinct size per probe (never a cache hit), each flushed (the snap processes returns).
    expect(flushes).toEqual([4, 5, 6].slice(0, TRIM_PROBES));
    expect(c.live()).toEqual(ZERO);
  });

  it('never throws when the GPU is unavailable', () => {
    const api = {
      ...base,
      Surface: {
        ...base.Surface,
        MakeOffscreen: () => {
          throw new Error('no device');
        },
      },
    } as SkiaApi;
    expect(() => trimJsRecorder(api)).not.toThrow();
  });
});
