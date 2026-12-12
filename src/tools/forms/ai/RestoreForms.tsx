import { useEffect, useRef, useState } from 'react';
import { EVENTS } from '@/analytics/events';
import { track } from '@/analytics/track';
import { useImagePixelSize } from '@/files/imagePixelSize';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type {
  ImageRestoreModelInfo,
  RestoreModelInfo,
  VideoRestoreCapabilities,
  VideoRestoreMode,
} from '@/api/schemas/restore';
import { formatBytes } from '@/lib/format';
import { PlanSheet } from '@/quota/PlanSheet';
import { useCurrentTier, useTierList } from '@/quota/useTierFacts';
import { Button } from '@/ui/components/Button';
import { Chips, MultiChips, type ChipOption } from '@/ui/components/Chips';
import { Field } from '@/ui/components/Field';
import { Slider } from '@/ui/components/Slider';
import { Stepper } from '@/ui/components/Stepper';
import { Num, Text } from '@/ui/components/Text';
import { ToggleRow } from '@/ui/components/ToggleRow';
import type { CropRectEditorProps } from '../../native/CropRectEditor';
import { TrimRangeScrubber } from '../../native/TrimRangeScrubber';
import {
  allowedScales,
  chainPossible,
  clampClip,
  countOutputs,
  defaultClip,
  effectiveMode,
  estimatedFrames,
  estimateSeconds,
  fourXRefused,
  framesFit,
  MIN_CLIP_SECONDS,
  runModels,
  toggleId,
  tooWide,
  withModels,
  type ImageRestoreFormState,
  type RestoreScale,
  type VideoRestoreFormState,
} from '../../options/restore';
import {
  formatRestoreDuration,
  formatRestoreLength,
  longModels,
  restoreAIJobs,
  restoreAssumedFps,
  restoreModeFrames,
  restoreModeLimit,
  restoreUpgradeLine,
  type RestoreUpgradeLine as RestoreUpgradeLineModel,
} from '../../options/restoreRunPlan';
import type { ToolFormProps } from '../../types';

/** Lazy: keeps reanimated/worklets out of the registry import graph (jest never loads the native runtime). */
function CropRectEditor(props: CropRectEditorProps) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Editor = require('../../native/CropRectEditor')
    .CropRectEditor as typeof import('../../native/CropRectEditor').CropRectEditor;
  return <Editor {...props} />;
}

/** The web's estimate wording (`model-picker.tsx` `formatEstimate`), localised through `Intl` units. */
function useEstimate() {
  const { t } = useTranslation();
  return (seconds: number): string => {
    if (!(seconds > 0)) return '';
    if (seconds < 90)
      return t('tools.restore.estSeconds', { value: Math.max(1, Math.round(seconds)) });
    if (seconds < 90 * 60)
      return t('tools.restore.estMinutes', { value: Math.round(seconds / 60) });
    return t('tools.restore.estHours', { value: (seconds / 3600).toFixed(1) });
  };
}

function scaleChips(
  t: (k: string) => string,
  selected: readonly string[],
  models: readonly { id: string; scales: number[] }[],
  extra?: { no4x?: boolean },
) {
  const ok = allowedScales(selected, models);
  const options: ChipOption<RestoreScale>[] = [
    { value: 0, label: t('interface:imageRestore.panel.scaleAuto') },
    { value: 2, label: '2×', disabled: !ok.includes(2) },
    { value: 4, label: '4×', disabled: !ok.includes(4) || Boolean(extra?.no4x) },
  ];
  return options;
}

/**
 * `file_rejected` (MA29 decision 7) when the picked file breaks a restoration limit the account limits do
 * not know (`maxUploadSizeBytes`, `maxSourceWidth/Height`): once per file. Never the file name.
 */
