import { z } from 'zod';

/**
 * AI video + image restoration (ticket MA29 decision 2). Ported from the web's `lib/restoreTypes.ts` and
 * `lib/imageRestoreTypes.ts`; the Go structs are the source of truth: `internal/models/restore.go` and
 * `internal/models/image_restore.go` in `media_manipulator_api`. Unknown extra fields are ignored; model
 * ids stay plain strings so a model the server adds later does not break parsing (it is listed by its
 * `displayName` and skipped where the app needs a known id).
 */

// --- video ------------------------------------------------------------------------------------------

export const VIDEO_RESTORE_MODEL_IDS = [
  'realesrgan',
  'swinir',
  'hat',
  'basicvsrpp',
  'rvrt',
  'vrt',
] as const;
export type VideoRestoreModelId = (typeof VIDEO_RESTORE_MODEL_IDS)[number];

export const restoreModelInfoSchema = z.object({
  id: z.string().min(1),
  /** `frame` (Group A: per-frame enhancers) or `video` (Group B: sequence models). */
  group: z.string().default('frame'),
  displayName: z.string().default(''),
  scales: z.array(z.number()).default([]),
  available: z.boolean(),
  reason: z.string().optional(),
  estSecondsPerFrame: z.number().default(0),
});
export type RestoreModelInfo = z.infer<typeof restoreModelInfoSchema>;

/**
 * MM236 (MA97): the long-video mode as THIS caller sees it (`models.RestoreLongCapabilities`). `offered`:
 * some public plan has it (the switch is shown at all); `allowed`: the caller's plan has it. When not
 * allowed, `maxSeconds` / `maxFrames` are the best public plan's, for the upgrade line.
 */
export const videoRestoreLongSchema = z.object({
  offered: z.boolean(),
  allowed: z.boolean(),
  maxSeconds: z.number().default(0),
  maxFrames: z.number().default(0),
  models: z.array(z.string()).default([]),
  maxSourceWidth: z.number().default(0),
  maxSourceHeight: z.number().default(0),
});
export type VideoRestoreLong = z.infer<typeof videoRestoreLongSchema>;

/** Restoration modes (MM236): `compare` (default; up to six models) or `long` (one model, longer). */
export type VideoRestoreMode = 'compare' | 'long';

/** `GET /video-restore/capabilities` (503 when the server has no S3 / restoration configured). */
export const videoRestoreCapabilitiesSchema = z.object({
  enabled: z.boolean(),
  /** Since MM236 the CALLER's plan's comparison clip (the answer is per caller, `Vary: Authorization`). */
  maxClipSeconds: z.number(),
  recommendedClipSeconds: z.number().default(10),
  maxFrames: z.number().default(0),
  maxSourceWidth: z.number().default(0),
  maxSourceHeight: z.number().default(0),
  maxUploadSizeBytes: z.number().default(0),
  resultLinkTtlSeconds: z.number().default(0),
  models: z.array(restoreModelInfoSchema),
  /** MM236: one AI job per started stretch of this many seconds. Absent before MM236 (one job a run). */
  aiJobSeconds: z.number().optional(),
  /** MM236: frames per part; enhanced frames are kept only for a one-part run. Absent before MM236. */
  chunkFrames: z.number().optional(),
  /** MM236: absent before MM236 (no long mode). */
  long: videoRestoreLongSchema.optional(),
});
export type VideoRestoreCapabilities = z.infer<typeof videoRestoreCapabilitiesSchema>;

/** `POST /video-restore/start` body (`models.RestoreStartRequest`). The session id rides in `X-MM-Session-ID`. */
export interface VideoRestoreStartBody {
  s3Key: string;
  fileName: string;
  fileSizeBytes: number;
  clipStartSeconds: number;
  clipEndSeconds: number;
  models: string[];
  /** 0 = auto (source height <= 540 -> 4x, else 2x), or 2 / 4. */
  scale: number;
  includeFrames: boolean;
  /** MM236: absent = compare (records made before MA97 carry none). */
  mode?: VideoRestoreMode;
}

