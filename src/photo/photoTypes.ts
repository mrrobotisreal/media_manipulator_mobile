// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/photoTypes.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
import { z } from 'zod';

/**
 * `PhotoDoc` v1: the photo editor's document (code name `photo`, design
 * `docs/design/PHOTO_EDITOR.md` §4–§5, ADR-0017).
 *
 * THE cross-side contract: the Go sanitizer (`internal/photo`, MM95) mirrors
 * these schemas and both sides are tested against the same fixture documents
 * (`lib/photo/fixtures/docs/*.json`, see `fixtures/README.md`).
 *
 * Version 2 (MM143) changes one thing: every mask is in SOURCE-IMAGE space
 * (gradient points, radial centre/radii/angle, brush rasters and subject masks
 * are normalised to `source`, before `geometry`), so a mask stays on the
 * picture through rotate, straighten, flip, perspective and crop. Version 1
 * masks are in the geometry-corrected frame; every renderer still draws them
 * that way, and the editor converts a version 1 document when it opens it
 * (`upgradePhotoDoc` in `geometryOps.ts`). New documents are version 2.
 *
 * ADDITIVE-ONLY from v1 on (ADR-0004 rule): new fields are optional, nothing
 * is renamed, an unknown `version` is refused and every object PASSES UNKNOWN
 * KEYS THROUGH, so a newer document keeps its newer fields through an older
 * build. Parsing fills every default, so the canonical form (below) has every
 * known field present: nullable fields as `null`, optional fields absent.
 *
 * Canonical JSON (`canonicalPhotoDoc`): compact, keys sorted by code point at
 * every depth, `-0` written `0`, no HTML escaping. Fixture files are the
 * canonical bytes plus exactly one trailing newline.
 */

export const PHOTO_MAX_DOC_BYTES = 8 * 1024 * 1024;
export const PHOTO_MAX_LAYERS = 64;
export const PHOTO_MAX_MASK_COMPONENTS = 16;
export const PHOTO_MAX_BRUSH_PX = 1024;
export const PHOTO_MAX_BRUSH_PNG_BYTES = 524_288;
export const PHOTO_MAX_LUT_SIZE = 65;
export const PHOTO_MAX_LUT_BYTES = 1024 * 1024;
export const PHOTO_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
/** The version new documents get (MM143: masks in source-image space). */
export const PHOTO_DOC_VERSION = 2;
export const PHOTO_DOC_VERSIONS = [1, 2] as const;
export type PhotoDocVersion = (typeof PHOTO_DOC_VERSIONS)[number];

function obj<T extends z.ZodRawShape>(shape: T): z.ZodObject<T> {
  return z.object(shape).passthrough() as unknown as z.ZodObject<T>;
}

const num = z.number().finite();
const clampTo = (min: number, max: number, int: boolean) => (v: unknown) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v;
  const x = int ? Math.floor(v + 0.5) : v;
  const c = x < min ? min : x > max ? max : x;
  return c === 0 ? 0 : c;
};
/**
 * A bounded number with its default. Like the Go sanitizer, out-of-range
 * values CLAMP (never refuse) so both sides produce the same canonical bytes
 * (MM95 README "Notes for the UI port"); non-numbers are refused.
 */
const rng = (min: number, max: number, def: number) =>
  z.preprocess(clampTo(min, max, false), num.min(min).max(max)).default(def) as unknown as z.ZodDefault<z.ZodNumber>;
const int = (min: number, max: number, def: number) =>
  z.preprocess(clampTo(min, max, true), num.int().min(min).max(max)).default(def) as unknown as z.ZodDefault<z.ZodNumber>;
const unit = z.preprocess(clampTo(0, 1, false), num.min(0).max(1)) as unknown as z.ZodNumber;
const pct = (def = 0) => rng(-100, 100, def);
const HEX = /^#[0-9A-Fa-f]{6}$/;
const hex = (def: string) => z.string().regex(HEX).transform((v) => v.toLowerCase()).default(def);

export const photoIdSchema = z.string().regex(PHOTO_ID_PATTERN);

// ---------------------------------------------------------------------------
// Adjustment params (design §5.1)
// ---------------------------------------------------------------------------

export const exposureParams = obj({ ev: rng(-5, 5, 0), offset: rng(-0.5, 0.5, 0), gamma: rng(0.1, 10, 1) });
export const brightnessContrastParams = obj({ brightness: pct(), contrast: pct() });
export const toneParams = obj({ highlights: pct(), shadows: pct(), whites: pct(), blacks: pct() });

export const levelsChannelSchema = obj({
  inBlack: rng(0, 1, 0),
  inWhite: rng(0, 1, 1),
  gamma: rng(0.1, 10, 1),
  outBlack: rng(0, 1, 0),
  outWhite: rng(0, 1, 1),
});
export const LEVELS_CHANNELS = ['master', 'r', 'g', 'b'] as const;
export type LevelsChannel = (typeof LEVELS_CHANNELS)[number];
export const levelsParams = obj({
  master: levelsChannelSchema.default({}),
  r: levelsChannelSchema.default({}),
  g: levelsChannelSchema.default({}),
  b: levelsChannelSchema.default({}),
});

