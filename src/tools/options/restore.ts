import type {
  ImageRestoreOptionsBody,
  NormalizedRect,
  VideoRestoreStartBody,
} from '@/api/schemas/restore';
import type { PixelRect } from './image';
import type { ToolContext, ToolOptions } from '../types';

/**
 * AI video + image restoration forms (ticket MA29 decisions 3-4, 7). Pure: the forms, the option
 * builders, the run gates and the web's analytics recipes. The server is the authority for every limit;
 * these only keep the phone from sending a request the API refuses (a refused video start still burns
 * one of the two video slots per hour).
 */

export const VIDEO_RESTORE_TOOL = 'video_restore';
export const IMAGE_RESTORE_TOOL = 'image_restore';

/** `restoreMinClipSeconds` in `services/restore.go`. */
export const MIN_CLIP_SECONDS = 0.5;
/** The server default (`RESTORE_MAX_CLIP_SECONDS`) until the capabilities answer. */
export const DEFAULT_MAX_CLIP_SECONDS = 15;
/** First window: 0..min(5 s, duration, max) (the web's default selection). */
export const DEFAULT_CLIP_SECONDS = 5;
/** The web's estimate assumption (`ASSUMED_FPS`); the server uses the real frame rate. */
export const ASSUMED_FPS = 30;
/** The web's default CodeFormer fidelity (`ClampCodeFormerFidelity` turns 0 into 0.7 too). */
export const DEFAULT_FIDELITY = 0.7;

export type RestoreScale = 0 | 2 | 4;

// ---------------------------------------------------------------- video

export interface VideoRestoreFormState {
  /** Seconds; `end === 0` = not seeded yet (the scrubber seeds it from the real duration). */
  start: number;
  end: number;
  models: string[];
  scale: RestoreScale;
  /** Web default is on; the phone defaults to off (proposed, MA29 decision 3: the ZIP is large). */
  includeFrames: boolean;
}

export const videoRestoreDefaults: VideoRestoreFormState = {
  start: 0,
  end: 0,
  models: ['realesrgan'],
  scale: 0,
  includeFrames: false,
};

/** What the job record carries; the starter sends everything but `tool`. */
export type VideoRestoreOptions = Omit<
  VideoRestoreStartBody,
  's3Key' | 'fileName' | 'fileSizeBytes'
> & {
  tool: typeof VIDEO_RESTORE_TOOL;
};

/** `Math.round(x * 1000) / 1000`, the web's rounding of the clip window. */
export const round3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Keeps the window inside [0, duration] with MIN_CLIP_SECONDS <= length <= maxClip. `moved` is the side
 * the user drags; that side gives way.
 */
export function clampClip(
  start: number,
  end: number,
  duration: number,
  maxClip: number,
  moved: 'start' | 'end' = 'end',
): { start: number; end: number } {
  const d = Number.isFinite(duration) && duration > 0 ? duration : Math.max(end, 0);
  const max = Math.max(MIN_CLIP_SECONDS, maxClip > 0 ? maxClip : DEFAULT_MAX_CLIP_SECONDS);
  let s = Math.min(Math.max(0, Number.isFinite(start) ? start : 0), d);
  let e = Math.min(Math.max(0, Number.isFinite(end) ? end : d), d);
  if (e < s) [s, e] = moved === 'start' ? [e, e] : [s, s];
  if (e - s > max) {
    if (moved === 'start') s = e - max;
    else e = s + max;
  }
  const gap = Math.min(MIN_CLIP_SECONDS, d);
  if (e - s < gap) {
    if (moved === 'start') s = Math.max(0, e - gap);
    else e = Math.min(d, s + gap);
    if (e - s < gap) {
      if (moved === 'start') e = Math.min(d, s + gap);
      else s = Math.max(0, e - gap);
    }
  }
  return { start: round3(s), end: round3(e) };
}

/** The first window for a video of `duration` seconds. */
export function defaultClip(duration: number, maxClip: number): { start: number; end: number } {
  return clampClip(0, Math.min(DEFAULT_CLIP_SECONDS, duration, maxClip), duration, maxClip);
}

