import { fireEvent, render, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { track } from '@/analytics/track';
import { resetResultAnalyticsForTests } from '@/analytics/resultEvents';
import { i18n } from '@/i18n';
import { ImageCompare } from '../compare/ImageCompare';
import type { ResultDescriptor } from '../describe';

jest.mock('@/analytics/track', () => ({ track: jest.fn() }));
/** MA96: uri -> header bytes for the size lines (a uri not here cannot be opened). */
const mockHeaders = new Map<string, Uint8Array>();
jest.mock('expo-file-system', () => ({
  File: class {
    mockUri: string;
    constructor(u: string) {
      this.mockUri = u;
    }
    get size() {
      return 1000;
    }
    open() {
      const bytes = mockHeaders.get(this.mockUri);
      if (!bytes) throw new Error('cannot open');
      return { readBytes: (n: number) => bytes.slice(0, n), close: () => undefined };
    }
  },
}));
// expo-image as a View that keeps onLoad, so a test can report a decoded size.
jest.mock('expo-image', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  return {
    Image: (p: { source: { uri: string }; onLoad?: unknown }) => (
      <View testID={`img:${p.source.uri}`} onLoad={p.onLoad} />
    ),
  };
});

function pngHeader(w: number, h: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}
jest.mock('../ZoomContainer', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Pressable } = require('react-native');
  return {
    useZoomState: () => ({}),
    ZoomContainer: ({ children, onTap }: { children: unknown; onTap?: () => void }) => (
      <Pressable testID="zoom-tap" onPress={onTap}>
        {children}
      </Pressable>
    ),
  };
});
jest.mock('../Checkerboard', () => ({ Checkerboard: () => null }));

const descriptor = {
  kind: 'image',
  mime: 'image/png',
  fileName: 'out.png',
  jobId: 'job-1',
  downloadUrl: '',
  mimeFromServer: false,
  sizeBytes: 380,
  original: { uri: 'file:///cache/originals/job-1/in.jpg', name: 'in.jpg', kind: 'image' },
} as ResultDescriptor;

const renderCompare = () =>
  render(
    <I18nextProvider i18n={i18n}>
      <ImageCompare
        descriptor={descriptor}
        context={{ jobId: 'job-1', toolSlug: 'image-converter', mediaKind: 'image' }}
        resultUri="file:///cache/results/job-1/out.png"
        resultBytes={380}
        zoom={{} as never}
      />
    </I18nextProvider>,
  );

const compareCalls = () =>
  (track as jest.Mock).mock.calls.filter(([n]) => n === 'result_compare_used');

beforeEach(() => {
  (track as jest.Mock).mockClear();
  resetResultAnalyticsForTests();
  mockHeaders.clear();
});

describe('ImageCompare', () => {
  it('starts in wipe (emits once), shows the size delta, and mode switches emit once per mode', async () => {
    await renderCompare();
    expect(compareCalls()).toHaveLength(1);
    expect(compareCalls()[0][1]).toEqual({ job_id: 'job-1', kind: 'image', mode: 'wipe' });
    expect(screen.getByText('−62% vs original')).toBeTruthy();
    expect(screen.getByTestId('compare-handle')).toBeTruthy();

    await fireEvent.press(screen.getByRole('tab', { name: 'Toggle' }));
    expect(compareCalls()).toHaveLength(2);
    expect(compareCalls()[1][1]).toMatchObject({ mode: 'toggle' });
    expect(screen.queryByTestId('compare-handle')).toBeNull();

    // Back and forth never re-emits a mode already used.
    await fireEvent.press(screen.getByRole('tab', { name: 'Wipe' }));
    await fireEvent.press(screen.getByRole('tab', { name: 'Toggle' }));
    expect(compareCalls()).toHaveLength(2);
  });

  it('toggle mode flips the label chip between Original and Result on tap', async () => {
    await renderCompare();
    await fireEvent.press(screen.getByRole('tab', { name: 'Toggle' }));
    expect(screen.getByText('Original')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('zoom-tap'));
    expect(screen.getByText('Result')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('zoom-tap'));
    expect(screen.getByText('Original')).toBeTruthy();
  });

  it('MA96: shows Original and Result sizes from the files, not the decoded display size', async () => {
    mockHeaders.set('file:///cache/originals/job-1/in.jpg', pngHeader(640, 480));
    mockHeaders.set('file:///cache/results/job-1/out.png', pngHeader(2560, 1920));
    await renderCompare();
    expect(screen.getByTestId('compare-dimensions-original')).toHaveTextContent(
      'Original · Dimensions: 640 × 480',
    );
    expect(screen.getByTestId('compare-dimensions-result')).toHaveTextContent(
      'Result · Dimensions: 2560 × 1920',
    );
    // A downsampled decode never replaces the header's answer.
    await fireEvent(screen.getByTestId('img:file:///cache/results/job-1/out.png'), 'onLoad', {
      source: { width: 996, height: 747 },
    });
    expect(screen.getByTestId('compare-dimensions-result')).toHaveTextContent(/2560 × 1920/);
  });

  it('MA96: a format the header reader does not know shows the decoded size, else a dash', async () => {
    mockHeaders.set('file:///cache/results/job-1/out.png', pngHeader(1200, 900));
    await renderCompare();
    expect(screen.getByTestId('compare-dimensions-original')).toHaveTextContent(/Dimensions: —/);
    await fireEvent(screen.getByTestId('img:file:///cache/originals/job-1/in.jpg'), 'onLoad', {
      source: { width: 300, height: 225 },
    });
    expect(screen.getByTestId('compare-dimensions-original')).toHaveTextContent(/300 × 225/);
  });

  it('MA96: no size line when neither size is known yet', async () => {
    await renderCompare();
    expect(screen.queryByTestId('compare-dimensions')).toBeNull();
  });
});
