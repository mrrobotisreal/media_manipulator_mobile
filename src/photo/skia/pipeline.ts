/**
 * The MA51 render pipeline (ticket decisions 2, 4, 7): geometry → masks → adjustments → detail,
 * mirroring the web's `PhotoRenderer.render` (UI main 615d7c0) on Skia with the API injected (the
 * app passes `Skia`; the parity test passes the same JSI API on CanvasKit).
 *
 * Working image: straight (un-premultiplied) colour in an opaque raster plus a separate alpha
 * raster, both at the geometry-corrected size. Layers never touch alpha, so it is computed once;
 * keeping colour straight means a transparent pixel keeps its colour through the chain (the web's
 * float texture does the same) and the geometry's bilinear runs on straight values like
 * `applyGeometryCPU`. `JOIN_SKSL` premultiplies at the end.
 *
 * Passes:
 * - geometry: one resample of the source (cached by geometry + source); identity = the source;
 * - masks: per distinct mask (cache key = mask + geometry + source + version, the web's
 *   `maskCacheKey`): fold the components into an offscreen surface, one runtime shader per
 *   component, then the feather (separable Gaussian, the same taps as `blurMask`) and a lazy
 *   invert/opacity finish shader. A version 2 document (MM143) stores masks in source space: the
 *   gradient, radial and brush/subject passes sample at each pixel's geometry source point and the
 *   feather σ is measured on the source long side, so a mask stays on the picture through rotate,
 *   straighten, flip, perspective and crop;
 * - runs of per-pixel layers are composed into ONE shader chain (MA50's `chainShaders`, each layer
 *   given its mask shader);
 * - a detail layer materialises its input (a raster) and runs its multi-pass chain.
 *
 * Everything returns shaders/images in output pixel space (0,0)-(w,h). Surfaces are CPU rasters
 * (`Surface.MakeRaster`) for exact readback in tests, GPU offscreen surfaces on the phone; the
 * canvas draws the final shader.
 *
 * react-native-skia 3 (MA60): readback is a promise, so `render` (the dehaze light reads pixels)
 * and `readPixels` are async; every readback goes through `pixelBytes` (a Promise throws).
 *
 * GPU ownership (MA60, `lifetime.ts`): every surface, image, shader, paint and image filter has
 * one owner. The split / geometry results and the `masks` / `detail` caches belong to the pipeline
 * (disposed on replacement, eviction, `clear()` and `dispose()`); everything else a render makes
 * (its baked intermediates AND every shader of its chain, the returned `shader` included) belongs to
 * that render's `Scope`, which the CALLER releases once the result is no longer drawn
 * (`Rendered.release`). The shaders made while computing a cached result (split, geometry, a mask)
 * die with that computation. A bake's surface and paint are disposed as soon as its snapshot is
 * taken. Shaders matter as much as images: a shader built from an image keeps its texture alive
 * natively and reports ~256 bytes to Hermes, so an undisposed shader pins a full-preview texture
 * until a GC that nothing triggers (measured on the S25: +32 MB per dehaze render, ~1 GB per burst).
 */
import type { SkImage, SkShader, SkSurface } from 'react-native-skia';
import {
  dehazeLight,
  featherSigma,
  maskSpacePlan,
  resolveLayerMask,
  type GeometryPlan,
} from '../colorMath';
import {
  adjustmentLayers,
  type AdjustmentLayer,
  type Geometry,
  type Mask,
  type MaskComponent,
  type PhotoDoc,
} from '../photoTypes';
import {
  hasGeometry,
  maskCacheKey,
  MAX_GPU_COLOR_TARGETS,
  MODE_INDEX,
  packGeometry,
  packMaskComponent,
  planGeometry,
} from '../webMaskPlan';
import { DEHAZE_GRID, isDetailType, planDetail, type DetailPlan } from '../webDetailPlan';
import { BLEND_INDEX } from '../webUniforms';
import { Scope, disposeNow } from './lifetime';
import { pixelBytes } from './readback';
import { chainShaders, type SkiaApi } from './shaderChain';
import { detailSksl, saltedSeed, seedLimbs, type DetailPass } from './shaders/detail';
import {
  GEOMETRY_SKSL,
  JOIN_SKSL,
  maskComponentSksl,
  MASK_FINISH_SKSL,
  MASK_VIEW_SKSL,
  SPLIT_SKSL,
  type MaskPassKind,
} from './shaders/maskGeo';

