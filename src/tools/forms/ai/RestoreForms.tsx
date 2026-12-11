import { useEffect, useRef, useState } from 'react';
import { EVENTS } from '@/analytics/events';
import { track } from '@/analytics/track';
import { useImagePixelSize } from '@/files/imagePixelSize';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { ImageRestoreModelInfo, RestoreModelInfo } from '@/api/schemas/restore';
import { formatBytes } from '@/lib/format';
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
  ASSUMED_FPS,
  chainPossible,
  clampClip,
  countOutputs,
  DEFAULT_MAX_CLIP_SECONDS,
  defaultClip,
  estimateSeconds,
  fourXRefused,
  MIN_CLIP_SECONDS,
  toggleId,
  tooWide,
  withModels,
  type ImageRestoreFormState,
  type RestoreScale,
  type VideoRestoreFormState,
} from '../../options/restore';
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

/**
 * AI video restoration (MA29 decision 3): clip window on the MA18 trim scrubber, models grouped like the
 * web, scale restricted to what every selected model runs, and the frames ZIP switch.
 */
export function VideoRestoreForm({ value, onChange, ctx }: ToolFormProps<VideoRestoreFormState>) {
  const { t } = useTranslation();
  const estimate = useEstimate();
  const caps = ctx?.caps?.videoRestore;
  const input = ctx?.input;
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
  const maxClip = caps.maxClipSeconds > 0 ? caps.maxClipSeconds : DEFAULT_MAX_CLIP_SECONDS;
  const clip = Math.max(0, value.end - value.start);
  const models = caps.models;
  const groups: [string, RestoreModelInfo[]][] = [
    ['frame', models.filter((m) => m.group !== 'video')],
    ['video', models.filter((m) => m.group === 'video')],
  ];
  const fps = ASSUMED_FPS;
  const total = value.models.reduce((sum, id) => {
    const m = models.find((x) => x.id === id);
    return sum + (m ? estimateSeconds(m.estSecondsPerFrame, clip, fps) : 0);
  }, 0);
  const scaleOptions = scaleChips(t, value.models, models, {
    no4x: fourXRefused(input?.width, input?.height),
  });
  const overRecommended = caps.recommendedClipSeconds > 0 && clip > caps.recommendedClipSeconds;
  const overFrames = caps.maxFrames > 0 && Math.round(clip * fps) > caps.maxFrames;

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

      <Field label={t('tools.restore.clipLabel', { seconds: maxClip })}>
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
              frames: Math.round(clip * fps),
            })}
          </Num>
        ) : null}
        {overFrames ? (
          <Text className="text-sm text-danger">
            {t('interface:videoRestore.selector.overFrameBudget', { maxFrames: caps.maxFrames })}
          </Text>
        ) : overRecommended ? (
          <Text className="text-sm text-subtle">
            {t('interface:videoRestore.selector.overRecommended', {
              seconds: caps.recommendedClipSeconds,
            })}
          </Text>
        ) : null}
      </Field>

      <Field
        label={t('interface:videoRestore.picker.title')}
        error={value.models.length === 0 ? t('interface:videoRestore.picker.noneSelected') : null}
        hint={
          total > 0
            ? t('interface:videoRestore.picker.runningTotal', {
                count: value.models.length,
                estimate: estimate(total),
              })
            : null
        }
      >
        {groups.map(([group, list]) =>
          list.length === 0 ? null : (
            <View key={group} className="gap-2">
              <Text className="text-sm font-semibold">
                {t(
                  group === 'video'
                    ? 'interface:videoRestore.picker.videoGroup'
                    : 'interface:videoRestore.picker.frameGroup',
                )}
              </Text>
              <MultiChips
                testIDPrefix="restore-model"
                options={list.map((m) => ({
                  value: m.id,
                  label: m.displayName || m.id,
                  disabled: !m.available,
                }))}
                value={value.models}
                onToggle={(id) => onChange(withModels(value, toggleId(value.models, id), models))}
              />
              {list.map((m) => (
                <VideoModelRow
                  key={m.id}
                  model={m}
                  selected={value.models.includes(m.id)}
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

      <ToggleRow
        label={t('interface:videoRestore.picker.includeFrames')}
        hint={t('tools.restore.includeFramesHint')}
        value={value.includeFrames}
        onChange={(includeFrames) => onChange({ ...value, includeFrames })}
      />
      {value.includeFrames ? (
        <Text className="text-sm text-subtle">
          {t('interface:videoRestore.picker.includeFramesWarning')}
        </Text>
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
