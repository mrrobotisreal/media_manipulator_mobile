/**
 * MM236 on the phone (ticket MA97 decision 2): what a video restoration run costs and which upgrade line
 * it shows, before Start. A PORT of the web's `lib/restoreRunPlan.ts` (UI `43707e25`), not a sync: the
 * web file imports its account types, and MA83's `sync-web-lib.mjs` is not on `main` yet. Keep the two
 * in step; the test carries the web's own cases.
 *
 * Pure: capabilities + the served `/api/tiers` table + the caller's state in, numbers and a decision out.
 * No literal limit: the clip lengths, the long-video limits and the seconds per AI job all come from the
 * server, so a retuned TIER_*_RESTORE_* or RESTORE_AI_JOB_SECONDS changes the form on the next fetch.
 */
import type { VideoRestoreCapabilities, VideoRestoreMode } from '@/api/schemas/restore';
import type { TiersResponse } from '@/api/schemas/tiers';
import { getActiveLocale } from '@/i18n';

/** The slice of the capabilities the plan reads (tests pass partial objects). */
export type RestorePlanCaps = Pick<
  VideoRestoreCapabilities,
  'maxClipSeconds' | 'maxFrames' | 'aiJobSeconds' | 'chunkFrames' | 'long'
>;

type TierRows = TiersResponse['tiers'];

/** Float noise above a boundary (15.0000001 s) does not start a new unit, as on the server. */
const EPSILON = 0.000001;

/**
 * AI jobs a window of `windowSeconds` costs: one per started `aiJobSeconds` (MM236), never below one.
 * An API that predates MM236 sends no `aiJobSeconds`: one job a run, as it charged.
 */
export function restoreAIJobs(windowSeconds: number, aiJobSeconds: number | undefined): number {
  if (!aiJobSeconds || aiJobSeconds <= 0 || !Number.isFinite(windowSeconds) || windowSeconds <= 0)
    return 1;
  return Math.max(1, Math.ceil(windowSeconds / aiJobSeconds - EPSILON));
}

/** The longest window the caller may select in this mode (0 when the mode is not theirs). */
export function restoreModeLimit(caps: RestorePlanCaps, mode: VideoRestoreMode): number {
  if (mode === 'long') return caps.long?.allowed ? caps.long.maxSeconds : 0;
  return caps.maxClipSeconds;
}

/** The frame cap for this mode (the server checks it again against the real frame rate). */
export function restoreModeFrames(caps: RestorePlanCaps, mode: VideoRestoreMode): number {
  if (mode === 'long') return caps.long?.allowed ? caps.long.maxFrames : 0;
  return caps.maxFrames;
}

/**
 * The frame rate the frame cap assumes (`RESTORE_MAX_FRAMES / RESTORE_MAX_CLIP_SECONDS` on the server,
 * read back as the caller's `maxFrames / maxClipSeconds`); 0 when unknown. The phone cannot cheaply
 * read a video's real frame rate before upload, so the readout assumes this, as the web does.
 */
export function restoreAssumedFps(caps: Pick<RestorePlanCaps, 'maxClipSeconds' | 'maxFrames'>) {
  return caps.maxClipSeconds > 0 && caps.maxFrames > 0 ? caps.maxFrames / caps.maxClipSeconds : 0;
}

/** The models a long run allows, from the capabilities (empty before MM236). */
export function longModels(caps: Pick<RestorePlanCaps, 'long'>): string[] {
  return caps.long?.models ?? [];
}

/** The two restoration limits of one plan on /api/tiers (0 when the API predates MM236). */
export function planRestoreLimits(
  tiers: TierRows | undefined,
  tier: string,
): { clip: number; long: number } {
  const row = tiers?.find((d) => d.tier === tier)?.limits;
  return { clip: row?.restoreClipSeconds ?? 0, long: row?.restoreLongSeconds ?? 0 };
}

/**
 * The quiet line under the clip window when the selection sits at the caller's limit and a higher plan
 * allows more (MM236 decision 11). Each kind names the caller's real limit and the next plan's real
 * number; `null` when there is nothing higher to offer.
 *  - `signupClip`: anonymous at the compare limit; a free account compares longer.
 *  - `premiumLong`: free at the compare limit (or on the locked Long video switch); Premium restores
 *    whole videos up to its long limit.
 *  - `proLong`: Premium in long mode at its limit; Pro restores longer.
 * `placement` is the web's `upgrade_cta_clicked.placement` value.
 */
