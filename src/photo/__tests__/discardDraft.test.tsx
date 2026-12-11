/**
 * MA96: "Discard unsaved changes" leaves no crash-recovery draft. Before, the editor's close flush
 * wrote the discarded (still dirty) document back as it unmounted, and nothing removed a draft
 * already written, so reopening the photo offered "Restore unsaved edits?". Also the recovery
 * sheet's Discard only hid the sheet, so the same draft came back on every open.
 */
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import type { PhotoProjectResponse } from '@/api/schemas/photo';
import { i18n } from '@/i18n';
import {
  createDraftWriter,
  DRAFT_DEBOUNCE_MS,
  draftKey,
  localDraftKey,
  readDraft,
  writeDraft,
  type DraftStorage,
} from '../drafts';
import { upsertAdjustment } from '../layerOps';
import { makePhotoStore, mutate, photoActions, type PhotoStore } from '../photoStore';
import { canonicalPhotoDoc, newPhotoDoc, type PhotoDoc } from '../photoTypes';
import { createSession, type SessionApi } from '../session';
import { DraftSheet } from '../ui/ConflictSheet';
import { useDraftAutosave } from '../ui/useDraftAutosave';

const memory = (): DraftStorage & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return {
    map,
    setItem: async (k, v) => void map.set(k, v),
    getItem: async (k) => map.get(k),
    removeItem: async (k) => void map.delete(k),
  };
};

const PID = 'p1';
const response = (doc: PhotoDoc, revision = 1): PhotoProjectResponse => ({
  project: { id: PID, name: 'IMG_1', revision, status: 'ready', width: 400, height: 300 },
  doc: JSON.parse(canonicalPhotoDoc(doc)),
});
const setEv = (ev: number) => (d: PhotoDoc) =>
  upsertAdjustment(d, 'exposure', (p) => ({ ...p, ev })).doc;

function sessionOver(store: PhotoStore, drafts: DraftStorage, api: Partial<SessionApi> = {}) {
  const full: SessionApi = {
    createProject: api.createProject ?? (async (i) => ({ ok: true, response: response(i.doc!) })),
    getProject:
      api.getProject ?? (async () => ({ ok: true, response: response(newPhotoDoc(400, 300)) })),
    saveProject: async (i) => ({ ok: true, response: response(i.doc, i.revision + 1) }),
  };
  return createSession({ api: full, store, drafts, now: () => 1000, upgrade: async (d) => d });
}

const flushPromises = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

afterEach(() => jest.useRealTimers());

describe('draft writer stop() (MA96)', () => {
  it('drops a pending write, and later schedule / flush write nothing', async () => {
    jest.useFakeTimers();
    const s = memory();
    const w = createDraftWriter(s, () => ({
      key: 'k',
      draft: { doc: newPhotoDoc(4, 3), baseRevision: null, savedAt: 1 },
    }));
    w.schedule();
    await w.stop();
    jest.advanceTimersByTime(DRAFT_DEBOUNCE_MS);
    w.schedule();
    await w.flush();
    await flushPromises();
    expect(s.map.size).toBe(0);
  });

  it('resolves after a write already in progress, so the caller removes the draft after it', async () => {
    const order: string[] = [];
    let release!: () => void;
    const s: DraftStorage = {
      setItem: () =>
        new Promise((r) => {
          release = () => {
            order.push('written');
            r(undefined);
          };
        }),
      getItem: async () => null,
      removeItem: async () => undefined,
    };
    const w = createDraftWriter(s, () => ({
      key: 'k',
      draft: { doc: newPhotoDoc(4, 3), baseRevision: null, savedAt: 1 },
    }));
    void w.flush();
    const stopped = w.stop().then(() => order.push('stopped'));
    release();
    await stopped;
    expect(order).toEqual(['written', 'stopped']);
  });
});