/**
 * Scales every selected model supports (`caps.models[].scales`); Auto (0) is always offered. With no
 * model info yet, 2 and 4 both stay offered.
 */
export function allowedScales(
  selected: readonly string[],
  models: readonly { id: string; scales: number[] }[],
): RestoreScale[] {
  const out: RestoreScale[] = [0];
  for (const s of [2, 4] as const) {
    const ok = selected.every((id) => {
      const m = models.find((x) => x.id === id);
      return !m || m.scales.length === 0 || m.scales.includes(s);
    });
    if (ok) out.push(s);
  }
  return out;
}

/** A selection change that drops a scale the new set cannot run falls back to Auto. */
export function withModels<F extends { models: string[]; scale: RestoreScale }>(
  form: F,
  models: string[],
  info: readonly { id: string; scales: number[] }[],
): F {
  const scale = allowedScales(models, info).includes(form.scale) ? form.scale : 0;
  return { ...form, models, scale };
}

export function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

export function buildVideoRestoreOptions(form: VideoRestoreFormState): ToolOptions {
  const options: VideoRestoreOptions = {
    tool: VIDEO_RESTORE_TOOL,
    clipStartSeconds: round3(form.start),
    clipEndSeconds: round3(form.end),
    models: [...form.models],
    scale: form.scale,
    includeFrames: form.includeFrames,
  };
  return options;
}

export interface VideoRestoreLimits {
  maxClipSeconds: number;
  maxUploadSizeBytes: number;
  maxSourceWidth: number;
  maxSourceHeight: number;
}

/**
 * The source does not fit the server's `maxSourceWidth` x `maxSourceHeight` in either orientation (the
 * picker may report the displayed size of a rotated phone video, the server probes the stored one).
 */
export function tooWide(
  width: number | undefined,
  height: number | undefined,
  maxW: number,
  maxH: number,
): boolean {
  if (!width || !height || !(maxW > 0) || !(maxH > 0)) return false;
  const fits = (w: number, h: number) => w <= maxW && h <= maxH;
  return !fits(width, height) && !fits(height, width);
}

/** 4x is refused for sources over 1080p (`ResolveRestoreScale`); the shorter side is the height. */
export function fourXRefused(width?: number, height?: number): boolean {
  if (!width || !height) return false;
  return Math.min(width, height) > 1080;
}

/** Run gate (`ToolDefinition.blockReason`). `limits` undefined = the capabilities are not loaded. */
export function videoRestoreBlockReason(
  form: VideoRestoreFormState,
  ctx: ToolContext | undefined,
  limits: VideoRestoreLimits | undefined,
): string | null {
  if (!limits) return 'loading';
  const input = ctx?.input;
  if (
    input?.sizeBytes &&
    limits.maxUploadSizeBytes > 0 &&
    input.sizeBytes > limits.maxUploadSizeBytes
  )
    return 'too_large';
  if (input && tooWide(input.width, input.height, limits.maxSourceWidth, limits.maxSourceHeight))
    return 'too_wide';
  if (form.models.length === 0) return 'no_models';
  const len = form.end - form.start;
  if (!(form.end > 0) || len < MIN_CLIP_SECONDS - 1e-6) return 'clip';
  if (len > limits.maxClipSeconds + 1e-6) return 'clip_too_long';
  return null;
}

/** Seconds of GPU time the web estimates for one model (`estSecondsPerFrame` x frames). */
export function estimateSeconds(
  estSecondsPerFrame: number,
  clipSeconds: number,
  fps = ASSUMED_FPS,
) {
  if (!(estSecondsPerFrame > 0) || !(clipSeconds > 0)) return 0;
  return estSecondsPerFrame * Math.round(clipSeconds * fps);
}

// ---------------------------------------------------------------- image

