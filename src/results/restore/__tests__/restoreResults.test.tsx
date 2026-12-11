/** MA29 decision 6: the multi-output result (chips, failed models, compare on images, video player). */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { Provider } from 'react-redux';
import { resetResultAnalyticsForTests } from '@/analytics/resultEvents';
import { track } from '@/analytics/track';
import { i18n } from '@/i18n';
import { snapshot } from '@/jobs/testFixtures';
import { makeReadyStore } from '@/state/testing';
import { MultiOutputResult } from '../MultiOutputResult';
import { bundleName, outputCacheName, outputUrl, restoreKindOf } from '../outputs';

let mockImage: { data?: unknown; error?: unknown; isError?: boolean } = {};
let mockVideo: { data?: unknown; error?: unknown; isError?: boolean } = {};
const mockPlayer = jest.fn();
jest.mock('@/analytics/track', () => ({ track: jest.fn() }));
jest.mock('expo-router', () => ({ router: { replace: jest.fn(), push: jest.fn() } }));
jest.mock('lucide-react-native', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/api/endpoints/restore', () => ({
  useGetImageRestoreResultsQuery: (_id: string, o: { skip: boolean }) =>
    o.skip ? {} : { refetch: jest.fn(), ...mockImage },
  useGetVideoRestoreResultsQuery: (_id: string, o: { skip: boolean }) =>
    o.skip ? {} : { refetch: jest.fn(), ...mockVideo },
}));
jest.mock('@/api/baseQuery', () => ({
  ...jest.requireActual('@/api/baseQuery'),
  buildHeaders: async () => ({ Authorization: 'Bearer t' }),
}));
jest.mock('../useOutputFile', () => ({
  realOutputDeps: {},
  fetchOutputFile: jest.fn(),
  useOutputFile: (_k: string, _j: string, o?: { id: string }) => ({
    state: o
      ? { status: 'ready', file: { uri: `file:///cache/results/job-1/restore-${o.id}.png` } }
      : { status: 'loading', progress: 0 },
    reload: jest.fn(),
  }),
}));
jest.mock('../RestoreVideoPlayer', () => ({
  RestoreVideoPlayer: (p: { source: { uri: string } }) => {
    mockPlayer(p.source.uri);
    return null;
  },
}));
jest.mock('../../compare/ImageCompare', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Text } = require('react-native');
  return {
    ImageCompare: (p: { resultUri: string; descriptor: { original: { uri: string } } }) => (
      <Text testID="compare">{`${p.descriptor.original.uri} vs ${p.resultUri}`}</Text>
    ),
  };
});
jest.mock('../../ZoomContainer', () => ({
  useZoomState: () => ({}),
  ZoomContainer: ({ children }: { children: unknown }) => children,
}));
jest.mock('../../viewers/ArchiveViewer', () => ({ ArchiveViewer: () => null }));
jest.mock('@/files/download', () => ({ downloadResult: jest.fn(), ResultGoneError: class {} }));
jest.mock('@/files/save', () => ({ saveResult: jest.fn() }));
jest.mock('@/files/saveDeps', () => ({ realSaveDeps: () => ({}) }));
jest.mock('../../actionDeps', () => ({ realDeleteDeps: () => ({}) }));
jest.mock('../../deleteJob', () => ({ deleteResult: jest.fn() }));
jest.mock('@/ui/components/ProgressBar', () => ({ ProgressBar: () => null }));
jest.mock('@/ui/components/ProcessingIndicator', () => ({ ProcessingIndicator: () => null }));

const imageResults = {
  jobId: 'job-1',
  original: {
    id: 'original',
    label: '',
    kind: '',
    width: 800,
    height: 600,
    fileName: 'original.png',
    sizeBytes: 1000,
    status: 'completed',
  },
  results: [
    {
      id: 'realesrgan',
      label: 'Real-ESRGAN',
      kind: 'general',
      width: 1600,
      height: 1200,
      fileName: 'realesrgan.png',
      sizeBytes: 4000,
      status: 'completed',
    },
    {
      id: 'codeformer_on_original',
      label: 'CodeFormer',
      kind: 'face',
      width: 1600,
      height: 1200,
      fileName: 'codeformer.png',
      sizeBytes: 4100,
      status: 'completed',
      generativeNote: 'Faces are re-drawn.',
    },
    {
      id: 'hat',
      label: 'HAT',
      kind: 'general',
      width: 0,
      height: 0,
      fileName: '',
      sizeBytes: 0,
      status: 'failed',
      error: 'Out of GPU memory',
    },
  ],
};
const videoResults = {
  jobId: 'job-2',
  original: {
    id: 'original',
    label: '',
    width: 640,
    height: 360,
    fileName: 'original.mp4',
    sizeBytes: 1000,
    mime: 'video/mp4',
  },
  models: [
    {
      id: 'realesrgan',
      group: 'frame',
      status: 'completed',
      durationSeconds: 5,
      width: 2560,
      height: 1440,
      fileName: 'realesrgan.mp4',
      sizeBytes: 9000,
    },
    { id: 'basicvsrpp', group: 'video', status: 'failed', durationSeconds: 0, error: 'Timed out' },
  ],
};

async function renderResult(kind: 'image' | 'video', jobId: string) {
  const { store } = await makeReadyStore();
  const job = snapshot({
    id: jobId,
    status: 'completed',
    mode: kind === 'image' ? 'image_restore' : 'restore',
    resultSizeBytes: 50_000,
  });
  await render(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <MultiOutputResult
          kind={kind}
          job={job}
          surface="tool_page"
          toolSlug="ai-image-restoration"
        />
      </I18nextProvider>
    </Provider>,
  );
}

