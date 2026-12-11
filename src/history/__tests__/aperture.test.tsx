/**
 * MA52 decisions 3-4: History's Aperture rows (label, icon, photo_heal hidden), Edit again on an
 * export's result (200 shows, 404 hides), and the Projects segment (lists, opens, deletes) against
 * a fake API.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { Provider } from 'react-redux';
import HistoryTab from '../../../app/(app)/(tabs)/history';
import { track } from '@/analytics/track';
import { setIdTokenProvider } from '@/api/authToken';
import { i18n } from '@/i18n';
import { exportProjectId } from '@/photo/editAgain';
import { EditAgainButton } from '@/photo/ui/EditAgainButton';
import { thumbUri } from '@/projects/ProjectsList';
import { makeReadyStore } from '@/state/testing';
import { flattenHistory } from '../cacheOps';
import { isHiddenInHistory, toolLabel } from '../toolLabel';
import { appVersionString } from '@/lib/userAgent';
import { draftKey, localDraftKey } from '@/photo/drafts';
import { HEAL_JOBS_KEY, pendingHealKey, savePendingHeal } from '@/photo/healPending';
import { ORPHAN_SWEEP_FLAG } from '@/photo/localCleanup';
import { mmkvKeys, mmkvStorage } from '@/state/persist';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  router: { push: (...a: unknown[]) => mockPush(...a), navigate: jest.fn() },
  useFocusEffect: jest.fn(),
}));
jest.mock('lucide-react-native', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/analytics/track', () => ({ track: jest.fn() }));
jest.mock('@/api/hooks', () => ({
  useGetAccountMeQuery: () => ({ data: { limits: { resultRetentionHours: 168 } } }),
}));
jest.mock('react-native-gesture-handler/ReanimatedSwipeable', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: ({ children }: { children: unknown }) => <View>{children as never}</View>,
  };
});

const PID = '0f8b7c1e-2d3a-4b5c-8d9e-0a1b2c3d4e5f';
const PID2 = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const entry = (id: string, over: Record<string, unknown> = {}) => ({
  jobId: id,
  tool: 'photo_export',
  mode: 'jpg',
  mediaKind: 'image',
  sourceFormat: 'jpg',
  targetFormat: 'jpg',
  status: 'completed',
  createdAt: iso(0),
  expired: false,
  deletesOn: iso(-5),
  downloadPath: `/download/${id}`,
  ...over,
});
const project = (id: string, name: string) => ({
  id,
  name,
  revision: 3,
  status: 'ready',
  width: 4000,
  height: 3000,
  hasAlpha: false,
  originalBytes: 3_500_000,
  originalExt: 'jpg',
  thumbUrl: `/api/photo/projects/${id}/thumb`,
  createdAt: iso(2),
  updatedAt: iso(1),
});

interface Fake {
  history: ReturnType<typeof entry>[];
  projects: ReturnType<typeof project>[];
  /** GET /photo/projects/:id status. */
  projectStatus: number;
  capabilities: Record<string, unknown>;
  calls: { method: string; url: string }[];
  /** DELETE /photo/projects/:id status (MA77). */
  deleteStatus?: number;
}
let fake: Fake;
const realFetch = global.fetch;