// Enum values (a pure module must not import RN Skia at runtime).
const CLAMP = 0;
const FILTER_NEAREST = 0;
const MIP_NONE = 0;
const RGBA_8888 = 4;
const UNPREMUL = 3;
const BLEND_SRC = 1;

export type MaskView = 'off' | 'overlay' | 'alpha';

/** What a render reads: `version` 2 (MM143) puts masks in source space; absent = version 1. */
export type RenderDoc = Pick<PhotoDoc, 'layers' | 'geometry' | 'masks'> &
  Partial<Pick<PhotoDoc, 'version'>>;

/** The dehaze default when the dark-channel grid cannot be read back (the web's fallback). */
export const DEHAZE_LIGHT_FALLBACK = 0.05;

/**
 * Atmospheric light from a baked dark-channel grid (`.r` = dark channel): its readback (async on
 * Skia 3) fed to `colorMath.dehazeLight`; `DEHAZE_LIGHT_FALLBACK` when nothing could be read.
 */
export async function gridDehazeLight(grid: SkImage, gw: number, gh: number): Promise<number> {
  const px = pixelBytes(
    await grid.readPixels(0, 0, {
      width: gw,
      height: gh,
      colorType: RGBA_8888,
      alphaType: UNPREMUL,
    }),
  );
  if (!px) return DEHAZE_LIGHT_FALLBACK;
  const vals = new Float64Array(gw * gh);
  for (let i = 0; i < vals.length; i += 1) vals[i] = px[i * 4]! / 255;
  return dehazeLight(vals);
}

/** Decoded brush / subject rasters, keyed by the brush PNG data URI or the subject `maskRef`. */
export interface AlphaSource {
  get(id: string): SkImage | null;
}

export interface PipelineSource {
  /** The (premultiplied) preview source as decoded. */
  image: SkImage;
  /** Changes when the source pixels change (a heal swaps the base). */
  id: string;
  /**
   * Already split straight colour (opaque) + alpha (grey). Tests pass the fixture's exact bytes:
   * a premultiplied decode cannot keep the colour of fully transparent pixels, which the
   * reference keeps and neighbourhood ops (blur, bilinear) read.
   */
  split?: { color: SkImage; alpha: SkImage };
}

export interface RenderOptions {
  maskView?: MaskView;
  viewLayerId?: string | null;
  /** Skip every layer (the "before" view keeps geometry, like the web's compare). */
  before?: boolean;
}

export interface Rendered {
  /** Premultiplied output shader in output pixel space. */
  shader: SkShader;
  width: number;
  height: number;
  /**
   * Disposes this render's own intermediates (not the pipeline's caches). Call it once nothing will
   * draw `shader` again (the canvas: after a newer picture has replaced this one on screen).
   */
  release: () => void;
}

type Effect = ReturnType<SkiaApi['RuntimeEffect']['Make']> & object;

/** One texel per pixel, owned by `scope`. */
const exact = (scope: Scope, img: SkImage): SkShader =>
  scope.own(img.makeShaderOptions(CLAMP, CLAMP, FILTER_NEAREST, MIP_NONE));

/** Uniform values in declaration order, filled by name (missing = 0). */
function uniforms(effect: Effect, values: Record<string, readonly number[] | number>): number[] {
  const out = new Array<number>(effect.getUniformFloatCount()).fill(0);
  for (let i = 0; i < effect.getUniformCount(); i += 1) {
    const v = values[effect.getUniformName(i)];
    if (v === undefined) continue;
    const slot = effect.getUniform(i).slot;
    const arr = typeof v === 'number' ? [v] : v;
    for (let k = 0; k < arr.length; k += 1) out[slot + k] = arr[k]!;
  }
  return out;
}

class Effects {
  private map = new Map<string, Effect>();
  constructor(private readonly api: SkiaApi) {}
  get(key: string, src: () => string): Effect {
    let e = this.map.get(key);
    if (!e) {
      const made = this.api.RuntimeEffect.Make(src());
      if (!made) throw new Error(`SkSL ${key} did not compile`);
      e = made;
      this.map.set(key, e);
    }
    return e;
  }
}

const effectsByApi = new WeakMap<object, Effects>();
const effectsFor = (api: SkiaApi) => {
  let e = effectsByApi.get(api);
  if (!e) {
    e = new Effects(api);
    effectsByApi.set(api, e);
  }
  return e;
};

