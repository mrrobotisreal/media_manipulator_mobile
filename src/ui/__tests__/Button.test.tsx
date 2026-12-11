import { fireEvent, render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { Button } from '../components/Button';

describe('Button', () => {
  it('has button role and min height 44', async () => {
    await render(<Button label="Go" />);
    const b = screen.getByRole('button');
    expect(StyleSheet.flatten(b.props.style).minHeight).toBeGreaterThanOrEqual(44);
  });

  it('fires onPress, but not when disabled or loading', async () => {
    const onPress = jest.fn();
    const { rerender } = await render(<Button label="Go" onPress={onPress} />);
    await fireEvent.press(screen.getByRole('button'));
    expect(onPress).toHaveBeenCalledTimes(1);
    await rerender(<Button label="Go" onPress={onPress} disabled />);
    await fireEvent.press(screen.getByRole('button'));
    await rerender(<Button label="Go" onPress={onPress} loading />);
    await fireEvent.press(screen.getByRole('button'));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button').props.accessibilityState).toMatchObject({ busy: true });
  });

  // MA78. The device is what matters: React Native's Android view manager keeps a stale "busy" content
  // description unless the view has a label to rebuild it from. Jest cannot see the native view, so this
  // pins the two things the fix relies on; the S25 check (uiautomator content-desc) is the proof.
  it('keeps its label as the accessible name through loading, so "busy" never outlives loading', async () => {
    const { rerender } = await render(<Button label="Save" loading />);
    let b = screen.getByRole('button');
    expect(b.props.accessibilityLabel).toBe('Save');
    expect(b.props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    // Loading ends and the button turns disabled in the same render (Aperture's Save on a clean doc).
    await rerender(<Button label="Save" disabled />);
    b = screen.getByRole('button');
    expect(b.props.accessibilityLabel).toBe('Save');
    expect(b.props.accessibilityState.busy).toBeFalsy();
    expect(b.props.accessibilityState.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it("lets a caller's accessibilityLabel win", async () => {
    await render(<Button label="Go" accessibilityLabel="Start the job" />);
    expect(screen.getByRole('button').props.accessibilityLabel).toBe('Start the job');
  });
});
