/**
 * One editor session (ticket MA50 decisions 5 and 8), as plain TypeScript over injected calls so the
 * flows are tested without React or the network:
 *
 * - **open from a file**: the editor shows the local decode at once (`newPhotoDoc` at the probed
 *   size), the upload runs in the background (`createProject`), the progress feeds the
 *   "Uploading… 42 %" chip and the project id unlocks Save and Export when it arrives. Edits made
 *   meanwhile ride along in the create body's `doc` and are kept (the server stamps `source`).
 * - **open a project**: `GET` the project, parse the doc with the shared model, offer a newer draft.
 * - **save**: `PUT` with `If-Match: <serverRevision>`; 409 `revision_conflict` returns `conflict`
 *   for the "Keep mine / Load theirs" sheet; Keep mine re-PUTs on the server's revision.
 * - **version 1 → 2** (MA82, MM143 decision 2): every document the editor opens goes through
 *   `deps.upgrade` first (the server's, "Load theirs", and every crash-recovery draft, local or
 *   per project), so masks are in source space before editing starts. Like the web, the converted
 *   document is not saved until the user saves.
 */
import type { MmError } from '@/api/errors';
import type { PhotoProjectResponse } from '@/api/schemas/photo';
import {
  draftKey,
  localDraftKey,
  readDraft,
  shouldOfferRecovery,
  writeDraft,
  type Draft,
  type DraftStorage,
} from './drafts';
import { conflictRevision, docOf, PHOTO_DOC_HAS_CONTENT_LAYERS } from './projectsApi';
import { mutate, photoActions, type PhotoStore } from './photoStore';
import { newPhotoDoc, type PhotoDoc } from './photoTypes';
import type { DocUpgrader } from './upgrade';

export type UploadStatus =
  | { kind: 'idle' }
  | { kind: 'uploading'; fraction: number }
  | { kind: 'ready' }
  | { kind: 'failed'; error: MmError };

export type SaveResult =
  | { kind: 'saved'; revision: number }
  | { kind: 'conflict'; serverRevision: number }
  | { kind: 'failed'; error: MmError }
  | { kind: 'not_ready' };

export interface SessionApi {
  createProject(
    input: { fileUri: string; mimeType: string; name?: string; doc?: PhotoDoc },
    onProgress: (f: number) => void,
    signal: AbortSignal,
  ): Promise<{ ok: true; response: PhotoProjectResponse } | { ok: false; error: MmError }>;
  getProject(
    id: string,
  ): Promise<{ ok: true; response: PhotoProjectResponse } | { ok: false; error: MmError }>;
  saveProject(input: {
    id: string;
    revision: number;
    doc: PhotoDoc;
    name?: string;
  }): Promise<{ ok: true; response: PhotoProjectResponse } | { ok: false; error: MmError }>;
}

export interface SessionDeps {
  api: SessionApi;
  store: PhotoStore;
  drafts: DraftStorage;
  now(): number;
  /** Version 1 → 2 on open (the editor passes `phoneDocUpgrader(Skia)`). */
  upgrade: DocUpgrader;
}

export interface LocalFile {
  intakeId: string;
  uri: string;
  mimeType: string;
  name?: string;
  width: number;
  height: number;
}

