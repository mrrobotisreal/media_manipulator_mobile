import type { MmError } from '@/api/errors';
import type { JobRecord } from '@/jobs/types';
import type { RootState } from '@/state/store';
import { isStudioExportOptions } from '@/jobs/starters/studioExport';
import { quotaMetricForJob } from '@/tools/metric';
import { isVideoRestoreOptions } from '@/tools/options/restore';
import type { QuotaMetric } from '@/tools/types';
import { selectAllowance } from './useAllowance';

/**
 * Decision 6: a known, unexpired, limited allowance at zero refuses locally with the same shape
 * the API's 429 produces, so the job screen and the sheet need no special case. Unknown or
 * unlimited returns null and the upload proceeds (the server stays the authority).
 * MA97 (MM236): a run that costs `needed` units (AI video restoration: one per started stretch of
 * clip) is refused when fewer are left, with the API's `needed` and the `remaining` the app knew.
 */
export function quotaRefusal(
  state: RootState,
  metric: QuotaMetric | null,
  now: number = Date.now(),
  needed: number = 1,
): MmError | null {
  if (!metric) return null;
  const a = selectAllowance(state, metric, now);
  const cost = Math.max(1, Math.ceil(needed));
  if (!a || a.unlimited || a.needsRefetch || a.remaining >= cost) return null;
  return {
    status: 429,
    code: 'quota_exceeded',
    details: {
      metric,
      limit: a.limit,
      used: cost > 1 ? a.used : a.limit,
      ...(cost > 1 ? { needed: cost, remaining: a.remaining } : {}),
      ...(a.resetsAt ? { resetsAt: a.resetsAt } : {}),
      local: true,
    },
  };
}

/** What a record's start costs in units: a restoration's `aiJobs` (MA97), else one. */
export function unitsFor(options: unknown): number {
  if (isVideoRestoreOptions(options) && typeof options.aiJobs === 'number' && options.aiJobs > 1)
    return options.aiJobs;
  return 1;
}

/**
 * `JobEngineDeps.beforeUpload` (MA12 hook): the metric follows the built options, as the API's.
 * A Darkroom render (MA58) spends the separate `export` allowance, which `/account/me` does not
 * meter for the phone: no local refusal, the server's 429 decides.
 */
export function makeBeforeUpload(getState: () => RootState, now: () => number = Date.now) {
  return async (record: JobRecord): Promise<MmError | null> =>
    quotaRefusal(
      getState(),
      isStudioExportOptions(record.options) ? null : quotaMetricForJob(record.options),
      now(),
      unitsFor(record.options),
    );
}
