/**
 * MA97 (MM236) on the video restoration form: the Compare / Long video switch, long mode, the cost line
 * and the upgrade line, all from served numbers. The fixtures use non-default numbers (12 s units, 24 s
 * clip, 3 / 7 minute long modes, 960 x 540 long cap) so nothing passes on a literal.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import { Provider } from 'react-redux';
import { accountApi } from '@/api/endpoints/account';
import { tiersApi } from '@/api/endpoints/tiers';
import type { VideoRestoreCapabilities } from '@/api/schemas/restore';
import { track } from '@/analytics/track';
import { i18n } from '@/i18n';
import { SNAPSHOT, TIERS } from '@/quota/testFixtures';
import { makeReadyStore } from '@/state/testing';
import { TOOL_BY_ID } from '../../../registry';
import { videoRestoreDefaults, type VideoRestoreFormState } from '../../../options/restore';
import type { ToolContext } from '../../../types';
import { VideoRestoreForm } from '../RestoreForms';

jest.mock('lucide-react-native', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/analytics/track', () => ({ track: jest.fn(), setContext: jest.fn() }));
jest.mock('@/tools/native/TrimRangeScrubber', () => ({ TrimRangeScrubber: () => null }));

const LONG = {
  offered: true,
  allowed: false,
  maxSeconds: 420,
  maxFrames: 10500,
  models: ['realesrgan', 'basicvsrpp'],
  maxSourceWidth: 960,
  maxSourceHeight: 540,
};
const model = (id: string, group: string, spf: number) => ({
  id,
  group,
  displayName:
    id === 'realesrgan' ? 'Real-ESRGAN' : id === 'basicvsrpp' ? 'BasicVSR++' : id.toUpperCase(),
  scales: id === 'realesrgan' ? [2, 4] : [4],
  available: true,
  estSecondsPerFrame: spf,
});
const caps = (over: Partial<VideoRestoreCapabilities> = {}): VideoRestoreCapabilities => ({
  enabled: true,
  maxClipSeconds: 24,
  recommendedClipSeconds: 8,
  maxFrames: 600,
  maxSourceWidth: 1600,
  maxSourceHeight: 900,
  maxUploadSizeBytes: 1 << 30,
  resultLinkTtlSeconds: 3600,
  models: [
    model('realesrgan', 'frame', 0.5),
    model('swinir', 'frame', 2),
    model('basicvsrpp', 'video', 1),
  ],
  aiJobSeconds: 12,
  chunkFrames: 300,
  long: LONG,
  ...over,
});

const restoreTiers = TIERS.map((r) => ({
  ...r,
  limits: {
    ...r.limits,
    restoreClipSeconds: r.tier === 'anonymous' ? 12 : 24,
    restoreLongSeconds: r.tier === 'premium' ? 180 : r.tier === 'pro' ? 420 : 0,
  },
}));

/** The latest form state the harness saw (a holder object: the component never reassigns a module binding). */
const latest: { form: VideoRestoreFormState | null } = { form: null };

function Harness({ initial, ctx }: { initial: VideoRestoreFormState; ctx: ToolContext }) {
  const [value, setValue] = useState(initial);
  return (
    <VideoRestoreForm
      value={value}
      onChange={(next) => {
        latest.form = next;
        setValue(next);
      }}
      ctx={ctx}
    />
  );
}

async function show(opts: {
  tier?: string;
  c?: VideoRestoreCapabilities;
  form?: Partial<VideoRestoreFormState>;
  remaining?: number;
  input?: { width: number; height: number };
}) {
  const { store } = await makeReadyStore();
  await store.dispatch(
    accountApi.util.upsertQueryData('getAccountMe', undefined, {
      tier: opts.tier ?? 'free',
      emailVerified: true,
      anonymous: false,
      limits: SNAPSHOT.limits,
      usage: {},
      resetsAt: '2099-01-01T00:00:00Z',
    }),
  );
  await store.dispatch(
    tiersApi.util.upsertQueryData('getTiers', undefined, {
      tiers: restoreTiers,
      premiumPurchasable: true,
      proPurchasable: true,
      defaultCurrency: 'usd',
      prices: {
        usd: { premiumMonthly: 1, premiumYearly: 1, proMonthly: 1, proYearly: 1 },
        eur: { premiumMonthly: 1, premiumYearly: 1, proMonthly: 1, proYearly: 1 },
      },
    }),
  );
  const ctx: ToolContext = {
    input: {
      name: 'v.mp4',
      extension: 'mp4',
      mime: 'video/mp4',
      mediaKind: 'video',
      uri: 'file:///v.mp4',
      durationSec: 900,
      ...(opts.input ?? {}),
    },
    caps: { videoRestore: opts.c ?? caps() },
    ...(opts.remaining !== undefined ? { remaining: { ai_ops: opts.remaining } } : {}),
  };
  await render(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <Harness initial={{ ...videoRestoreDefaults, end: 5, ...opts.form }} ctx={ctx} />
      </I18nextProvider>
    </Provider>,
  );
  return ctx;
}

