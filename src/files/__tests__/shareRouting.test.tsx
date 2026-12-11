import { act, render, waitFor } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { Provider } from 'react-redux';
import { track } from '@/analytics/track';
import { i18n } from '@/i18n';
import { makeReadyStore } from '@/state/testing';
import { isShareModuleFailure, useShareIntentRouting } from '../share-intent';

const mockPush = jest.fn();
const mockReset = jest.fn();
let mockCtx: {
  hasShareIntent: boolean;
  shareIntent: { files: unknown[] | null };
  resetShareIntent: jest.Mock;
  error?: string | null;
};
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('expo-share-intent', () => ({ useShareIntentContext: () => mockCtx }));
jest.mock('@/analytics/track', () => ({ track: jest.fn() }));
const mockNotice = jest.fn();
jest.mock('@/ui/notice', () => ({ showNotice: (...a: unknown[]) => mockNotice(...a) }));
const mockPrepare = jest.fn(async () => ({ accepted: [], rejected: [] }));
jest.mock('../intake', () => ({ prepareIntake: () => mockPrepare() }));

function Probe() {
  useShareIntentRouting();
  return null;
}

const share = { path: 'content://x', mimeType: 'image/png', fileName: 'a.png', size: 5 };

async function mount(status: string) {
  const { store } = await makeReadyStore();
  store.dispatch({ type: 'auth/statusChanged', payload: status });
  const utils = await render(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <Probe />
      </I18nextProvider>
    </Provider>,
  );
  return { store, ...utils };
}

beforeEach(async () => {
  mockPush.mockClear();
  mockReset.mockClear();
  mockPrepare.mockClear();
  (track as jest.Mock).mockClear();
  mockNotice.mockClear();
  await i18n.changeLanguage('en-US');
});

describe('useShareIntentRouting', () => {
  it('holds the share until auth is ready, then routes to intake and resets', async () => {
    mockCtx = {
      hasShareIntent: true,
      shareIntent: { files: [share] },
      resetShareIntent: mockReset,
    };
    const { store } = await mount('signedOut');
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReset).not.toHaveBeenCalled();
    store.dispatch({ type: 'auth/statusChanged', payload: 'ready' });
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/(app)/intake'));
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it('routes immediately when already signed in', async () => {
    mockCtx = {
      hasShareIntent: true,
      shareIntent: { files: [share] },
      resetShareIntent: mockReset,
    };
    await mount('ready');
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/(app)/intake'));
  });

  it('ignores a text-only share and resets it without navigating', async () => {
    mockCtx = { hasShareIntent: true, shareIntent: { files: null }, resetShareIntent: mockReset };
    await mount('ready');
    expect(mockReset).toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockPrepare).not.toHaveBeenCalled();
  });

  it('does nothing without a share', async () => {
    mockCtx = { hasShareIntent: false, shareIntent: { files: null }, resetShareIntent: mockReset };
    await mount('ready');
    expect(mockPush).not.toHaveBeenCalled();
  });

  describe('a share the app cannot read (MA81)', () => {
    const couldNotOpen = "Couldn't open this file. Try again.";
    const unreadableEvent = {
      message: 'share_unreadable',
      stage: 'share_intent',
      error_type: 'share_unreadable',
      source: 'manual',
    };

    it('module error with no file: shows the notice, records it, never routes to intake', async () => {
      mockCtx = {
        hasShareIntent: false,
        shareIntent: { files: null },
        resetShareIntent: mockReset,
        error: 'Cannot read file info (getFileInfo): content://media/external/images/media/1',
      };
      await mount('ready');
      await waitFor(() => expect(mockNotice).toHaveBeenCalledWith(couldNotOpen, 'error'));
      expect(track).toHaveBeenCalledWith('client_error', unreadableEvent);
      // The URI never leaves the device.
      expect(JSON.stringify((track as jest.Mock).mock.calls)).not.toContain('content://');
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockPrepare).not.toHaveBeenCalled();
      expect(mockReset).toHaveBeenCalled();
    });

    it('a file entry with no name and no size (our patched module) never routes to intake', async () => {
      mockCtx = {
        hasShareIntent: true,
        shareIntent: {
          files: [{ path: 'content://x/2', mimeType: null, fileName: null, size: null }],
        },
        resetShareIntent: mockReset,
        error: 'Cannot read file info (getFileInfo): content://x/2',
      };
      await mount('ready');
      await waitFor(() => expect(mockNotice).toHaveBeenCalledWith(couldNotOpen, 'error'));
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockPrepare).not.toHaveBeenCalled();
      expect(mockReset).toHaveBeenCalled();
      // The error event and the name-less entry are one share: one notice, one event.
      expect(mockNotice).toHaveBeenCalledTimes(1);
      expect((track as jest.Mock).mock.calls.filter((c) => c[0] === 'client_error')).toHaveLength(
        1,
      );
    });

    it('a share of several files keeps the readable ones for intake and still says one failed', async () => {
      mockCtx = {
        hasShareIntent: true,
        shareIntent: {
          files: [share, { path: 'content://x/3', mimeType: null, fileName: null, size: null }],
        },
        resetShareIntent: mockReset,
        error: 'Cannot read file info (getFileInfo): content://x/3',
      };
      await mount('ready');
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/(app)/intake'));
      expect(mockPrepare).toHaveBeenCalledTimes(1);
      expect(mockNotice).toHaveBeenCalledWith(couldNotOpen, 'error');
    });

    it('waits for sign-in before showing the notice (the notice host is in the signed-in layout)', async () => {
      mockCtx = {
        hasShareIntent: false,
        shareIntent: { files: null },
        resetShareIntent: mockReset,
        error: 'Cannot read file info (getFileInfo): content://x/4',
      };
      const { store } = await mount('signedOut');
      expect(mockNotice).not.toHaveBeenCalled();
      await act(async () => {
        store.dispatch({ type: 'auth/statusChanged', payload: 'ready' });
      });
      await waitFor(() => expect(mockNotice).toHaveBeenCalledWith(couldNotOpen, 'error'));
    });

    it("ignores the module's own cache-copy failure: the share still opens from its content URI", async () => {
      expect(isShareModuleFailure('cannot retreive absoluteFilePath for content://x: boom')).toBe(
        false,
      );
      expect(isShareModuleFailure('Cannot read file info (getFileInfo): content://x')).toBe(true);
      expect(isShareModuleFailure('empty uri for file sharing: android.intent.action.SEND')).toBe(
        true,
      );
      expect(isShareModuleFailure(null)).toBe(false);
      mockCtx = {
        hasShareIntent: true,
        shareIntent: { files: [share] },
        resetShareIntent: mockReset,
        error: 'cannot retreive absoluteFilePath for content://x: boom',
      };
      await mount('ready');
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/(app)/intake'));
      expect(mockNotice).not.toHaveBeenCalled();
    });
  });
});
