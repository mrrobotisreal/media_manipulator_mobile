/**
 * The two restoration job starters (ticket MA29 decision 5), on the MA50 starter seam in `jobEngine.ts`:
 *
 *  - `videoRestore`  `POST /video-upload/presign` -> S3 `PUT` -> `POST /video-restore/start` (JSON)
 *  - `imageRestore`  `POST /image-restore/start` (multipart `image` + `options` JSON)
 *
 * Both answer 202 `{jobId}`; from there MA12 tracks the job like any other (`GET /job/:id` + SSE, push,
 * relaunch restore). The request rides in the record's `options` so a retry re-sends the same job. The
 * starters upload the picked file themselves, so they emit the `upload_*` funnel events (the web's
 * transports: `presigned_put` video, `post` image) and own the intake copy (`ownsSource`).
 *
 * The session id travels in `X-MM-Session-ID` (`buildHeaders`); it is not repeated in the body.
 */
import type { ThunkDispatch, UnknownAction } from '@reduxjs/toolkit';
import { postApiMultipart, realApiMultipartDeps, type MultipartDeps } from '@/api/endpoints/voices';
import type { MmError } from '@/api/errors';
import { restoreStartResponseSchema, type VideoRestoreStartBody } from '@/api/schemas/restore';
import * as events from '@/analytics/jobEvents';
import type { JobStarter, StarterHooks } from '@/jobs/jobEngine';
import { isPresignStale } from '@/jobs/presign';
import type { Failure, JobTransport } from '@/jobs/transport';
import type { JobRecord } from '@/jobs/types';
import {
  isImageRestoreOptions,
  isVideoRestoreOptions,
  type ImageRestoreOptions,
  type VideoRestoreOptions,
} from '@/tools/options/restore';

export const VIDEO_RESTORE_STARTER = 'videoRestore';
export const IMAGE_RESTORE_STARTER = 'imageRestore';

function failure(error: MmError, reason?: string): Failure {
  const rejected =
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408;
  return {
    ok: false,
    kind: rejected ? 'rejected' : 'failed',
    error,
    reason: reason ?? (error.status === 'FETCH_ERROR' ? 'network' : error.code),
    status: typeof error.status === 'number' ? error.status : undefined,
  };
}

const cancelled = (): Failure => ({
  ok: false,
  kind: 'cancelled',
  error: { status: 'FETCH_ERROR', code: 'network', details: {} },
  reason: 'cancelled',
});

const contract = (starter: string): Failure =>
  failure({ status: 'PARSE_ERROR', code: 'contract_mismatch', details: { starter } });

const noHooks: StarterHooks = { onProgress: () => undefined, onBytesSent: () => undefined };

/** The JSON body of `POST /video-restore/start` for a record (`models.RestoreStartRequest`). */
export function videoRestoreBody(
  record: Pick<JobRecord, 'fileName' | 'sizeBytes'>,
  o: VideoRestoreOptions,
  s3Key: string,
): VideoRestoreStartBody {
  return {
    s3Key,
    fileName: record.fileName,
    fileSizeBytes: record.sizeBytes,
    clipStartSeconds: o.clipStartSeconds,
    clipEndSeconds: o.clipEndSeconds,
    models: [...o.models],
    scale: o.scale,
    includeFrames: o.includeFrames,
    // MM236 (MA97): only a long run names its mode; absent = compare, as before.
    ...(o.mode === 'long' ? { mode: 'long' as const } : {}),
  };
}

export type VideoStartCall = (
  body: VideoRestoreStartBody,
) => Promise<{ ok: true; jobId: string } | { ok: false; error: MmError }>;

/** `POST /video-restore/start` through the RTK mutation on the real store (quota headers, 401 retry). */
export function rtkVideoStartCall(
  dispatch: ThunkDispatch<unknown, unknown, UnknownAction>,
): VideoStartCall {
  return async (body) => {
    const { restoreApi } = await import('@/api/endpoints/restore');
    const r = await dispatch(restoreApi.endpoints.startVideoRestore.initiate(body));
    if ('error' in r && r.error) return { ok: false, error: r.error as MmError };
    return { ok: true, jobId: (r as { data: { jobId: string } }).data.jobId };
  };
}