/** 202 of both start routes. */
export const restoreStartResponseSchema = z.object({ jobId: z.string().min(1) });

/** `GET /video-restore/:jobId/results` (`RestoreResultsResponse`). Failed models carry `error`, no file. */
export const videoRestoreResultsSchema = z.object({
  jobId: z.string(),
  original: z.object({
    id: z.string().default('original'),
    label: z.string().default(''),
    width: z.number().default(0),
    height: z.number().default(0),
    fileName: z.string().default(''),
    sizeBytes: z.number().default(0),
    mime: z.string().default('video/mp4'),
  }),
  models: z.array(
    z.object({
      id: z.string(),
      group: z.string().default(''),
      status: z.string(),
      durationSeconds: z.number().default(0),
      width: z.number().optional(),
      height: z.number().optional(),
      fileName: z.string().optional(),
      sizeBytes: z.number().optional(),
      mime: z.string().optional(),
      note: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
});
export type VideoRestoreResults = z.infer<typeof videoRestoreResultsSchema>;

// --- image ------------------------------------------------------------------------------------------

export const IMAGE_RESTORE_MODEL_IDS = [
  'fbcnn',
  'scunet',
  'nafnet',
  'realesrgan',
  'swinir',
  'hat',
  'gfpgan',
  'codeformer',
] as const;
export type ImageRestoreModelId = (typeof IMAGE_RESTORE_MODEL_IDS)[number];
export type ImageRestoreKind = 'preclean' | 'general' | 'face';

export const imageRestoreModelInfoSchema = z.object({
  id: z.string().min(1),
  kind: z.string(),
  displayName: z.string().default(''),
  scales: z.array(z.number()).default([]),
  available: z.boolean(),
  reason: z.string().optional(),
  estSecondsPerMegapixel: z.number().default(0),
});
export type ImageRestoreModelInfo = z.infer<typeof imageRestoreModelInfoSchema>;

/** `GET /image-restore/capabilities` (always 200; `enabled:false` when switched off). */
export const imageRestoreCapabilitiesSchema = z.object({
  enabled: z.boolean(),
  maxSourceWidth: z.number().default(0),
  maxSourceHeight: z.number().default(0),
  maxUploadSizeBytes: z.number().default(0),
  maxOutputPixels: z.number().default(0),
  maxOutputs: z.number().default(0),
  chainSupported: z.boolean().default(false),
  models: z.array(imageRestoreModelInfoSchema),
});
export type ImageRestoreCapabilities = z.infer<typeof imageRestoreCapabilitiesSchema>;

/** Normalised crop, each field in [0, 1] of the (EXIF-oriented) image. */
export type NormalizedRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** The `options` part of `POST /image-restore/start` (`models.ImageRestoreOptions`). A type alias: assignable to ToolOptions. */
export type ImageRestoreOptionsBody = {
  crop?: NormalizedRect;
  preclean: string[];
  models: string[];
  faceModels: string[];
  chain: boolean;
  scale: number;
  codeformerFidelity: number;
  fbcnnQualityFactor: number;
};

const imageResultEntrySchema = z.object({
  id: z.string(),
  label: z.string().default(''),
  kind: z.string().default(''),
  baseModel: z.string().optional(),
  width: z.number().default(0),
  height: z.number().default(0),
  fileName: z.string().default(''),
  sizeBytes: z.number().default(0),
  status: z.string().default('completed'),
  error: z.string().optional(),
  generativeNote: z.string().optional(),
  fidelityNote: z.string().optional(),
});
export type ImageRestoreResultEntry = z.infer<typeof imageResultEntrySchema>;

/** `GET /image-restore/:jobId/results` (`ImageRestoreResultsResponse`). */
export const imageRestoreResultsSchema = z.object({
  jobId: z.string(),
  original: imageResultEntrySchema,
  results: z.array(imageResultEntrySchema),
});
export type ImageRestoreResults = z.infer<typeof imageRestoreResultsSchema>;