const compareCalls = () =>
  (track as jest.Mock).mock.calls.filter((c) => c[0] === 'result_compare_used').map((c) => c[1]);

beforeEach(() => {
  (track as jest.Mock).mockClear();
  mockPlayer.mockClear();
  resetResultAnalyticsForTests();
});

describe('multi-output result: image', () => {
  beforeEach(() => {
    mockImage = { data: imageResults };
    mockVideo = {};
  });

  it('chips list Original then every model; the first completed model shows, compared to the original', async () => {
    await renderResult('image', 'job-1');
    expect(screen.getByTestId('restore-output-original')).toBeTruthy();
    expect(screen.getByTestId('restore-output-realesrgan')).toBeTruthy();
    expect(screen.getByTestId('restore-output-codeformer_on_original')).toBeTruthy();
    expect(screen.getByTestId('compare').props.children).toBe(
      'file:///cache/results/job-1/restore-original.png vs file:///cache/results/job-1/restore-realesrgan.png',
    );
    expect(screen.getByText('1600 × 1200')).toBeTruthy();
  });

  it('a failed model stays listed (chip disabled) with its error under the viewer', async () => {
    await renderResult('image', 'job-1');
    const chip = screen.getByTestId('restore-output-hat');
    expect(chip.props.accessibilityState?.disabled).toBe(true);
    const list = screen.getByTestId('restore-failed-list');
    expect(list).toBeTruthy();
    expect(screen.getByText(/Out of GPU memory/)).toBeTruthy();
  });

  it('switching chips swaps the output, shows its notes and tracks result_compare_used ab once', async () => {
    await renderResult('image', 'job-1');
    await fireEvent.press(screen.getByTestId('restore-output-codeformer_on_original'));
    expect(screen.getByTestId('compare').props.children).toContain(
      'restore-codeformer_on_original.png',
    );
    expect(screen.getByText('Faces are re-drawn.')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('restore-output-realesrgan'));
    expect(compareCalls()).toEqual([{ job_id: 'job-1', kind: 'image', mode: 'ab' }]);
  });

  it('result_viewed reports an archive result with an original', async () => {
    await renderResult('image', 'job-1');
    const viewed = (track as jest.Mock).mock.calls.find((c) => c[0] === 'result_viewed');
    expect(viewed![1]).toEqual({
      job_id: 'job-1',
      kind: 'archive',
      surface: 'tool_page',
      has_original: true,
    });
  });

  it('the Original chip shows the plain image (nothing to compare against)', async () => {
    await renderResult('image', 'job-1');
    await fireEvent.press(screen.getByTestId('restore-output-original'));
    expect(screen.queryByTestId('compare')).toBeNull();
  });

  it('a results error offers a retry; a 400 "not completed" keeps loading quietly', async () => {
    mockImage = { isError: true, error: { status: 500 } };
    await renderResult('image', 'job-1');
    expect(screen.getByTestId('restore-results-error')).toBeTruthy();
  });

  it('a 400 "Job not completed" is never shown as an error', async () => {
    mockImage = { isError: true, error: { status: 400 } };
    await renderResult('image', 'job-1');
    expect(screen.queryByTestId('restore-results-error')).toBeNull();
    expect(screen.queryByTestId('multi-output-result')).toBeNull();
  });
});

describe('multi-output result: video', () => {
  beforeEach(() => {
    mockVideo = { data: videoResults };
    mockImage = {};
  });

  it('plays the selected model from the inline route; the failed one is listed', async () => {
    await renderResult('video', 'job-2');
    await screen.findByTestId('multi-output-result');
    expect(screen.getByTestId('restore-output-basicvsrpp').props.accessibilityState?.disabled).toBe(
      true,
    );
    expect(screen.getByText(/Timed out/)).toBeTruthy();
    expect(mockPlayer).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/video-restore\/job-2\/result\/realesrgan/),
    );
    await fireEvent.press(screen.getByTestId('restore-output-original'));
    expect(mockPlayer).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/video-restore\/job-2\/result\/original/),
    );
    expect(compareCalls()).toEqual([{ job_id: 'job-2', kind: 'video', mode: 'ab' }]);
  });
});

describe('restoration output helpers', () => {
  it('maps job modes and tool ids to the kind', () => {
    expect(restoreKindOf('restore')).toBe('video');
    expect(restoreKindOf('image_restore')).toBe('image');
    expect(restoreKindOf(undefined, 'image-restore')).toBe('image');
    expect(restoreKindOf('convert', 'image-convert')).toBeNull();
  });

  it('builds the inline URLs, cache names and bundle names', () => {
    expect(outputUrl('image', 'j 1', 'realesrgan', 's/1')).toMatch(
      /\/image-restore\/j%201\/result\/realesrgan\?sid=s%2F1$/,
    );
    expect(outputUrl('video', 'j', 'original')).toMatch(/\/video-restore\/j\/result\/original$/);
    expect(outputCacheName('image', { id: 'hat', fileName: 'x.PNG' })).toBe('restore-hat.png');
    expect(outputCacheName('video', { id: 'rvrt', fileName: '' })).toBe('restore-rvrt.mp4');
    expect(bundleName('video')).toBe('restoration_results.tar.gz');
    expect(bundleName('image', 'mine.tar.gz')).toBe('mine.tar.gz');
  });
});
