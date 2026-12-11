import { Image } from 'expo-image';
import { useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SvgUri } from 'react-native-svg';
import { trackResultPreviewed } from '@/analytics/resultEvents';
import { headerSizeOf } from '@/files/imagePixelSize';
import { Num, Text } from '@/ui/components/Text';
import { Checkerboard } from '../Checkerboard';
import { ImageCompare } from '../compare/ImageCompare';
import { ZoomContainer, useZoomState } from '../ZoomContainer';
import { useResultFile } from '../useResultFile';
import { LoadState } from './LoadState';
import type { ViewerProps } from './types';

const HAS_ALPHA = new Set(['png', 'webp', 'avif', 'ico', 'svg']);

/** Downloads to the result cache, then a pinch-zoom image (SVG through `SvgUri`) with an optional compare. */
export function ImageViewer({ descriptor, context }: ViewerProps) {
  const { t } = useTranslation();
  const { state, reload } = useResultFile(
    descriptor.jobId,
    descriptor.fileName,
    descriptor.sizeBytes,
  );
  const zoom = useZoomState();
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const ext = descriptor.fileName.split('.').pop()?.toLowerCase() ?? '';
  const isSvg = ext === 'svg';

  useEffect(() => {
    if (isSvg && state.status === 'ready') trackResultPreviewed(context, 'image');
  }, [isSvg, state.status, context]);
  const file = state.status === 'ready' ? state.file : null;
  // MA79: the file's own pixel size (its header), not the decoded display size, which expo-image
  // downsamples to the view (a 3000 × 3000 export showed "996 × 996"). One small synchronous read
  // per downloaded file (MA96's shared helper); the decoded size is shown when the header cannot say.
  const fileDims = useMemo(() => {
    const s = file && !isSvg ? headerSizeOf(file) : null;
    return s ? { w: s.width, h: s.height } : null;
  }, [file, isSvg]);

  if (state.status !== 'ready') return <LoadState state={state} onRetry={reload} />;
  const uri = state.file.uri;
  const shown = fileDims ?? dims;

  if (descriptor.original) {
    return (
      <ImageCompare
        descriptor={descriptor}
        context={context}
        resultUri={uri}
        resultBytes={descriptor.sizeBytes ?? state.file.size}
        zoom={zoom}
      />
    );
  }

  return (
    <View className="gap-2">
      <ZoomContainer zoom={zoom} style={{ aspectRatio: 1, borderRadius: 8 }}>
        {HAS_ALPHA.has(ext) ? <Checkerboard /> : null}
        {isSvg ? (
          <SvgUri uri={uri} width="100%" height="100%" />
        ) : (
          <Image
            source={{ uri }}
            style={{ width: '100%', height: '100%' }}
            contentFit="contain"
            accessibilityLabel={t('interface:resultPanel.image.resultAlt', {
              fileName: descriptor.fileName,
            })}
            onLoad={(e) => {
              setDims({ w: e.source.width, h: e.source.height });
              trackResultPreviewed(context, 'image');
            }}
          />
        )}
      </ZoomContainer>
      {shown ? (
        <Num testID="result-image-dimensions" className="text-sm text-subtle">
          {t('interface:resultPanel.image.dimensions')}: {shown.w} × {shown.h}
        </Num>
      ) : (
        <Text className="text-sm text-subtle">{t('interface:resultPanel.image.zoom')}</Text>
      )}
    </View>
  );
}