export const curvePointSchema = obj({ x: unit, y: unit });
export type CurvePoint = { x: number; y: number };
const identityPoints = () => [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
];
export const curveSchema = obj({
  points: z
    .array(curvePointSchema)
    .min(2)
    .max(16)
    .refine((p) => p.every((q, i) => i === 0 || q.x > p[i - 1].x), { message: 'curve x must be strictly increasing' })
    .default(identityPoints),
});
export const curvesParams = obj({
  master: curveSchema.default({}),
  r: curveSchema.default({}),
  g: curveSchema.default({}),
  b: curveSchema.default({}),
});

export const whiteBalanceParams = obj({ temperature: pct(), tint: pct() });
export const vibranceSaturationParams = obj({ vibrance: pct(), saturation: pct() });

export const hslAdjustSchema = obj({ hue: rng(-180, 180, 0), saturation: pct(), lightness: pct() });
export const hslRangeSchema = obj({
  id: photoIdSchema,
  name: z.string().max(80).optional(),
  center: rng(0, 360, 0),
  width: rng(10, 120, 30),
  feather: rng(0, 90, 30),
  hue: rng(-180, 180, 0),
  saturation: pct(),
  lightness: pct(),
});
export type HslRange = z.infer<typeof hslRangeSchema>;
export const HSL_RANGE_IDS = ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas'] as const;
export const defaultHslRanges = (): HslRange[] =>
  HSL_RANGE_IDS.map((id, i) => ({ id, center: i * 60, width: 30, feather: 30, hue: 0, saturation: 0, lightness: 0 }));
export const hslParams = obj({
  master: hslAdjustSchema.default({}),
  ranges: z.array(hslRangeSchema).max(32).default(defaultHslRanges),
});

const rgbShift = obj({ r: pct(), g: pct(), b: pct() });
export const colorBalanceParams = obj({
  shadows: rgbShift.default({}),
  midtones: rgbShift.default({}),
  highlights: rgbShift.default({}),
  preserveLuminosity: z.boolean().default(true),
});

export const blackWhiteTintSchema = obj({ hue: rng(0, 360, 0), saturation: rng(0, 100, 0) });
const bw = (def: number) => rng(-200, 300, def);
export const blackWhiteParams = obj({
  reds: bw(40),
  yellows: bw(60),
  greens: bw(40),
  cyans: bw(60),
  blues: bw(20),
  magentas: bw(80),
  tint: blackWhiteTintSchema.nullable().default(null),
});

const mixRow = (r: number, g: number, b: number) =>
  obj({
    r: rng(-200, 200, r),
    g: rng(-200, 200, g),
    b: rng(-200, 200, b),
    constant: rng(-200, 200, 0),
  });
export const channelMixerParams = obj({
  r: mixRow(100, 0, 0).default({}),
  g: mixRow(0, 100, 0).default({}),
  b: mixRow(0, 0, 100).default({}),
  monochrome: z.boolean().default(false),
});

export const PHOTO_FILTER_WARMING = '#ec8a00';
export const photoFilterParams = obj({
  color: hex(PHOTO_FILTER_WARMING),
  density: rng(0, 100, 25),
  preserveLuminosity: z.boolean().default(true),
});

const toneEnd = obj({ hue: rng(0, 360, 0), saturation: rng(0, 100, 0) });
export const splitToneParams = obj({
  shadows: toneEnd.default({}),
  highlights: toneEnd.default({}),
  balance: pct(),
});

const cubeText = z
  .string()
  .max(PHOTO_MAX_LUT_BYTES)
  .refine(
    (t) => {
      if (t === '') return true;
      const m = /^\s*LUT_3D_SIZE\s+(\d+)\s*$/m.exec(t);
      return !!m && Number(m[1]) >= 2 && Number(m[1]) <= PHOTO_MAX_LUT_SIZE;
    },
    { message: 'lut cube needs LUT_3D_SIZE 2..65' },
  )
  .default('');
export const lutParams = obj({
  cube: cubeText,
  intensity: rng(0, 1, 1),
});

export const emptyParams = obj({});
export const posterizeParams = obj({ levels: int(2, 255, 4) });
export const thresholdParams = obj({ level: rng(0, 1, 0.5) });
export const gammaParams = obj({ gamma: rng(0.1, 10, 1) });

// Additive types: `redEye` is a rung-1 colour op used inside a mask (MM98 UI);
// the rung-4 detail ops (design §5.4) are modelled so documents round-trip and
// are rendered by MM99 (the MM97 reference renderer passes them through).
export const sharpenParams = obj({ amount: rng(0, 500, 100), radius: rng(0.1, 50, 1), threshold: rng(0, 255, 0) });
export const blurParams = obj({ radius: rng(0, 100, 0) });
export const noiseReductionParams = obj({ luminance: rng(0, 100, 0), color: rng(0, 100, 0) });
export const amountParams = obj({ amount: pct() });
export const vignetteParams = obj({
  amount: pct(),
  midpoint: rng(0, 100, 50),
  roundness: pct(),
  feather: rng(0, 100, 50),
  highlights: rng(0, 100, 0),
});
export const grainParams = obj({ amount: rng(0, 100, 0), size: rng(1, 3, 1), roughness: rng(0, 100, 50), seed: int(0, 4294967295, 0) });

