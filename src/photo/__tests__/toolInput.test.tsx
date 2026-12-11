/**
 * MA79 items 1–3 (Aperture tool input, found in MA60's device check):
 * 1. Brush Paint / Erase and size are reachable while the brush is armed (the sheet is hidden then).
 * 2. A tool reads the canvas's live view when a gesture starts, not the view of its last render
 *    (arming a tool re-fits the canvas without a re-render: the first tap landed ~88 px off).
 * Item 3 (the compare tap holding tool taps back) is `skia/__tests__/compareTap.test.tsx`.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { fireGestureHandler, getByGestureTestId } from 'react-native-gesture-handler/jest-utils';
import type { SharedValue } from 'react-native-reanimated';
import { i18n } from '@/i18n';
import { createSnapshots } from '../history';
import { maskOfLayer } from '../maskOps';
import { makePhotoStore, photoActions } from '../photoStore';
import { newPhotoDoc, parsePhotoDoc } from '../photoTypes';
import type { ViewState } from '../tools/canvasMath';
import { createToolStore } from '../tools/toolState';
import { useToolOverlay, type ToolDeps } from '../tools/ToolOverlay';
import type { CanvasToolHost } from '../skia/PhotoCanvas';
import { ArmedToolBar } from '../ui/ArmedToolBar';
import { EditorProvider } from '../ui/EditorContext';

jest.mock('lucide-react-native', () => new Proxy({}, { get: () => () => null }));

const docOf = () => {
  const r = parsePhotoDoc({
    ...newPhotoDoc(4000, 3000),
    layers: [{ id: 'L', type: 'exposure', params: { ev: 1 } }],
  });
  if (!r.ok) throw new Error(r.error);
  return r.doc;
};

describe('armed tool bar (MA79 item 1)', () => {
  async function mount(tool: 'brush' | 'redEye') {
    const store = makePhotoStore();
    store.dispatch(photoActions.loaded({ projectId: 'p1', doc: docOf() }));
    const tools = createToolStore();
    tools.set({ tool });
    await render(
      <I18nextProvider i18n={i18n}>
        <EditorProvider
          value={{
            store,
            haptics: false,
            extra: {
              tools,
              snapshots: createSnapshots(),
              sourceSize: { width: 4000, height: 3000 },
            },
          }}
        >
          <ArmedToolBar tools={tools} />
        </EditorProvider>
      </I18nextProvider>,
    );
    return { tools };
  }

  it('with the brush armed, Erase can be picked and Paint picked back', async () => {
    const { tools } = await mount('brush');
    expect(screen.getByTestId('photo-tool-armed')).toHaveTextContent(/Brush/);
    expect(tools.get().brush.erase).toBe(false);
    await fireEvent.press(screen.getByRole('tab', { name: 'Erase' }));
    expect(tools.get().brush.erase).toBe(true);
    expect(screen.getByRole('tab', { name: 'Erase' }).props.accessibilityState.selected).toBe(true);
    await fireEvent.press(screen.getByRole('tab', { name: 'Paint' }));
    expect(tools.get().brush.erase).toBe(false);
    expect(screen.getByTestId('photo-tool-brush-size')).toBeTruthy();
  });

  it('other tools show only their name and Done; Done disarms', async () => {
    const { tools } = await mount('redEye');
    expect(screen.queryByTestId('photo-tool-brush')).toBeNull();
    await fireEvent.press(screen.getByTestId('photo-tool-done'));
    expect(tools.get().tool).toBe('none');
    expect(screen.queryByTestId('photo-tool-bar')).toBeNull();
  });
});

describe('tool gestures read the live view (MA79 item 2)', () => {
  // Image 400 × 300 preview px. Before arming: canvas 400 × 600, scale 1 (image at y 150..450).
  // Arming shows the slim bar: the canvas shrinks to 400 × 424 and re-fits (image at y 62..362),
  // which moves the image up by 88 pt, the offset seen on the phone.
  const before: ViewState = {
    canvasW: 400,
    canvasH: 600,
    imageW: 400,
    imageH: 300,
    scale: 1,
    tx: 0,
    ty: 0,
  };
  const after: ViewState = { ...before, canvasH: 424 };

  async function setup() {
    const store = makePhotoStore();
    store.dispatch(photoActions.loaded({ projectId: 'p1', doc: docOf() }));
    const tools = createToolStore();
    const deps: ToolDeps = {
      store,
      tools,
      sourceSize: { width: 4000, height: 3000 },
      readPixel: async () => null,
      brushAlpha: () => null,
      encodePng: async () => '',
      healStrokes: [],
    };
    let host: CanvasToolHost | null = null;
    // The gestures register (and get their test ids) only when attached to a detector.
    function Harness({ rev }: { rev: number }) {
      const h = useToolOverlay(deps, rev);
      host = h;
      return (
        <GestureDetector gesture={h.gesture!}>
          <View />
        </GestureDetector>
      );
    }
    const r = await render(<Harness rev={0} />);
    const hook = {
      get host() {
        return host!;
      },
      rerender: (rev: number) => r.rerender(<Harness rev={rev} />),
    };
    return { store, tools, hook };
  }

  it('the first tap after arming red-eye lands where it was touched', async () => {
    const { store, tools, hook } = await setup();
    const sv = { value: before } as unknown as SharedValue<ViewState>;
    // The overlay renders once with the pre-arming view (that is what the old code kept).
    await act(async () => {
      hook.host.overlay?.(sv);
    });
    // Arm red-eye: the canvas re-fits through the shared value only.
    await act(async () => {
      tools.set({ tool: 'redEye' });
    });
    await hook.rerender(1);
    (sv as { value: ViewState }).value = after;
    // A tap on the image centre as it is now drawn: (200, 212).
    await act(async () => {
      fireGestureHandler(getByGestureTestId('photo-tool-tap'), [{ x: 200, y: 212 }]);
    });
    const d = store.getState().doc!;
    const layer = d.layers.find((l) => l.type === 'redEye');
    expect(layer).toBeTruthy();
    const c = maskOfLayer(d, layer!.id)!.components[0] as { center: { x: number; y: number } };
    expect(c.center.x).toBeCloseTo(0.5, 4);
    // The stale view would have put it 88 pt (0.2933 of the image height) lower: y 0.2067.
    expect(c.center.y).toBeCloseTo(0.5, 4);
  });

  it('two taps in a row both reach the tool (two red-eye layers)', async () => {
    const { store, tools, hook } = await setup();
    const sv = { value: after } as unknown as SharedValue<ViewState>;
    await act(async () => {
      tools.set({ tool: 'redEye' });
    });
    await hook.rerender(1);
    hook.host.overlay?.(sv);
    await act(async () => {
      fireGestureHandler(getByGestureTestId('photo-tool-tap'), [{ x: 120, y: 120 }]);
      fireGestureHandler(getByGestureTestId('photo-tool-tap'), [{ x: 280, y: 120 }]);
    });
    expect(store.getState().doc!.layers.filter((l) => l.type === 'redEye')).toHaveLength(2);
  });
});