function useRestoreRejection(
  input: { id?: string; extension: string; sizeBytes?: number } | undefined,
  reason: 'too_large' | 'too_wide' | null,
  limitBytes?: number,
) {
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (!input || !reason) return;
    const key = `${input.id ?? ''}:${reason}`;
    if (sent.current === key) return;
    sent.current = key;
    track(EVENTS.FILE_REJECTED, {
      reason,
      file_extension: input.extension || 'unknown',
      size_bytes: input.sizeBytes,
      limit_bytes: reason === 'too_large' ? limitBytes : undefined,
    });
  }, [input, reason, limitBytes]);
}

/** "Not available on this server" or the server's own reason. */
function unavailableLabel(
  t: (k: string) => string,
  m: { available: boolean; reason?: string },
  key: string,
) {
  return m.available ? null : m.reason || t(key);
}

// i18n-keys: interface:videoRestore.models.realesrgan.description, interface:videoRestore.models.swinir.description, interface:videoRestore.models.hat.description, interface:videoRestore.models.basicvsrpp.description, interface:videoRestore.models.rvrt.description, interface:videoRestore.models.vrt.description
function VideoModelRow({
  model,
  selected,
  estimate,
}: {
  model: RestoreModelInfo;
  selected: boolean;
  estimate: string;
}) {
  const { t, i18n } = useTranslation();
  const descKey = `interface:videoRestore.models.${model.id}.description`;
  const desc = i18n.exists(descKey) ? t(descKey) : '';
  const off = unavailableLabel(t, model, 'interface:videoRestore.picker.unavailable');
  return (
    <View className="gap-0.5" testID={`restore-model-info-${model.id}`}>
      <View className="flex-row items-center gap-2">
        <Text className={selected ? 'font-semibold' : ''}>{model.displayName || model.id}</Text>
        {estimate ? <Num className="text-sm text-subtle">{estimate}</Num> : null}
      </View>
      {off ? (
        <Text className="text-sm text-danger">{off}</Text>
      ) : desc ? (
        <Text className="text-sm text-subtle">{desc}</Text>
      ) : null}
    </View>
  );
}

/** Chooses a mode and keeps the form consistent with it (web `changeMode`). */
function withMode(
  form: VideoRestoreFormState,
  next: VideoRestoreMode,
  caps: VideoRestoreCapabilities,
  duration: number | undefined,
): VideoRestoreFormState {
  let models = form.models;
  if (next === 'long') {
    const allowed = longModels(caps);
    const keep = form.models.find((id) => allowed.includes(id)) ?? allowed[0];
    models = keep ? [keep] : [];
  }
  const out = {
    ...form,
    mode: next,
    models,
    includeFrames: next === 'long' ? false : form.includeFrames,
  };
  // Keep the window inside the new mode's limit (the end gives way).
  const limit = restoreModeLimit(caps, next);
  if (form.end > 0 && form.end - form.start > limit) {
    return { ...out, ...clampClip(form.start, form.start + limit, duration ?? form.end, limit) };
  }
  return out;
}

/**
 * MM236 decision 11 on the phone (MA97 decision 8): the web's fact sentence with the served numbers, and
 * MA16's "See all limits" (the Plan & limits sheet). No purchase or sign-up action until MA42 (ADR
 * MA-0008). `feature_used {feature: 'restore_upgrade_line'}` carries the web's placement.
 */
function RestoreUpgradeLine({ line }: { line: RestoreUpgradeLineModel }) {
  const { t } = useTranslation();
  const [plans, setPlans] = useState(false);
  const shown = useRef<string | null>(null);
  const key = `${line.kind}:${line.placement}`;
  useEffect(() => {
    if (shown.current === key) return;
    shown.current = key;
    track(EVENTS.FEATURE_USED, {
      feature: 'restore_upgrade_line',
      action: 'shown',
      value: line.placement,
    });
  }, [key, line.placement]);
  return (
    <View className="gap-1" testID="restore-upgrade-line">
      <Text className="text-sm text-muted-fg" accessibilityLiveRegion="polite">
        {t(`interface:videoRestore.upgrade.${line.kind}`, {
          current: formatRestoreLength(line.current),
          next: formatRestoreLength(line.next),
        })}
      </Text>
      <View className="flex-row">
        <Button
          testID="restore-upgrade-see-limits"
          label={t('quota.seeAll')}
          variant="ghost"
          onPress={() => {
            track(EVENTS.FEATURE_USED, {
              feature: 'restore_upgrade_line',
              action: 'see_limits',
              value: line.placement,
            });
            setPlans(true);
          }}
        />
      </View>
      <PlanSheet visible={plans} onClose={() => setPlans(false)} />
    </View>
  );
}