/**
 * MA80: an LRU cache (cap `max`) that also drops what the last `keepCalls` pipeline calls (renders
 * and readbacks) did not use. Finished masks are keyed by mask + geometry + source, so every tick of
 * a crop / rotate / perspective drag makes new keys: under the plain cap-12 LRU the dead masks of the
 * previous geometries stayed alive (a full-preview texture each, about 32 MB at 8 MP), up to 12 of
 * them. A slider drag uses every mask of the doc on every call, so nothing it needs is dropped.
 * Entries an in-flight call looked up are never dropped (a render may still build a shader from
 * them after an await). Not the synced `KeyedCache` (web code, not edited here).
 */
export class RecentCache<V> {
  private map = new Map<string, { v: V; used: number }>();
  computes = 0;
  constructor(
    private readonly max: number,
    private readonly keepCalls: number,
    private readonly onEvict: (v: V) => void,
  ) {}

  get(key: string, make: () => V, call: number): V {
    const hit = this.map.get(key);
    if (hit) {
      this.map.delete(key);
      hit.used = Math.max(hit.used, call);
      this.map.set(key, hit);
      return hit.v;
    }
    const v = make();
    this.computes += 1;
    this.map.set(key, { v, used: call });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as string;
      this.onEvict(this.map.get(oldest)!.v);
      this.map.delete(oldest);
    }
    return v;
  }

  /**
   * Drop the entries last used before `call - keepCalls + 1`, but none used at or after
   * `protectFrom` (the oldest call still in flight).
   */
  sweep(call: number, protectFrom = Infinity): void {
    const before = Math.min(call - this.keepCalls + 1, protectFrom);
    for (const [k, e] of this.map) {
      if (e.used >= before) continue;
      this.onEvict(e.v);
      this.map.delete(k);
    }
  }

  clear(): void {
    for (const e of this.map.values()) this.onEvict(e.v);
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

/** MA80: masks unused for this many pipeline calls are released (see `RecentCache`). */
export const MASK_KEEP_CALLS = 4;

const IDENTITY: Geometry = {
  rotate: 0,
  flipH: false,
  flipV: false,
  perspective: null,
  crop: null,
  fill: 'transparent',
};

/**
 * One renderer per editor (per preview source). Holds the caches: the split source, the geometry
 * result, finished masks (LRU 12, like the web) and materialised detail inputs are rebuilt only
 * when their keys change, so a slider drag on an adjustment recomputes nothing but the chain.
 */
export class PhotoPipeline {
  private readonly fx: Effects;
  private split: { id: string; color: SkImage; alpha: SkImage; owned: boolean } | null = null;
  private geo: { key: string; color: SkImage; alpha: SkImage } | null = null;
  /**
   * Finished masks (keyed by mask + geometry + source, so a slider drag keeps hitting them); cap 12
   * like the web, and released once `MASK_KEEP_CALLS` calls have not used them (MA80).
   */
  private readonly masks = new RecentCache<SkImage>(12, MASK_KEEP_CALLS, (img) =>
    disposeNow([img]),
  );
  /**
   * Materialised detail inputs, keyed by everything upstream of the detail layer: a drag on an
   * upstream slider makes a new key per tick (a full-preview texture each, about 32 MB at 8 MP).
   * MA60 capped it at 2 on the GPU; MA80: with three detail layers (noise reduction + clarity +
   * dehaze) a cap of 2 missed on every render, re-baking all three inputs each time. Now 4 on the
   * GPU (6 off it, the web's), and an input is released once `MASK_KEEP_CALLS` calls have not used
   * it (the dead keys of an upstream drag go a few ticks later).
   */
  private readonly detail: RecentCache<SkImage>;
  /** Render scopes whose results may still be drawn; released by `Rendered.release` or `dispose`. */
  private readonly scopes = new Set<Scope>();
  /** MA80: pipeline calls (renders, readbacks) so far, and the ones still running. */
  private calls = 0;
  private readonly inFlight = new Set<number>();
  /** Counts mask computes (tests read it to prove the cache). */
  get maskComputes(): number {
    return this.masks.computes;
  }
  /** Counts detail-input bakes (MA80 tests: three detail layers must not re-bake per render). */
  get detailComputes(): number {
    return this.detail.computes;
  }

  /**
   * `gpu` (the phone): bakes on an offscreen GPU surface. On Skia 3 (Graphite) a GPU image is
   * shared by every canvas and thread, so the Skia 2 raster copy (`makeNonTextureImage`) is gone;
   * the readback (`readPixels`) draws on a GPU surface too, because a CPU raster canvas cannot
   * sample a GPU image. Tests use CPU rasters.
   */
  constructor(
    private readonly api: SkiaApi,
    private readonly alphas: AlphaSource = { get: () => null },
    private readonly opts: {
      gpu?: boolean;
      /** Mask feather: `exact` = the reference's Gaussian taps; `skia` = `ImageFilter.MakeBlur`. */
      feather?: 'exact' | 'skia';
    } = {},
  ) {
    this.fx = effectsFor(api);
    // Three detail layers need three inputs at once; the GPU keeps one spare (about 32 MB each).
    this.detail = new RecentCache<SkImage>(opts.gpu ? 4 : 6, MASK_KEEP_CALLS, (img) =>
      disposeNow([img]),
    );
  }

  /** Releases every GPU object the pipeline still owns (the editor unmounted). */
  dispose(): void {
    for (const s of this.scopes) s.release();
    this.scopes.clear();
    this.masks.clear();
    this.detail.clear();
    this.dropGeo();
    if (this.split) {
      // The test fixtures pass a ready split (`source.split`), which belongs to the caller.
      if (this.split.owned) disposeNow([this.split.color, this.split.alpha]);
      this.split = null;
    }
  }

  private dropGeo(): void {
    if (this.geo) disposeNow([this.geo.color, this.geo.alpha]);
    this.geo = null;
  }

  /** Forget cached masks (a brush or subject raster was decoded or replaced). */
  invalidateMasks(): void {
    this.masks.clear();
    this.detail.clear();
  }

  /**
   * MA80: release the caches nothing is computing with right now (the app went to the background).
   * What the picture on screen draws stays alive natively (Skia ref-counts it); the next render
   * rebuilds what it needs. Masks a running render looked up are kept.
   */
  trimCaches(): void {
    this.masks.sweep(Infinity, this.oldestInFlight());
    this.detail.sweep(Infinity, this.oldestInFlight());
  }

  private oldestInFlight(): number {
    let min = Infinity;
    for (const c of this.inFlight) min = Math.min(min, c);
    return min;
  }

  private surface(w: number, h: number): SkSurface {
    const s =
      (this.opts.gpu ? this.api.Surface.MakeOffscreen(w, h) : null) ??
      this.api.Surface.MakeRaster(w, h);
    if (!s) throw new Error(`surface ${w}x${h}`);
    return s;
  }

  /**
   * Draw `shader` into a fresh w×h surface (Src blend: no blending with the cleared surface) and
   * return its snapshot. The surface and the paint are disposed right away; the shader stays its
   * owner's; the image belongs to the caller (a cache, or `own()` for the render in progress).
   */
  private bake(shader: SkShader, w: number, h: number): SkImage {
    const s = this.surface(w, h);
    const paint = this.api.Paint();
    try {
      paint.setBlendMode(BLEND_SRC);
      paint.setShader(shader);
      s.getCanvas().drawRect(this.api.XYWHRect(0, 0, w, h), paint);
      s.flush();
      return s.makeImageSnapshot();
    } finally {
      disposeNow([paint, s]);
    }
  }

  /** `bake` whose image belongs to `scope` (a render's intermediates). */
  private bakeIn(scope: Scope, shader: SkShader, w: number, h: number): SkImage {
    return scope.own(this.bake(shader, w, h));
  }

  /** A runtime shader owned by `scope` (its children stay their owners'). */
  private run(
    scope: Scope,
    key: string,
    src: () => string,
    values: Record<string, readonly number[] | number>,
    children: SkShader[],
  ): SkShader {
    const e = this.fx.get(key, src);
    return scope.own(e.makeShaderWithChildren(uniforms(e, values), children));
  }

  private color(scope: Scope, c: 'black' | 'white'): SkShader {
    return scope.own(this.api.Shader.MakeColor(this.api.Color(c)));
  }

  private splitSource(source: PipelineSource) {
    if (this.split?.id === source.id) return this.split;
    if (this.split?.owned) disposeNow([this.split.color, this.split.alpha]);
    const w = source.image.width();
    const h = source.image.height();
    // The split's shaders die here; the two baked images are the pipeline's.
    const tmp = new Scope();
    let color: SkImage;
    let alpha: SkImage;
    try {
      const img = exact(tmp, source.image);
      color =
        source.split?.color ??
        this.bake(
          this.run(tmp, 'split', () => SPLIT_SKSL, { uOut: 0 }, [img]),
          w,
          h,
        );
      alpha =
        source.split?.alpha ??
        this.bake(
          this.run(tmp, 'split', () => SPLIT_SKSL, { uOut: 1 }, [img]),
          w,
          h,
        );
    } finally {
      tmp.release();
    }
    this.split = { id: source.id, color, alpha, owned: !source.split };
    this.dropGeo();
    this.masks.clear();
    this.detail.clear();
    return this.split;
  }

  /** The geometry-corrected straight colour + alpha (the source when the geometry is identity). */
  geometry(source: PipelineSource, g: Geometry): { color: SkImage; alpha: SkImage; key: string } {
    const s = this.splitSource(source);
    if (!hasGeometry(g)) return { color: s.color, alpha: s.alpha, key: `${source.id}|id` };
    const key = `${source.id}|${JSON.stringify(g)}`;
    if (this.geo?.key === key) return this.geo;
    this.dropGeo();
    const plan = planGeometry(g, s.color.width(), s.color.height());
    const pk = packGeometry(plan);
    const { width: w, height: h } = pk.size;
    const base = {
      uG0: pk.g0,
      uG1: pk.g1,
      uG2: pk.g2,
      uG3: pk.g3,
      uG4: pk.g4,
      uFill: [...pk.fillColor, 1],
    };
    const tmp = new Scope();
    let color: SkImage;
    let alpha: SkImage;
    try {
      const kids = [exact(tmp, s.color), exact(tmp, s.alpha)];
      const g5 = (c: number) => ({ ...base, uG5: [pk.g5[0], pk.g5[1], c, 0] });
      color = this.bake(
        this.run(tmp, 'geo', () => GEOMETRY_SKSL, g5(0), kids),
        w,
        h,
      );
      alpha = this.bake(
        this.run(tmp, 'geo', () => GEOMETRY_SKSL, g5(1), kids),
        w,
        h,
      );
    } finally {
      tmp.release();
    }
    this.geo = { key, color, alpha };
    return this.geo;
  }

  /**
   * Fold → feather → (lazy) invert/opacity. Returns the finished mask raster at the output size.
   * `space` (MM143, a version 2 document): the geometry plan its source-space components are
   * sampled through (the web's `computeMask(mask, image, space)`).
   */
  private computeMask(mask: Mask, image: SkImage, space: GeometryPlan | null): SkImage {
    // The fold / feather intermediates and every shader die with this call; only the finished
    // mask is cached.
    const tmp = new Scope();
    try {
      return this.computeMaskIn(mask, image, space, tmp);
    } finally {
      tmp.release();
    }
  }

  private computeMaskIn(
    mask: Mask,
    image: SkImage,
    space: GeometryPlan | null,
    tmp: Scope,
  ): SkImage {
    const w = image.width();
    const h = image.height();
    const src = exact(tmp, image);
    const geo = space ? packGeometry(space) : null;
    let prev: SkImage | null = null;
    for (const c of mask.components) {
      const pass = this.componentPass(tmp, c, prev, src, w, h, geo);
      if (pass) prev = tmp.own(pass);
    }
    if (!prev) prev = tmp.own(this.bake(this.color(tmp, 'black'), w, h));
    // σ on the mask space's long side: the source for a version 2 mask (as renderMaskCPU).
    const sigma = space
      ? featherSigma(mask.feather, space.w0, space.h0)
      : featherSigma(mask.feather, w, h);
    let m = prev;
    if (sigma >= 1e-3 && this.opts.feather === 'skia') {
      const s = tmp.own(this.surface(w, h));
      const paint = tmp.own(this.api.Paint());
      paint.setBlendMode(BLEND_SRC);
      paint.setImageFilter(tmp.own(this.api.ImageFilter.MakeBlur(sigma, sigma, CLAMP, null)));
      s.getCanvas().drawImage(prev, 0, 0, paint);
      s.flush();
      m = tmp.own(s.makeImageSnapshot());
      disposeNow([paint, s]);
    } else if (sigma >= 1e-3) {
      // Separable Gaussian on the folded mask: the taps and edge replication of `blurMask`.
      const common = { uSize: [w, h], uSigma: sigma, uOpacity: 1 };
      const four = (img: SkImage) => {
        const x = exact(tmp, img);
        return [x, x, x, x];
      };
      const hp = tmp.own(
        this.bake(
          this.run(
            tmp,
            'd:GAUSS_H',
            () => detailSksl('GAUSS_H'),
            { ...common, uDir: [1, 0], uMode: 1 },
            four(m),
          ),
          w,
          h,
        ),
      );
      m = tmp.own(
        this.bake(
          this.run(
            tmp,
            'd:GAUSS_V',
            () => detailSksl('GAUSS_V'),
            { ...common, uDir: [0, 1] },
            four(hp),
          ),
          w,
          h,
        ),
      );
    }
    return this.bake(
      this.run(
        tmp,
        'mfinish',
        () => MASK_FINISH_SKSL,
        { uInvert: mask.invert ? 1 : 0, uOpacity: mask.opacity },
        [exact(tmp, m)],
      ),
      w,
      h,
    );
  }

  private componentPass(
    tmp: Scope,
    c: MaskComponent,
    prev: SkImage | null,
    src: SkShader,
    w: number,
    h: number,
    geo: ReturnType<typeof packGeometry> | null,
  ): SkImage | null {
    const packed = packMaskComponent(c);
    let alpha: SkImage | null = null;
    if (packed.alpha) {
      alpha = this.alphas.get(
        packed.alpha.kind === 'brush' ? packed.alpha.png : packed.alpha.maskRef,
      );
      // Pixels not available: the component is skipped (as the CPU reference).
      if (!alpha) return null;
    }
    const kind: MaskPassKind =
      c.kind === 'brush' || c.kind === 'subject' ? 'alpha' : (c.kind as MaskPassKind);
    const lab = new Array<number>(MAX_GPU_COLOR_TARGETS * 4).fill(0);
    for (let i = 0; i < MAX_GPU_COLOR_TARGETS; i += 1) {
      lab[i * 4] = packed.lab[i * 3]!;
      lab[i * 4 + 1] = packed.lab[i * 3 + 1]!;
      lab[i * 4 + 2] = packed.lab[i * 3 + 2]!;
    }
    const black = this.color(tmp, 'black');
    const shader = this.run(
      tmp,
      `m:${kind}`,
      () => maskComponentSksl(kind),
      {
        uSize: [w, h],
        uMode: MODE_INDEX[c.mode],
        uFirst: prev ? 0 : 1,
        uM0: packed.m0,
        uM1: packed.m1,
        uLab: lab,
        uAlphaSize: alpha ? [alpha.width(), alpha.height()] : [1, 1],
        // MM143: source-space sampling through the geometry plan (version 2 documents).
        uSpace: geo ? 1 : 0,
        ...(geo
          ? { uG0: geo.g0, uG1: geo.g1, uG2: geo.g2, uG3: geo.g3, uG4: geo.g4, uG5: geo.g5 }
          : {}),
      },
      [src, prev ? exact(tmp, prev) : black, alpha ? exact(tmp, alpha) : black],
    );
    return this.bake(shader, w, h);
  }

  /**
   * The finished mask raster of a mask on this image (cached), or null for an empty mask. `space`:
   * the plan a version 2 document's masks are sampled through (`maskSpacePlan`), null for version
   * 1 or an identity geometry; `version` keys the cache like the web's `maskCacheKey`.
   */
  maskImage(
    mask: Mask | null,
    geometry: Geometry,
    sourceId: string,
    image: SkImage,
    call = this.calls,
    space: GeometryPlan | null = null,
    version = 1,
  ): SkImage | null {
    if (!mask || mask.components.length === 0) return null;
    const key = maskCacheKey(mask, geometry, sourceId, version);
    return this.masks.get(key, () => this.computeMask(mask, image, space), call);
  }

  /** Run a detail layer over the materialised `input` (straight colour). */
  private async runDetail(
    scope: Scope,
    plan: DetailPlan,
    input: SkImage,
    layer: AdjustmentLayer,
    mask: SkImage | null,
  ): Promise<SkShader> {
    const w = input.width();
    const h = input.height();
    // Every shader below belongs to the render's scope (the returned one included).
    const inp = exact(scope, input);
    const ones = this.color(scope, 'white');
    const m = mask ? exact(scope, mask) : ones;
    const common = {
      uSize: [w, h],
      uOpacity: layer.opacity,
      uBlend: BLEND_INDEX[layer.blend],
      uHasMask: mask ? 1 : 0,
    };
    const pass = (
      name: DetailPass,
      values: Record<string, readonly number[] | number>,
      prev: SkShader = ones,
      input: SkShader = inp,
      aux: SkShader = ones,
    ) =>
      this.run(scope, `d:${name}`, () => detailSksl(name), { ...common, ...values }, [
        input,
        prev,
        m,
        aux,
      ]);
    switch (plan.kind) {
      case 'unsharp': {
        const a = this.bakeIn(
          scope,
          pass('GAUSS_H', { uDir: [1, 0], uSigma: plan.sigma, uMode: 0 }),
          w,
          h,
        );
        return pass(
          'UNSHARP_V',
          {
            uDir: [0, 1],
            uSigma: plan.sigma,
            uP0: [plan.gain, plan.mid ? 1 : 0, plan.threshold, 0],
          },
          exact(scope, a),
        );
      }
      case 'blur': {
        const a = this.bakeIn(
          scope,
          pass('GAUSS_H', { uDir: [1, 0], uSigma: plan.sigma, uMode: 1 }),
          w,
          h,
        );
        return pass('BLUR_V', { uDir: [0, 1], uSigma: plan.sigma }, exact(scope, a));
      }
      case 'nr': {
        const p = [plan.sigmaS, plan.sigmaR, plan.chroma, plan.luma ? 1 : 0];
        const l = this.bakeIn(scope, pass('NR_L', {}), w, h);
        const ab = this.bakeIn(scope, pass('NR_AB', {}), w, h);
        const bil = this.bakeIn(scope, pass('NR_BIL', { uP0: p }, ones, exact(scope, l)), w, h);
        const abH = this.bakeIn(scope, pass('NR_AB_H', { uP0: p }, ones, exact(scope, ab)), w, h);
        return pass('NR_FIN', { uP0: p }, exact(scope, bil), inp, exact(scope, abH));
      }
      case 'dehaze': {
        const darkH = this.bakeIn(scope, pass('DARK_H', {}), w, h);
        const light = await this.dehazeLight(scope, darkH, w, h, common);
        return pass('DEHAZE', { uP0: [plan.amount, light, 0, 0] }, exact(scope, darkH));
      }
      case 'vignette':
        return pass('VIGNETTE', {
          uP0: [plan.amount, plan.midpoint, plan.roundness, plan.feather],
          uP1: [plan.highlights, 0, 0, 0],
        });
      case 'grain':
        return pass('GRAIN', {
          uP0: [plan.amount, plan.size, plan.roughness, 0],
          uSeed: seedLimbs(plan.seed),
          uSeed2: seedLimbs(saltedSeed(plan.seed)),
        });
    }
  }

  /**
   * Atmospheric light: the 99.5th percentile of the dark channel. Images up to the grid's pixel
   * count use every pixel (= `colorMath.dehaze`); larger ones a DEHAZE_GRID² sample like the web
   * preview (design §5.4 approximation).
   */
  private async dehazeLight(
    scope: Scope,
    darkH: SkImage,
    w: number,
    h: number,
    common: Record<string, unknown>,
  ): Promise<number> {
    const full = w * h <= 512 * 512;
    const gw = full ? w : DEHAZE_GRID;
    const gh = full ? h : DEHAZE_GRID;
    const dark = exact(scope, darkH);
    const grid = this.bakeIn(
      scope,
      this.run(
        scope,
        'd:DARK_V',
        () => detailSksl('DARK_V'),
        { ...(common as object), uP0: [w / gw, h / gh, 0, 0] },
        [dark, dark, dark, dark],
      ),
      gw,
      gh,
    );
    return gridDehazeLight(grid, gw, gh);
  }

  /** The whole document as one premultiplied shader at the geometry-corrected size. */
  async render(
    source: PipelineSource,
    doc: RenderDoc,
    opts: RenderOptions = {},
  ): Promise<Rendered> {
    const scope = new Scope();
    this.scopes.add(scope);
    const release = () => {
      scope.release();
      this.scopes.delete(scope);
    };
    this.calls += 1;
    const call = this.calls;
    this.inFlight.add(call);
    try {
      return { ...(await this.renderBody(scope, source, doc, opts, call)), release };
    } catch (e) {
      release();
      throw e;
    } finally {
      this.inFlight.delete(call);
      // MA80: masks of earlier geometries (a crop / perspective drag) and detail inputs of earlier
      // upstream values go once unused for a while.
      this.masks.sweep(this.calls, this.oldestInFlight());
      this.detail.sweep(this.calls, this.oldestInFlight());
    }
  }

  private async renderBody(
    scope: Scope,
    source: PipelineSource,
    doc: RenderDoc,
    opts: RenderOptions,
    call: number,
  ): Promise<Omit<Rendered, 'release'>> {
    const geometry = doc.geometry ?? IDENTITY;
    const g = this.geometry(source, geometry);
    const w = g.color.width();
    const h = g.color.height();
    // MM143: a version 2 document's masks live in source space, sampled through the geometry plan
    // of the preview source (the web's `maskSpacePlan(doc, texW, texH)`); null = the output frame.
    const sourceImage = this.splitSource(source).color;
    const space = maskSpacePlan(
      { version: doc.version, geometry },
      sourceImage.width(),
      sourceImage.height(),
    );
    const version = doc.version ?? 1;
    // Adjustment layers only: the phone refuses docs with text layers (MM221 decision 2).
    const layers = opts.before
      ? []
      : adjustmentLayers(doc.layers).filter((l) => l.enabled && l.opacity > 0);
    const maskOf = new Map<AdjustmentLayer, SkImage | null>();
    for (const l of layers)
      maskOf.set(
        l,
        this.maskImage(
          resolveLayerMask(doc, l),
          geometry,
          source.id,
          g.color,
          call,
          space,
          version,
        ),
      );

    let cur: SkShader = exact(scope, g.color);
    let curImage: SkImage | null = g.color;
    let chainKey = g.key;
    let run: AdjustmentLayer[] = [];
    const flush = () => {
      if (run.length === 0) return;
      cur = chainShaders(
        this.api,
        cur,
        run,
        (l) => {
          const m = maskOf.get(l);
          return m ? exact(scope, m) : null;
        },
        (o) => scope.own(o),
      );
      chainKey += `|${run.map((l) => JSON.stringify(l)).join(',')}`;
      curImage = null;
      run = [];
    };
    for (const layer of layers) {
      if (!isDetailType(layer.type)) {
        run.push(layer);
        continue;
      }
      flush();
      const plan = planDetail(layer, w, h);
      if (!plan) continue;
      const shaderIn = cur;
      // The detail cache owns the input; a render that is still on screen holds a reference to it
      // through its shader, so an eviction must not free it while drawn: the scope retains it
      // (Skia ref-counts the texture; `dispose()` drops one wrapper reference, see lifetime.ts).
      const input: SkImage =
        curImage ?? this.detail.get(chainKey, () => this.bake(shaderIn, w, h), call);
      cur = await this.runDetail(scope, plan, input, layer, maskOf.get(layer) ?? null);
      chainKey += `|${JSON.stringify(layer)}`;
      curImage = null;
    }
    flush();

    if (opts.maskView && opts.maskView !== 'off' && opts.viewLayerId) {
      const layer = doc.layers.find((l) => l.id === opts.viewLayerId);
      const m = layer
        ? this.maskImage(
            resolveLayerMask(doc, layer),
            geometry,
            source.id,
            g.color,
            call,
            space,
            version,
          )
        : null;
      if (m)
        cur = this.run(
          scope,
          'mview',
          () => MASK_VIEW_SKSL,
          { uView: opts.maskView === 'overlay' ? 1 : 2 },
          [cur, exact(scope, m)],
        );
    }
    const shader = this.run(scope, 'join', () => JOIN_SKSL, {}, [cur, exact(scope, g.alpha)]);
    return { shader, width: w, height: h };
  }

  /** Render to an RGBA8 raster (unpremultiplied) at `width`×`height` (default: output size). */
  async readPixels(
    source: PipelineSource,
    doc: RenderDoc,
    opts: RenderOptions & { width?: number; height?: number } = {},
  ): Promise<{ pixels: Uint8Array; width: number; height: number } | null> {
    const r = await this.render(source, doc, opts);
    const tmp = new Scope();
    try {
      const w = opts.width ?? r.width;
      const h = opts.height ?? r.height;
      const s = tmp.own(
        (this.opts.gpu ? this.api.Surface.MakeOffscreen(w, h) : null) ??
          this.api.Surface.MakeRaster(w, h),
      );
      if (!s) return null;
      const canvas = s.getCanvas();
      canvas.scale(w / r.width, h / r.height);
      const paint = tmp.own(this.api.Paint());
      paint.setShader(r.shader);
      canvas.drawRect(this.api.XYWHRect(0, 0, r.width, r.height), paint);
      s.flush();
      const snap = tmp.own(s.makeImageSnapshot());
      const px = pixelBytes(
        await snap.readPixels(0, 0, {
          width: w,
          height: h,
          colorType: RGBA_8888,
          alphaType: UNPREMUL,
        }),
      );
      return px ? { pixels: px, width: w, height: h } : null;
    } finally {
      // The readback is done with the render: its intermediates and the readback surface go now.
      tmp.release();
      r.release();
    }
  }
}
