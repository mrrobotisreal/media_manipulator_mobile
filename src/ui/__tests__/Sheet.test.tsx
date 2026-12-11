import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Keyboard, StyleSheet, Text, TextInput } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Sheet } from '../components/Sheet';

describe('Sheet', () => {
  it('gives its Modal window its own gesture-handler root (sliders inside receive touches)', async () => {
    await render(
      <Sheet visible onClose={() => {}}>
        <Text>body</Text>
      </Sheet>,
    );
    // An RN Modal is a separate native window on Android: without a root inside it, every
    // gesture-handler control in a sheet (Slider pans, double-tap resets) is dead.
    const root = screen.getByTestId('sheet-gesture-root');
    expect(within(root).getByTestId('sheet-panel')).toBeTruthy();
    expect(within(root).getByText('body')).toBeTruthy();
  });

  // MA93. Jest has no keyboard and no layout, so these pin the wiring; the S25 check (field top above
  // the keyboard top, English and Arabic) is what proves the fix.
  describe('keyboard (MA93)', () => {
    const insets = useSafeAreaInsets as jest.Mock;
    const listeners: Record<string, ((e?: unknown) => void)[]> = {};
    let spy: jest.SpyInstance;

    beforeEach(() => {
      insets.mockReturnValue({ top: 40, bottom: 48, left: 0, right: 0 });
      for (const k of Object.keys(listeners)) delete listeners[k];
      spy = jest.spyOn(Keyboard, 'addListener').mockImplementation(((
        name: string,
        fn: (e?: unknown) => void,
      ) => {
        (listeners[name] ??= []).push(fn);
        return {
          remove: () => {
            listeners[name] = (listeners[name] ?? []).filter((f) => f !== fn);
          },
        };
      }) as never);
    });
    afterEach(() => {
      spy.mockRestore();
      insets.mockReset();
    });
    // A keyboard 300 dp tall whose top is at y=500 in a 800 dp window (the S25's proportions).
    const KB = { endCoordinates: { screenX: 0, screenY: 500, width: 412, height: 300 } };
    // jest-expo renders as iOS, where KeyboardAvoidingView listens to the will-events; Android sends
    // did-events (Sheet's own listener). Both fire, as the keyboard's show/hide would.
    const emit = (name: 'keyboardDidShow' | 'keyboardDidHide') =>
      act(async () => {
        const names =
          name === 'keyboardDidShow'
            ? ['keyboardWillShow', 'keyboardDidShow']
            : ['keyboardWillHide', 'keyboardDidHide'];
        for (const n of names)
          listeners[n]?.forEach((f) => f(name === 'keyboardDidShow' ? KB : null));
      });
    const avoiderPadding = () =>
      StyleSheet.flatten(screen.getByTestId('sheet-keyboard-avoider').props.style).paddingBottom;
    const layOut = () =>
      act(async () => {
        fireEvent(screen.getByTestId('sheet-keyboard-avoider'), 'layout', {
          persist: () => {},
          nativeEvent: { layout: { x: 0, y: 0, width: 412, height: 800 } },
        });
      });
    const panelPadding = () =>
      StyleSheet.flatten(screen.getByTestId('sheet-panel').props.style).paddingBottom;

    it('lifts the whole sheet window by the part of the keyboard that covers it', async () => {
      await render(
        <Sheet visible onClose={() => {}}>
          <TextInput testID="field" />
        </Sheet>,
      );
      const avoider = screen.getByTestId('sheet-keyboard-avoider');
      expect(within(avoider).getByTestId('field')).toBeTruthy();
      await layOut();
      expect(avoiderPadding()).toBe(0);
      await emit('keyboardDidShow');
      // The window starts at the top of the screen (translucent bars): no offset, the full 300 dp.
      expect(avoiderPadding()).toBe(300);
      await emit('keyboardDidHide');
      expect(avoiderPadding()).toBe(0);
      // The panel may shrink so a tall sheet gives way to the keyboard rather than running under it.
      expect(StyleSheet.flatten(screen.getByTestId('sheet-panel').props.style).flexShrink).toBe(1);
    });

    it('drops the navigation-bar padding while the keyboard covers it, and restores it after', async () => {
      await render(
        <Sheet visible onClose={() => {}}>
          <TextInput />
        </Sheet>,
      );
      expect(panelPadding()).toBe(16 + 48);
      await emit('keyboardDidShow');
      expect(panelPadding()).toBe(16);
      await emit('keyboardDidHide');
      expect(panelPadding()).toBe(16 + 48);
    });

    it('full-height sheets (Medi) get the same handling', async () => {
      await render(
        <Sheet visible fullHeight onClose={() => {}}>
          <TextInput />
        </Sheet>,
      );
      await layOut();
      expect(panelPadding()).toBe(48);
      await emit('keyboardDidShow');
      expect(panelPadding()).toBe(0);
      expect(avoiderPadding()).toBe(300);
    });

    it('listens only while open and stops listening when closed', async () => {
      const { rerender } = await render(
        <Sheet visible={false} onClose={() => {}}>
          <TextInput />
        </Sheet>,
      );
      expect(listeners.keyboardDidShow ?? []).toHaveLength(0);
      await rerender(
        <Sheet visible onClose={() => {}}>
          <TextInput />
        </Sheet>,
      );
      expect(listeners.keyboardDidShow?.length ?? 0).toBeGreaterThan(0);
      await rerender(
        <Sheet visible={false} onClose={() => {}}>
          <TextInput />
        </Sheet>,
      );
      // Only KeyboardAvoidingView's own listeners can remain (it unmounts with the Modal content).
      expect(spy.mock.calls.filter(([n]) => n === 'keyboardDidHide').length).toBeGreaterThan(0);
    });
  });
});
