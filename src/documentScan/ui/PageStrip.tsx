/* eslint-disable react-hooks/refs -- gesture callbacks run on touch events, never during render; they read the drag state through refs by design. */
/**
 * The page strip (ticket MA30 decision 4): the pages in upload order as a vertical list of thumbnails, with
 * reorder by long-press then drag (row-height steps, the Layers sheet pattern), Move up / Move down for
 * screen readers and as buttons, and delete. Rows animate in, out and into their new place (Reanimated
 * layout animations; plain `style`, never NativeWind `className`, on an `Animated.View`).
 */
import { Image } from 'expo-image';
import { ChevronDown, ChevronUp, GripVertical, Trash2 } from 'lucide-react-native';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { FadeIn, FadeOut, LinearTransition } from 'react-native-reanimated';
import { formatBytes } from '@/lib/format';
import { Num, Text } from '@/ui/components/Text';
import { colors, hitTarget, motion, radius } from '@/ui/tokens';
import type { ScanPage } from '../pages';

export const ROW = 76;
const THUMB = 56;

/** Where a row dragged by `dy` lands in the list (clamped). */
export const dropIndex = (from: number, dy: number, count: number) =>
  Math.max(0, Math.min(count - 1, from + Math.round(dy / ROW)));

function IconButton({
  label,
  onPress,
  disabled,
  testID,
  children,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      hitSlop={4}
      style={{
        width: hitTarget - 8,
        height: hitTarget,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: disabled ? 0.35 : 1,
      }}
    >
      {children}
    </Pressable>
  );
}

function PageRow({
  page,
  index,
  count,
  onMove,
  onRemove,
}: {
  page: ScanPage;
  index: number;
  count: number;
  onMove: (from: number, to: number) => void;
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [dy, setDy] = useState(0);
  const dragging = useRef(false);
  const label = t('interface:documentScan.pageOrder.pageLabel', { n: index + 1 });

  const drag = Gesture.Pan()
    .runOnJS(true)
    .activateAfterLongPress(250)
    .onStart(() => {
      dragging.current = true;
    })
    .onUpdate((e) => setDy(e.translationY))
    .onEnd((e) => {
      const to = dropIndex(index, e.translationY, count);
      if (to !== index) onMove(index, to);
    })
    .onFinalize(() => {
      dragging.current = false;
      setDy(0);
    });

  const lifted = dy !== 0;
  return (
    <Animated.View
      entering={FadeIn.duration(motion.base)}
      exiting={FadeOut.duration(motion.fast)}
      layout={LinearTransition.duration(motion.base)}
      testID={`page-row-${index}`}
      style={{
        transform: [{ translateY: dy }, { scale: lifted ? 1.02 : 1 }],
        zIndex: lifted ? 2 : 0,
        minHeight: ROW,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 8,
        borderRadius: radius.lg,
        borderWidth: 1,
        borderColor: lifted ? colors.data : colors.edge,
        backgroundColor: lifted ? colors.surface2 : colors.surface1,
      }}
    >
      <GestureDetector gesture={drag}>
        <Pressable
          accessibilityRole="adjustable"
          accessibilityLabel={label}
          accessibilityHint={t('interface:documentScan.pageOrder.drag')}
          accessibilityActions={[
            { name: 'moveUp', label: t('interface:photo.layers.moveUp') },
            { name: 'moveDown', label: t('interface:photo.layers.moveDown') },
          ]}
          onAccessibilityAction={(e) => {
            const to = index + (e.nativeEvent.actionName === 'moveUp' ? -1 : 1);
            if (to >= 0 && to < count) onMove(index, to);
          }}
          testID={`page-handle-${index}`}
          style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}
        >
          <GripVertical size={18} color={colors.subtle} />
          <Image
            source={{ uri: page.uri }}
            contentFit="cover"
            style={{
              width: THUMB,
              height: THUMB,
              borderRadius: radius.md,
              backgroundColor: colors.surface3,
            }}
          />
          <View style={{ flex: 1, gap: 2 }}>
            <Text className="font-semibold">{label}</Text>
            <Num className="text-xs text-subtle">{formatBytes(page.sizeBytes)}</Num>
          </View>
        </Pressable>
      </GestureDetector>
      <IconButton
        label={t('interface:photo.layers.moveUp')}
        disabled={index === 0}
        onPress={() => onMove(index, index - 1)}
        testID={`page-up-${index}`}
      >
        <ChevronUp size={20} color={colors.mutedFg} />
      </IconButton>
      <IconButton
        label={t('interface:photo.layers.moveDown')}
        disabled={index === count - 1}
        onPress={() => onMove(index, index + 1)}
        testID={`page-down-${index}`}
      >
        <ChevronDown size={20} color={colors.mutedFg} />
      </IconButton>
      <IconButton
        label={t('interface:documentScan.pageOrder.remove')}
        onPress={() => onRemove(page.id)}
        testID={`page-remove-${index}`}
      >
        <Trash2 size={18} color={colors.danger} />
      </IconButton>
    </Animated.View>
  );
}

export function PageStrip({
  pages,
  onMove,
  onRemove,
}: {
  pages: readonly ScanPage[];
  onMove: (from: number, to: number) => void;
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (pages.length === 0) return null;
  return (
    <View className="gap-2" testID="page-strip">
      <Text className="font-semibold">
        {t('interface:documentScan.pageOrder.title', { count: pages.length })}
      </Text>
      <Text className="text-sm text-muted-fg">{t('interface:documentScan.pageOrder.hint')}</Text>
      {pages.map((p, i) => (
        <PageRow
          key={p.id}
          page={p}
          index={i}
          count={pages.length}
          onMove={onMove}
          onRemove={onRemove}
        />
      ))}
    </View>
  );
}