const featureEvents = () =>
  (track as jest.Mock).mock.calls.filter(([n]) => n === 'feature_used').map(([, p]) => p);

beforeEach(() => {
  (track as jest.Mock).mockClear();
  latest.form = null;
});

describe('Compare / Long video switch', () => {
  it('hidden when no public plan has long mode', async () => {
    await show({ c: caps({ long: { ...LONG, offered: false, maxSeconds: 0 } }) });
    expect(screen.queryByTestId('restore-mode-compare')).toBeNull();
    expect(screen.queryByTestId('restore-mode-long')).toBeNull();
  });

  it('hidden on an API before MM236 (no long block)', async () => {
    await show({ c: caps({ long: undefined }) });
    expect(screen.queryByTestId('restore-mode-long')).toBeNull();
  });

  it('free: Long video is locked; a press shows the Premium line and does not switch', async () => {
    await show({ tier: 'free' });
    expect(screen.getByText('Long video · paid plans')).toBeTruthy();
    expect(screen.queryByTestId('restore-upgrade-line')).toBeNull();
    await fireEvent.press(screen.getByTestId('restore-mode-long'));
    expect(latest.form).toBeNull(); // no switch: the form never changed
    expect(screen.getByTestId('restore-upgrade-line')).toBeTruthy();
    expect(
      screen.getByText(
        'Free accounts compare up to 24 seconds. Premium restores whole videos up to 3 minutes with one model.',
      ),
    ).toBeTruthy();
    expect(featureEvents()).toContainEqual({
      feature: 'restore_upgrade_line',
      action: 'shown',
      value: 'restore_long_mode',
    });
  });

  it('the line offers the Plan & limits sheet, never a purchase (MA-0008)', async () => {
    await show({ tier: 'free' });
    await fireEvent.press(screen.getByTestId('restore-mode-long'));
    expect(screen.queryByText(/Upgrade to Premium|See Pro|Create a free account/)).toBeNull();
    await fireEvent.press(screen.getByTestId('restore-upgrade-see-limits'));
    expect(screen.getByTestId('plan-sheet')).toBeTruthy();
    expect(featureEvents()).toContainEqual({
      feature: 'restore_upgrade_line',
      action: 'see_limits',
      value: 'restore_long_mode',
    });
    expect((track as jest.Mock).mock.calls.some(([n]) => n === 'upgrade_cta_clicked')).toBe(false);
  });

  it('Pro: switching to long keeps one allowed model, hides frames and shows the source note', async () => {
    const c = caps({ long: { ...LONG, allowed: true } });
    await show({ tier: 'pro', c, form: { models: ['swinir', 'basicvsrpp'], includeFrames: true } });
    expect(screen.getByText('Long video')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('restore-mode-long'));
    expect(latest.form).toMatchObject({
      mode: 'long',
      models: ['basicvsrpp'],
      includeFrames: false,
    });
    expect(screen.getByTestId('restore-long-one-model')).toBeTruthy();
    expect(screen.getByText('Long videos can be up to 960 × 540.')).toBeTruthy();
    expect(screen.getByTestId('restore-long-no-frames')).toBeTruthy();
    expect(screen.getByText('Choose up to 7 minutes to restore')).toBeTruthy();
    // Only the long models are offered, single-select.
    expect(screen.queryByTestId('restore-model-swinir')).toBeNull();
    expect(screen.getByTestId('restore-model-realesrgan')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('restore-model-realesrgan'));
    expect(latest.form?.models).toEqual(['realesrgan']);
  });

  it('back to compare clamps the window to the comparison limit', async () => {
    const c = caps({ long: { ...LONG, allowed: true } });
    await show({ tier: 'pro', c, form: { mode: 'long', models: ['realesrgan'], end: 200 } });
    await fireEvent.press(screen.getByTestId('restore-mode-compare'));
    expect(latest.form).toMatchObject({ mode: 'compare', start: 0, end: 24 });
  });

  it('long: a source over the long cap says so', async () => {
    const c = caps({ long: { ...LONG, allowed: true } });
    await show({ tier: 'pro', c, form: { mode: 'long' }, input: { width: 1280, height: 720 } });
    expect(screen.getByTestId('restore-long-too-wide')).toBeTruthy();
    expect(screen.getByText(/This one is 1280 × 720/)).toBeTruthy();
  });
});