function json(status: number, body: unknown) {
  return Promise.resolve({
    status,
    headers: new Headers(),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function installFetch() {
  global.fetch = jest.fn((url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    fake.calls.push({ method, url });
    const path = new URL(url).pathname.replace(/^\/api/, '');
    if (path === '/account/history')
      return json(200, { entries: fake.history, total: fake.history.length, limit: 50, offset: 0 });
    if (path === '/photo/capabilities') return json(200, fake.capabilities);
    if (path === '/photo/projects' && method === 'GET')
      return json(200, { projects: fake.projects });
    const m = /^\/photo\/projects\/([^/]+)$/.exec(path);
    if (m && method === 'DELETE') {
      if (fake.deleteStatus && fake.deleteStatus >= 400)
        return json(fake.deleteStatus, { error: 'Projects are temporarily unavailable' });
      fake.projects = fake.projects.filter((p) => p.id !== m[1]);
      return json(200, { deleted: { objects: 3, bytes: 10 }, pending: 0 });
    }
    if (m && method === 'GET')
      return fake.projectStatus === 200
        ? json(200, { project: project(m[1]!, 'Beach'), doc: {} })
        : json(fake.projectStatus, { error: 'Project not found' });
    return json(404, { error: 'not found' });
  }) as unknown as typeof fetch;
}

async function mount(ui: React.ReactElement) {
  const { store } = await makeReadyStore();
  const utils = await render(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>
    </Provider>,
  );
  return { store, ...utils };
}

beforeEach(() => {
  setIdTokenProvider(() => Promise.resolve('tok'));
  (track as jest.Mock).mockClear();
  mockPush.mockClear();
  fake = {
    history: [],
    projects: [],
    projectStatus: 200,
    capabilities: { enabled: true, render: true, heal: true },
    calls: [],
  };
  installFetch();
});
afterEach(() => {
  global.fetch = realFetch;
});

describe('History: Aperture rows (MA52 decision 3)', () => {
  it('a photo_export row reads "Aperture export" with the Aperture row (icon)', async () => {
    expect(toolLabel({ tool: 'photo_export', mode: 'jpg', mediaKind: 'image' })).toEqual({
      toolId: 'aperture',
      key: 'history.tool.photo_export',
    });
    fake.history = [entry('exp-1')];
    await mount(<HistoryTab />);
    expect(await screen.findByTestId('history-row-exp-1')).toBeTruthy();
    expect(screen.getByText('Aperture export')).toBeTruthy();
  });

  it('photo_heal jobs are filtered out of the list', async () => {
    expect(isHiddenInHistory({ tool: 'photo_heal' })).toBe(true);
    expect(isHiddenInHistory({ tool: 'photo_export' })).toBe(false);
    const data = {
      pages: [
        {
          entries: [entry('h1', { tool: 'photo_heal', mode: 'heal' }), entry('e1')] as never,
          total: 2,
        },
      ],
      pageParams: [0],
    };
    expect(flattenHistory(data).map((e) => e.jobId)).toEqual(['e1']);
    fake.history = [entry('h1', { tool: 'photo_heal', mode: 'heal' }), entry('e1')];
    await mount(<HistoryTab />);
    expect(await screen.findByTestId('history-row-e1')).toBeTruthy();
    expect(screen.queryByTestId('history-row-h1')).toBeNull();
  });
});

describe('Edit again (MA52 decision 3)', () => {
  const job = (options: Record<string, unknown>) =>
    ({
      id: 'srv-1',
      status: 'completed',
      originalFile: { name: 'a.jpg', size: 1, type: 'image/jpeg' },
      options,
      createdAt: iso(0),
    }) as never;

  it('reads the project id from options.projectId of a photo_export job only', () => {
    expect(exportProjectId(job({ tool: 'photo_export', projectId: PID }))).toBe(PID);
    expect(exportProjectId(job({ tool: 'photo_export', sourcePath: 'x' }))).toBeNull();
    expect(exportProjectId(job({ tool: 'photo_heal', projectId: PID }))).toBeNull();
    expect(exportProjectId(job({ tool: 'photo_export', projectId: '../x' }))).toBeNull();
    expect(exportProjectId(job({}))).toBeNull();
  });

  it('is shown on 200 and opens the project in the editor (from=history, the export slug)', async () => {
    await mount(
      <EditAgainButton
        job={job({ tool: 'photo_export', projectId: PID })}
        toolSlug="black-and-white-photo"
      />,
    );
    fireEvent.press(await screen.findByTestId('result-edit-again'));
    expect(mockPush).toHaveBeenCalledWith(
      `/(app)/photo/${PID}?from=history&slug=black-and-white-photo`,
    );
    expect(fake.calls).toContainEqual({
      method: 'GET',
      url: expect.stringMatching(new RegExp(`/photo/projects/${PID}$`)),
    });
  });

  it('is hidden on 404 (the project was deleted)', async () => {
    fake.projectStatus = 404;
    await mount(<EditAgainButton job={job({ tool: 'photo_export', projectId: PID })} />);
    await waitFor(() =>
      expect(fake.calls.some((c) => c.url.endsWith(`/photo/projects/${PID}`))).toBe(true),
    );
    await act(async () => undefined);
    expect(screen.queryByTestId('result-edit-again')).toBeNull();
  });

  it('is never queried for a job that is not a project export', async () => {
    await mount(<EditAgainButton job={job({ format: 'png' })} />);
    await act(async () => undefined);
    expect(screen.queryByTestId('result-edit-again')).toBeNull();
    expect(fake.calls.some((c) => c.url.includes('/photo/projects/'))).toBe(false);
  });
});

describe('History: Projects segment (MA52 decision 4)', () => {
  async function openProjects() {
    const utils = await mount(<HistoryTab />);
    fireEvent.press(await screen.findByText('Projects'));
    return utils;
  }

  it('lists the projects with name, last edit and size; thumbnails carry auth headers', async () => {
    fake.projects = [project(PID, 'Beach'), project(PID2, '')];
    await openProjects();
    expect(await screen.findByTestId(`project-row-${PID}`)).toBeTruthy();
    expect(screen.getByText('Beach')).toBeTruthy();
    expect(screen.getByText('Untitled photo')).toBeTruthy();
    expect(screen.getAllByText('4000 × 3000 px')).toHaveLength(2);
    expect(screen.getAllByText(/^Edited /)).toHaveLength(2);
    expect(thumbUri(fake.projects[0]!)).toBe(
      `https://api.media-manipulator.com/api/photo/projects/${PID}/thumb`,
    );
  });

  it('tap opens the editor with from=projects', async () => {
    fake.projects = [project(PID, 'Beach')];
    await openProjects();
    fireEvent.press(await screen.findByTestId(`project-row-${PID}`));
    expect(mockPush).toHaveBeenCalledWith(`/(app)/photo/${PID}?from=projects`);
  });

  it('delete asks first, then DELETEs, reports data_deleted kind project and refreshes', async () => {
    fake.projects = [project(PID, 'Beach'), project(PID2, 'Dog')];
    await openProjects();
    // The swipe action (mocked away here) and a long press open the same confirm.
    fireEvent(await screen.findByTestId(`project-row-${PID}`), 'longPress');
    expect(await screen.findByText('Delete this project?')).toBeTruthy();
    expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.press(screen.getByTestId('project-delete-confirm'));
    await waitFor(() => expect(screen.queryByTestId(`project-row-${PID}`)).toBeNull());
    expect(screen.getByTestId(`project-row-${PID2}`)).toBeTruthy();
    expect(fake.calls).toContainEqual({
      method: 'DELETE',
      url: expect.stringMatching(new RegExp(`/photo/projects/${PID}$`)),
    });
    expect(track).toHaveBeenCalledWith(
      'data_deleted',
      { scope: 'item', kind: 'project' },
      expect.objectContaining({ tool_slug: 'aperture' }),
    );
  });

  it('shows the empty state (MA58: the All filter covers every product)', async () => {
    await openProjects();
    expect(await screen.findByText('No projects yet')).toBeTruthy();
    fireEvent.press(screen.getByTestId('projects-filter-aperture'));
    expect(await screen.findByText('No Aperture projects yet')).toBeTruthy();
  });

  it('Aperture off for the account: no Aperture source or chip (MA58: the segment stays for Darkroom/Motion)', async () => {
    fake.capabilities = { enabled: false, render: false };
    fake.history = [entry('e1')];
    await mount(<HistoryTab />);
    await screen.findByTestId('history-row-e1');
    await waitFor(() =>
      expect(fake.calls.some((c) => c.url.includes('/photo/capabilities'))).toBe(true),
    );
    fireEvent.press(screen.getByText('Projects'));
    await screen.findByTestId('projects-filter');
    await waitFor(() => expect(screen.queryByTestId('projects-filter-aperture')).toBeNull());
    expect(fake.calls.some((c) => c.method === 'GET' && /\/photo\/projects$/.test(c.url))).toBe(
      false,
    );
  });
});

describe('History: deleting an Aperture project clears its local state (MA77)', () => {
  const old = (savedAt: number) => JSON.stringify({ v: 1, doc: '{}', baseRevision: 3, savedAt });

  async function deleteFromList(id: string) {
    await mount(<HistoryTab />);
    fireEvent.press(await screen.findByText('Projects'));
    fireEvent(await screen.findByTestId(`project-row-${id}`), 'longPress');
    fireEvent.press(await screen.findByTestId('project-delete-confirm'));
  }

  beforeEach(async () => {
    for (const k of mmkvKeys()) await mmkvStorage.removeItem(k);
    // The once-per-version sweep has run already: these cases are about the delete alone.
    await mmkvStorage.setItem(ORPHAN_SWEEP_FLAG, appVersionString());
  });

  it('a confirmed delete removes the draft and the pending heal; other projects keep theirs', async () => {
    fake.projects = [project(PID, 'Beach'), project(PID2, 'Dog')];
    await mmkvStorage.setItem(draftKey(PID), old(Date.now()));
    await mmkvStorage.setItem(draftKey(PID2), old(Date.now()));
    await savePendingHeal(mmkvStorage as never, {
      jobId: 'job-1',
      projectId: PID,
      base: '',
      startedAt: Date.now(),
    });
    await deleteFromList(PID);
    await waitFor(() => expect(screen.queryByTestId(`project-row-${PID}`)).toBeNull());
    await waitFor(async () => expect(await mmkvStorage.getItem(draftKey(PID))).toBeUndefined());
    expect(await mmkvStorage.getItem(pendingHealKey(PID))).toBeUndefined();
    expect(await mmkvStorage.getItem(HEAL_JOBS_KEY)).toBeUndefined();
    expect(await mmkvStorage.getItem(draftKey(PID2))).toBeTruthy();
  });

  it('a failed delete keeps the draft and the pending heal', async () => {
    fake.projects = [project(PID, 'Beach')];
    fake.deleteStatus = 503;
    await mmkvStorage.setItem(draftKey(PID), old(Date.now()));
    await savePendingHeal(mmkvStorage as never, {
      jobId: 'job-1',
      projectId: PID,
      base: '',
      startedAt: Date.now(),
    });
    await deleteFromList(PID);
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(true));
    // The failure closes the confirm and keeps the row (the notice is drawn by the app's host).
    await waitFor(() => expect(screen.queryByTestId('project-delete-sheet')).toBeNull());
    expect(screen.getByTestId(`project-row-${PID}`)).toBeTruthy();
    expect(await mmkvStorage.getItem(draftKey(PID))).toBeTruthy();
    expect(await mmkvStorage.getItem(pendingHealKey(PID))).toBeTruthy();
  });

  it('the list sweeps old orphaned drafts once per app version, with a fresh paged list', async () => {
    await mmkvStorage.removeItem(ORPHAN_SWEEP_FLAG);
    fake.projects = [project(PID, 'Beach')];
    const longAgo = Date.now() - 3 * 86_400_000;
    await mmkvStorage.setItem(draftKey(PID), old(longAgo));
    await mmkvStorage.setItem(draftKey('deleted-elsewhere'), old(longAgo));
    await mmkvStorage.setItem(draftKey('created-just-now'), old(Date.now()));
    await mmkvStorage.setItem(localDraftKey('intake-1'), old(longAgo));
    await mount(<HistoryTab />);
    fireEvent.press(await screen.findByText('Projects'));
    await screen.findByTestId(`project-row-${PID}`);
    await waitFor(async () =>
      expect(await mmkvStorage.getItem(ORPHAN_SWEEP_FLAG)).toBe(appVersionString()),
    );
    expect(await mmkvStorage.getItem(draftKey('deleted-elsewhere'))).toBeUndefined();
    expect(await mmkvStorage.getItem(draftKey(PID))).toBeTruthy();
    expect(await mmkvStorage.getItem(draftKey('created-just-now'))).toBeTruthy();
    expect(await mmkvStorage.getItem(localDraftKey('intake-1'))).toBeTruthy();
    expect(fake.calls).toContainEqual({
      method: 'GET',
      url: expect.stringMatching(/\/photo\/projects\?limit=200&offset=0$/),
    });
  });

  it('a failing list does not sweep', async () => {
    await mmkvStorage.removeItem(ORPHAN_SWEEP_FLAG);
    await mmkvStorage.setItem(draftKey('deleted-elsewhere'), old(Date.now() - 3 * 86_400_000));
    const ok = global.fetch;
    global.fetch = jest.fn((url: string, init?: { method?: string }) =>
      new URL(url).pathname === '/api/photo/projects'
        ? json(503, { error: 'Projects are temporarily unavailable' })
        : (ok as unknown as (u: string, i?: unknown) => Promise<unknown>)(url, init),
    ) as unknown as typeof fetch;
    await mount(<HistoryTab />);
    fireEvent.press(await screen.findByText('Projects'));
    await screen.findByTestId('projects-error-aperture');
    expect(await mmkvStorage.getItem(draftKey('deleted-elsewhere'))).toBeTruthy();
    expect(await mmkvStorage.getItem(ORPHAN_SWEEP_FLAG)).toBeUndefined();
  });
});