/** MM236 decision 10: what the run costs and how long it may take, right above Start. */
function RestoreCost({
  aiJobs,
  aiJobSeconds,
  remaining,
  estSeconds,
}: {
  aiJobs: number;
  aiJobSeconds: number | undefined;
  remaining: number | undefined;
  estSeconds: number;
}) {
  const { t } = useTranslation();
  const notEnough = remaining !== undefined && aiJobs > remaining;
  const uses = aiJobSeconds
    ? t('interface:videoRestore.cost.uses', {
        count: aiJobs,
        unit: formatRestoreLength(aiJobSeconds),
      })
    : t('interface:videoRestore.cost.usesRun');
  const left =
    remaining !== undefined ? t('interface:videoRestore.cost.left', { count: remaining }) : null;
  return (
    <View className="gap-0.5" testID="restore-cost" accessibilityLiveRegion="polite">
      <Num className="text-sm text-muted-fg" testID="restore-cost-uses">
        {left ? `${uses} · ${left}` : uses}
      </Num>
      {notEnough ? (
        <Text className="text-sm text-premium" testID="restore-cost-not-enough">
          {t('interface:videoRestore.cost.notEnough')}
        </Text>
      ) : null}
      {estSeconds > 0 ? (
        <Text className="text-sm text-muted-fg" testID="restore-cost-estimate">
          {t('interface:videoRestore.cost.estimate', {
            duration: formatRestoreDuration(estSeconds),
          })}
        </Text>
      ) : null}
    </View>
  );
}

/** A selection within this much of the limit counts as "at the limit" for the upgrade line (web). */
const AT_LIMIT_SLACK_SECONDS = 0.05;

/**
 * AI video restoration (MA29 decision 3): clip window on the MA18 trim scrubber, models grouped like the
 * web, scale restricted to what every selected model runs, and the frames ZIP switch. MA97 (MM236): the
 * Compare / Long video switch, long mode (one model from the long list, the plan's long limit, the 720p
 * source cap), the upgrade line at the cap and the cost line before Start. Every number is the server's.
 */
