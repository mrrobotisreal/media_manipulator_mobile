/**
 * MA29 decision 5: the two restoration starters, and the engine seam they need (StarterHooks progress,
 * `ownsSource` intake copies, the `source_format` override).
 */
import type { MmError } from '@/api/errors';
import type { MultipartDeps, MultipartTask } from '@/api/endpoints/voices';
import type { ConversionJob } from '@/api/schemas/job';
import { track } from '@/analytics/track';
import type { IntakeFile } from '@/files/types';
import {
  buildImageRestoreOptions,
  buildVideoRestoreOptions,
  imageRestoreDefaults,
  videoRestoreDefaults,
} from '@/tools/options/restore';
import { createJobEngine, type JobEngineDeps, type JobStore } from '../jobEngine';
import {
  imageRestoreOptionsPart,
  IMAGE_RESTORE_STARTER,
  makeImageRestoreStarter,
  makeVideoRestoreStarter,
  videoRestoreBody,
  VIDEO_RESTORE_STARTER,
  type PresignTransport,
  type VideoStartCall,
} from '../starters/restore';
import type { EventHandlers, JobTransport } from '../transport';
import type { JobRecord } from '../types';
import { record, snapshot } from '../testFixtures';

jest.mock('@/analytics/track', () => ({ track: jest.fn() }));
const tracked = () => (track as jest.Mock).mock.calls.map((c) => c[0] as string);
const propsOf = (name: string) => (track as jest.Mock).mock.calls.find((c) => c[0] === name)?.[1];
beforeEach(() => (track as jest.Mock).mockClear());

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const signal = () => new AbortController().signal;

const videoOptions = buildVideoRestoreOptions({
  ...videoRestoreDefaults,
  start: 2,
  end: 7.5,
  models: ['realesrgan', 'basicvsrpp'],
  scale: 4,
});
const imageOptions = buildImageRestoreOptions({
  ...imageRestoreDefaults,
  faceEnabled: true,
  faceModels: ['codeformer'],
  codeformerFidelity: 0.5,
});

const videoRecord = (over: Partial<JobRecord> = {}) =>
  record({
    toolId: 'video-restore',
    family: 'ai',
    analyticsSlug: 'ai-video-restoration',
    transport: 'starter',
    starter: VIDEO_RESTORE_STARTER,
    fileUri: 'file:///cache/intake/v1/clip.mp4',
    fileName: 'clip.mp4',
    mimeType: 'video/mp4',
    sourceExtension: 'mp4',
    sizeBytes: 20_000_000,
    mediaKind: 'video',
    options: videoOptions,
    ...over,
  });

const target = { uploadUrl: 'https://s3.test/put', s3Key: 'uploads/k1.mp4', expiresAt: 'x' };

function presignTransport(put: 'ok' | 'fail' = 'ok') {
  const progress: number[] = [];
  const t: PresignTransport = {
    presign: jest.fn(async () => ({ ok: true as const, target })),
    putBinary: jest.fn(async (_t, _s, onProgress) => {
      onProgress(0.5);
      onProgress(1);
      progress.push(1);
      if (put === 'fail')
        return {
          ok: false as const,
          kind: 'failed' as const,
          error: { status: 'FETCH_ERROR', code: 'network', details: {} } as MmError,
          reason: 's3_put',
        };
      return { ok: true as const };
    }),
  };
  return t;
}

function multipart(status: number, body: unknown, sendProgress = true) {
  const calls: { uri: string; url: string; opts: Parameters<MultipartDeps['makeTask']>[2] }[] = [];
  const d: MultipartDeps = {
    baseUrl: 'https://api.test/api',
    buildHeaders: async () => ({ Authorization: 'Bearer t', 'X-MM-Session-ID': 's1' }),
    makeTask: (uri, url, opts): MultipartTask => {
      calls.push({ uri, url, opts });
      return {
        uploadAsync: async () => {
          if (sendProgress) opts.onProgress?.(1);
          return { status, headers: {}, body: JSON.stringify(body) };
        },
        cancel: jest.fn(),
      };
    },
  };
  return { d, calls };
}

