import { quotaMetricForJob } from '../../metric';
import type { ToolContext } from '../../types';
import {
  allowedScales,
  buildImageRestoreOptions,
  buildVideoRestoreOptions,
  clampClip,
  countOutputs,
  defaultClip,
  estimateSeconds,
  fourXRefused,
  imageRestoreBlockReason,
  imageRestoreDefaults,
  imageRestoreOptionsHash,
  normaliseCrop,
  tooWide,
  videoRestoreBlockReason,
  videoRestoreDefaults,
  videoRestoreOptionsHash,
  videoRestoreSourceFormat,
  withModels,
  type ImageRestoreFormState,
  type VideoRestoreFormState,
} from '../restore';

const videoModels = [
  { id: 'realesrgan', scales: [2, 4] },
  { id: 'swinir', scales: [4] },
  { id: 'basicvsrpp', scales: [4] },
];
const videoLimits = {
  maxClipSeconds: 15,
  maxUploadSizeBytes: 2 * 1024 ** 3,
  maxSourceWidth: 1920,
  maxSourceHeight: 1080,
};
const video = (over: Partial<VideoRestoreFormState> = {}): VideoRestoreFormState => ({
  ...videoRestoreDefaults,
  start: 0,
  end: 5,
  ...over,
});

describe('video restoration options (MA29 decision 3)', () => {
  it('defaults: Real-ESRGAN, Auto scale, frames off (proposed), window seeded from the duration', () => {
    expect(videoRestoreDefaults).toMatchObject({
      models: ['realesrgan'],
      scale: 0,
      includeFrames: false,
      end: 0,
    });
    expect(defaultClip(60, 15)).toEqual({ start: 0, end: 5 });
    expect(defaultClip(3.2, 15)).toEqual({ start: 0, end: 3.2 });
    expect(defaultClip(60, 4)).toEqual({ start: 0, end: 4 });
  });

  it('clamps the window to maxClipSeconds (the dragged side gives way)', () => {
    expect(clampClip(10, 40, 60, 15, 'end')).toEqual({ start: 10, end: 25 });
    expect(clampClip(0, 40, 60, 15, 'start')).toEqual({ start: 25, end: 40 });
  });

  it('keeps at least 0.5 s and stays inside the video', () => {
    expect(clampClip(10, 10.1, 60, 15, 'end')).toEqual({ start: 10, end: 10.5 });
    expect(clampClip(59.9, 60, 60, 15, 'start')).toEqual({ start: 59.5, end: 60 });
    expect(clampClip(-3, 80, 20, 30, 'end')).toEqual({ start: 0, end: 20 });
  });

  it('rounds to 3 decimals like the web', () => {
    expect(clampClip(1.23456, 4.56789, 60, 15)).toEqual({ start: 1.235, end: 4.568 });
    expect(buildVideoRestoreOptions(video({ start: 1.00049, end: 3.33333 }))).toMatchObject({
      clipStartSeconds: 1,
      clipEndSeconds: 3.333,
    });
  });

  it('builds the start options (the JSON body minus the upload fields), charged as ai_ops', () => {
    const o = buildVideoRestoreOptions(
      video({ models: ['realesrgan', 'basicvsrpp'], scale: 4, includeFrames: true }),
    );
    expect(o).toEqual({
      tool: 'video_restore',
      clipStartSeconds: 0,
      clipEndSeconds: 5,
      models: ['realesrgan', 'basicvsrpp'],
      scale: 4,
      includeFrames: true,
    });
    expect(quotaMetricForJob(o)).toBe('ai_ops');
  });

  it('scale is restricted to what every selected model runs; a lost scale falls back to Auto', () => {
    expect(allowedScales(['realesrgan'], videoModels)).toEqual([0, 2, 4]);
    expect(allowedScales(['realesrgan', 'swinir'], videoModels)).toEqual([0, 4]);
    const f = video({ models: ['realesrgan'], scale: 2 });
    expect(withModels(f, ['realesrgan', 'swinir'], videoModels).scale).toBe(0);
    expect(withModels(video({ scale: 4 }), ['swinir'], videoModels).scale).toBe(4);
  });

  it('needs at least one model, a valid window and a file inside the server limits', () => {
    expect(videoRestoreBlockReason(video(), undefined, undefined)).toBe('loading');
    expect(videoRestoreBlockReason(video(), undefined, videoLimits)).toBeNull();
    expect(videoRestoreBlockReason(video({ models: [] }), undefined, videoLimits)).toBe(
      'no_models',
    );
    expect(videoRestoreBlockReason(video({ end: 0 }), undefined, videoLimits)).toBe('clip');
    expect(videoRestoreBlockReason(video({ end: 0.3 }), undefined, videoLimits)).toBe('clip');
    expect(videoRestoreBlockReason(video({ end: 16 }), undefined, videoLimits)).toBe(
      'clip_too_long',
    );
    const ctx = (over: object) => ({
      input: {
        name: 'v.mp4',
        extension: 'mp4',
        mime: 'video/mp4',
        mediaKind: 'video' as const,
        ...over,
      },
    });
    expect(videoRestoreBlockReason(video(), ctx({ sizeBytes: 3 * 1024 ** 3 }), videoLimits)).toBe(
      'too_large',
    );
    expect(videoRestoreBlockReason(video(), ctx({ width: 3840, height: 2160 }), videoLimits)).toBe(
      'too_wide',
    );
    // A portrait phone video (1080x1920 displayed) fits the 1920x1080 box rotated.
    expect(
      videoRestoreBlockReason(video(), ctx({ width: 1080, height: 1920 }), videoLimits),
    ).toBeNull();
  });

  it('size helpers: too wide either way round, 4x refused above 1080p', () => {
    expect(tooWide(1920, 1080, 1920, 1080)).toBe(false);
    expect(tooWide(2560, 1440, 1920, 1080)).toBe(true);
    expect(tooWide(undefined, 1080, 1920, 1080)).toBe(false);
    expect(fourXRefused(1920, 1080)).toBe(false);
    expect(fourXRefused(1440, 2560)).toBe(true);
  });

  it('estimates the GPU time like the web (per-frame cost x frames at the served frame rate)', () => {
    expect(estimateSeconds(0.5, 10, 24)).toBe(120);
    expect(estimateSeconds(0, 10, 24)).toBe(0);
    expect(estimateSeconds(0.5, 10, 0)).toBe(0);
  });
});