// ---------------------------------------------------------------------------
// Masks (design §4, §5.2; rendered by MM98, modelled here so documents round-trip)
// ---------------------------------------------------------------------------

const point = obj({ x: rng(-1, 2, 0), y: rng(-1, 2, 0) });
const mode = z.enum(['add', 'subtract', 'intersect']).default('add');
export const BRUSH_PNG_PATTERN = /^data:image\/png;base64,[A-Za-z0-9+/=]*$/;
export const maskComponentSchema = z.discriminatedUnion('kind', [
  obj({
    kind: z.literal('gradient'),
    mode,
    from: point.default({ x: 0.5, y: 0.3 }),
    to: point.default({ x: 0.5, y: 0.7 }),
    feather: rng(0, 1, 0),
  }),
  obj({
    kind: z.literal('radial'),
    mode,
    center: point.default({ x: 0.5, y: 0.5 }),
    rx: rng(0, 2, 0.3),
    ry: rng(0, 2, 0.3),
    rotate: rng(-180, 180, 0),
    feather: rng(0, 1, 0.5),
  }),
  obj({
    kind: z.literal('brush'),
    mode,
    png: z.string().max(Math.ceil((PHOTO_MAX_BRUSH_PNG_BYTES * 4) / 3) + 64).regex(BRUSH_PNG_PATTERN),
    width: z.number().int().min(1).max(PHOTO_MAX_BRUSH_PX),
    height: z.number().int().min(1).max(PHOTO_MAX_BRUSH_PX),
  }),
  obj({
    kind: z.literal('luminosity'),
    mode,
    lo: rng(0, 1, 0),
    hi: rng(0, 1, 1),
    feather: rng(0, 1, 0.1),
  }),
  obj({
    kind: z.literal('colorRange'),
    mode,
    colors: z.array(obj({ r: int(0, 255, 0), g: int(0, 255, 0), b: int(0, 255, 0) })).max(16).default([]),
    fuzziness: rng(0, 100, 40),
  }),
  obj({
    kind: z.literal('subject'),
    mode,
    maskRef: z.string().regex(/^masks\/[A-Za-z0-9_-]{1,40}\.png$/),
    invert: z.boolean().default(false),
  }),
]);
export type MaskComponent = z.infer<typeof maskComponentSchema>;

export const maskSchema = obj({
  components: z.array(maskComponentSchema).max(PHOTO_MAX_MASK_COMPONENTS).default([]),
  feather: rng(0, 100, 0),
  invert: z.boolean().default(false),
  opacity: unit.default(1),
});
export type Mask = z.infer<typeof maskSchema>;

/** Masks of a version 2 document live in source-image space (MM143). */
export const masksInSourceSpace = (doc: { version?: number }): boolean => doc.version === 2;

/**
 * A reference to a named mask in `doc.masks` (MM98 decision D3, additive):
 * several layers can share one mask. Both forms are valid on `layer.mask`.
 */
export const maskRefSchema = obj({ ref: photoIdSchema });
export type MaskRef = { ref: string };
export type LayerMask = Mask | MaskRef;
export const layerMaskSchema = z.union([maskRefSchema, maskSchema]);
export const PHOTO_MAX_NAMED_MASKS = 64;
export const isMaskRef = (m: LayerMask | null | undefined): m is MaskRef =>
  !!m && typeof (m as MaskRef).ref === 'string';

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

export const BLEND_MODES = ['normal', 'luminosity', 'color'] as const;
export type BlendMode = (typeof BLEND_MODES)[number];

/** Layer type → params schema; the single table every consumer keys off. */
export const LAYER_PARAMS = {
  exposure: exposureParams,
  brightnessContrast: brightnessContrastParams,
  tone: toneParams,
  levels: levelsParams,
  curves: curvesParams,
  whiteBalance: whiteBalanceParams,
  vibranceSaturation: vibranceSaturationParams,
  hsl: hslParams,
  colorBalance: colorBalanceParams,
  blackWhite: blackWhiteParams,
  channelMixer: channelMixerParams,
  photoFilter: photoFilterParams,
  splitTone: splitToneParams,
  lut: lutParams,
  invert: emptyParams,
  posterize: posterizeParams,
  threshold: thresholdParams,
  gamma: gammaParams,
  redEye: emptyParams,
  sharpen: sharpenParams,
  blur: blurParams,
  noiseReduction: noiseReductionParams,
  clarity: amountParams,
  texture: amountParams,
  dehaze: amountParams,
  vignette: vignetteParams,
  grain: grainParams,
} as const;
export type LayerType = keyof typeof LAYER_PARAMS;
export const LAYER_TYPES = Object.keys(LAYER_PARAMS) as LayerType[];

const layerBase = {
  id: photoIdSchema,
  name: z.string().max(80).optional(),
  /** MM99: preset group header the layers panel collapses on; absent when unset. */
  group: z.string().max(80).optional(),
  enabled: z.boolean().default(true),
  opacity: unit.default(1),
  blend: z.enum(BLEND_MODES).default('normal'),
  mask: layerMaskSchema.nullable().default(null),
};

