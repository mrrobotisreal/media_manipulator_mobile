/**
 * The slim bar shown while a canvas tool is armed (the sheet steps aside so the photo can be
 * touched): the tool's name and Done. MA79: with the brush armed it also carries Paint / Erase and
 * the brush size, which used to live only in the hidden Masks sheet, so Erase was unreachable.
 * Hardness and flow stay in the sheet (set before painting). Strings are the sheet's own keys.
 */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Button } from '@/ui/components/Button';
import { Segmented } from '@/ui/components/Segmented';
import { Text } from '@/ui/components/Text';
import { BRUSH_SIZE_MAX, BRUSH_SIZE_MIN } from '../brushEngine';
import { useToolState, type ToolStore } from '../tools/toolState';
import { ParamSlider } from './ParamSlider';

export function ArmedToolBar({ tools }: { tools: ToolStore }) {
  const { t } = useTranslation();
  const tool = useToolState(tools, (s) => s.tool);
  const brush = useToolState(tools, (s) => s.brush);
  if (tool === 'none') return null;
  return (
    <View testID="photo-tool-bar" className="gap-2 border-t border-edge bg-surface-1 px-3 py-2">
      <View className="flex-row items-center gap-2">
        <Text testID="photo-tool-armed" className="flex-1 text-sm">
          {t(`photo.tools.${tool}`)}
        </Text>
        <Button
          testID="photo-tool-done"
          label={t('photo.tools.done')}
          onPress={() => tools.set({ tool: 'none' })}
        />
      </View>
      {tool === 'brush' ? (
        <View testID="photo-tool-brush" className="gap-1">
          <Segmented
            options={[
              { value: 'paint', label: t('interface:photo.masks.brush.paint') },
              { value: 'erase', label: t('interface:photo.masks.brush.erase') },
            ]}
            value={brush.erase ? 'erase' : 'paint'}
            onChange={(v) => tools.setBrush({ erase: v === 'erase' })}
          />
          <ParamSlider
            testID="photo-tool-brush-size"
            label={t('interface:photo.masks.brush.size')}
            value={brush.size}
            min={BRUSH_SIZE_MIN}
            max={BRUSH_SIZE_MAX}
            defaultValue={60}
            undoLabel="brush"
            onValue={(v) => tools.setBrush({ size: v })}
          />
        </View>
      ) : null}
    </View>
  );
}