export type RestoreUpgradeLine =
  | { kind: 'signupClip'; current: number; next: number; placement: 'restore_clip_cap' }
  | {
      kind: 'premiumLong';
      current: number;
      next: number;
      placement: 'restore_clip_cap' | 'restore_long_mode';
    }
  | { kind: 'proLong'; current: number; next: number; placement: 'restore_clip_cap' };

export function restoreUpgradeLine(args: {
  tier: string | null | undefined;
  mode: VideoRestoreMode;
  /** The caller pressed the locked Long video switch. */
  lockedLongAsked: boolean;
  atLimit: boolean;
  caps: RestorePlanCaps;
  tiers: TierRows | undefined;
}): RestoreUpgradeLine | null {
  const { mode, lockedLongAsked, atLimit, caps, tiers } = args;
  const tier = args.tier ?? 'free';
  if (!tiers) return null;
  const free = planRestoreLimits(tiers, 'free');
  const premium = planRestoreLimits(tiers, 'premium');
  const pro = planRestoreLimits(tiers, 'pro');

  if (lockedLongAsked) {
    // The first plan above the caller's with long mode, named by its own number.
    if (tier === 'anonymous' && free.long > 0) return null;
    if ((tier === 'anonymous' || tier === 'free') && premium.long > 0) {
      return {
        kind: 'premiumLong',
        current: caps.maxClipSeconds,
        next: premium.long,
        placement: 'restore_long_mode',
      };
    }
    return null;
  }
  if (!atLimit) return null;
  if (mode === 'compare') {
    if (tier === 'anonymous' && free.clip > caps.maxClipSeconds) {
      return {
        kind: 'signupClip',
        current: caps.maxClipSeconds,
        next: free.clip,
        placement: 'restore_clip_cap',
      };
    }
    if (tier === 'free' && premium.long > 0) {
      return {
        kind: 'premiumLong',
        current: caps.maxClipSeconds,
        next: premium.long,
        placement: 'restore_clip_cap',
      };
    }
    return null;
  }
  if (tier === 'premium' && caps.long && pro.long > caps.long.maxSeconds) {
    return {
      kind: 'proLong',
      current: caps.long.maxSeconds,
      next: pro.long,
      placement: 'restore_clip_cap',
    };
  }
  return null;
}

/** "15 seconds", "5 minutes": minutes when whole, else seconds. */
export function restoreLengthParts(seconds: number): { unit: 'minute' | 'second'; value: number } {
  const minutes = seconds / 60;
  return seconds >= 60 && Number.isInteger(minutes)
    ? { unit: 'minute', value: minutes }
    : { unit: 'second', value: seconds };
}

function unitText(
  unit: 'hour' | 'minute' | 'second',
  value: number,
  locale: string,
  unitDisplay: 'long' | 'short',
): string {
  const options = {
    style: 'unit',
    unit,
    unitDisplay,
    maximumFractionDigits: 1,
    numberingSystem: 'latn',
  } as Intl.NumberFormatOptions;
  try {
    return new Intl.NumberFormat(locale, options).format(value);
  } catch {
    return new Intl.NumberFormat('en-US', options).format(value);
  }
}

/** A length in the UI locale with the unit spelled out ("30 seconds", "10 minutes"). */
export function formatRestoreLength(seconds: number, locale: string = getActiveLocale()): string {
  const { unit, value } = restoreLengthParts(seconds);
  return unitText(unit, value, locale, 'long');
}

/** The same with the short unit, for the narrow Plan & limits table ("30 sec", "10 min"). */
export function formatRestoreLengthShort(
  seconds: number,
  locale: string = getActiveLocale(),
): string {
  const { unit, value } = restoreLengthParts(seconds);
  return unitText(unit, value, locale, 'short');
}

/** A processing time in the UI locale: seconds under 90, minutes under 90, then hours to one decimal. */
export function formatRestoreDuration(seconds: number, locale: string = getActiveLocale()): string {
  const [unit, value] =
    seconds < 90
      ? (['second', Math.max(1, Math.round(seconds))] as const)
      : seconds < 90 * 60
        ? (['minute', Math.round(seconds / 60)] as const)
        : (['hour', seconds / 3600] as const);
  return unitText(unit, value, locale, 'long');
}