function layerOf(type: LayerType) {
  return obj({ ...layerBase, type: z.literal(type), params: (LAYER_PARAMS[type] as z.ZodTypeAny).default({}) });
}

type ParamsOf<K extends LayerType> = z.infer<(typeof LAYER_PARAMS)[K]>;
type LayerCommon = {
  id: string;
  name?: string;
  group?: string;
  enabled: boolean;
  opacity: number;
  blend: BlendMode;
  mask: LayerMask | null;
  /** Never present on an adjustment layer (MM221: `kind` marks a content layer). */
  kind?: never;
};
export type AdjustmentLayer = {
  [K in LayerType]: LayerCommon & { type: K; params: ParamsOf<K> };
}[LayerType];
export type LayerOf<K extends LayerType> = Extract<AdjustmentLayer, { type: K }>;

export const layerSchema = z.discriminatedUnion(
  'type',
  LAYER_TYPES.map(layerOf) as unknown as [ReturnType<typeof layerOf>, ReturnType<typeof layerOf>, ...ReturnType<typeof layerOf>[]],
) as unknown as z.ZodType<AdjustmentLayer, z.ZodTypeDef, unknown>;

// ---------------------------------------------------------------------------
// Content layers (MM221, design APERTURE_CONTENT_LAYERS.md §5-§6, ADR-0025).
// A content layer is an entry of the same `layers` array discriminated by
// `kind` (adjustment layers keep `type` and never have `kind`). Its box is
// normalised to the output (centre x/y and w/h as fractions of the output
// width/height, rotate in degrees about the centre); every other length is
// in units of OUTPUT HEIGHT ("H units"), so batch and presets carry it.
// Text is shaped once in the browser (`lib/photo/text/`) and stored as glyph
// outlines in `shaped`; every renderer only fills those paths.
// ---------------------------------------------------------------------------

export const CONTENT_BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay'] as const;
export type ContentBlendMode = (typeof CONTENT_BLEND_MODES)[number];
export const CONTENT_KINDS = ['text', 'shape'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];
/** Hard ceiling of content layers per doc; the plan cap is `photoContentLayers` on /api/tiers (never a literal in UI copy). */
export const PHOTO_MAX_CONTENT_LAYERS = 32;
export const TEXT_MAX_CHARS = 2000;
export const TEXT_MAX_LINES = 20;
export const SHAPED_MAX_BYTES = 1024 * 1024;
export const SHAPED_MAX_GLYPHS = 2000;
export const SHAPED_MAX_ITEMS = 4000;
export const SHAPED_MAX_RUNS = 256;
export const SHAPED_MAX_FONTS = 8;
export const SHAPED_MAX_BG = 20;
export const SHAPED_GLYPH_KEY = /^\d{1,2}:\d{1,6}$/;

/**
 * The text families: Darkroom's caption catalogue (internal/models/studio_captions_catalog.go),
 * in picker order, with whether a 700 file ships. Pinned against the API by
 * lib/photo/text/fontManifest.test.ts. No synthetic bold, no italic.
 */
export const PHOTO_TEXT_FAMILIES: readonly { family: string; bold: boolean }[] = [
  { family: 'Inter', bold: true },
  { family: 'Noto Sans', bold: true },
  { family: 'Open Sans', bold: true },
  { family: 'Montserrat', bold: true },
  { family: 'Poppins', bold: true },
  { family: 'Raleway', bold: true },
  { family: 'DejaVu Sans', bold: true },
  { family: 'Oswald', bold: true },
  { family: 'Bebas Neue', bold: false },
  { family: 'Anton', bold: false },
  { family: 'Bangers', bold: false },
  { family: 'Titan One', bold: false },
  { family: 'Lilita One', bold: false },
  { family: 'Bowlby One', bold: false },
  { family: 'Rubik Mono One', bold: false },
  { family: 'Russo One', bold: false },
  { family: 'Playfair Display', bold: true },
  { family: 'Merriweather', bold: true },
  { family: 'Lora', bold: true },
  { family: 'JetBrains Mono', bold: true },
  { family: 'Space Mono', bold: true },
  { family: 'Dancing Script', bold: true },
  { family: 'Pacifico', bold: false },
  { family: 'Noto Sans Hebrew', bold: true },
  { family: 'Noto Sans Arabic', bold: true },
  { family: 'Noto Sans SC', bold: false },
  { family: 'Noto Sans KR', bold: false },
];
export const PHOTO_TEXT_DEFAULT_FAMILY = 'Inter';
const familyBold = (f: string) => PHOTO_TEXT_FAMILIES.find((x) => x.family === f)?.bold ?? false;