describe('video restoration starter', () => {
  it('presigns, PUTs to S3 with progress, then starts with the JSON body (no session id in it)', async () => {
    const t = presignTransport();
    const call: VideoStartCall = jest.fn(async () => ({ ok: true as const, jobId: 'job-v' }));
    const s = makeVideoRestoreStarter(() => t, call);
    const onProgress = jest.fn();
    const onBytesSent = jest.fn();
    const r = await s.start(videoRecord(), signal(), { onProgress, onBytesSent });
    expect(r).toEqual({ ok: true, jobId: 'job-v' });
    expect(onProgress).toHaveBeenCalledWith(0.5);
    expect(onBytesSent).toHaveBeenCalledTimes(1);
    const body = (call as jest.Mock).mock.calls[0]![0];
    expect(body).toEqual({
      s3Key: 'uploads/k1.mp4',
      fileName: 'clip.mp4',
      fileSizeBytes: 20_000_000,
      clipStartSeconds: 2,
      clipEndSeconds: 7.5,
      models: ['realesrgan', 'basicvsrpp'],
      scale: 4,
      includeFrames: false,
    });
    expect('sessionId' in body).toBe(false);
    expect('tool' in body).toBe(false);
    expect(tracked()).toEqual(['upload_started', 'upload_completed']);
    expect(propsOf('upload_started')).toMatchObject({ transport: 'presigned_put' });
    expect(propsOf('upload_completed')).toMatchObject({ transport: 'presigned_put' });
  });

  it('MA97: a long run sends mode long; aiJobs (the pre-flight cost) is never sent', () => {
    const rec = videoRecord();
    const longBody = videoRestoreBody(
      rec,
      { ...(videoOptions as object), mode: 'long', aiJobs: 9 } as never,
      'k',
    );
    expect(longBody).toMatchObject({ mode: 'long' });
    expect('aiJobs' in longBody).toBe(false);
    const compare = videoRestoreBody(rec, { ...(videoOptions as object), aiJobs: 2 } as never, 'k');
    expect('mode' in compare).toBe(false);
    expect('aiJobs' in compare).toBe(false);
  });

  it('videoRestoreBody copies the record fields', () => {
    const rec = videoRecord();
    expect(videoRestoreBody(rec, videoOptions as never, 'k')).toMatchObject({
      s3Key: 'k',
      fileName: rec.fileName,
      fileSizeBytes: rec.sizeBytes,
    });
  });

  it('an S3 failure is retryable and reports upload_failed (presigned_put)', async () => {
    const call: VideoStartCall = jest.fn();
    const s = makeVideoRestoreStarter(() => presignTransport('fail'), call);
    const r = await s.start(videoRecord(), signal());
    expect(r).toMatchObject({ ok: false, kind: 'failed', reason: 's3_put' });
    expect(call).not.toHaveBeenCalled();
    expect(propsOf('upload_failed')).toMatchObject({
      transport: 'presigned_put',
      reason: 's3_put',
    });
  });

  it('a refused start (429 hourly limit) is rejected, and is not an upload failure', async () => {
    const err: MmError = { status: 429, code: 'rate_limited', details: {} };
    const s = makeVideoRestoreStarter(presignTransport, async () => ({ ok: false, error: err }));
    const r = await s.start(videoRecord(), signal());
    expect(r).toMatchObject({ ok: false, kind: 'rejected', error: err, status: 429 });
    expect(tracked()).toEqual(['upload_started', 'upload_completed']);
  });

  it('a 5xx start is retryable', async () => {
    const err: MmError = { status: 503, code: 'server_error', details: {} };
    const s = makeVideoRestoreStarter(presignTransport, async () => ({ ok: false, error: err }));
    expect(await s.start(videoRecord(), signal())).toMatchObject({ kind: 'failed' });
  });

  it('options that are not a video restoration are a contract mismatch', async () => {
    const s = makeVideoRestoreStarter(presignTransport, jest.fn());
    const r = await s.start(videoRecord({ options: { tool: 'x' } }), signal());
    expect(r).toMatchObject({ ok: false, error: { code: 'contract_mismatch' } });
  });
});

