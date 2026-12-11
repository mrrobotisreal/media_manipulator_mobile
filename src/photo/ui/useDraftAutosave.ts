/**
 * The editor's crash-recovery draft (ticket MA50 decision 5): while the document is dirty it is
 * written at most every 2 s, immediately when the app leaves the foreground, and once more when the
 * editor closes. Keyed `photoDraft:<projectId>`, or `photoDraft:local:<intakeId>` before the upload
 * has given the project an id.
 *
 * MA96: the returned `stop()` is for "Discard unsaved changes". It stops the writer (no pending write,
 * and the close flush writes nothing), so the discarded edits are not written back as the editor
 * closes; the caller then removes the drafts (`session.discardDrafts()`). It resolves once a write
 * already in progress has finished.
 */
import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { createDraftWriter, draftKey, type DraftStorage } from '../drafts';
import type { PhotoStore } from '../photoStore';

export function useDraftAutosave(
  store: PhotoStore,
  storage: DraftStorage,
  /** `photoDraft:local:<intakeId>` for a picked file, null for a saved project. */
  localKey: string | null,
): { stop: () => Promise<void> } {
  const writer = useRef<ReturnType<typeof createDraftWriter> | null>(null);
  useEffect(() => {
    const w = createDraftWriter(storage, () => {
      const s = store.getState();
      if (!s.doc || !s.dirty) return null;
      const key = s.projectId ? draftKey(s.projectId) : localKey;
      return key
        ? {
            key,
            draft: {
              doc: s.doc,
              baseRevision: s.serverRevision,
              savedAt: Date.now(),
              name: s.name,
            },
          }
        : null;
    });
    writer.current = w;
    const unsub = store.subscribe(() => {
      if (store.getState().dirty) w.schedule();
    });
    const app = AppState.addEventListener('change', (st) => {
      if (st !== 'active') void w.flush();
    });
    return () => {
      unsub();
      app.remove();
      // A no-op after stop(): a discarded document is never written back here.
      void w.flush();
      if (writer.current === w) writer.current = null;
    };
  }, [store, storage, localKey]);
  const stop = useCallback(() => writer.current?.stop() ?? Promise.resolve(), []);
  return { stop };
}