/** One SVG-style path command list: [MLQCZ] with exactly 2/2/4/6/0 numbers, numbers -?d{1,6}(.d{1,2})?, `,` or ` ` between. */
const PATH_NUMBER = /^-?\d{1,6}(\.\d{1,2})?$/;
const PATH_ARITY: Record<string, number> = { M: 2, L: 2, Q: 4, C: 6, Z: 0 };
export function validGlyphPath(d: string): boolean {
  if (d.length > SHAPED_MAX_BYTES) return false;
  let i = 0;
  while (i < d.length) {
    const cmd = d[i];
    const n = PATH_ARITY[cmd];
    if (n === undefined) return false;
    i += 1;
    let j = i;
    while (j < d.length && PATH_ARITY[d[j]] === undefined) j += 1;
    const body = d.slice(i, j);
    const nums = body === '' ? [] : body.split(/[ ,]/);
    if (nums.length !== n || !nums.every((x) => PATH_NUMBER.test(x))) return false;
    i = j;
  }
  return true;
}

const box = obj({ x: rng(-1, 2, 0.5), y: rng(-1, 2, 0.5), w: rng(0.001, 4, 0.6), h: rng(0.001, 4, 0.12), rotate: rng(-180, 180, 0) });
export type ContentBox = { x: number; y: number; w: number; h: number; rotate: number };

const textParamsShape = {
  text: z.string().max(TEXT_MAX_CHARS).refine((t) => t.split('\n').length <= TEXT_MAX_LINES, { message: `more than ${TEXT_MAX_LINES} lines` }).default(''),
  /** Unknown families clamp to the default (as the Go sanitizer does). */
  family: z.string().max(80).transform((f) => (PHOTO_TEXT_FAMILIES.some((x) => x.family === f) ? f : PHOTO_TEXT_DEFAULT_FAMILY)).default(PHOTO_TEXT_DEFAULT_FAMILY),
  weight: z.preprocess((v) => (typeof v === 'number' && Number.isFinite(v) ? (v >= 550 ? 700 : 400) : v), z.union([z.literal(400), z.literal(700)])).default(400),
  size: rng(0.005, 0.5, 0.06),
  lineHeight: rng(0.8, 3, 1.2),
  letterSpacing: rng(-0.1, 0.5, 0),
  align: z.enum(['left', 'center', 'right']).default('center'),
  vAlign: z.enum(['top', 'middle', 'bottom']).default('middle'),
  wrap: z.enum(['box', 'none']).default('box'),
  fill: obj({ color: hex('#ffffff'), alpha: unit.default(1) }).default({}),
  outline: obj({ color: hex('#000000'), alpha: unit.default(1), width: rng(0, 0.02, 0.004) }).nullable().default(null),
  shadow: obj({ color: hex('#000000'), alpha: unit.default(0.6), dx: rng(-0.1, 0.1, 0.004), dy: rng(-0.1, 0.1, 0.004), blur: rng(0, 0.02, 0.004) })
    .nullable()
    .default(null),
  background: obj({ color: hex('#000000'), alpha: unit.default(0.6), padding: rng(0, 0.2, 0.02), radius: rng(0, 0.5, 0.2), mode: z.enum(['block', 'line']).default('block') })
    .nullable()
    .default(null),
  uppercase: z.boolean().default(false),
};
export const textParamsSchema = obj(textParamsShape).transform((p) => (p.weight === 700 && !familyBold(p.family) ? { ...p, weight: 400 as const } : p));
export type TextParams = z.infer<typeof textParamsSchema>;

const shapedNum = z.number().finite();
export const shapedTextSchema = obj({
  /** Shaping format version (not the doc version). */
  v: z.literal(1),
  /** sha256-16 of params + font hashes + shaper version: stale when it no longer matches. */
  key: z.string().regex(/^[0-9a-f]{16}$/),
  fonts: z
    .array(obj({ family: z.string().max(80), weight: z.union([z.literal(400), z.literal(700)]), sha256: z.string().regex(/^[0-9a-f]{64}$/), upem: z.number().int().min(16).max(16384) }))
    .min(1)
    .max(SHAPED_MAX_FONTS),
  /** Where the stored positions hang in the box: -1 left/top edge, 0 centre, 1 right/bottom edge. */
  anchor: obj({ x: z.number().int().min(-1).max(1), y: z.number().int().min(-1).max(1) }),
  /** Outlines in font units (y up), key `<fontIdx>:<glyphId>`. */
  glyphs: z.record(z.string().regex(SHAPED_GLYPH_KEY), z.string().refine(validGlyphPath, { message: 'bad glyph path' })),
  /** Placed glyph runs (one per line segment of one font and direction), in visual order. */
  runs: z
    .array(
      obj({
        font: z.number().int().min(0).max(SHAPED_MAX_FONTS - 1),
        size: shapedNum.min(0).max(1),
        /** Run origin in H units from the anchor (y down, the baseline). */
        x0: shapedNum,
        y0: shapedNum,
        /** [glyphKey, dx, dy]: pen origin of each glyph in H units from the run origin. */
        items: z.array(z.tuple([z.string().regex(SHAPED_GLYPH_KEY), shapedNum, shapedNum])),
      }),
    )
    .max(SHAPED_MAX_RUNS),
  /** Background boxes [x, y, w, h, r] in H units from the anchor (rounded rects, r = corner radius). */
  bg: z.array(z.tuple([shapedNum, shapedNum, shapedNum, shapedNum, shapedNum])).max(SHAPED_MAX_BG).default([]),
  /** Layout block size in H units (box handles, wrap: none). */
  bounds: obj({ w: shapedNum.min(0), h: shapedNum.min(0) }),
}).superRefine((s, ctx) => {
  const keys = Object.keys(s.glyphs);
  if (keys.length > SHAPED_MAX_GLYPHS) ctx.addIssue({ code: 'custom', message: `more than ${SHAPED_MAX_GLYPHS} glyphs` });
  let items = 0;
  for (const r of s.runs) {
    if (r.font >= s.fonts.length) ctx.addIssue({ code: 'custom', message: 'run font out of range' });
    items += r.items.length;
    for (const it of r.items) if (!(it[0] in s.glyphs)) ctx.addIssue({ code: 'custom', message: `glyph ${it[0]} has no outline` });
  }
  if (items > SHAPED_MAX_ITEMS) ctx.addIssue({ code: 'custom', message: `more than ${SHAPED_MAX_ITEMS} placed glyphs` });
  for (const k of keys) if (Number(k.split(':')[0]) >= s.fonts.length) ctx.addIssue({ code: 'custom', message: `glyph ${k} font out of range` });
  if (JSON.stringify(s).length > SHAPED_MAX_BYTES) ctx.addIssue({ code: 'custom', message: 'shaped text too large' });
});
export type ShapedText = z.infer<typeof shapedTextSchema>;