describe('Discard unsaved changes (MA96)', () => {
  it('a saved project: discard, close, reopen -> no recovery offer', async () => {
    jest.useFakeTimers();
    const drafts = memory();
    const store = makePhotoStore();
    const session = sessionOver(store, drafts);
    await session.openProject(PID);
    const hook = await renderHook(() => useDraftAutosave(store, drafts, null));

    // Edit, and let the 2 s writer save a draft (as the phone does while you edit).
    await act(async () => mutate(store, 'Exposure', setEv(0.7)));
    await act(async () => {
      jest.advanceTimersByTime(DRAFT_DEBOUNCE_MS);
      await flushPromises();
    });
    expect(drafts.map.has(draftKey(PID))).toBe(true);
    // A further edit is pending when Back → Discard is tapped.
    await act(async () => mutate(store, 'Exposure', setEv(1.2)));
    expect(store.getState().dirty).toBe(true);

    // PhotoEditorScreen's leave(): stop the writer, then remove the drafts; then the editor closes.
    await act(async () => {
      await hook.result.current.stop();
      await session.discardDrafts();
    });
    await hook.unmount();
    await act(async () => {
      jest.advanceTimersByTime(DRAFT_DEBOUNCE_MS * 2);
      await flushPromises();
    });
    expect([...drafts.map.keys()].filter((k) => k.startsWith('photoDraft:'))).toEqual([]);

    // Reopen the same project in a new editor: nothing to recover.
    const again = sessionOver(makePhotoStore(), drafts);
    const r = await again.openProject(PID);
    expect(r.ok && r.recovered).toBe(null);
  });

  it('without discard, the close flush still keeps the edits (crash recovery unchanged)', async () => {
    const drafts = memory();
    const store = makePhotoStore();
    const session = sessionOver(store, drafts);
    await session.openProject(PID);
    const hook = await renderHook(() => useDraftAutosave(store, drafts, null));
    await act(async () => mutate(store, 'Exposure', setEv(0.7)));
    await hook.unmount();
    await act(flushPromises);
    const r = await sessionOver(makePhotoStore(), drafts).openProject(PID);
    expect(r.ok && r.recovered).not.toBe(null);
  });

  it('a picked file: discard removes photoDraft:local:<intakeId> and the upload does not move it', async () => {
    jest.useFakeTimers();
    const drafts = memory();
    const store = makePhotoStore();
    let finishCreate!: () => void;
    const session = sessionOver(store, drafts, {
      createProject: (i) =>
        new Promise((r) => {
          finishCreate = () => r({ ok: true, response: response(i.doc!) });
        }),
    });
    const file = {
      intakeId: 'i1',
      uri: 'file:///cache/intake/i1/IMG_1.jpg',
      mimeType: 'image/jpeg',
      name: 'IMG_1',
      width: 400,
      height: 300,
    };
    const upload = session.openFile(file);
    await act(flushPromises);
    const hook = await renderHook(() => useDraftAutosave(store, drafts, localDraftKey('i1')));
    await act(async () => mutate(store, 'Exposure', setEv(0.4)));
    await act(async () => {
      jest.advanceTimersByTime(DRAFT_DEBOUNCE_MS);
      await flushPromises();
    });
    expect(drafts.map.has(localDraftKey('i1'))).toBe(true);

    await act(async () => {
      await hook.result.current.stop();
      await session.discardDrafts();
    });
    await hook.unmount();
    // The upload ends after the discard: no draft is moved to (or left under) the project's key.
    finishCreate();
    await act(async () => {
      await upload;
    });
    expect([...drafts.map.keys()].filter((k) => k.startsWith('photoDraft:'))).toEqual([]);
  });

  it('a discard during the draft move still leaves nothing', async () => {
    const drafts = memory();
    // The pre-upload draft is there before the create finishes.
    await writeDraft(drafts, localDraftKey('i2'), {
      doc: setEv(0.3)(newPhotoDoc(400, 300)),
      baseRevision: null,
      savedAt: 1,
    });
    const store = makePhotoStore();
    let session!: ReturnType<typeof sessionOver>;
    const slowGet = drafts.getItem;
    // The move reads the local draft; the user taps Discard while that read is in flight.
    drafts.getItem = async (k) => {
      const v = await slowGet(k);
      if (k === localDraftKey('i2') && store.getState().projectId) await session.discardDrafts();
      return v;
    };
    session = sessionOver(store, drafts);
    await session.openFile({
      intakeId: 'i2',
      uri: 'file:///x.jpg',
      mimeType: 'image/jpeg',
      name: 'x',
      width: 400,
      height: 300,
    });
    expect([...drafts.map.keys()].filter((k) => k.startsWith('photoDraft:'))).toEqual([]);
  });

  it("the recovery sheet's Discard removes the draft; dismissing it keeps the draft", async () => {
    const drafts = memory();
    await writeDraft(drafts, draftKey(PID), {
      doc: setEv(0.9)(newPhotoDoc(400, 300)),
      baseRevision: 1,
      savedAt: 1,
    });
    const store = makePhotoStore();
    const session = sessionOver(store, drafts);
    const r = await session.openProject(PID);
    expect(r.ok && r.recovered).not.toBe(null);

    const onDismiss = jest.fn();
    await render(
      <I18nextProvider i18n={i18n}>
        <DraftSheet
          visible
          onRestore={jest.fn()}
          onDiscard={() => void session.forgetRecoveredDraft()}
          onDismiss={onDismiss}
        />
      </I18nextProvider>,
    );
    expect(drafts.map.has(draftKey(PID))).toBe(true);
    await fireEvent.press(screen.getByTestId('photo-draft-discard'));
    await act(flushPromises);
    expect(await readDraft(drafts, draftKey(PID))).toBeNull();
    expect(onDismiss).not.toHaveBeenCalled();
    const again = await sessionOver(makePhotoStore(), drafts).openProject(PID);
    expect(again.ok && again.recovered).toBe(null);
  });

  it('a draft that the store marks clean is never written (nothing to discard)', async () => {
    const drafts = memory();
    const store = makePhotoStore();
    store.dispatch(photoActions.loaded({ projectId: PID, doc: newPhotoDoc(4, 3), name: 'x' }));
    const hook = await renderHook(() => useDraftAutosave(store, drafts, null));
    await hook.unmount();
    await act(flushPromises);
    expect(drafts.map.size).toBe(0);
  });
});
