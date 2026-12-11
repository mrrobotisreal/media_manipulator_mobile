import { useRouter, type Href } from 'expo-router';
import { useShareIntentContext, type ShareIntentFile } from 'expo-share-intent';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { EVENTS } from '@/analytics/events';
import { track } from '@/analytics/track';
import {
  trackFileRejected,
  trackFileSelected,
  trackShareIntentReceived,
} from '@/analytics/fileEvents';
import { useAppSelector } from '@/state/hooks';
import { showNotice } from '@/ui/notice';
import { prepareIntake } from './intake';
import { extensionOf, resolveKind, resolveMime } from './mime';
import { setIntakeBatch, type IntakeBatch } from './session';
import type { IncomingFile } from './types';
import { useAccountLimits } from './useAccountLimits';
import type { PreflightLimits } from './preflight';

export const INTAKE_HREF = '/(app)/intake' as Href;

/**
 * A file entry the app could not read (MA81). Our `expo-share-intent` patch returns only the URI when
 * the content query comes back empty (the sender did not grant read access), so such an entry has a
 * path but no name and no size. Routing it to intake would only fail at the copy.
 */
export function isUnreadableShare(f: ShareIntentFile): boolean {
  return Boolean(f.path) && !f.fileName && (f.size === null || f.size === undefined);
}

/** Shared file entries that carry a usable path; text/url-only shares and unreadable files have none. */
export function sharedToIncoming(
  files: readonly ShareIntentFile[] | null | undefined,
): IncomingFile[] {
  return (files ?? [])
    .filter((f) => Boolean(f.path) && !isUnreadableShare(f))
    .map((f) => ({
      uri: f.path,
      name: f.fileName,
      mimeType: f.mimeType,
      sizeBytes: f.size,
      width: f.width,
      height: f.height,
    }));
}

/**
 * The JS MIME filter behind the plugin's catch-all `*` + `/*` intent filter: image, video, audio and
 * PDF pass; everything else is refused by `prepareIntake` as `unsupported_type`.
 */
export function sharedKinds(incoming: readonly IncomingFile[]) {
  return incoming.map((f) => {
    const ext = extensionOf(f.name ?? f.uri);
    return resolveKind(resolveMime(f.mimeType, ext), ext);
  });
}

/** Copies, checks and records a share; emits `share_intent_received`, `file_selected`, `file_rejected`. */
export async function processShare(
  incoming: IncomingFile[],
  limits?: PreflightLimits,
): Promise<IntakeBatch> {
  trackShareIntentReceived(sharedKinds(incoming));
  const res = await prepareIntake(incoming, { source: 'share', limits });
  res.accepted.forEach(trackFileSelected);
  res.rejected.forEach(trackFileRejected);
  const batch = { files: res.accepted, rejected: res.rejected };
  setIntakeBatch(batch);
  return batch;
}

/** `client_error.stage` for a share the module could not read (MA81). Never carries the URI. */
export const SHARE_UNREADABLE_STAGE = 'share_intent';
const UNREADABLE_DEDUPE_MS = 2000;

/**
 * The module's error callback text. Everything it reports means the share cannot be opened, except its
 * own copy to cache failing (`getAbsolutePath`): the entry still carries the content URI, which our
 * intake copy reads itself.
 */
export function isShareModuleFailure(error: string | null | undefined): boolean {
  return Boolean(error) && !/^cannot retreive absoluteFilePath/i.test(error ?? '');
}

/**
 * Mounted once under `ShareIntentProvider`. A non-empty share is held in memory until
 * `auth.status === 'ready'` (signed out -> the (auth) stack, then intake resumes after sync), then
 * copied, recorded and routed to the intake screen; `resetShareIntent()` runs after the copy.
 * A share the app cannot read (the module's error callback, or a file entry with no name and size)
 * shows "Couldn't open this file" once signed in and never routes to intake (MA81).
 */
export function useShareIntentRouting(): void {
  const { t } = useTranslation();
  const { hasShareIntent, shareIntent, resetShareIntent, error } = useShareIntentContext();
  const ready = useAppSelector((s) => s.auth.status === 'ready');
  const limits = useAccountLimits();
  const router = useRouter();
  const busy = useRef(false);
  // A share the app could not read, waiting for the notice. The notice host lives in the signed-in
  // layout, so the notice waits for `ready` like a share does.
  const unreadable = useRef(false);
  const noticeAt = useRef(0);
  const flushUnreadable = () => {
    if (!unreadable.current || !ready) return;
    unreadable.current = false;
    // One share can report twice (the error event and its name-less file entry): one notice, one event.
    const now = Date.now();
    if (now - noticeAt.current < UNREADABLE_DEDUPE_MS) return;
    noticeAt.current = now;
    track(EVENTS.CLIENT_ERROR, {
      message: 'share_unreadable',
      stage: SHARE_UNREADABLE_STAGE,
      error_type: 'share_unreadable',
      source: 'manual',
    });
    showNotice(t('files.error.copyFailed'), 'error');
  };

  useEffect(() => {
    if (!isShareModuleFailure(error)) return;
    unreadable.current = true;
    flushUnreadable();
    // Nothing else arrives for a failed share; a partly readable one keeps its files for intake.
    if (!hasShareIntent) resetShareIntent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  useEffect(() => {
    flushUnreadable();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  useEffect(() => {
    if (!hasShareIntent) return;
    const files = shareIntent.files ?? [];
    if (files.some(isUnreadableShare)) {
      unreadable.current = true;
      flushUnreadable();
    }
    const incoming = sharedToIncoming(files);
    if (incoming.length === 0) {
      // Text / URL-only share (some gallery apps): not ours to open. Unreadable files: the notice above.
      resetShareIntent();
      return;
    }
    if (!ready || busy.current) return;
    busy.current = true;
    void processShare(incoming, limits)
      .catch(() => setIntakeBatch(null))
      .finally(() => {
        resetShareIntent();
        busy.current = false;
        router.push(INTAKE_HREF);
      });
    // `limits` is read once when the share is processed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasShareIntent, shareIntent, ready]);
}