// MM222: shape layers (design §7.1). The outline is COMPUTED from these params by
// `lib/photo/content/shapePath.ts` (and its port in photo_render.py), never stored.
// Box-local points and gradient ends are fractions of the box (0,0 = its top-left
// corner before rotation); the stroke width is in H units (the full line width).
export const SHAPE_KINDS = ['rect', 'ellipse', 'line', 'polygon'] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];
export const SHAPE_DASHES = ['solid', 'dash', 'dot'] as const;
export const SHAPE_ARROWS = ['none', 'end', 'both'] as const;
export const SHAPE_MAX_POINTS = 256;
export const SHAPE_MAX_STROKE = 0.05;
/** A box-local point whose missing fields default to (dx, dy), as Go's `pt(dx, dy)`. */
const boxPt = (dx: number, dy: number) => obj({ x: rng(-1, 2, dx), y: rng(-1, 2, dy) }).default({});
const shapeParamsShape = {
  shape: z.enum(SHAPE_KINDS).default('rect'),
  /** none, a colour with alpha, or (with `gradient`) a two-stop linear gradient from this colour to the gradient's. Closed shapes only. */
  fill: obj({
    color: hex('#ffffff'),
    alpha: unit.default(1),
    gradient: obj({ color: hex('#000000'), alpha: unit.default(1), from: boxPt(0.5, 0), to: boxPt(0.5, 1) }).nullable().default(null),
  })
    .nullable()
    .default(null),
  stroke: obj({ color: hex('#000000'), alpha: unit.default(1), width: rng(0, SHAPE_MAX_STROKE, 0.005), dash: z.enum(SHAPE_DASHES).default('solid') }).nullable().default(null),
  /** rect: corner radius as a fraction of the shorter side (0..0.5). */
  radius: z.preprocess(clampTo(0, 0.5, false), num.min(0).max(0.5)).optional() as unknown as z.ZodOptional<z.ZodNumber>,
  /** line: [p0, p1] (absent = corner to corner); polygon: 3..256 points. Box-local 0..1. */
  points: z.array(obj({ x: rng(0, 1, 0), y: rng(0, 1, 0) })).max(SHAPE_MAX_POINTS).optional(),
  /** line: arrow heads (absent = none), filled with the stroke colour. */
  arrow: z.enum(SHAPE_ARROWS).optional(),
};
export const shapeParamsSchema = obj(shapeParamsShape).superRefine((p, ctx) => {
  const n = p.points?.length ?? 0;
  if (p.shape === 'polygon' && n < 3) ctx.addIssue({ code: 'custom', message: 'a polygon needs 3..256 points', path: ['points'] });
  if (p.shape === 'line' && p.points && n !== 2) ctx.addIssue({ code: 'custom', message: 'a line has exactly 2 points', path: ['points'] });
});
export type ShapeParams = z.infer<typeof shapeParamsSchema>;