export function createSession(deps: SessionDeps) {
  const { api, store } = deps;
  /** A stored draft, converted like an opened document (a draft written before MA82 is version 1). */
  const upgradeDraft = async (d: Draft): Promise<Draft> => ({
    ...d,
    doc: await deps.upgrade(d.doc),
  });
  const readOpenDraft = async (key: string): Promise<Draft | null> => {
    const d = await readDraft(deps.drafts, key);
    return d ? upgradeDraft(d) : null;
  };
  let upload: UploadStatus = { kind: 'idle' };
  let created: PhotoProjectResponse['project'] | null = null;
  /** The picked file's intake id (its pre-upload draft is `photoDraft:local:<id>`). */
  let intakeId: string | null = null;
  /** MA96: "Discard unsaved changes" was chosen; no draft is written or moved after it. */
  let discarded = false;
  const listeners = new Set<() => void>();
  const abort = new AbortController();
  const emit = () => listeners.forEach((l) => l());
  const setUpload = (u: UploadStatus) => {
    upload = u;
    emit();
  };

  /**
   * Starts editing a picked file now; uploads it in the background. Resolves when the upload ends.
   * `onLoaded` (MA52 entry rows) runs once the doc is in the store and before the upload reads it,
   * so an entry look applied there is undoable and reaches the server with the create; `fresh` is
   * false when a local draft was restored instead (the look is then already in it).
   */
  async function openFile(
    file: LocalFile,
    opts: { onLoaded?: (info: { fresh: boolean }) => void } = {},
  ): Promise<UploadStatus> {
    intakeId = file.intakeId;
    const stored = await readDraft(deps.drafts, localDraftKey(file.intakeId));
    // Awaited only when there is a version 1 draft: a picked file shows at once, as before.
    const draft = stored && stored.doc.version !== 2 ? await upgradeDraft(stored) : stored;
    store.dispatch(
      photoActions.loaded({
        projectId: null,
        doc: draft?.doc ?? newPhotoDoc(file.width, file.height),
        name: file.name ?? '',
      }),
    );
    opts.onLoaded?.({ fresh: !draft });
    return uploadFile(file);
  }

  async function uploadFile(file: LocalFile): Promise<UploadStatus> {
    setUpload({ kind: 'uploading', fraction: 0 });
    const docAtStart = store.getState().doc ?? undefined;
    const res = await api.createProject(
      { fileUri: file.uri, mimeType: file.mimeType, name: file.name, doc: docAtStart },
      (fraction) => setUpload({ kind: 'uploading', fraction }),
      abort.signal,
    );
    if (!res.ok) {
      setUpload({ kind: 'failed', error: res.error });
      return upload;
    }
    created = res.response.project;
    const serverDoc = docOf(res.response);
    const cur = store.getState().doc;
    // The server sanitized the doc and stamped the ingested (EXIF-upright) size: adopt its
    // `source`, keep any edit made while the bytes were moving.
    if (serverDoc.ok && cur) {
      const source = serverDoc.doc.source;
      if (cur.source.width !== source.width || cur.source.height !== source.height) {
        mutate(store, 'source', (d) => ({ ...d, source }));
      }
    }
    store.dispatch(
      photoActions.projectIdSet({ projectId: created.id, serverRevision: created.revision }),
    );
    // An edit after the create started is not on the server yet: stay dirty (Save enabled).
    const edited = docAtStart !== store.getState().doc;
    if (!edited)
      store.dispatch(
        photoActions.saved({
          serverRevision: created.revision,
          atRevision: store.getState().revision,
        }),
      );
    // The pre-upload draft (if any) now belongs to the project; never after a discard (MA96), even
    // one chosen while this move was reading it.
    const local = discarded ? null : await readDraft(deps.drafts, localDraftKey(file.intakeId));
    if (local && !discarded) {
      await writeDraft(deps.drafts, draftKey(created.id), {
        ...local,
        baseRevision: created.revision,
      }).catch(() => undefined);
      await deps.drafts.removeItem(localDraftKey(file.intakeId)).catch(() => undefined);
      if (discarded) await deps.drafts.removeItem(draftKey(created.id)).catch(() => undefined);
    }
    setUpload({ kind: 'ready' });
    return upload;
  }

  /** Opens a saved project. `recovered` is a draft that differs from the server's doc, if any. */
  async function openProject(
    id: string,
  ): Promise<
    | { ok: true; recovered: Draft | null; response: PhotoProjectResponse }
    | { ok: false; error: MmError | string }
  > {
    const res = await api.getProject(id);
    if (!res.ok) return { ok: false, error: res.error };
    const doc = docOf(res.response);
    if (!doc.ok)
      return {
        ok: false,
        error: doc.error === PHOTO_DOC_HAS_CONTENT_LAYERS ? doc.error : 'photo_doc_unreadable',
      };
    created = res.response.project;
    const opened = await deps.upgrade(doc.doc);
    store.dispatch(
      photoActions.loaded({
        projectId: id,
        doc: opened,
        name: created.name,
        serverRevision: created.revision,
      }),
    );
    setUpload({ kind: 'ready' });
    const draft = await readOpenDraft(draftKey(id));
    return {
      ok: true,
      recovered: shouldOfferRecovery(draft, opened) ? draft : null,
      response: res.response,
    };
  }

  /**
   * MA96, "Discard unsaved changes": removes this session's crash-recovery drafts, the project's
   * (`photoDraft:<id>`) and the picked file's (`photoDraft:local:<intakeId>`), and keeps the upload
   * from moving one to the project afterwards. The editor stops its draft writer first.
   */
  async function discardDrafts(): Promise<void> {
    discarded = true;
    const id = store.getState().projectId ?? created?.id ?? null;
    if (id) await deps.drafts.removeItem(draftKey(id)).catch(() => undefined);
    if (intakeId) await deps.drafts.removeItem(localDraftKey(intakeId)).catch(() => undefined);
  }

  /** The recovery sheet's Discard: the offered draft is removed, so it is not offered again. */
  async function forgetRecoveredDraft(): Promise<void> {
    const id = store.getState().projectId;
    if (id) await deps.drafts.removeItem(draftKey(id)).catch(() => undefined);
  }

  /** Applies a recovered draft (dirty, so Save stays enabled). */
  function recover(draft: Draft) {
    store.dispatch(photoActions.replaced({ doc: draft.doc, dirty: true }));
  }

  async function save(opts: { overrideRevision?: number } = {}): Promise<SaveResult> {
    const s = store.getState();
    if (!s.projectId || !s.doc || s.serverRevision === null) return { kind: 'not_ready' };
    const atRevision = s.revision;
    const res = await api.saveProject({
      id: s.projectId,
      revision: opts.overrideRevision ?? s.serverRevision,
      doc: s.doc,
      name: s.name || undefined,
    });
    if (res.ok) {
      const revision = res.response.project.revision;
      store.dispatch(photoActions.saved({ serverRevision: revision, atRevision }));
      await deps.drafts.removeItem(draftKey(s.projectId)).catch(() => undefined);
      return { kind: 'saved', revision };
    }
    const serverRevision = conflictRevision(res.error);
    if (serverRevision !== null) return { kind: 'conflict', serverRevision };
    return { kind: 'failed', error: res.error };
  }

  /**
   * After an export: the export saved the doc on the server first (revision + 1), so re-read the
   * revision; the doc is marked saved when it is still the one that was exported.
   */
  async function afterExport(exportedDoc: PhotoDoc): Promise<void> {
    const id = store.getState().projectId;
    if (!id) return;
    const res = await api.getProject(id);
    if (!res.ok) return;
    const s = store.getState();
    store.dispatch(
      photoActions.saved({
        serverRevision: res.response.project.revision,
        atRevision: s.doc === exportedDoc ? s.revision : -1,
      }),
    );
  }

  /** Conflict sheet, "Keep mine": overwrite on top of the server's revision. */
  const keepMine = (serverRevision: number) => save({ overrideRevision: serverRevision });

  /** Conflict sheet, "Load theirs": the server's doc replaces the local one (no history). */
  async function loadTheirs(): Promise<boolean> {
    const id = store.getState().projectId;
    if (!id) return false;
    const res = await api.getProject(id);
    if (!res.ok) return false;
    const doc = docOf(res.response);
    if (!doc.ok) return false;
    const theirs = await deps.upgrade(doc.doc);
    store.dispatch(
      photoActions.replaced({ doc: theirs, serverRevision: res.response.project.revision }),
    );
    await deps.drafts.removeItem(draftKey(id)).catch(() => undefined);
    return true;
  }

  return {
    openFile,
    retryUpload: uploadFile,
    openProject,
    recover,
    discardDrafts,
    forgetRecoveredDraft,
    save,
    keepMine,
    loadTheirs,
    afterExport,
    project: () => created,
    upload: () => upload,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    dispose() {
      abort.abort();
      listeners.clear();
    },
  };
}

export type PhotoSession = ReturnType<typeof createSession>;
