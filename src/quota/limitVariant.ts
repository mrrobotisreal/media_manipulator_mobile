import type { MmError } from '@/api/errors';

/** Which refusal sheet an `MmError` opens, or null when it has none (decision 8). */
export type LimitVariant =
  /** MA58: `export` is the Darkroom render allowance (`exportsPerDay`). */
  | {
      kind: 'quota';
      metric: 'ops' | 'ai_ops' | 'export';
      limit?: number;
      resetsAt?: string;
      /** MA97 (MM236): the run needed this many units (AI video restoration), and this many were left. */
      needed?: number;
      remaining?: number;
    }
  | { kind: 'rate'; seconds: number }
  | { kind: 'height'; requested?: number; limit?: number }
  | { kind: 'size' }
  | { kind: 'long'; reason: string }
  | { kind: 'cap'; reason: string }
  /** MA53: 403 `photo_presets_limit {limit, used, upgradePath}` (MM103 saved-preset cap). */
  | { kind: 'presets'; limit?: number }
  /** MA58: 403 `format_not_in_plan {option, required, limitKey}` (a Darkroom output token or `advanced`). */
  | { kind: 'format'; option: string; required?: string };

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/**
 * MA03 maps 413 to `payload_too_large` (no `reason`, incl. the MaxBytesReader and "Video exceeds
 * maximum upload size" bodies), `file_too_large` (video-summary's snake_case body) and
 * `source_limit_exceeded` + `details.reason` (validation/ffmpeg.go).
 */
export function limitVariantFor(error: MmError | undefined): LimitVariant | null {
  if (!error) return null;
  const d = error.details;
  switch (error.code) {
    case 'quota_exceeded':
      return {
        kind: 'quota',
        metric: d.metric === 'ai_ops' ? 'ai_ops' : d.metric === 'export' ? 'export' : 'ops',
        limit: num(d.limit),
        resetsAt: typeof d.resetsAt === 'string' ? d.resetsAt : undefined,
        ...(num(d.needed) !== undefined ? { needed: num(d.needed) } : {}),
        ...(num(d.remaining) !== undefined ? { remaining: num(d.remaining) } : {}),
      };
    case 'rate_limited':
      return { kind: 'rate', seconds: Math.max(1, Math.ceil(num(d.retryAfterSeconds) ?? 1)) };
    case 'output_height_limited':
      return { kind: 'height', requested: num(d.requested), limit: num(d.limit) };
    case 'file_too_large':
    case 'payload_too_large':
    case 'photo_file_too_large':
      return { kind: 'size' };
    case 'photo_presets_limit':
      return { kind: 'presets', limit: num(d.limit) };
    case 'format_not_in_plan':
      return {
        kind: 'format',
        option: typeof d.option === 'string' ? d.option : '',
        required: typeof d.required === 'string' ? d.required : undefined,
      };
    case 'source_limit_exceeded': {
      const reason = typeof d.reason === 'string' ? d.reason : '';
      return reason === 'video_duration' || reason === 'audio_duration'
        ? { kind: 'long', reason }
        : { kind: 'cap', reason: reason || 'video_pixels' };
    }
    default:
      return null;
  }
}

/**
 * MA97 (MM236): a refusal for a run that needs several AI jobs when fewer are left (the 429 with
 * `needed`, or the local pre-flight's copy of it). A plain "all used" refusal is not one.
 */
export function needsMoreUnits(
  error: MmError | undefined,
): { needed: number; remaining: number } | null {
  if (!error || error.code !== 'quota_exceeded') return null;
  const needed = num(error.details.needed);
  if (needed === undefined || needed <= 1) return null;
  const remaining = num(error.details.remaining) ?? 0;
  return needed > remaining ? { needed, remaining } : null;
}

/** The `scope` of `quota_exceeded_shown` (web: metric for quota, `detail.error` otherwise). */
export function exceededScope(v: LimitVariant): string | null {
  switch (v.kind) {
    case 'quota':
      return v.metric;
    case 'height':
      return 'output_height_limited';
    case 'size':
      return 'file_too_large';
    case 'long':
    case 'cap':
      return v.reason;
    case 'presets':
      return 'photo_presets_limit';
    case 'format':
      return 'format_not_in_plan';
    case 'rate':
      return null;
  }
}