const contentBase = {
  id: photoIdSchema,
  name: z.string().max(80).optional(),
  group: z.string().max(80).optional(),
  enabled: z.boolean().default(true),
  opacity: unit.default(1),
  blend: z.enum(CONTENT_BLEND_MODES).default('normal'),
  mask: layerMaskSchema.nullable().default(null),
  box: box.default({}),
  /** Editor only: not selectable on the canvas; absent when unset. */
  lock: z.boolean().optional(),
};
export const textLayerSchema = obj({
  ...contentBase,
  kind: z.literal('text'),
  params: textParamsSchema.default({}),
  /** Glyph outlines; null until the browser shapes the text (Medi never writes it). */
  shaped: shapedTextSchema.nullable().default(null),
});
export const shapeLayerSchema = obj({ ...contentBase, kind: z.literal('shape'), params: shapeParamsSchema.default({}) });
/** Any content layer, by `kind` (an unknown kind is refused). */
export const contentLayerSchema = z.discriminatedUnion('kind', [textLayerSchema, shapeLayerSchema]);
export type TextLayer = {
  id: string;
  name?: string;
  group?: string;
  enabled: boolean;
  opacity: number;
  blend: ContentBlendMode;
  mask: LayerMask | null;
  kind: 'text';
  box: ContentBox;
  lock?: boolean;
  params: TextParams;
  shaped: ShapedText | null;
  /** Never present: lets code that only knows adjustments read `layer.type` on any layer (undefined here). */
  type?: never;
};
export type ShapeLayer = {
  id: string;
  name?: string;
  group?: string;
  enabled: boolean;
  opacity: number;
  blend: ContentBlendMode;
  mask: LayerMask | null;
  kind: 'shape';
  box: ContentBox;
  lock?: boolean;
  params: ShapeParams;
  type?: never;
};
export type ContentLayer = TextLayer | ShapeLayer;
export type PhotoLayer = AdjustmentLayer | ContentLayer;
export const isContentLayer = (l: PhotoLayer | null | undefined): l is ContentLayer => !!l && 'kind' in l && typeof (l as { kind?: unknown }).kind === 'string';
export const isTextLayer = (l: PhotoLayer | null | undefined): l is TextLayer => isContentLayer(l) && l.kind === 'text';
export const isShapeLayer = (l: PhotoLayer | null | undefined): l is ShapeLayer => isContentLayer(l) && l.kind === 'shape';
/** The text layers of a stack. */
export const textLayers = (layers: readonly PhotoLayer[]): TextLayer[] => layers.filter(isTextLayer);
/** Whether a content layer has anything to draw yet (text waits for its outlines; a shape is computed). */
export const contentDrawable = (l: ContentLayer): boolean => (l.kind === 'text' ? !!l.shaped : true);
export const isAdjustmentLayer = (l: PhotoLayer | null | undefined): l is AdjustmentLayer => !!l && !isContentLayer(l);
/** The adjustment layers of a stack (renderers and panels that only know adjustments). */
export const adjustmentLayers = (layers: readonly PhotoLayer[]): AdjustmentLayer[] => layers.filter(isAdjustmentLayer);
export const contentLayers = (layers: readonly PhotoLayer[]): ContentLayer[] => layers.filter(isContentLayer);

/**
 * Any layer: an object with a `kind` key is a content layer (an unknown kind is
 * refused, as Go's sanitizer does; a content layer may not also carry `type`),
 * anything else an adjustment layer.
 */
export const photoLayerSchema = z.any().transform((v, ctx) => {
  const isContent = !!v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, 'kind');
  if (isContent && Object.prototype.hasOwnProperty.call(v, 'type')) {
    ctx.addIssue({ code: 'custom', message: 'a content layer has kind, never type' });
    return z.NEVER;
  }
  const r = (isContent ? contentLayerSchema : layerSchema).safeParse(v);
  if (!r.success) {
    for (const issue of r.error.issues) ctx.addIssue({ ...issue, code: 'custom', message: issue.message, path: issue.path } as z.IssueData);
    return z.NEVER;
  }
  return r.data as PhotoLayer;
}) as unknown as z.ZodType<PhotoLayer, z.ZodTypeDef, unknown>;

// ---------------------------------------------------------------------------
// Geometry (modelled here; applied by MM98)
// ---------------------------------------------------------------------------