/** Presign + PUT come from MA12's transport (the same S3 path every video tool uses). */
export type PresignTransport = Pick<JobTransport, 'presign' | 'putBinary'>;

export function makeVideoRestoreStarter(
  getTransport: () => PresignTransport,
  call: VideoStartCall,
  clock: { now: () => number } = { now: Date.now },
): JobStarter {
  return {
    ownsSource: true,
    async start(record, signal, hooks = noHooks) {
      const o = record.options;
      if (!isVideoRestoreOptions(o)) return contract(VIDEO_RESTORE_STARTER);
      if (signal.aborted) return cancelled();
      const t = getTransport();
      const t0 = clock.now();
      const elapsed = () => clock.now() - t0;
      const src = {
        fileUri: record.fileUri,
        fileName: record.fileName,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        options: o,
      };
      events.trackUploadStarted(record, 'presigned_put');
      const fail = (f: Failure): Failure => {
        if (f.kind !== 'cancelled')
          events.trackUploadFailed(record, f.reason, elapsed(), f.status, 'presigned_put');
        return f;
      };

      let signedAt = clock.now();
      let presigned = await t.presign(src);
      if (!presigned.ok) return fail(presigned);
      if (isPresignStale(signedAt, clock.now())) {
        signedAt = clock.now();
        presigned = await t.presign(src);
        if (!presigned.ok) return fail(presigned);
      }
      if (signal.aborted) return cancelled();
      const put = await t.putBinary(presigned.target, src, hooks.onProgress, signal);
      if (!put.ok) return fail(put);
      events.trackUploadCompleted(record, elapsed(), 'presigned_put');
      hooks.onBytesSent();
      if (signal.aborted) return cancelled();

      const r = await call(videoRestoreBody(record, o, presigned.target.s3Key));
      if (r.ok) return { ok: true, jobId: r.jobId };
      // The bytes are in S3; the start itself was refused or failed (no second upload_failed).
      return failure(r.error);
    },
  };
}

/** The `options` part of `POST /image-restore/start` (everything but the record's `tool` tag). */
export function imageRestoreOptionsPart(o: ImageRestoreOptions): string {
  const { tool: _tool, ...body } = o;
  return JSON.stringify(body);
}

export const IMAGE_FIELD = 'image';

export function makeImageRestoreStarter(
  getDeps: () => MultipartDeps = () => realApiMultipartDeps(),
  clock: { now: () => number } = { now: Date.now },
): JobStarter {
  return {
    ownsSource: true,
    async start(record, signal, hooks = noHooks) {
      const o = record.options;
      if (!isImageRestoreOptions(o)) return contract(IMAGE_RESTORE_STARTER);
      if (signal.aborted) return cancelled();
      const t0 = clock.now();
      events.trackUploadStarted(record, 'post');
      let sent = false;
      const r = await postApiMultipart(
        '/image-restore/start',
        { uri: record.fileUri, mimeType: record.mimeType, fieldName: IMAGE_FIELD },
        { options: imageRestoreOptionsPart(o) },
        restoreStartResponseSchema,
        getDeps(),
        signal,
        (fraction) => {
          hooks.onProgress(fraction);
          // The web counts the upload complete at 100 % of the bytes sent (one POST uploads and starts).
          if (fraction >= 1 && !sent) {
            sent = true;
            events.trackUploadCompleted(record, clock.now() - t0, 'post');
          }
        },
      );
      if (signal.aborted) return cancelled();
      if (r.ok) {
        if (!sent) events.trackUploadCompleted(record, clock.now() - t0, 'post');
        return { ok: true, jobId: r.data.jobId };
      }
      const f = failure(r.error);
      if (!sent) events.trackUploadFailed(record, f.reason, clock.now() - t0, f.status, 'post');
      return f;
    },
  };
}
