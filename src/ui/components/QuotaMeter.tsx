import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { formatNumber } from '@/lib/format';
import { colors } from '../tokens';
import { Num, Text } from './Text';

export type QuotaTone = 'data' | 'premium' | 'primary' | 'muted';

/** Mirrors media-manipulator-ui/components/account/quota-meter.tsx toneFor(). */
export function quotaTone(used: number, limit: number): QuotaTone {
  if (limit <= 0) return 'muted';
  const ratio = used / limit;
  if (ratio >= 1) return 'primary';
  if (ratio >= 0.6) return 'premium';
  return 'data';
}

/** The pending skeleton's placeholder for each number (same width as a short count). */
const DASH = '—';

const TONE_COLOR: Record<QuotaTone, string> = {
  data: colors.data,
  premium: colors.premium,
  primary: colors.primary,
  muted: colors.mutedFg,
};

export interface QuotaMeterProps {
  metric?: 'ops' | 'ai_ops';
  used: number;
  /** `<= 0` is the API's "no daily limit": shows the infinity sign and no fill. */
  limit: number;
  /** Allowance not known yet: a same-size "— / —" skeleton. */
  pending?: boolean;
}

/**
 * Daily allowance readout (mono numerals) over a 2 pt bar. The bar fills from the start edge.
 * Web MM177: the legend names the allowance ("Jobs" / "AI"), the count is a plain "used / limit",
 * and each screen-reader name starts with the visible text ("Jobs 60 / 100 …").
 */
export function QuotaMeter({ metric = 'ops', used, limit, pending }: QuotaMeterProps) {
  const { t } = useTranslation();
  const ai = metric === 'ai_ops';
  const label = t(ai ? 'interface:quotaMeter.aiLabel' : 'interface:quotaMeter.opsLabel');
  const unlimited = !pending && limit <= 0;
  const tone = pending ? 'muted' : quotaTone(used, limit);
  const ratio = pending || unlimited ? 0 : Math.min(1, used / limit);
  const readout = pending
    ? `${DASH} / ${DASH}`
    : unlimited
      ? '∞'
      : `${formatNumber(used)} / ${formatNumber(limit)}`;
  const a11y = pending
    ? label
    : unlimited
      ? ai
        ? t('interface:planSummary.aiOpsUnlimited')
        : t('accessibility:quotaMeter.gaugeUnlimited', { label })
      : t(ai ? 'accessibility:quotaMeter.aiGauge' : 'accessibility:quotaMeter.gauge', {
          label,
          used,
          limit,
        });
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={a11y}
      accessibilityValue={pending || unlimited ? undefined : { min: 0, max: limit, now: used }}
      testID={pending ? 'quota-meter-pending' : `quota-meter-${tone}`}
    >
      <Text className="text-xs text-muted-fg">{label}</Text>
      <Num className="text-sm" style={{ color: TONE_COLOR[tone] }}>
        {readout}
      </Num>
      <View className="mt-1 h-0.5 rounded-xs bg-edge">
        <View
          style={{
            height: 2,
            width: `${ratio * 100}%`,
            backgroundColor: TONE_COLOR[tone],
            alignSelf: 'flex-start',
          }}
        />
      </View>
    </View>
  );
}
