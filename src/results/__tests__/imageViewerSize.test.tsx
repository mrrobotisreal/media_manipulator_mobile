/**
 * MA79 item 4: the image result viewer shows the file's pixel size (its header), not the decoded
 * display size expo-image reports in `onLoad` (a downsampled decode: "996 × 996" for 3000 × 3000).
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { headerSizeOf } from '@/files/imagePixelSize';
import { ImageViewer } from '../viewers/ImageViewer';
import type { ResultDescriptor } from '../describe';

function pngHeader(w: number, h: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

let mockBytes: Uint8Array | null = pngHeader(3000, 3000);
const mockFile = {
  uri: 'file:///cache/results/j1/out.png',
  size: 1234,
  open: () => {
    if (!mockBytes) throw new Error('cannot open');
    const bytes = mockBytes;
    return { readBytes: (n: number) => bytes.slice(0, n), close: jest.fn() };
  },
};
jest.mock('../useResultFile', () => ({
  useResultFile: () => ({ state: { status: 'ready', file: mockFile }, reload: jest.fn() }),
}));
jest.mock('@/analytics/resultEvents', () => ({ trackResultPreviewed: jest.fn() }));
// ZoomContainer / ImageCompare load reanimated's worklets (no jest backing): plain stand-ins.
jest.mock('../ZoomContainer', () => ({
  ZoomContainer: ({ children }: { children: unknown }) => children,
  useZoomState: () => ({}),
}));
jest.mock('../compare/ImageCompare', () => ({ ImageCompare: () => null }));
jest.mock('../viewers/LoadState', () => ({ LoadState: () => null }));
jest.mock('react-native-svg', () => ({ SvgUri: () => null }));
jest.mock('../Checkerboard', () => ({ Checkerboard: () => null }));
jest.mock('expo-image', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  return {
    Image: (p: { onLoad?: (e: unknown) => void }) => (
      <View testID="result-image" onLoad={p.onLoad} />
    ),
  };
});

const descriptor = {
  jobId: 'j1',
  fileName: 'out.png',
  kind: 'image',
} as unknown as ResultDescriptor;

describe('ImageViewer dimensions (MA79)', () => {
  beforeEach(() => {
    mockBytes = pngHeader(3000, 3000);
  });

  it("shows the file header's size, not the downsampled decode", async () => {
    await render(<ImageViewer descriptor={descriptor} context={{} as never} />);
    await fireEvent(screen.getByTestId('result-image'), 'onLoad', {
      source: { width: 996, height: 996 },
    });
    expect(await screen.findByTestId('result-image-dimensions')).toHaveTextContent(/3000 × 3000/);
  });

  it('falls back to the decoded size when the header cannot be read', async () => {
    mockBytes = null;
    await render(<ImageViewer descriptor={descriptor} context={{} as never} />);
    await fireEvent(screen.getByTestId('result-image'), 'onLoad', {
      source: { width: 640, height: 480 },
    });
    expect(await screen.findByTestId('result-image-dimensions')).toHaveTextContent(/640 × 480/);
  });

  it('headerSizeOf closes the handle and never throws', () => {
    const close = jest.fn();
    const f = { open: () => ({ readBytes: () => pngHeader(7, 9), close }) };
    expect(headerSizeOf(f as never)).toEqual({ width: 7, height: 9 });
    expect(close).toHaveBeenCalled();
    expect(
      headerSizeOf({
        open: () => {
          throw new Error('x');
        },
      } as never),
    ).toBeNull();
  });
});