const imageLimits = {
  maxUploadSizeBytes: 50 * 1024 ** 2,
  maxOutputs: 12,
  maxOutputPixels: 67108864,
};
const image = (over: Partial<ImageRestoreFormState> = {}): ImageRestoreFormState => ({
  ...imageRestoreDefaults,
  ...over,
});

describe('image restoration options (MA29 decision 4)', () => {
  it('defaults equal the web panel (Real-ESRGAN only, toggles off, auto scale, w 0.7, QF auto)', () => {
    expect(buildImageRestoreOptions(imageRestoreDefaults)).toEqual({
      tool: 'image_restore',
      preclean: [],
      models: ['realesrgan'],
      faceModels: [],
      chain: false,
      scale: 0,
      codeformerFidelity: 0.7,
      fbcnnQualityFactor: 0,
    });
    expect(quotaMetricForJob(buildImageRestoreOptions(imageRestoreDefaults))).toBe('ai_ops');
  });

  it('switched-off groups send nothing; fidelity and QF only travel with their model', () => {
    const off = buildImageRestoreOptions(
      image({
        preclean: ['fbcnn'],
        faceModels: ['codeformer'],
        fbcnnQualityFactor: 40,
        codeformerFidelity: 0.3,
      }),
    );
    expect(off).toMatchObject({
      preclean: [],
      faceModels: [],
      fbcnnQualityFactor: 0,
      codeformerFidelity: 0.7,
    });
    const on = buildImageRestoreOptions(
      image({
        precleanEnabled: true,
        preclean: ['fbcnn', 'scunet'],
        faceEnabled: true,
        faceModels: ['codeformer'],
        fbcnnQualityFactor: 40,
        codeformerFidelity: 0.3,
      }),
    );
    expect(on).toMatchObject({
      preclean: ['fbcnn', 'scunet'],
      faceModels: ['codeformer'],
      fbcnnQualityFactor: 40,
      codeformerFidelity: 0.3,
    });
    const noCf = buildImageRestoreOptions(
      image({ faceEnabled: true, faceModels: ['gfpgan'], codeformerFidelity: 0.3 }),
    );
    expect(noCf.codeformerFidelity).toBe(0.7);
  });

  it('chain needs a face and a general model; counts outputs like CountImageRestoreOutputs', () => {
    expect(
      buildImageRestoreOptions(image({ chain: true, faceEnabled: true, faceModels: [] })).chain,
    ).toBe(false);
    expect(
      buildImageRestoreOptions(image({ chain: true, faceEnabled: true, faceModels: ['gfpgan'] }))
        .chain,
    ).toBe(true);
    expect(
      countOutputs({ preclean: ['fbcnn'], models: ['a', 'b'], faceModels: ['f'], chain: false }),
    ).toBe(4);
    expect(
      countOutputs({ preclean: [], models: ['a', 'b', 'c'], faceModels: ['f', 'g'], chain: true }),
    ).toBe(11);
  });

  it('the maxOutputs cap blocks Run (the form greys further models before that)', () => {
    const many = image({
      precleanEnabled: true,
      preclean: ['fbcnn', 'scunet', 'nafnet'],
      models: ['realesrgan', 'swinir', 'hat'],
      faceEnabled: true,
      faceModels: ['gfpgan', 'codeformer'],
      chain: true,
    });
    expect(imageRestoreBlockReason(many, undefined, imageLimits)).toBe('too_many_outputs');
    expect(imageRestoreBlockReason(image({ models: [] }), undefined, imageLimits)).toBe(
      'no_models',
    );
    expect(imageRestoreBlockReason(image(), undefined, imageLimits)).toBeNull();
    expect(imageRestoreBlockReason(image(), undefined, undefined)).toBe('loading');
  });

  it('the output pixel budget blocks Run (crop and scale)', () => {
    const big = image({ imageSize: { width: 4000, height: 3000 }, scale: 4 });
    expect(imageRestoreBlockReason(big, undefined, imageLimits)).toBe('output_too_big');
    expect(imageRestoreBlockReason({ ...big, scale: 2 }, undefined, imageLimits)).toBeNull();
    // Auto picks 4x only for crops up to 540 px tall.
    const crop = { ...big, scale: 0 as const, crop: { x: 0, y: 0, width: 500, height: 500 } };
    expect(imageRestoreBlockReason(crop, undefined, imageLimits)).toBeNull();
  });

  it('the crop is normalised to [0,1] of the oriented image; the whole image omits it', () => {
    const size = { width: 4000, height: 3000 };
    expect(normaliseCrop({ x: 1000, y: 750, width: 2000, height: 1500 }, size)).toEqual({
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
    });
    expect(normaliseCrop({ x: 0, y: 0, width: 4000, height: 3000 }, size)).toBeUndefined();
    expect(normaliseCrop(null, size)).toBeUndefined();
    expect(normaliseCrop({ x: 3999, y: 0, width: 50, height: 10 }, size)!.width).toBeCloseTo(
      1 / 4000,
    );
    const built = buildImageRestoreOptions(
      image({ crop: { x: 400, y: 300, width: 800, height: 600 }, imageSize: size }),
    );
    expect(built.crop).toEqual({ x: 0.1, y: 0.1, width: 0.2, height: 0.2 });
  });
});

