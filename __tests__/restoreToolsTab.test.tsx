/** MA29 acceptance: with restoration unconfigured (video capabilities 503) the row is absent from the Tools tab. */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { Provider } from 'react-redux';
import ToolsTab from '../app/(app)/(tabs)/index';
import { i18n } from '@/i18n';
import { makeReadyStore } from '@/state/testing';

const model = (id: string, kind: string) => ({
  id,
  name: id,
  kind,
  description: '',
  scales: [4],
  estSecondsPerFrame: 1,
  available: true,
});
jest.mock('@/api/endpoints/restore', () => ({
  useGetVideoRestoreCapabilitiesQuery: () => ({
    isError: true,
    isSuccess: false,
    error: { status: 503, code: 'unavailable', details: {} },
  }),
  useGetImageRestoreCapabilitiesQuery: () => ({
    isError: false,
    isSuccess: true,
    data: {
      enabled: true,
      models: [model('realesrgan', 'general')],
      maxUploadSizeBytes: 1,
      maxOutputs: 12,
      maxOutputPixels: 1,
      chainSupported: true,
    },
  }),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('lucide-react-native', () => {
  const Stub = () => null;
  return new Proxy({}, { get: () => Stub });
});
jest.mock('@/ui/components/ProcessingIndicator', () => ({}));
jest.mock('@/ui/components/ProgressBar', () => ({}));
jest.mock('@/auth/ui/AuthBanners', () => ({ AuthBanners: () => null }));

describe('Tools tab restoration rows', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('hides Restore video when its capabilities answer 503; shows Restore photo', async () => {
    const { store } = await makeReadyStore();
    await render(
      <Provider store={store}>
        <I18nextProvider i18n={i18n}>
          <ToolsTab />
        </I18nextProvider>
      </Provider>,
    );
    await fireEvent.changeText(screen.getByLabelText('Search tools'), 'restore');
    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    expect(screen.getByText('Restore photo')).toBeTruthy();
    expect(screen.queryByText('Restore video')).toBeNull();
  });
});
