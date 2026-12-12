/**
 * MA97: the port of the web's `lib/restoreRunPlan.ts` (UI 43707e25) with the web's own cases. The
 * fixtures use numbers no default has (12 s units, 24/48 s clips, 3 and 7 minute long modes), so a test
 * that passes is not passing on a literal.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VideoRestoreCapabilities } from '@/api/schemas/restore';
import type { TiersResponse } from '@/api/schemas/tiers';
import {
  formatRestoreDuration,
  formatRestoreLength,
  formatRestoreLengthShort,
  planRestoreLimits,
  restoreAIJobs,
  restoreAssumedFps,
  restoreModeFrames,
  restoreModeLimit,
  restoreUpgradeLine,
} from '../restoreRunPlan';

const caps = (over: Partial<VideoRestoreCapabilities> = {}): VideoRestoreCapabilities => ({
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
  long: {
    offered: true,
    allowed: false,
    maxSeconds: 420,
    maxFrames: 10500,
    models: ['realesrgan'],
    maxSourceWidth: 960,
    maxSourceHeight: 540,
  },
  ...over,
});

type Row = TiersResponse['tiers'][number];
const row = (tier: string, clip: number, long: number): Row => ({
  tier,
  limits: { restoreClipSeconds: clip, restoreLongSeconds: long } as Row['limits'],
});
const TIERS = [
  row('anonymous', 12, 0),
  row('free', 24, 0),
  row('premium', 48, 180),
  row('pro', 48, 420),
];

describe('restoreAIJobs: one AI job per started unit', () => {
  it.each([
    [1, 1],
    [12, 1],
    [12.0000001, 1],
    [12.001, 2],
    [24, 2],
    [24.5, 3],
    [420, 35],
  ])('%s s at 12 s a unit = %s', (seconds, jobs) => {
    expect(restoreAIJobs(seconds, 12)).toBe(jobs);
  });

  it('an API without the unit charges one job a run', () => {
    expect(restoreAIJobs(40, undefined)).toBe(1);
  });
});

describe('limits per mode', () => {
  it('compare reads the caller clip; long reads the long block only when allowed', () => {
    expect(restoreModeLimit(caps(), 'compare')).toBe(24);
    expect(restoreModeLimit(caps(), 'long')).toBe(0);
    const allowed = caps({ long: { ...caps().long!, allowed: true } });
    expect(restoreModeLimit(allowed, 'long')).toBe(420);
    expect(restoreModeFrames(allowed, 'long')).toBe(10500);
    expect(restoreModeFrames(allowed, 'compare')).toBe(600);
  });

  it('an API before MM236 (no long block) has no long mode', () => {
    expect(restoreModeLimit(caps({ long: undefined }), 'long')).toBe(0);
  });

  it('the assumed frame rate is the served frames per second of clip', () => {
    expect(restoreAssumedFps(caps())).toBe(25);
    expect(restoreAssumedFps(caps({ maxFrames: 0 }))).toBe(0);
  });

  it('plan rows from /api/tiers, zero when an API predates them', () => {
    expect(planRestoreLimits(TIERS, 'premium')).toEqual({ clip: 48, long: 180 });
    expect(planRestoreLimits([{ tier: 'free', limits: {} as Row['limits'] }], 'free')).toEqual({
      clip: 0,
      long: 0,
    });
  });
});

describe('restoreUpgradeLine (MM236 decision 11)', () => {
  const base = { mode: 'compare' as const, lockedLongAsked: false, atLimit: true, tiers: TIERS };

  it('anonymous at the clip limit: the free plan clip, from the served table', () => {
    expect(
      restoreUpgradeLine({ ...base, tier: 'anonymous', caps: caps({ maxClipSeconds: 12 }) }),
    ).toEqual({ kind: 'signupClip', current: 12, next: 24, placement: 'restore_clip_cap' });
  });

  it('free at the clip limit: Premium long mode', () => {
    expect(restoreUpgradeLine({ ...base, tier: 'free', caps: caps() })).toEqual({
      kind: 'premiumLong',
      current: 24,
      next: 180,
      placement: 'restore_clip_cap',
    });
  });

  it('the locked Long video switch: Premium long mode, placement restore_long_mode', () => {
    expect(
      restoreUpgradeLine({
        ...base,
        atLimit: false,
        lockedLongAsked: true,
        tier: 'free',
        caps: caps(),
      }),
    ).toMatchObject({ kind: 'premiumLong', next: 180, placement: 'restore_long_mode' });
  });

  it('Premium in long mode at its limit: Pro', () => {
    const premium = caps({ long: { ...caps().long!, allowed: true, maxSeconds: 180 } });
    expect(restoreUpgradeLine({ ...base, mode: 'long', tier: 'premium', caps: premium })).toEqual({
      kind: 'proLong',
      current: 180,
      next: 420,
      placement: 'restore_clip_cap',
    });
  });

  it('nothing below the limit, nothing above Pro, nothing without the table', () => {
    expect(restoreUpgradeLine({ ...base, atLimit: false, tier: 'free', caps: caps() })).toBeNull();
    expect(
      restoreUpgradeLine({
        ...base,
        mode: 'long',
        tier: 'pro',
        caps: caps({ long: { ...caps().long!, allowed: true } }),
      }),
    ).toBeNull();
    expect(
      restoreUpgradeLine({ ...base, tier: 'free', caps: caps(), tiers: undefined }),
    ).toBeNull();
  });

  it('no line for free when no plan has long mode', () => {
    const noLong = [
      row('anonymous', 12, 0),
      row('free', 24, 0),
      row('premium', 24, 0),
      row('pro', 24, 0),
    ];
    expect(restoreUpgradeLine({ ...base, tier: 'free', caps: caps(), tiers: noLong })).toBeNull();
  });

  it('an unknown tier reads as free', () => {
    expect(restoreUpgradeLine({ ...base, tier: null, caps: caps() })).toMatchObject({
      kind: 'premiumLong',
    });
  });
});

describe('formatting', () => {
  it('lengths in words: whole minutes as minutes, else seconds', () => {
    expect(formatRestoreLength(420, 'en-US')).toBe('7 minutes');
    expect(formatRestoreLength(24, 'en-US')).toBe('24 seconds');
    expect(formatRestoreLength(90, 'en-US')).toBe('90 seconds');
    expect(formatRestoreLengthShort(420, 'en-US')).toBe('7 min');
  });

  it('processing time: seconds, minutes, then hours', () => {
    expect(formatRestoreDuration(40, 'en-US')).toBe('40 seconds');
    expect(formatRestoreDuration(25 * 60, 'en-US')).toBe('25 minutes');
    expect(formatRestoreDuration(4.25 * 3600, 'en-US')).toBe('4.3 hours');
  });

  it('Western digits in every locale', () => {
    expect(formatRestoreLength(420, 'ar-SA')).toMatch(/7/);
  });
});

describe('no limit literal (MM236: every number comes from the server)', () => {
  const files = ['../restoreRunPlan.ts', '../restore.ts', '../../forms/ai/RestoreForms.tsx'].map(
    (f) => readFileSync(join(__dirname, f), 'utf8'),
  );

  it('the run plan, the options and the form name no clip, long or frame number', () => {
    for (const src of files) {
      // Comments may cite the defaults; code may not.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/(?<![\w.])(15|30|300|450|600|720|1280)(?![\w.])/);
    }
  });
});
