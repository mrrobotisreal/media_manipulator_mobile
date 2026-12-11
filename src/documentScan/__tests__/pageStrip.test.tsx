/**
 * MA30 decision 4: the page strip (reorder, delete, the 90 MB budget block), the re-encode pipeline, and the
 * form's intake (scanner pages in order, cancel = nothing, scanner unavailable -> pick instead) through to
 * Start with the strip order.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '@/i18n';
import { track } from '@/analytics/track';
import type { DocumentScanCapabilities } from '@/api/schemas/documentScan';
import {
  budgetBlock,
  fitLongEdge,
  movePage,
  preparePages,
  TOTAL_BUDGET_BYTES,
  type PrepareDeps,
  type ScanPage,
} from '../pages';
import { documentScanDefaults } from '@/tools/options/documentScan';
import { PageStrip } from '../ui/PageStrip';
import { DocumentScanBody } from '../ui/DocumentScanForm';

// The shared reanimated mock loads react-native-worklets' native module, which has no jest backing; the
// strip only needs Animated.View and the layout-animation builders (CropRectEditor.test.tsx pattern).
jest.mock('react-native-reanimated', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  const builder: Record<string, unknown> = {};
  builder.duration = () => builder;
  return {
    __esModule: true,
    default: { View },
    FadeIn: builder,
    FadeOut: builder,
    LinearTransition: builder,
  };
});
jest.mock('@/analytics/track', () => ({ track: jest.fn(), setContext: jest.fn() }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('lucide-react-native', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/ui/components/ProgressBar', () => ({ ProgressBar: () => null }));
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('../reencode', () => ({
  newScanSession: () => 'docscan_test',
  sessionDirUri: () => 'file:///cache/intake/docscan_test/',
  discardScanSession: jest.fn(),
  deletePageFile: jest.fn(),
  realPrepareDeps: () => ({ encode: jest.fn(), discardSource: jest.fn(), newId: () => 'x' }),
}));

const MB = 1024 * 1024;
const page = (id: string, sizeBytes = MB): ScanPage => ({
  id,
  uri: `file:///cache/intake/docscan_test/page-${id}.jpg`,
  sizeBytes,
  width: 2480,
  height: 3000,
  source: 'camera',
});

const wrap = (ui: React.ReactElement) => <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>;

describe('page strip model', () => {
  it('moves a page (drag page 3 first) and clamps', () => {
    const ps = ['a', 'b', 'c'];
    expect(movePage(ps, 2, 0)).toEqual(['c', 'a', 'b']);
    expect(movePage(ps, 0, 9)).toEqual(['b', 'c', 'a']);
    expect(movePage(ps, 1, 1)).toBe(ps);
  });

  it('long edge <= 3000 px: only larger pages are resized, on their long side', () => {
    expect(fitLongEdge(4032, 3024)).toEqual({ width: 3000 });
    expect(fitLongEdge(3024, 4032)).toEqual({ height: 3000 });
    expect(fitLongEdge(2480, 3000)).toBeNull();
  });

  it('blocks Start over the 90 MB budget, over the page cap, and when empty', () => {
    expect(budgetBlock([], { maxPages: 50 })).toEqual({ reason: 'empty' });
    expect(budgetBlock([page('a'), page('b')], { maxPages: 1 })).toEqual({
      reason: 'too_many_pages',
      max: 1,
    });
    const big = Array.from({ length: 10 }, (_, i) => page(String(i), 10 * MB));
    expect(budgetBlock(big, { maxPages: 50 })).toEqual({
      reason: 'too_large',
      limitBytes: TOTAL_BUDGET_BYTES,
    });
    expect(budgetBlock(big.slice(0, 8), { maxPages: 50 })).toBeNull();
    // A smaller plan cap wins (the API caps the whole body at the tier's maxFileBytes).
    expect(budgetBlock(big.slice(0, 8), { maxPages: 50, maxRequestBytes: 50 * MB })).toEqual({
      reason: 'too_large',
      limitBytes: 50 * MB,
    });
  });

  it('re-encodes in order, refuses pages over the per-image cap, counts unreadable ones', async () => {
    const encoded: string[] = [];
    let n = 0;
    const deps: PrepareDeps = {
      newId: () => `p${++n}`,
      discardSource: jest.fn(),
      encode: async (uri, dir, name) => {
        encoded.push(uri);
        if (uri.endsWith('bad.jpg')) throw new Error('decode');
        return {
          uri: `${dir}${name}`,
          width: 3000,
          height: 2000,
          sizeBytes: uri.endsWith('huge.jpg') ? 30 * MB : 2 * MB,
        };
      },
    };
    const progress: number[] = [];
    const out = await preparePages(
      ['file:///a.jpg', 'file:///bad.jpg', 'file:///huge.jpg', 'file:///b.jpg'],
      {
        source: 'camera',
        sessionDir: 'file:///s/',
        maxImageBytes: 25 * MB,
        onProgress: (d) => progress.push(d),
      },
      deps,
    );
    expect(encoded).toEqual([
      'file:///a.jpg',
      'file:///bad.jpg',
      'file:///huge.jpg',
      'file:///b.jpg',
    ]);
    expect(out.pages.map((p) => p.uri)).toEqual(['file:///s/page-p1.jpg', 'file:///s/page-p4.jpg']);
    expect(out.tooLarge).toBe(1);
    expect(out.failed).toBe(1);
    expect(progress).toEqual([1, 2, 3, 4]);
    expect(deps.discardSource).toHaveBeenCalledTimes(4);
  });
});

describe('<PageStrip />', () => {
  it('reorders with Move up / Move down and deletes', async () => {
    const onMove = jest.fn();
    const onRemove = jest.fn();
    await render(
      wrap(
        <PageStrip pages={[page('a'), page('b'), page('c')]} onMove={onMove} onRemove={onRemove} />,
      ),
    );
    expect(screen.getByText('Pages (3)')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('page-up-2'));
    expect(onMove).toHaveBeenLastCalledWith(2, 1);
    await fireEvent.press(screen.getByTestId('page-down-0'));
    expect(onMove).toHaveBeenLastCalledWith(0, 1);
    // Screen readers: the row's adjustable actions.
    await fireEvent(screen.getByTestId('page-handle-1'), 'accessibilityAction', {
      nativeEvent: { actionName: 'moveUp' },
    });
    expect(onMove).toHaveBeenLastCalledWith(1, 0);
    await fireEvent.press(screen.getByTestId('page-remove-1'));
    expect(onRemove).toHaveBeenCalledWith('b');
  });
});

const CAPS: DocumentScanCapabilities = {
  enabled: true,
  printedAvailable: true,
  handwritingAvailable: true,
  docxAvailable: true,
  paddleOcrAvailable: true,
  secondOpinionAvailable: true,
  precleanAvailable: true,
  summaryAvailable: false,
  languages: ['eng'],
  maxImages: 50,
  maxPages: 100,
  maxImageBytes: 25 * MB,
  unavailable: null,
};

describe('<DocumentScanBody /> intake and Start', () => {
  beforeEach(() => (track as jest.Mock).mockClear());

  async function mount(over: Partial<Parameters<typeof DocumentScanBody>[0]['deps']> = {}) {
    const start = jest.fn(() => 'local_1');
    const open = jest.fn();
    let ids = 0;
    const prepare = jest.fn(
      async (uris: readonly string[], opts: { source: 'camera' | 'picker' }) => ({
        pages: uris.map((u) => ({ ...page(`${++ids}`, 3 * MB), uri: u, source: opts.source })),
        tooLarge: 0,
        failed: 0,
      }),
    );
    const onChange = jest.fn();
    const deps = { start, open, prepare, ...over };
    const utils = await render(
      wrap(
        <DocumentScanBody
          value={documentScanDefaults}
          onChange={onChange}
          caps={CAPS}
          deps={deps as never}
        />,
      ),
    );
    return { start, open, prepare, onChange, utils };
  }

  it('scanner pages land in scan order; drag page 3 first; Start sends the strip order', async () => {
    const scan = jest.fn(async () => ({
      status: 'pages' as const,
      uris: ['file:///s/1.jpg', 'file:///s/2.jpg', 'file:///s/3.jpg'],
      dropped: 0,
    }));
    const { start, open } = await mount({ scan });
    await act(async () => {
      fireEvent.press(screen.getByTestId('doc-scan-camera'));
    });
    expect(scan).toHaveBeenCalledWith(50);
    expect(screen.getByText('Pages (3)')).toBeTruthy();
    // One file_selected for the batch, source camera, the batch total.
    expect(track).toHaveBeenCalledWith('file_selected', {
      file_extension: 'jpg',
      size_bytes: 9 * MB,
      file_size_mb: 9,
      media_kind: 'image',
      source: 'camera',
    });
    await fireEvent.press(screen.getByTestId('page-up-2'));
    await fireEvent.press(screen.getByTestId('page-up-1'));
    await fireEvent.press(screen.getByTestId('tool-start'));
    const pages = (start.mock.calls[0] as unknown as [ScanPage[]])[0];
    expect(pages.map((p) => p.uri)).toEqual([
      'file:///s/3.jpg',
      'file:///s/1.jpg',
      'file:///s/2.jpg',
    ]);
    expect(open).toHaveBeenCalledWith('local_1');
  });

  it('a scanner cancel adds nothing and sends no event', async () => {
    const scan = jest.fn(async () => ({ status: 'cancel' as const }));
    const { prepare } = await mount({ scan });
    await act(async () => {
      fireEvent.press(screen.getByTestId('doc-scan-camera'));
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(screen.queryByTestId('page-strip')).toBeNull();
    expect(track).not.toHaveBeenCalled();
  });

  it('scanner unavailable: file_rejected scanner_unavailable and "Pick photos instead"', async () => {
    const scan = jest.fn(async () => ({ status: 'unavailable' as const }));
    const pick = jest.fn(async () => ['content://media/1']);
    await mount({ scan, pick });
    await act(async () => {
      fireEvent.press(screen.getByTestId('doc-scan-camera'));
    });
    expect(track).toHaveBeenCalledWith('file_rejected', {
      reason: 'scanner_unavailable',
      file_extension: undefined,
      size_bytes: undefined,
      limit_bytes: undefined,
    });
    expect(screen.getByTestId('doc-scan-unavailable')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByText('Pick photos instead'));
    });
    expect(pick).toHaveBeenCalledWith(50);
    expect(track).toHaveBeenCalledWith(
      'file_selected',
      expect.objectContaining({ source: 'picker' }),
    );
  });

  it('over the 90 MB budget Start is blocked with the ticket copy', async () => {
    let ids = 0;
    const prepare = jest.fn(async (uris: readonly string[]) => ({
      pages: uris.map((u) => ({ ...page(`${++ids}`, 20 * MB), uri: u })),
      tooLarge: 0,
      failed: 0,
    }));
    const scan = jest.fn(async () => ({
      status: 'pages' as const,
      uris: ['1', '2', '3', '4', '5'].map((n) => `file:///s/${n}.jpg`),
      dropped: 0,
    }));
    const { start } = await mount({ scan, prepare });
    await act(async () => {
      fireEvent.press(screen.getByTestId('doc-scan-camera'));
    });
    expect(screen.getByTestId('doc-scan-block')).toBeTruthy();
    expect(
      screen.getByText(/Too many large pages — remove some or split the document/),
    ).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tool-start'));
    expect(start).not.toHaveBeenCalled();
    // Delete one page: 80 MB is under the budget again.
    await fireEvent.press(screen.getByTestId('page-remove-0'));
    expect(screen.queryByTestId('doc-scan-block')).toBeNull();
  });
});
