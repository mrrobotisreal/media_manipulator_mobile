import { useEffect, useState, type ReactNode } from 'react';
import { Keyboard, KeyboardAvoidingView, Modal, Pressable, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

/** Whether the keyboard is up; listens only while the sheet is open. */
function useKeyboardShown(active: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) return;
    const show = Keyboard.addListener('keyboardDidShow', () => setShown(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setShown(false));
    return () => {
      show.remove();
      hide.remove();
      setShown(false);
    };
  }, [active]);
  return shown;
}

/**
 * Bottom sheet on RN Modal. Drag-free in v1; backdrop tap dismisses. Edge-to-edge (Android 15+ draws
 * under the navigation bar), so the panel pads by the bottom inset or its last button sits under Home.
 * An RN Modal is its own native window on Android, outside the app's root GestureHandlerRootView, so
 * the sheet needs its own root or every gesture-handler control inside it (Slider pans, double-tap
 * resets) never receives touches.
 *
 * Keyboard (MA93): edge-to-edge windows no longer resize for the keyboard, so a text field in a sheet
 * sat under it (Aperture's preset name, S25, 2026-12-11). The sheet's window content is one
 * KeyboardAvoidingView (as `KeyboardScroll` and the auth screens use): while the keyboard is up it pads
 * the window by the part the keyboard covers, so the panel sits on the keyboard, and the panel may
 * shrink to the room left. A sheet whose content scrolls (the editor's tool sheet, Darkroom export,
 * the speak sheet) then scrolls the focused field into view: Android's ScrollView does that when it
 * shrinks around a focused child. The navigation-bar padding is dropped while the keyboard covers it.
 * Callers add no keyboard handling of their own (Medi's own avoider was removed here).
 */
export function Sheet({
  visible,
  onClose,
  children,
  fullHeight = false,
}: {
  visible: boolean;
  onClose: () => void;
  children: ReactNode;
  /** Additive (MA54): the panel fills the screen below the status bar (Medi's chat). */
  fullHeight?: boolean;
}) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardShown(visible);
  const bottomInset = keyboard ? 0 : insets.bottom;
  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <GestureHandlerRootView style={{ flex: 1 }} testID="sheet-gesture-root">
        {/* At the top of the window (status and navigation bars are translucent), so the keyboard's
            screen position needs no offset. */}
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior="padding"
          testID="sheet-keyboard-avoider"
        >
          <Pressable
            className={fullHeight ? 'bg-black/60' : 'flex-1 bg-black/60'}
            // A bottom sheet squeezed by the keyboard stops below the status bar.
            style={fullHeight ? { height: insets.top + 12 } : { minHeight: insets.top + 12 }}
            onPress={onClose}
            accessibilityLabel={t('common.close')}
          />
          <View
            className={`rounded-t-xl border-t border-edge bg-surface-1 ${fullHeight ? 'flex-1 px-4 pt-3' : 'p-4'}`}
            style={{
              paddingBottom: fullHeight ? bottomInset : 16 + bottomInset,
              // Lets a tall panel give way to the keyboard instead of running under it.
              flexShrink: 1,
            }}
            testID="sheet-panel"
          >
            {children}
          </View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}