describe('restoration analytics recipes (web parity, MA29 decision 7)', () => {
  const MB = 1024 * 1024;
  it('video options_hash + source_format equal useVideoRestore.ts', () => {
    const a = buildVideoRestoreOptions(
      video({
        start: 1.25,
        end: 6.31,
        scale: 4,
        includeFrames: true,
        models: ['realesrgan', 'swinir'],
      }),
    );
    expect(videoRestoreOptionsHash(a, 42 * MB)).toBe('x4-2m-frames-lt50mb');
    expect(videoRestoreSourceFormat(a)).toBe('5.1s');
    const b = buildVideoRestoreOptions(video());
    expect(videoRestoreOptionsHash(b, 9 * MB)).toBe('x0-1m-lt10mb');
    expect(videoRestoreSourceFormat(b)).toBe('5s');
    expect(videoRestoreOptionsHash(b, 800 * MB)).toBe('x0-1m-gte500mb');
  });

  it('image options_hash equals useImageRestore.ts (chain boolean first, false filtered)', () => {
    expect(imageRestoreOptionsHash(buildImageRestoreOptions(imageRestoreDefaults), MB)).toBe(
      'x0-1m-0f-0pre-lt2mb',
    );
    const chained = buildImageRestoreOptions(
      image({
        faceEnabled: true,
        faceModels: ['gfpgan', 'codeformer'],
        chain: true,
        scale: 2,
        crop: { x: 10, y: 10, width: 300, height: 300 },
        imageSize: { width: 1000, height: 1000 },
      }),
    );
    expect(imageRestoreOptionsHash(chained, 12 * MB)).toBe('true-x2-1m-2f-0pre-crop-lt25mb');
    const pre = buildImageRestoreOptions(
      image({ precleanEnabled: true, preclean: ['fbcnn'], models: ['realesrgan', 'swinir'] }),
    );
    expect(imageRestoreOptionsHash(pre, 60 * MB)).toBe('x0-2m-0f-1pre-gte50mb');
  });
});

