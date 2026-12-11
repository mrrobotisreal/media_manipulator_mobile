import { Image } from 'expo-image';
import { useEffect, useMemo, useState } from 'react';
import { I18nManager, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import {
  trackResultCompare,
  type ResultCompareMode,
  ResultContext,
} from '@/analytics/resultEvents';
import { fileHeaderSize, type PixelSize } from '@/files/imagePixelSize';
import { formatBytes } from '@/lib/format';
import { Num, Text } from '@/ui/components/Text';
import { Segmented } from '@/ui/components/Segmented';
import { Checkerboard } from '../Checkerboard';
import { ZoomContainer, type ZoomState } from '../ZoomContainer';
import type { ResultDescriptor } from '../describe';
import { clampWipe, formatDelta, stepWipe, wipeFromPointer } from './wipe';
import { File } from 'expo-file-system';

const fill = { width: '100%', height: '100%' } as const;

/**
 * Original vs result from the cached original (never fetched). Wipe: a drag handle in logical coordinates
 * (0 % = start edge). Toggle: tap to flip. Both layers share one zoom transform.
 */
export function ImageCompare({
  descriptor,
  context,
  resultUri,
  resultBytes,
  zoom,
}: {
  descriptor: ResultDescriptor;
  context: ResultContext;
  resultUri: string;
  resultBytes?: number;
  zoom: ZoomState;
}) {
  const { t } = useTranslation();
  const original = descriptor.original!;
  const [mode, setMode] = useState<ResultCompareMode>('wipe');
  const [pct, setPct] = useState(50);
  const [width, setWidth] = useState(0);
  const [showOriginal, setShowOriginal] = useState(true);
  const isRtl = I18nManager.isRTL;
  // MA96: each side's pixel size, from the file's header like the plain result view (MA79); the
  // displayed image's decoded size only when the header reader does not know the format.
  const headerOriginal = useMemo(() => fileHeaderSize(original.uri), [original.uri]);
  const headerResult = useMemo(() => fileHeaderSize(resultUri), [resultUri]);
  const [decoded, setDecoded] = useState<{ original?: PixelSize; result?: PixelSize }>({});
  const sizeOriginal = headerOriginal ?? decoded.original ?? null;
  const sizeResult = headerResult ?? decoded.result ?? null;
  const onDecoded = (side: 'original' | 'result') => (e: { source: PixelSize }) => {
    const { width, height } = e.source;
    if (width > 0 && height > 0) setDecoded((d) => ({ ...d, [side]: { width, height } }));
  };

  useEffect(() => {
    trackResultCompare(context, descriptor.kind, mode);
  }, [mode, context, descriptor.kind]);

  let originalBytes: number | undefined;
  try {
    originalBytes = new File(original.uri).size || undefined;
  } catch {
    originalBytes = undefined;
  }
  const delta = formatDelta(originalBytes, resultBytes);

  const drag = Gesture.Pan()
    .minDistance(0)
    .enabled(mode === 'wipe')
    .onBegin((e) => setPct(wipeFromPointer(e.x, width, isRtl)))
    .onUpdate((e) => setPct(wipeFromPointer(e.x, width, isRtl)))
    .runOnJS(true);

  const handleStart = `${clampWipe(pct)}%` as const;
  const wipeActive = mode === 'wipe';

  return (
    <View className="gap-3" testID="image-compare">
      <Segmented<ResultCompareMode>
        options={[
          { value: 'wipe', label: t('interface:resultPanel.compareModes.wipe') },
          { value: 'toggle', label: t('interface:resultPanel.compareModes.toggle') },
        ]}
        value={mode}
        onChange={setMode}
      />
      <ZoomContainer
        zoom={zoom}
        style={{ aspectRatio: 1, borderRadius: 8 }}
        onTap={mode === 'toggle' ? () => setShowOriginal((v) => !v) : undefined}
      >
        <Checkerboard />
        <Image
          source={{ uri: resultUri }}
          style={fill}
          contentFit="contain"
          onLoad={headerResult ? undefined : onDecoded('result')}
        />
        {wipeActive || showOriginal ? (
          <View
            testID="compare-original-layer"
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              start: 0,
              width: wipeActive ? handleStart : '100%',
              overflow: 'hidden',
            }}
          >
            <View style={{ position: 'absolute', top: 0, bottom: 0, start: 0, width }}>
              <Image
                source={{ uri: original.uri }}
                style={fill}
                contentFit="contain"
                onLoad={headerOriginal ? undefined : onDecoded('original')}
              />
            </View>
          </View>
        ) : null}
        {wipeActive ? (
          <View
            testID="compare-handle"
            accessibilityRole="adjustable"
            accessibilityLabel={t('interface:resultPanel.compareModes.slider')}
            accessibilityValue={{ text: `${Math.round(pct)}%` }}
            accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
            onAccessibilityAction={(e) =>
              setPct((p) => stepWipe(p, e.nativeEvent.actionName as 'increment' | 'decrement'))
            }
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              start: handleStart,
              width: 2,
              marginStart: -1,
              backgroundColor: '#ECEFF4',
            }}
          />
        ) : null}
      </ZoomContainer>
      {wipeActive ? (
        <GestureDetector gesture={drag}>
          <View
            testID="compare-drag-strip"
            onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
            className="h-10 justify-center rounded-md bg-surface-2"
          >
            <View
              className="h-1.5 rounded-sm bg-primary"
              style={{ width: handleStart, alignSelf: 'flex-start' }}
            />
          </View>
        </GestureDetector>
      ) : (
        <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} />
      )}
      <View className="flex-row items-center justify-between gap-3">
        <Text className="rounded-sm bg-surface-2 px-2 py-1 text-xs">
          {mode === 'toggle' && !showOriginal
            ? t('interface:resultPanel.result')
            : t('interface:resultPanel.original')}
        </Text>
        {delta ? (
          <Num className="text-sm text-data">{t('result.sizeDelta', { delta })}</Num>
        ) : originalBytes !== undefined ? (
          <Num className="text-sm text-muted-fg">{formatBytes(originalBytes)}</Num>
        ) : null}
      </View>
      {sizeOriginal || sizeResult ? (
        <View className="gap-1" testID="compare-dimensions">
          <SizeLine
            testID="compare-dimensions-original"
            label={`${t('interface:resultPanel.original')} · ${t('interface:resultPanel.image.dimensions')}`}
            size={sizeOriginal}
          />
          <SizeLine
            testID="compare-dimensions-result"
            label={`${t('interface:resultPanel.result')} · ${t('interface:resultPanel.image.dimensions')}`}
            size={sizeResult}
          />
        </View>
      ) : null}
    </View>
  );
}

/** "Original · Dimensions: 640 × 480" (the web compare's labels); an em dash while unknown. */
function SizeLine({
  label,
  size,
  testID,
}: {
  label: string;
  size: PixelSize | null;
  testID: string;
}) {
  return (
    <Num testID={testID} className="text-sm text-subtle">
      {label}: {size ? `${size.width} × ${size.height}` : '—'}
    </Num>
  );
}
