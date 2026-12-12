import { API_ERROR_CODES, CLIENT_ERROR_CODES } from '@/api/errors';
import type { ConversionJob } from '@/api/schemas/job';
import type { JobRecord } from '@/jobs/types';

/** i18n keys (namespace `app`) for the failure body. Every value exists in en-US `result.failed.*`. */
export const FAILURE_KEYS = [
  'generic',
  'processing',
  'rejected',
  'quota',
  'tooLarge',
  'unsupported',
  'unreadable',
  'noAudio',
  'network',
  'timeout',
  'rateLimited',
  'auth',
  'interrupted',
  'fileGone',
  'lost',
  'cancelled',
  'stopped',
  // MA97 (MM236): 403 restore_long_not_in_plan.
  'longNotInPlan',
] as const;
export type FailureKey = (typeof FAILURE_KEYS)[number];

/** `MmError.code` -> failure copy. Anything unlisted (including `api:<unknown>`) is `generic`. */
const BY_CODE: Record<string, FailureKey> = {
  network: 'network',
  timeout: 'timeout',
  rate_limited: 'rateLimited',
  unauthenticated: 'auth',
  signin_required: 'auth',
  reauth_required: 'auth',
  quota_exceeded: 'quota',
  restore_long_not_in_plan: 'longNotInPlan',
  project_limit_reached: 'quota',
  export_rate_limited: 'rateLimited',
  payload_too_large: 'tooLarge',
  file_too_large: 'tooLarge',
  source_limit_exceeded: 'tooLarge',
  output_height_limited: 'tooLarge',
  interrupted: 'interrupted',
  file_gone: 'fileGone',
  processing_failed: 'processing',
  unreadable_media: 'unreadable',
  no_audio_or_video: 'noAudio',
  invalid_format: 'unsupported',
  invalid_options: 'rejected',
  invalid_request: 'rejected',
  bad_request: 'rejected',
  no_file: 'rejected',
  vectorize_unsupported_file: 'unsupported',
};

export function failureKeyForCode(code: string | undefined): FailureKey {
  return (code && BY_CODE[code]) || 'generic';
}

/** Failure copy key for a terminal non-completed record (`result.failed.<key>`). */
export function failureKeyFor(record: Pick<JobRecord, 'state' | 'error'>): FailureKey {
  switch (record.state) {
    case 'failed':
      return 'processing';
    case 'lost':
      return 'lost';
    case 'cancelled':
      return 'cancelled';
    case 'stopped':
      return 'stopped';
    case 'rejected':
      return failureKeyForCode(record.error?.code) === 'generic'
        ? 'rejected'
        : failureKeyForCode(record.error?.code);
    default:
      return failureKeyForCode(record.error?.code);
  }
}

/** MM237: the server's `errorCode` when an API restart cut the job off (its AI jobs were given back). */
export const INTERRUPTED_BY_RESTART = 'interrupted_by_restart';
/** The web's string for it, synced into the app from `error/_core` (18 locales). */
export const INTERRUPTED_BY_RESTART_KEY = 'error:conversion.interruptedByRestart';

/** Server failure reasons with their own copy; anything else falls back to `result.failed.*`. */
const BY_JOB_ERROR_CODE: Record<string, string> = {
  [INTERRUPTED_BY_RESTART]: INTERRUPTED_BY_RESTART_KEY,
};

/** Full i18n key for a failed server snapshot (a record's last snapshot, or a remote `GET /job`). */
export function failedJobMessageKey(job: Pick<ConversionJob, 'errorCode'> | undefined): string {
  return (job?.errorCode && BY_JOB_ERROR_CODE[job.errorCode]) || 'result.failed.processing';
}

/** Full i18n key for a terminal non-completed record: a server reason first, else `result.failed.<key>`. */
export function failureMessageKey(record: Pick<JobRecord, 'state' | 'error' | 'job'>): string {
  if (record.state === 'failed') return failedJobMessageKey(record.job);
  return `result.failed.${failureKeyFor(record)}`;
}

/** Codes the table knows; the test asserts every API/client code resolves to a real key. */
export const ALL_ERROR_CODES: readonly string[] = [...CLIENT_ERROR_CODES, ...API_ERROR_CODES];