export interface ImageRestoreFormState {
  precleanEnabled: boolean;
  preclean: string[];
  models: string[];
  faceEnabled: boolean;
  faceModels: string[];
  chain: boolean;
  scale: RestoreScale;
  codeformerFidelity: number;
  /** 0 = Auto, else 1..100. */
  fbcnnQualityFactor: number;
  /** Crop in EXIF-oriented source pixels; null = whole image. */
  crop: PixelRect | null;
  /** The oriented image size the crop is measured against (MA96: `useImagePixelSize`, header first). */
  imageSize: { width: number; height: number } | null;
}

/** The web panel's initial state (`image-restore-panel.tsx`). */
export const imageRestoreDefaults: ImageRestoreFormState = {
  precleanEnabled: false,
  preclean: [],
  models: ['realesrgan'],
  faceEnabled: false,
  faceModels: [],
  chain: false,
  scale: 0,
  codeformerFidelity: DEFAULT_FIDELITY,
  fbcnnQualityFactor: 0,
  crop: null,
  imageSize: null,
};

export type ImageRestoreOptions = ImageRestoreOptionsBody & { tool: typeof IMAGE_RESTORE_TOOL };

/** `CountImageRestoreOutputs`: p + g + f, plus one face run per general result when chaining. */
export function countOutputs(
  form: Pick<ImageRestoreFormState, 'preclean' | 'models' | 'faceModels' | 'chain'>,
) {
  const p = form.preclean.length;
  const g = form.models.length;
  const f = form.faceModels.length;
  return p + g + f + (form.chain ? f * g : 0);
}

/** Chaining needs at least one face and one general model (`ValidateImageRestoreChain`). */
export const chainPossible = (form: Pick<ImageRestoreFormState, 'models' | 'faceModels'>) =>
  form.models.length > 0 && form.faceModels.length > 0;

/** Pixel crop -> the normalised rect the API takes; null when it covers the whole image. */
export function normaliseCrop(
  crop: PixelRect | null,
  size: { width: number; height: number } | null,
): NormalizedRect | undefined {
  if (!crop || !size || !(size.width > 0) || !(size.height > 0)) return undefined;
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  const x = Math.min(1, Math.max(0, crop.x / size.width));
  const y = Math.min(1, Math.max(0, crop.y / size.height));
  const width = Math.min(1 - x, Math.max(0, crop.width / size.width));
  const height = Math.min(1 - y, Math.max(0, crop.height / size.height));
  if (x === 0 && y === 0 && width >= 1 && height >= 1) return undefined;
  return { x: r6(x), y: r6(y), width: r6(width), height: r6(height) };
}

export function buildImageRestoreOptions(form: ImageRestoreFormState): ToolOptions {
  const preclean = form.precleanEnabled ? [...form.preclean] : [];
  const faceModels = form.faceEnabled ? [...form.faceModels] : [];
  const crop = normaliseCrop(form.crop, form.imageSize);
  const options: ImageRestoreOptions = {
    tool: IMAGE_RESTORE_TOOL,
    ...(crop ? { crop } : {}),
    preclean,
    models: [...form.models],
    faceModels,
    chain: form.chain && form.models.length > 0 && faceModels.length > 0,
    scale: form.scale,
    // Only meaningful with their model; the server ignores them otherwise and defaults 0 -> 0.7 / auto.
    codeformerFidelity: faceModels.includes('codeformer')
      ? form.codeformerFidelity
      : DEFAULT_FIDELITY,
    fbcnnQualityFactor: preclean.includes('fbcnn') ? form.fbcnnQualityFactor : 0,
  };
  return options;
}

export interface ImageRestoreLimits {
  maxUploadSizeBytes: number;
  maxOutputs: number;
  maxOutputPixels: number;
}

/** The auto scale the server picks for a crop height (`ResolveImageRestoreScale`). */
export const effectiveImageScale = (scale: RestoreScale, cropHeight: number) =>
  scale === 0 ? (cropHeight > 0 && cropHeight <= 540 ? 4 : 2) : scale;

/** Output pixels of the (cropped) image at the effective scale, or null when the size is unknown. */
export function outputPixels(form: ImageRestoreFormState): number | null {
  const size = form.imageSize;
  if (!size) return null;
  const w = form.crop?.width ?? size.width;
  const h = form.crop?.height ?? size.height;
  const s = effectiveImageScale(form.scale, h);
  return w * s * (h * s);
}