export function VideoRestoreForm({ value, onChange, ctx }: ToolFormProps<VideoRestoreFormState>) {
  const { t } = useTranslation();
  const estimate = useEstimate();
  const caps = ctx?.caps?.videoRestore;
  const input = ctx?.input;
  const tier = useCurrentTier();
  const tiers = useTierList();
  const [lockedLongAsked, setLockedLongAsked] = useState(false);
  const big = Boolean(
    caps &&
    input?.sizeBytes &&
    caps.maxUploadSizeBytes > 0 &&
    input.sizeBytes > caps.maxUploadSizeBytes,
  );
  const wide = Boolean(
    caps && input && tooWide(input.width, input.height, caps.maxSourceWidth, caps.maxSourceHeight),
  );
  useRestoreRejection(
    input,
    big ? 'too_large' : wide ? 'too_wide' : null,
    caps?.maxUploadSizeBytes,
  );
  if (!caps) {
    return (
      <Text className="text-sm text-muted-fg" testID="restore-caps-loading">
        {t('interface:videoRestore.panel.loading')}
      </Text>
    );
  }
  const long = caps.long;
  const mode = effectiveMode(value, caps);
  const isLong = mode === 'long';
  const maxClip = restoreModeLimit(caps, mode);
  const clip = Math.max(0, value.end - value.start);
  const fps = restoreAssumedFps(caps);
  const frames = estimatedFrames(clip, caps);
  const maxFrames = restoreModeFrames(caps, mode);
  const allowedLong = longModels(caps);
  const models = isLong ? caps.models.filter((m) => allowedLong.includes(m.id)) : caps.models;
  const groups: [string, RestoreModelInfo[]][] = isLong
    ? [['long', models]]
    : [
        ['frame', models.filter((m) => m.group !== 'video')],
        ['video', models.filter((m) => m.group === 'video')],
      ];
  const running = runModels({ ...value, mode }, caps);
  const total = running.reduce((sum, id) => {
    const m = caps.models.find((x) => x.id === id);
    return sum + (m ? estimateSeconds(m.estSecondsPerFrame, clip, fps) : 0);
  }, 0);
  const scaleOptions = scaleChips(t, running, caps.models, {
    no4x: fourXRefused(input?.width, input?.height),
  });
  const recommended = isLong ? 0 : caps.recommendedClipSeconds;
  const overRecommended = recommended > 0 && clip > recommended;
  const overFrames = maxFrames > 0 && frames > maxFrames;
  const fits = framesFit(clip, caps);
  const longTooWide = Boolean(
    isLong &&
    long &&
    input &&
    tooWide(input.width, input.height, long.maxSourceWidth, long.maxSourceHeight),
  );
  const atLimit = maxClip > 0 && value.end > 0 && clip >= maxClip - AT_LIMIT_SLACK_SECONDS;
  const upgradeLine = restoreUpgradeLine({ tier, mode, lockedLongAsked, atLimit, caps, tiers });
  const aiJobs = restoreAIJobs(clip, caps.aiJobSeconds);
  const remaining = ctx?.remaining?.ai_ops;

  const changeMode = (next: VideoRestoreMode) => {
    if (next === 'long' && !long?.allowed) {
      // Locked: show the upgrade line instead of switching (MM236 decision 11).
      setLockedLongAsked(true);
      return;
    }
    setLockedLongAsked(false);
    if (next !== value.mode) onChange(withMode(value, next, caps, input?.durationSec));
  };

  return (
    <View className="gap-4" testID="video-restore-form">
      <Text className="text-sm text-muted-fg">{t('tools.restore.gpuNote')}</Text>
      {big ? (
        <Text className="text-sm text-danger" accessibilityLiveRegion="polite">
          {t('interface:videoRestore.panel.tooLarge', {
            max: formatBytes(caps.maxUploadSizeBytes),
          })}
        </Text>
      ) : null}
      {wide ? (
        <Text className="text-sm text-danger" accessibilityLiveRegion="polite">
          {t('tools.restore.tooWide', { width: caps.maxSourceWidth, height: caps.maxSourceHeight })}
        </Text>
      ) : null}

      {long?.offered ? (
        <Field
          label={t('interface:videoRestore.mode.label')}
          hint={
            isLong
              ? t('interface:videoRestore.mode.longHint', {
                  duration: formatRestoreLength(long.maxSeconds),
                })
              : t('interface:videoRestore.mode.compareHint')
          }
        >
          <Chips
            testIDPrefix="restore-mode"
            label={t('interface:videoRestore.mode.label')}
            options={[
              { value: 'compare' as const, label: t('interface:videoRestore.mode.compare') },
              {
                value: 'long' as const,
                label: long.allowed
                  ? t('interface:videoRestore.mode.long')
                  : t('interface:videoRestore.mode.longLocked'),
                locked: !long.allowed,
              },
            ]}
            value={mode}
            onChange={changeMode}
            onLockedPress={changeMode}
          />
        </Field>
      ) : null}

      {isLong && long ? (
        <Text className="text-sm text-subtle" testID="restore-long-source-note">
          {t('tools.restore.longSourceNote', {
            width: long.maxSourceWidth,
            height: long.maxSourceHeight,
          })}
        </Text>
      ) : null}
      {longTooWide && long && input?.width && input.height ? (
        <Text
          className="text-sm text-premium"
          accessibilityLiveRegion="polite"
          testID="restore-long-too-wide"
        >
          {t('interface:videoRestore.mode.sourceTooLarge', {
            width: long.maxSourceWidth,
            height: long.maxSourceHeight,
            videoWidth: input.width,
            videoHeight: input.height,
          })}
        </Text>
      ) : null}

      <Field label={t('tools.restore.clipLabel', { duration: formatRestoreLength(maxClip) })}>
        {input?.uri ? (
          <TrimRangeScrubber
            uri={input.uri}
            durationSec={input.durationSec}
            start={value.start}
            end={value.end}
            minGap={MIN_CLIP_SECONDS}
            onChange={(start, end, duration) => {
              const moved = start !== value.start ? 'start' : 'end';
              onChange({ ...value, ...clampClip(start, end, duration, maxClip, moved) });
            }}
            onDuration={(d) => {
              if (value.end === 0) onChange({ ...value, ...defaultClip(d, maxClip) });
            }}
          />
        ) : (
          <Text className="text-sm text-subtle">{t('tools.restore.pickVideo')}</Text>
        )}
        {value.end > 0 ? (
          <Num className="text-sm text-subtle" testID="restore-clip-readout">
            {t('tools.restore.clipReadout', {
              seconds: Math.round(clip * 10) / 10,
              frames,
            })}
          </Num>
        ) : null}
        {overFrames ? (
          <Text className="text-sm text-danger">
            {t('interface:videoRestore.selector.overFrameBudget', { maxFrames, fps })}
          </Text>
        ) : overRecommended ? (
          <Text className="text-sm text-subtle">
            {t('interface:videoRestore.selector.overRecommended', { seconds: recommended })}
          </Text>
        ) : null}
      </Field>

      {upgradeLine ? <RestoreUpgradeLine line={upgradeLine} /> : null}

      <Field
        label={t('interface:videoRestore.picker.title')}
        error={running.length === 0 ? t('interface:videoRestore.picker.noneSelected') : null}
        hint={
          total > 0
            ? t('interface:videoRestore.picker.runningTotal', {
                count: running.length,
                estimate: estimate(total),
              })
            : null
        }
      >
        {isLong ? (
          <Text className="text-sm text-subtle" testID="restore-long-one-model">
            {t('interface:videoRestore.mode.oneModel')}
          </Text>
        ) : null}
        {groups.map(([group, list]) =>
          list.length === 0 ? null : (
            <View key={group} className="gap-2">
              {group === 'long' ? null : (
                <Text className="text-sm font-semibold">
                  {t(
                    group === 'video'
                      ? 'interface:videoRestore.picker.videoGroup'
                      : 'interface:videoRestore.picker.frameGroup',
                  )}
                </Text>
              )}
              {isLong ? (
                <Chips
                  testIDPrefix="restore-model"
                  label={t('interface:videoRestore.picker.title')}
                  options={list.map((m) => ({
                    value: m.id,
                    label: m.displayName || m.id,
                    disabled: !m.available,
                  }))}
                  value={running[0] ?? null}
                  onChange={(id) => onChange(withModels(value, [id], caps.models))}
                />
              ) : (
                <MultiChips
                  testIDPrefix="restore-model"
                  options={list.map((m) => ({
                    value: m.id,
                    label: m.displayName || m.id,
                    disabled: !m.available,
                  }))}
                  value={value.models}
                  onToggle={(id) =>
                    onChange(withModels(value, toggleId(value.models, id), caps.models))
                  }
                />
              )}
              {list.map((m) => (
                <VideoModelRow
                  key={m.id}
                  model={m}
                  selected={running.includes(m.id)}
                  estimate={estimate(estimateSeconds(m.estSecondsPerFrame, clip, fps))}
                />
              ))}
            </View>
          ),
        )}
      </Field>

      <Field
        label={t('interface:imageRestore.panel.scaleLabel')}
        hint={t('tools.restore.videoScaleHint')}
      >
        <Chips
          testIDPrefix="restore-scale"
          options={scaleOptions}
          value={value.scale}
          onChange={(scale) => onChange({ ...value, scale })}
        />
      </Field>

      {isLong ? (
        <Text className="text-sm text-subtle" testID="restore-long-no-frames">
          {t('interface:videoRestore.mode.framesNotIncluded')}
        </Text>
      ) : (
        <>
          <ToggleRow
            label={t('interface:videoRestore.picker.includeFrames')}
            hint={t('tools.restore.includeFramesHint')}
            value={value.includeFrames}
            onChange={(includeFrames) => onChange({ ...value, includeFrames })}
          />
          {value.includeFrames ? (
            <Text className="text-sm text-subtle" testID="restore-frames-note">
              {!fits && caps.chunkFrames
                ? t('interface:videoRestore.picker.framesOnlyShort', { frames: caps.chunkFrames })
                : t('interface:videoRestore.picker.includeFramesWarning')}
            </Text>
          ) : null}
        </>
      )}

      {value.end > 0 ? (
        <RestoreCost
          aiJobs={aiJobs}
          aiJobSeconds={caps.aiJobSeconds}
          remaining={remaining}
          estSeconds={total}
        />
      ) : null}
    </View>
  );
}

