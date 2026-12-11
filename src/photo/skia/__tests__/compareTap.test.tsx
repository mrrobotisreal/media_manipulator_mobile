/**
 * MA79 item 3: two one-finger taps 0.15 s apart registered once with a tap tool armed. The tool's
 * gesture runs as `Exclusive(twoFingerTap, tool)`, so its tap, already ended, waits for the
 * two-finger compare tap to fail, and RNGH's Tap only fails `maxDelay` after a release that did not
 * complete it (200 ms by default); an ended handler ignores touches until reset, so the second tap
 * was lost. The compare tap now gives up at once (`maxDelay(0)`) in the same tree, so double-tap
 * zoom and hold-to-compare without a tool are unchanged.
 * The gesture builders are recorded through a chain proxy (PhotoCanvas renders with the jest Skia
 * mock; reanimated and worklets as in photoCanvasAsync.test.tsx).
 */
import { render } from '@testing-library/react-native';
import type { SkImage } from 'react-native-skia';
import { newPhotoDoc, parsePhotoDoc } from '../../photoTypes';
import { COMPARE_TAP_MAX_DELAY_MS, PhotoCanvas, type DocFeed } from '../PhotoCanvas';
import type { PhotoPipeline } from '../pipeline';

jest.mock('react-native-reanimated', () => ({
  useSharedValue: (v: unknown) => ({ value: v }),
  useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
  useAnimatedReaction: () => undefined,
  withTiming: (v: unknown) => v,
}));
jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...a: unknown[]) => void, ...a: unknown[]) => fn(...a),
  scheduleOnUI: (fn: () => void) => fn(),
}));

interface Built {
  kind: string;
  calls: [string, unknown[]][];
  parts?: Built[];
}
const mockBuilt: Built[] = [];
let mockRoot: Built | null = null;
jest.mock('react-native-gesture-handler', () => {
  const gesture = (kind: string, parts?: Built[]) => {
    const b: Built = { kind, calls: [], parts };
    mockBuilt.push(b);
    const p: Record<string, unknown> = new Proxy(
      {},
      {
        get: (_t, k) =>
          k === '__built'
            ? b
            : (...a: unknown[]) => {
                b.calls.push([String(k), a]);
                return p;
              },
      },
    );
    return p;
  };
  const unwrap = (gs: unknown[]) => gs.map((g) => (g as { __built: Built }).__built);
  return {
    Gesture: {
      Tap: () => gesture('Tap'),
      Pan: () => gesture('Pan'),
      Pinch: () => gesture('Pinch'),
      LongPress: () => gesture('LongPress'),
      Race: (...gs: unknown[]) => gesture('Race', unwrap(gs)),
      Exclusive: (...gs: unknown[]) => gesture('Exclusive', unwrap(gs)),
      Simultaneous: (...gs: unknown[]) => gesture('Simultaneous', unwrap(gs)),
    },
    GestureDetector: ({ gesture: g, children }: { gesture: unknown; children: unknown }) => {
      mockRoot = (g as { __built: Built }).__built;
      return children;
    },
  };
});

const image = { width: () => 10, height: () => 10 } as unknown as SkImage;
const doc = (() => {
  const r = parsePhotoDoc(newPhotoDoc(10, 10));
  if (!r.ok) throw new Error(r.error);
  return r.doc;
})();
const feed: DocFeed = { get: () => doc, subscribe: () => () => undefined };
const pipeline = {
  render: jest.fn(async () => ({ shader: {}, width: 10, height: 10 })),
  readPixels: jest.fn(async () => null),
} as unknown as PhotoPipeline;

const has = (b: Built, name: string, ...args: unknown[]) =>
  b.calls.some(([k, a]) => k === name && args.every((x, i) => a[i] === x));

async function mount(toolGesture: unknown | null) {
  mockBuilt.length = 0;
  mockRoot = null;
  await render(
    <PhotoCanvas
      image={image}
      sourceId="s"
      previewScale={1}
      doc={feed}
      pipeline={pipeline}
      tools={
        toolGesture
          ? {
              active: true,
              gesture: toolGesture as never,
              maskView: 'off',
              viewLayerId: null,
              ignoreCrop: false,
              revision: 0,
            }
          : undefined
      }
    />,
  );
  return mockRoot!;
}

describe('PhotoCanvas compare tap and tool taps (MA79 item 3)', () => {
  it('with a tap tool armed, the compare tap fails at once after a one-finger release', async () => {
    // Stand-in for the tool's own gesture (a Tap made by the test, recorded like the canvas's).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Gesture } = require('react-native-gesture-handler');
    const toolTap = Gesture.Tap();
    const root = await mount(toolTap);
    expect(root.kind).toBe('Race');
    const exclusive = root.parts!.find((p) => p.kind === 'Exclusive')!;
    const [compare, tool] = exclusive.parts!;
    expect(tool).toBe((toolTap as { __built: Built }).__built);
    expect(has(compare!, 'minPointers', 2)).toBe(true);
    expect(COMPARE_TAP_MAX_DELAY_MS).toBe(0);
    expect(has(compare!, 'maxDelay', 0)).toBe(true);
  });

  it('without a tool, double-tap zoom and hold-to-compare are still there', async () => {
    const root = await mount(null);
    const exclusive = root.parts!.find((p) => p.kind === 'Exclusive')!;
    expect(exclusive.parts!.map((p) => p.kind)).toEqual(['Tap', 'Tap', 'LongPress']);
    expect(has(exclusive.parts![1]!, 'numberOfTaps', 2)).toBe(true);
  });
});