export function imageRestoreBlockReason(
  form: ImageRestoreFormState,
  ctx: ToolContext | undefined,
  limits: ImageRestoreLimits | undefined,
): string | null {
  if (!limits) return 'loading';
  const size = ctx?.input?.sizeBytes;
  if (size && limits.maxUploadSizeBytes > 0 && size > limits.maxUploadSizeBytes) return 'too_large';
  const built = buildImageRestoreOptions(form) as unknown as ImageRestoreOptions;
  const total = countOutputs(built);
  if (total === 0) return 'no_models';
  if (limits.maxOutputs > 0 && total > limits.maxOutputs) return 'too_many_outputs';
  const px = outputPixels(form);
  if (px !== null && limits.maxOutputPixels > 0 && px > limits.maxOutputPixels)
    return 'output_too_big';
  return null;
}

// ---------------------------------------------------------------- analytics (the web's recipes)

/** `lib/useVideoRestore.ts` `sizeBucket`. */
export function videoSizeBucket(bytes: number): string {
  const mb = 1024 * 1024;
  if (bytes < 10 * mb) return 'lt10mb';
  if (bytes < 50 * mb) return 'lt50mb';
  if (bytes < 100 * mb) return 'lt100mb';
  if (bytes < 500 * mb) return 'lt500mb';
  return 'gte500mb';
}

/** `lib/useImageRestore.ts` `sizeBucket`. */
export function imageSizeBucket(bytes: number): string {
  const mb = 1024 * 1024;
  if (bytes < 2 * mb) return 'lt2mb';
  if (bytes < 10 * mb) return 'lt10mb';
  if (bytes < 25 * mb) return 'lt25mb';
  if (bytes < 50 * mb) return 'lt50mb';
  return 'gte50mb';
}

/** Web `job_started.options_hash` for a video restoration: `x<scale>-<n>m[-frames]-<sizeBucket>`. */
export function videoRestoreOptionsHash(o: ToolOptions, sizeBytes: number): string {
  const v = o as Partial<VideoRestoreOptions>;
  return [
    `x${v.scale ?? 0}`,
    `${v.models?.length ?? 0}m`,
    v.includeFrames ? 'frames' : '',
    videoSizeBucket(sizeBytes),
  ]
    .filter(Boolean)
    .join('-');
}

/**
 * Web `options_hash` for an image restoration. The web puts the `chain` boolean first, so `true` reads
 * `true` and `false` is filtered out: `[true-]x<scale>-<n>m-<n>f-<n>pre[-crop]-<sizeBucket>`.
 */
export function imageRestoreOptionsHash(o: ToolOptions, sizeBytes: number): string {
  const v = o as Partial<ImageRestoreOptions>;
  return [
    v.chain ? 'true' : '',
    `x${v.scale ?? 0}`,
    `${v.models?.length ?? 0}m`,
    `${v.faceModels?.length ?? 0}f`,
    `${v.preclean?.length ?? 0}pre`,
    v.crop ? 'crop' : '',
    imageSizeBucket(sizeBytes),
  ]
    .filter(Boolean)
    .join('-');
}

/** Web `job_started.source_format` for a video restoration: the clip length to 0.1 s, plus `s`. */
export function videoRestoreSourceFormat(o: ToolOptions): string | undefined {
  const v = o as Partial<VideoRestoreOptions>;
  if (typeof v.clipStartSeconds !== 'number' || typeof v.clipEndSeconds !== 'number')
    return undefined;
  return `${Math.round((v.clipEndSeconds - v.clipStartSeconds) * 10) / 10}s`;
}

export const isVideoRestoreOptions = (o: unknown): o is VideoRestoreOptions =>
  !!o && typeof o === 'object' && (o as { tool?: unknown }).tool === VIDEO_RESTORE_TOOL;
export const isImageRestoreOptions = (o: unknown): o is ImageRestoreOptions =>
  !!o && typeof o === 'object' && (o as { tool?: unknown }).tool === IMAGE_RESTORE_TOOL;