describe('cost line before Start', () => {
  it('a 24 s comparison costs 2 AI jobs (one per started 12 seconds), with what is left', async () => {
    await show({ form: { end: 24 }, remaining: 7 });
    expect(screen.getByTestId('restore-cost-uses')).toHaveTextContent(
      'Uses 2 AI jobs (one per started 12 seconds) · 7 left today',
    );
    expect(screen.queryByTestId('restore-cost-not-enough')).toBeNull();
    // 24 s at 25 fps (600 / 24) = 600 frames x 0.5 s = 5 minutes.
    expect(screen.getByTestId('restore-cost-estimate')).toHaveTextContent(
      'About 5 minutes of processing, plus any wait in the queue',
    );
  });

  it('one job for a short clip; no "left" when the allowance is unknown', async () => {
    await show({ form: { end: 5 } });
    expect(screen.getByTestId('restore-cost-uses')).toHaveTextContent(
      'Uses 1 AI job (one per started 12 seconds)',
    );
  });

  it('not enough left: the web line, and the run gate stays shut', async () => {
    const ctx = await show({ form: { end: 24 }, remaining: 1 });
    expect(screen.getByTestId('restore-cost-not-enough')).toHaveTextContent(
      /^Not enough AI jobs left today for this length\./,
    );
    const tool = TOOL_BY_ID.get('video-restore')!;
    const form = { ...videoRestoreDefaults, end: 24 };
    expect(tool.blockReason!(form, ctx)).toBe('not_enough_ai_jobs');
  });

  it('an API before MM236 (no aiJobSeconds): one AI job per run', async () => {
    await show({ c: caps({ aiJobSeconds: undefined }), form: { end: 20 } });
    expect(screen.getByTestId('restore-cost-uses')).toHaveTextContent('Uses one AI job per run');
  });

  it('frames above one part: the web note', async () => {
    await show({ form: { end: 20, includeFrames: true } });
    expect(screen.getByTestId('restore-frames-note')).toHaveTextContent(
      'Enhanced frames are only included for clips of up to 300 frames.',
    );
  });
});

describe('upgrade line at the cap', () => {
  it('free at the comparison limit: Premium long mode, placement restore_clip_cap', async () => {
    await show({ tier: 'free', form: { end: 24 } });
    expect(screen.getByTestId('restore-upgrade-line')).toBeTruthy();
    expect(featureEvents()).toContainEqual({
      feature: 'restore_upgrade_line',
      action: 'shown',
      value: 'restore_clip_cap',
    });
  });

  it('below the limit: no line', async () => {
    await show({ tier: 'free', form: { end: 10 } });
    expect(screen.queryByTestId('restore-upgrade-line')).toBeNull();
  });

  it('Premium in long mode at its limit: Pro restores longer', async () => {
    const c = caps({ long: { ...LONG, allowed: true, maxSeconds: 180 } });
    await show({ tier: 'premium', c, form: { mode: 'long', models: ['realesrgan'], end: 180 } });
    expect(
      screen.getByText('Premium restores up to 3 minutes. Pro restores up to 7 minutes.'),
    ).toBeTruthy();
  });

  it('Pro at its limit: nothing higher to offer', async () => {
    const c = caps({ long: { ...LONG, allowed: true } });
    await show({ tier: 'pro', c, form: { mode: 'long', models: ['realesrgan'], end: 420 } });
    expect(screen.queryByTestId('restore-upgrade-line')).toBeNull();
  });
});