const cornerOffset = obj({ x: rng(-1, 1, 0), y: rng(-1, 1, 0) });
export const geometrySchema = obj({
  rotate: rng(-360, 360, 0),
  flipH: z.boolean().default(false),
  flipV: z.boolean().default(false),
  perspective: obj({ tl: cornerOffset.default({}), tr: cornerOffset.default({}), br: cornerOffset.default({}), bl: cornerOffset.default({}) })
    .nullable()
    .default(null),
  crop: obj({ x: rng(0, 0.999, 0), y: rng(0, 0.999, 0), width: rng(0.001, 1, 1), height: rng(0.001, 1, 1) })
    .transform((c) => ({ ...c, width: Math.min(c.width, 1 - c.x), height: Math.min(c.height, 1 - c.y) }))
    .nullable()
    .default(null),
  fill: z
    .string()
    .regex(/^(transparent|edge|#[0-9A-Fa-f]{6})$/)
    .transform((v) => v.toLowerCase())
    .default('transparent'),
});
export type Geometry = z.infer<typeof geometrySchema>;

export const PHOTO_FORMATS = ['jpg', 'png', 'webp', 'avif', 'tiff'] as const;
export const outputSchema = obj({
  format: z.enum(PHOTO_FORMATS).optional(),
  quality: z.preprocess(clampTo(1, 100, true), num.int().min(1).max(100)).optional() as unknown as z.ZodOptional<z.ZodNumber>,
  metadataMode: z.enum(['keep', 'strip']).optional(),
});

/** A heal's stroke mask (server file) and its healed base (server file or a guest's `local:` marker). */
export const HEAL_MASK_REF = /^masks\/[A-Za-z0-9_-]{1,40}\.png$/;
export const HEAL_BASE_REF = /^(bases\/[A-Za-z0-9_-]{1,64}\.png|local:[A-Za-z0-9_-]{1,64})$/;

export const photoDocSchema = obj({
  version: z.union([z.literal(1), z.literal(2)]),
  source: obj({
    width: z.number().int().min(1).max(100_000),
    height: z.number().int().min(1).max(100_000),
    orientation: z.literal(1).default(1),
  }),
  heals: z
    .array(
      obj({
        id: photoIdSchema,
        maskRef: z.string().regex(HEAL_MASK_REF).optional(),
        baseRef: z.string().regex(HEAL_BASE_REF).optional(),
      }).refine((h) => h.maskRef !== undefined || h.baseRef !== undefined, { message: 'heal needs maskRef or baseRef' }),
    )
    .max(256)
    .default([]),
  geometry: geometrySchema.default({}),
  masks: z
    .record(photoIdSchema, maskSchema)
    .refine((r) => Object.keys(r).length <= PHOTO_MAX_NAMED_MASKS, { message: 'too many named masks' })
    .transform((r) => (Object.keys(r).length === 0 ? undefined : r))
    .optional(),
  layers: z.array(photoLayerSchema).max(PHOTO_MAX_LAYERS).default([]),
  output: outputSchema.default({}),
}).superRefine((doc, ctx) => {
  if ((doc.layers as PhotoLayer[]).filter(isContentLayer).length > PHOTO_MAX_CONTENT_LAYERS) {
    ctx.addIssue({ code: 'custom', message: `more than ${PHOTO_MAX_CONTENT_LAYERS} content layers`, path: ['layers'] });
  }
  const named = (doc as { masks?: Record<string, unknown> }).masks ?? {};
  (doc.layers as { mask: LayerMask | null }[]).forEach((l, i) => {
    if (isMaskRef(l.mask) && !(l.mask.ref in named)) ctx.addIssue({ code: 'custom', message: `unknown mask ref ${l.mask.ref}`, path: ['layers', i, 'mask'] });
  });
  const dup = (ids: string[], path: string) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) ctx.addIssue({ code: 'custom', message: `duplicate id ${id}`, path: [path] });
      seen.add(id);
    }
  };
  dup((doc.layers as { id: string }[]).map((l) => l.id), 'layers');
  dup((doc.heals as { id: string }[]).map((h) => h.id), 'heals');
}) as unknown as z.ZodType<PhotoDoc, z.ZodTypeDef, unknown>;

export type PhotoDoc = {
  /** 1: masks in the geometry-corrected frame; 2 (MM143): masks in source-image space. */
  version: PhotoDocVersion;
  source: { width: number; height: number; orientation: 1 };
  heals: { id: string; maskRef?: string; baseRef?: string }[];
  geometry: Geometry;
  /** Named masks layers may reference with `mask: { ref }` (MM98 D3); absent when empty. */
  masks?: Record<string, Mask>;
  /** Adjustment and content layers, applied in order (MM221: content layers composite in place). */
  layers: PhotoLayer[];
  output: z.infer<typeof outputSchema>;
};

// ---------------------------------------------------------------------------
// parse / canonical
// ---------------------------------------------------------------------------

export type ParsePhotoResult =
  | { ok: true; doc: PhotoDoc; warnings: string[] }
  | { ok: false; error: string };

const KNOWN_TOP = new Set(['version', 'source', 'heals', 'geometry', 'masks', 'layers', 'output']);

/** Parse an unknown value (or JSON text). Never throws. Unknown keys survive. */
export function parsePhotoDoc(input: unknown): ParsePhotoResult {
  let value = input;
  if (typeof input === 'string') {
    if (input.length > PHOTO_MAX_DOC_BYTES) return { ok: false, error: 'document too large' };
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, error: 'invalid JSON' };
    }
  }
  const parsed = photoDocSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? ` at ${first.path.join('.')}` : '';
    return { ok: false, error: `${first?.message ?? 'invalid document'}${where}` };
  }
  const warnings = Object.keys(parsed.data)
    .filter((k) => !KNOWN_TOP.has(k))
    .map((k) => `unknown key kept: ${k}`);
  return { ok: true, doc: parsed.data, warnings };
}

function cmpCodePoints(a: string, b: string): number {
  const ca = Array.from(a, (c) => c.codePointAt(0) as number);
  const cb = Array.from(b, (c) => c.codePointAt(0) as number);
  const n = Math.min(ca.length, cb.length);
  for (let i = 0; i < n; i += 1) if (ca[i] !== cb[i]) return ca[i] - cb[i];
  return ca.length - cb.length;
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort(cmpCodePoints)) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortDeep(x);
    }
    return out;
  }
  if (typeof v === 'number' && Object.is(v, -0)) return 0;
  return v;
}

/**
 * Canonical JSON text, byte-identical to Go's `photo.Sanitize` output for the
 * same input (without the file's trailing newline).
 */
export function canonicalPhotoDoc(doc: PhotoDoc): string {
  return JSON.stringify(sortDeep(doc));
}

/** A minimal valid document for a freshly opened photo. */
export function newPhotoDoc(width: number, height: number): PhotoDoc {
  const r = parsePhotoDoc({ version: PHOTO_DOC_VERSION, source: { width, height, orientation: 1 } });
  if (!r.ok) throw new Error(r.error);
  return r.doc;
}