// i18n-keys: interface:imageRestore.models.fbcnn.description, interface:imageRestore.models.scunet.description, interface:imageRestore.models.nafnet.description, interface:imageRestore.models.realesrgan.description, interface:imageRestore.models.swinir.description, interface:imageRestore.models.hat.description, interface:imageRestore.models.gfpgan.description, interface:imageRestore.models.codeformer.description
function ImageModelGroup({
  label,
  list,
  value,
  onToggle,
  capped,
  testIDPrefix,
}: {
  label?: string;
  list: ImageRestoreModelInfo[];
  value: string[];
  onToggle: (id: string) => void;
  /** At the output cap: unselected models are greyed (MA29 decision 4). */
  capped: (id: string) => boolean;
  testIDPrefix: string;
}) {
  const { t, i18n } = useTranslation();
  if (list.length === 0) return null;
  return (
    <View className="gap-2">
      {label ? <Text className="text-sm font-semibold">{label}</Text> : null}
      <MultiChips
        testIDPrefix={testIDPrefix}
        options={list.map((m) => ({
          value: m.id,
          label: m.displayName || m.id,
          disabled: !m.available || capped(m.id),
        }))}
        value={value}
        onToggle={onToggle}
      />
      {list.map((m) => {
        const key = `interface:imageRestore.models.${m.id}.description`;
        const off = unavailableLabel(t, m, 'interface:imageRestore.picker.unavailable');
        return off || i18n.exists(key) ? (
          <Text key={m.id} className={`text-sm ${off ? 'text-danger' : 'text-subtle'}`}>
            {`${m.displayName || m.id}: ${off ?? t(key)}`}
          </Text>
        ) : null;
      })}
    </View>
  );
}

