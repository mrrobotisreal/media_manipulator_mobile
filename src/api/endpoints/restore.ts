/**
 * AI video + image restoration (ticket MA29) on the one RTK Query API. Routes in
 * `media_manipulator_api/internal/handlers/{video_restore,image_restore}.go`:
 *
 *  - `GET  /video-restore/capabilities`      503 when restoration is not configured (the rows hide)
 *  - `GET  /image-restore/capabilities`      always 200 (`enabled:false` when off)
 *  - `POST /video-restore/start`             JSON, after a presigned PUT (the `videoRestore` starter)
 *  - `POST /image-restore/start`             multipart `image` + `options` (the `imageRestore` starter)
 *  - `GET  /video-restore/:jobId/results`    400 "Job not completed" until the job is done
 *  - `GET  /image-restore/:jobId/results`    same
 *
 * The starts go through the job engine's starters (`src/jobs/starters/restore.ts`); this file holds the
 * reads and the JSON start.
 */
import { mmApi } from '../mmApi';
import {
  imageRestoreCapabilitiesSchema,
  imageRestoreResultsSchema,
  restoreStartResponseSchema,
  videoRestoreCapabilitiesSchema,
  videoRestoreResultsSchema,
  type ImageRestoreCapabilities,
  type ImageRestoreResults,
  type VideoRestoreCapabilities,
  type VideoRestoreResults,
  type VideoRestoreStartBody,
} from '../schemas/restore';

const enc = encodeURIComponent;

export const restoreApi = mmApi.injectEndpoints({
  endpoints: (build) => ({
    getVideoRestoreCapabilities: build.query<VideoRestoreCapabilities, void>({
      query: () => ({
        url: '/video-restore/capabilities',
        schema: videoRestoreCapabilitiesSchema,
        skipAccountInvalidation: true,
      }),
      keepUnusedDataFor: 300,
    }),
    getImageRestoreCapabilities: build.query<ImageRestoreCapabilities, void>({
      query: () => ({
        url: '/image-restore/capabilities',
        schema: imageRestoreCapabilitiesSchema,
        skipAccountInvalidation: true,
      }),
      keepUnusedDataFor: 300,
    }),
    /** `POST /video-restore/start` -> 202 `{jobId}` (one `ai_ops`; the session id rides in the header). */
    startVideoRestore: build.mutation<{ jobId: string }, VideoRestoreStartBody>({
      query: (body) => ({
        url: '/video-restore/start',
        method: 'POST',
        body,
        schema: restoreStartResponseSchema,
      }),
    }),
    getVideoRestoreResults: build.query<VideoRestoreResults, string>({
      query: (jobId) => ({
        url: `/video-restore/${enc(jobId)}/results`,
        schema: videoRestoreResultsSchema,
        skipAccountInvalidation: true,
      }),
      keepUnusedDataFor: 300,
    }),
    getImageRestoreResults: build.query<ImageRestoreResults, string>({
      query: (jobId) => ({
        url: `/image-restore/${enc(jobId)}/results`,
        schema: imageRestoreResultsSchema,
        skipAccountInvalidation: true,
      }),
      keepUnusedDataFor: 300,
    }),
  }),
});

export const {
  useGetVideoRestoreCapabilitiesQuery,
  useGetImageRestoreCapabilitiesQuery,
  useGetVideoRestoreResultsQuery,
  useGetImageRestoreResultsQuery,
} = restoreApi;