describe('image restoration starter', () => {
  const imageRecord = (over: Partial<JobRecord> = {}) =>
    record({
      toolId: 'image-restore',
      family: 'ai',
      analyticsSlug: 'ai-image-restoration',
      transport: 'starter',
      starter: IMAGE_RESTORE_STARTER,
      options: imageOptions,
      ...over,
    });

  it('posts multipart `image` + `options` (JSON without the tool tag) to /image-restore/start', async () => {
    const { d, calls } = multipart(202, { jobId: 'job-i' });
    const onProgress = jest.fn();
    const s = makeImageRestoreStarter(() => d);
    const r = await s.start(imageRecord(), signal(), { onProgress, onBytesSent: jest.fn() });
    expect(r).toEqual({ ok: true, jobId: 'job-i' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.test/api/image-restore/start');
    expect(calls[0]!.uri).toBe('file:///cache/intake/intake-1/photo.jpg');
    expect(calls[0]!.opts.fieldName).toBe('image');
    expect(calls[0]!.opts.mimeType).toBe('image/jpeg');
    expect(calls[0]!.opts.headers).toMatchObject({ Authorization: 'Bearer t' });
    const sent = JSON.parse(calls[0]!.opts.parameters.options!);
    expect(sent).toEqual({
      preclean: [],
      models: ['realesrgan'],
      faceModels: ['codeformer'],
      chain: false,
      scale: 0,
      codeformerFidelity: 0.5,
      fbcnnQualityFactor: 0,
    });
    expect(Object.keys(calls[0]!.opts.parameters)).toEqual(['options']);
    expect(onProgress).toHaveBeenCalledWith(1);
    expect(tracked()).toEqual(['upload_started', 'upload_completed']);
    expect(propsOf('upload_started')).toMatchObject({ transport: 'post' });
  });

  it('imageRestoreOptionsPart drops only the tool tag', () => {
    expect(JSON.parse(imageRestoreOptionsPart(imageOptions as never))).not.toHaveProperty('tool');
  });

  it('a refusal after the bytes went is rejected without upload_failed', async () => {
    const { d } = multipart(400, { error: 'too many outputs', code: 'invalid_request' });
    const s = makeImageRestoreStarter(() => d);
    const r = await s.start(imageRecord(), signal());
    expect(r).toMatchObject({ ok: false, kind: 'rejected', status: 400 });
    expect(tracked()).toEqual(['upload_started', 'upload_completed']);
  });

  it('a failure before the bytes went reports upload_failed (post)', async () => {
    const { d } = multipart(503, { error: 'down' }, false);
    const s = makeImageRestoreStarter(() => d);
    const r = await s.start(imageRecord(), signal());
    expect(r).toMatchObject({ ok: false, kind: 'failed', status: 503 });
    expect(tracked()).toEqual(['upload_started', 'upload_failed']);
    expect(propsOf('upload_failed')).toMatchObject({ transport: 'post', status: 503 });
  });
});

describe('restoration starters on the job engine (ownsSource, hooks, source_format)', () => {
  const videoFile: IntakeFile = {
    id: 'v1',
    uri: 'file:///cache/intake/v1/clip.mp4',
    name: 'clip.mp4',
    extension: 'mp4',
    mimeType: 'video/mp4',
    mediaKind: 'video',
    sizeBytes: 20_000_000,
    source: 'picker',
    copiedAt: 0,
  };
  const imageFile: IntakeFile = {
    ...videoFile,
    id: 'i1',
    uri: 'file:///cache/intake/i1/old.jpg',
    name: 'old.jpg',
    extension: 'jpg',
    mimeType: 'image/jpeg',
    mediaKind: 'image',
    sizeBytes: 3_000_000,
  };
  const tool = (id: string) => ({
    id,
    family: 'ai' as const,
    analyticsSlug: id === 'video-restore' ? 'ai-video-restoration' : 'ai-image-restoration',
    endpoint: 'upload' as const,
    optionsBuilder: (f: Record<string, unknown>) => f,
  });

  const engines: ReturnType<typeof createJobEngine>[] = [];
  afterEach(() => engines.splice(0).forEach((e) => e.stop()));

  function setup(opts: { call?: VideoStartCall; image?: MultipartDeps; exists?: boolean } = {}) {
    const records = new Map<string, JobRecord>();
    const store: JobStore = {
      get: (id) => records.get(id),
      all: () => [...records.values()],
      put: (r) => void records.set(r.localId, r),
    };
    const streams: { jobId: string; h: EventHandlers }[] = [];
    const t = presignTransport();
    const transport: JobTransport = {
      uploadMultipart: () =>
        Promise.reject(new Error('a starter job must not use the engine upload')),
      presign: t.presign,
      putBinary: t.putBinary,
      completePresign: () => Promise.reject(new Error('restoration never completes a presign')),
      fetchJob: (id) => Promise.resolve({ ok: true, job: snapshot({ id, status: 'pending' }) }),
      openJobEvents: (jobId, h) => {
        streams.push({ jobId, h });
        return { close: () => undefined };
      },
    };
    const files = {
      exists: jest.fn(() => opts.exists ?? true),
      release: jest.fn(),
      keepOriginal: jest.fn(),
    };
    let now = 1_000;
    const deps: JobEngineDeps = {
      transport,
      store,
      now: () => (now += 10),
      appState: { current: () => 'active', subscribe: () => () => undefined },
      network: { subscribe: () => () => undefined },
      files,
      onSettled: () => undefined,
      activation: { uid: () => null, signupAt: () => null, claim: async () => false },
      newId: () => 'n1',
      starters: {
        [VIDEO_RESTORE_STARTER]: makeVideoRestoreStarter(
          () => transport,
          opts.call ?? (async () => ({ ok: true as const, jobId: 'srv-v' })),
        ),
        [IMAGE_RESTORE_STARTER]: makeImageRestoreStarter(
          () => opts.image ?? multipart(202, { jobId: 'srv-i' }).d,
        ),
      },
    };
    const engine = createJobEngine(deps);
    engines.push(engine);
    return { engine, records, streams, files };
  }

  it('video: uploads through the starter, records the bytes sent, releases the copy once accepted', async () => {
    const { engine, records, files } = setup();
    await engine.start();
    const [id] = engine.startJobs([
      {
        tool: tool('video-restore'),
        file: videoFile,
        starter: VIDEO_RESTORE_STARTER,
        options: videoOptions,
        optionsHash: 'x4-2m-lt50mb',
        sourceFormat: '5.5s',
      },
    ]);
    await flush();
    const rec = records.get(id!)!;
    expect(rec).toMatchObject({ state: 'pending', jobId: 'srv-v', transport: 'starter' });
    expect(files.exists).toHaveBeenCalledWith(videoFile.uri);
    expect(files.release).toHaveBeenCalledWith('v1');
    expect(tracked()).toEqual(['upload_started', 'upload_completed', 'job_started']);
    expect(propsOf('job_started')).toMatchObject({
      options_hash: 'x4-2m-lt50mb',
      source_format: '5.5s',
    });
  });

  it('a picked file that is gone fails the start with file_gone (no request)', async () => {
    const call = jest.fn();
    const { engine, records } = setup({ call, exists: false });
    await engine.start();
    const [id] = engine.startJobs([
      {
        tool: tool('video-restore'),
        file: videoFile,
        starter: VIDEO_RESTORE_STARTER,
        options: videoOptions,
      },
    ]);
    await flush();
    expect(records.get(id!)).toMatchObject({
      state: 'upload_failed',
      error: { code: 'file_gone' },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('a refused start releases the intake copy', async () => {
    const err: MmError = { status: 402, code: 'quota_exceeded', details: { metric: 'ai_ops' } };
    const { engine, records, files } = setup({ call: async () => ({ ok: false, error: err }) });
    await engine.start();
    const [id] = engine.startJobs([
      {
        tool: tool('video-restore'),
        file: videoFile,
        starter: VIDEO_RESTORE_STARTER,
        options: videoOptions,
      },
    ]);
    await flush();
    expect(records.get(id!)).toMatchObject({ state: 'rejected', error: err });
    expect(files.release).toHaveBeenCalledWith('v1');
  });

  it('image: keeps the original for the compare on completion, then releases the copy', async () => {
    const { engine, records, streams, files } = setup();
    await engine.start();
    const [id] = engine.startJobs([
      {
        tool: tool('image-restore'),
        file: imageFile,
        starter: IMAGE_RESTORE_STARTER,
        options: imageOptions,
      },
    ]);
    await flush();
    expect(records.get(id!)).toMatchObject({ state: 'pending', jobId: 'srv-i' });
    expect(files.release).not.toHaveBeenCalled();
    expect(propsOf('job_started')).toMatchObject({ source_format: 'jpg' });
    engine.watch(id!);
    const done: ConversionJob = snapshot({
      id: 'srv-i',
      status: 'completed',
      mode: 'image_restore',
    });
    streams[0]!.h.onSnapshot(done);
    await flush();
    expect(records.get(id!)!.state).toBe('completed');
    expect(files.keepOriginal).toHaveBeenCalledTimes(1);
    expect(files.release).toHaveBeenCalledWith('i1');
    expect(files.keepOriginal.mock.invocationCallOrder[0]!).toBeLessThan(
      files.release.mock.invocationCallOrder[0]!,
    );
  });

  it('retrying a failed restoration checks the copy still exists', async () => {
    const { d } = multipart(503, { error: 'down' }, false);
    const { engine, records, files } = setup({ image: d });
    await engine.start();
    const [id] = engine.startJobs([
      {
        tool: tool('image-restore'),
        file: imageFile,
        starter: IMAGE_RESTORE_STARTER,
        options: imageOptions,
      },
    ]);
    await flush();
    expect(records.get(id!)!.state).toBe('upload_failed');
    files.exists.mockReturnValue(false);
    expect(engine.retry(id!)).toBe(false);
    expect(records.get(id!)!.error).toMatchObject({ code: 'file_gone' });
  });
});