// ---------------------------------------------------------------- MA97 (MM236)

describe('video restoration: long mode, cost and frames (MA97, MM236)', () => {
  // Non-default numbers on purpose (12 s units, 24 s clip, 7 min long, 960x540 long cap).
  const long = {
    offered: true,
    allowed: true,
    maxSeconds: 420,
    maxFrames: 10500,
    models: ['realesrgan', 'basicvsrpp'],
    maxSourceWidth: 960,
    maxSourceHeight: 540,
  };
  const caps = (over: object = {}) => ({
    enabled: true,
    maxClipSeconds: 24,
    recommendedClipSeconds: 8,
    maxFrames: 600,
    maxSourceWidth: 1600,
    maxSourceHeight: 900,
    maxUploadSizeBytes: 1 << 30,
    resultLinkTtlSeconds: 3600,
    models: [],
    aiJobSeconds: 12,
    chunkFrames: 300,
    long,
    ...over,
  });
  const ctxOf = (c: ReturnType<typeof caps>, over: object = {}): ToolContext =>
    ({ caps: { videoRestore: c }, ...over }) as ToolContext;
  const input = (width: number, height: number): ToolContext => ({
    input: {
      name: 'v.mp4',
      extension: 'mp4',
      mime: 'video/mp4',
      mediaKind: 'video',
      width,
      height,
    },
  });

  it('defaults to compare; the builder sends no mode for a comparison', () => {
    expect(videoRestoreDefaults.mode).toBe('compare');
    const o = buildVideoRestoreOptions(video({ end: 5 }), ctxOf(caps()));
    expect('mode' in o).toBe(false);
    expect(o).toMatchObject({ aiJobs: 1 });
  });

  it('long sends mode long, one model from the long list, never frames', () => {
    const o = buildVideoRestoreOptions(
      video({ mode: 'long', models: ['swinir', 'basicvsrpp'], includeFrames: true, end: 100 }),
      ctxOf(caps()),
    );
    expect(o).toMatchObject({ mode: 'long', models: ['basicvsrpp'], includeFrames: false });
    expect(o).toMatchObject({ aiJobs: 9 }); // 100 s at 12 s a job
  });

  it('a long form on a plan without long mode runs as a comparison', () => {
    const c = caps({ long: { ...long, allowed: false } });
    const o = buildVideoRestoreOptions(video({ mode: 'long', end: 5 }), ctxOf(c));
    expect('mode' in o).toBe(false);
    expect(videoRestoreBlockReason(video({ mode: 'long', end: 20 }), ctxOf(c), c)).toBeNull();
    expect(videoRestoreBlockReason(video({ mode: 'long', end: 30 }), ctxOf(c), c)).toBe(
      'clip_too_long',
    );
  });

  it('a comparison above one part sends no frames (the server would ignore them)', () => {
    // 25 fps assumed (600 / 24): 12 s = 300 frames fits, 12.1 s does not.
    const fit = buildVideoRestoreOptions(video({ includeFrames: true, end: 12 }), ctxOf(caps()));
    const over = buildVideoRestoreOptions(video({ includeFrames: true, end: 12.1 }), ctxOf(caps()));
    expect(fit).toMatchObject({ includeFrames: true });
    expect(over).toMatchObject({ includeFrames: false });
  });

  it('blocks: window over the mode limit, two models or one outside the list in long, long source cap', () => {
    const c = caps();
    expect(videoRestoreBlockReason(video({ end: 25 }), ctxOf(c), c)).toBe('clip_too_long');
    expect(videoRestoreBlockReason(video({ mode: 'long', end: 25 }), ctxOf(c), c)).toBeNull();
    expect(videoRestoreBlockReason(video({ mode: 'long', end: 421 }), ctxOf(c), c)).toBe(
      'clip_too_long',
    );
    expect(
      videoRestoreBlockReason(
        video({ mode: 'long', models: ['realesrgan', 'basicvsrpp'] }),
        ctxOf(c),
        c,
      ),
    ).toBe('long_one_model');
    expect(videoRestoreBlockReason(video({ mode: 'long', models: ['vrt'] }), ctxOf(c), c)).toBe(
      'long_model',
    );
    expect(
      videoRestoreBlockReason(video({ mode: 'long' }), { ...ctxOf(c), ...input(1280, 720) }, c),
    ).toBe('long_too_wide');
    // The same 1280x720 video is fine for a comparison (1600x900 cap).
    expect(videoRestoreBlockReason(video(), { ...ctxOf(c), ...input(1280, 720) }, c)).toBeNull();
  });

  it('blocks when the run costs more AI jobs than are left (all or nothing, as the server)', () => {
    const c = caps();
    const left = (n: number): ToolContext => ({ ...ctxOf(c), remaining: { ai_ops: n } });
    expect(videoRestoreBlockReason(video({ end: 24 }), left(2), c)).toBeNull();
    expect(videoRestoreBlockReason(video({ mode: 'long', end: 24.5 }), left(2), c)).toBe(
      'not_enough_ai_jobs',
    );
    expect(videoRestoreBlockReason(video({ mode: 'long', end: 24.5 }), left(3), c)).toBeNull();
    expect(videoRestoreBlockReason(video({ end: 24 }), left(1), c)).toBe('not_enough_ai_jobs');
    // Unknown allowance: the server decides.
    expect(videoRestoreBlockReason(video({ end: 24 }), ctxOf(c), c)).toBeNull();
  });

  it('options_hash gains the web long token (MM236 recipe)', () => {
    const o = buildVideoRestoreOptions(video({ mode: 'long', end: 60 }), ctxOf(caps()));
    expect(videoRestoreOptionsHash(o, 20 * 1024 * 1024)).toBe('x0-1m-lt50mb-long');
    const c = buildVideoRestoreOptions(
      video({ includeFrames: true, models: ['realesrgan', 'basicvsrpp'] }),
      ctxOf(caps()),
    );
    expect(videoRestoreOptionsHash(c, 20 * 1024 * 1024)).toBe('x0-2m-frames-lt50mb');
    expect(videoRestoreSourceFormat(o)).toBe('60s');
  });
});