/**
 * AI image restoration (MA29 decision 4): optional crop, pre-clean, upscale and face groups with the
 * web's defaults, the chain switch, scale, CodeFormer fidelity and the FBCNN quality factor. The total
 * output count is capped at `caps.maxOutputs`: once reached, further models are disabled.
 */
export function ImageRestoreForm({ value, onChange, ctx }: ToolFormProps<ImageRestoreFormState>) {
  const { t } = useTranslation();
  const caps = ctx?.caps?.imageRestore;
  const uri = ctx?.input?.uri;
  const [cropOn, setCropOn] = useState(value.crop !== null);
  // The oriented size the crop and the output budget are measured against, for the file picked now
  // (MA96's shared helper: the file header, else a full-size probe). Kept in the form state because
  // the options builder reads it; a crop drawn on another photo is dropped with the old size.
  const { size: measured, probe } = useImagePixelSize(uri);
  useEffect(() => {
    const cur = value.imageSize;
    if (cur?.width === measured?.width && cur?.height === measured?.height) return;
    onChange({ ...value, imageSize: measured, crop: cur ? null : value.crop });
  }, [measured, value, onChange]);
  const big = Boolean(
    caps &&
    ctx?.input?.sizeBytes &&
    caps.maxUploadSizeBytes > 0 &&
    ctx.input.sizeBytes > caps.maxUploadSizeBytes,
  );
  useRestoreRejection(ctx?.input, big ? 'too_large' : null, caps?.maxUploadSizeBytes);
  if (!caps) {
    return (
      <Text className="text-sm text-muted-fg" testID="restore-caps-loading">
        {t('interface:imageRestore.panel.loading')}
      </Text>
    );
  }
  const byKind = (k: string) => caps.models.filter((m) => m.kind === k);
  const preclean = byKind('preclean');
  const general = byKind('general');
  const face = byKind('face');
  const effective = {
    ...value,
    preclean: value.precleanEnabled ? value.preclean : [],
    faceModels: value.faceEnabled ? value.faceModels : [],
  };
  const total = countOutputs({ ...effective, chain: effective.chain && chainPossible(effective) });
  const max = caps.maxOutputs;
  /** Would selecting `id` (in `list`) push the count over the cap? */
  const capped = (list: string[], add: Partial<ImageRestoreFormState>) => (id: string) => {
    if (!(max > 0) || list.includes(id)) return false;
    const next = { ...effective, ...add };
    const nextChain = next.chain && chainPossible(next);
    return countOutputs({ ...next, chain: nextChain }) > max;
  };
  const scaleOptions = scaleChips(t, value.models.concat(effective.faceModels), caps.models);
  const size = value.imageSize;

  return (
    <View className="gap-4" testID="image-restore-form">
      <Text className="text-sm text-muted-fg">{t('tools.restore.gpuNote')}</Text>
      {big ? (
        <Text className="text-sm text-danger" accessibilityLiveRegion="polite">
          {t('interface:imageRestore.panel.tooLarge', {
            max: formatBytes(caps.maxUploadSizeBytes),
          })}
        </Text>
      ) : null}

      {uri ? (
        <Field label={t('interface:imageRestore.selector.title')}>
          {probe}
          <ToggleRow
            label={t('tools.restore.cropToggle')}
            hint={t('interface:imageRestore.selector.dragHint')}
            value={cropOn}
            onChange={(on) => {
              setCropOn(on);
              if (!on) onChange({ ...value, crop: null });
            }}
          />
          {cropOn && size ? (
            <CropRectEditor
              key={uri}
              uri={uri}
              sourceWidth={size.width}
              sourceHeight={size.height}
              value={value.crop}
              aspect={null}
              onChange={(crop) => onChange({ ...value, crop })}
            />
          ) : null}
          {size ? (
            <Num className="text-sm text-subtle" testID="restore-crop-readout">
              {value.crop && cropOn
                ? t('interface:imageRestore.selector.cropReadout', {
                    w: value.crop.width,
                    h: value.crop.height,
                  })
                : t('interface:imageRestore.selector.fullReadout', {
                    w: size.width,
                    h: size.height,
                  })}
            </Num>
          ) : null}
        </Field>
      ) : null}

      {preclean.length > 0 ? (
        <View className="gap-2">
          <ToggleRow
            label={t('interface:imageRestore.picker.precleanToggle')}
            hint={t('interface:imageRestore.picker.precleanToggleHint')}
            value={value.precleanEnabled}
            onChange={(on) =>
              onChange({ ...value, precleanEnabled: on, preclean: on ? value.preclean : [] })
            }
          />
          {value.precleanEnabled ? (
            <>
              <ImageModelGroup
                testIDPrefix="restore-preclean"
                list={preclean}
                value={value.preclean}
                capped={capped(value.preclean, { preclean: [...value.preclean, '_'] })}
                onToggle={(id) => onChange({ ...value, preclean: toggleId(value.preclean, id) })}
              />
              <Text className="text-sm text-subtle">
                {t('interface:imageRestore.picker.precleanOrderNote')}
              </Text>
              {value.preclean.includes('fbcnn') ? (
                <Stepper
                  label={t('interface:imageRestore.picker.fbcnnQf')}
                  value={value.fbcnnQualityFactor}
                  min={0}
                  max={100}
                  step={5}
                  format={(n) =>
                    n === 0 ? t('interface:imageRestore.picker.fbcnnQfAuto') : String(n)
                  }
                  onChange={(n) => onChange({ ...value, fbcnnQualityFactor: n })}
                />
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}

      <ImageModelGroup
        testIDPrefix="restore-general"
        label={t('interface:imageRestore.picker.generalGroup')}
        list={general}
        value={value.models}
        capped={capped(value.models, { models: [...value.models, '_'] })}
        onToggle={(id) => {
          const models = toggleId(value.models, id);
          const next = withModels(value, models, caps.models);
          onChange({ ...next, chain: next.chain && models.length > 0 });
        }}
      />

      {face.length > 0 ? (
        <View className="gap-2">
          <ToggleRow
            label={t('interface:imageRestore.picker.faceToggle')}
            hint={t('interface:imageRestore.picker.faceToggleHint')}
            value={value.faceEnabled}
            onChange={(on) =>
              onChange({
                ...value,
                faceEnabled: on,
                faceModels: on ? value.faceModels : [],
                chain: on ? value.chain : false,
              })
            }
          />
          {value.faceEnabled ? (
            <>
              <ImageModelGroup
                testIDPrefix="restore-face"
                list={face}
                value={value.faceModels}
                capped={capped(value.faceModels, { faceModels: [...value.faceModels, '_'] })}
                onToggle={(id) => {
                  const faceModels = toggleId(value.faceModels, id);
                  onChange({ ...value, faceModels, chain: value.chain && faceModels.length > 0 });
                }}
              />
              {value.faceModels.includes('codeformer') ? (
                <Slider
                  testID="restore-fidelity"
                  label={t('interface:imageRestore.picker.fidelityLabel')}
                  value={value.codeformerFidelity}
                  min={0}
                  max={1}
                  step={0.05}
                  format={(n) => n.toFixed(2)}
                  onChange={(codeformerFidelity) => onChange({ ...value, codeformerFidelity })}
                />
              ) : null}
              {value.faceModels.includes('codeformer') ? (
                <Text className="text-sm text-subtle">
                  {t('interface:imageRestore.picker.fidelityHint')}
                </Text>
              ) : null}
              {caps.chainSupported && chainPossible(effective) ? (
                <ToggleRow
                  label={t('interface:imageRestore.picker.chainToggle')}
                  hint={t('interface:imageRestore.picker.chainHint')}
                  value={value.chain}
                  disabled={
                    !value.chain && max > 0 && countOutputs({ ...effective, chain: true }) > max
                  }
                  onChange={(chain) => onChange({ ...value, chain })}
                />
              ) : null}
              {value.faceModels.length > 0 ? (
                <Text className="text-sm text-subtle">
                  {t('interface:imageRestore.picker.generativeWarning')}
                </Text>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}

      <Field
        label={t('interface:imageRestore.panel.scaleLabel')}
        hint={t('interface:imageRestore.panel.scaleHint')}
      >
        <Chips
          testIDPrefix="restore-scale"
          options={scaleOptions}
          value={value.scale}
          onChange={(scale) => onChange({ ...value, scale })}
        />
      </Field>

      <View className="gap-1" testID="restore-outputs">
        {total === 0 ? (
          <Text className="text-sm text-danger">
            {t('interface:imageRestore.picker.noneSelected')}
          </Text>
        ) : (
          <Num className="text-sm text-muted-fg">
            {t('interface:imageRestore.picker.totalOutputs', { count: total })}
          </Num>
        )}
        {max > 0 ? (
          <Num className="text-sm text-subtle">{t('tools.restore.maxOutputs', { max })}</Num>
        ) : null}
        {max > 0 && total > max ? (
          <Text className="text-sm text-danger">
            {t('interface:imageRestore.picker.overBudget', { max })}
          </Text>
        ) : null}
      </View>
      {cropOn && value.crop ? (
        <Button
          variant="ghost"
          label={t('interface:imageRestore.selector.useEntireImage')}
          onPress={() => {
            setCropOn(false);
            onChange({ ...value, crop: null });
          }}
        />
      ) : null}
    </View>
  );
}
