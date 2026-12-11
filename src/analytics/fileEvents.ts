import type { MediaKind } from '@/tools/types';
import type { IntakeFile, Rejection } from '@/files/types';
import { EVENTS } from './events';
import { track } from './track';

/** Catalog media_kind vocabulary: pdf is `document`. Null = unknown. */
export function catalogKind(
  kind: MediaKind | null,
): 'image' | 'video' | 'audio' | 'document' | undefined {
  if (!kind) return undefined;
  return kind === 'pdf' ? 'document' : kind;
}

const mb = (bytes: number) => Math.round((bytes / 1024 / 1024) * 100) / 100;

/** Extension only; never the file name (MA-0004). */
const ext = (e: string) => e || 'unknown';

export function trackFileSelected(file: IntakeFile): void {
  track(EVENTS.FILE_SELECTED, {
    file_extension: ext(file.extension),
    size_bytes: file.sizeBytes,
    file_size_mb: mb(file.sizeBytes),
    media_kind: catalogKind(file.mediaKind),
    // Catalog source vocabulary: picker | share | recorder (documents are a picker on mobile; MA34 recorder).
    source: file.source === 'share' ? 'share' : file.source === 'recorder' ? 'recorder' : 'picker',
  });
}

export function trackFileRejected(r: Rejection): void {
  track(EVENTS.FILE_REJECTED, {
    reason: r.reason,
    file_extension: r.reason === 'too_many' ? undefined : ext(r.extension),
    size_bytes: r.sizeBytes ?? undefined,
    // limit_bytes is bytes only; the duration and count limits are implied by the reason.
    limit_bytes: r.reason === 'too_large' ? r.limit : undefined,
  });
}

/** `media_kind` = the common kind or 'mixed'. */
export function trackShareIntentReceived(kinds: (MediaKind | null)[]): void {
  const mapped = new Set(kinds.map((k) => catalogKind(k) ?? 'unknown'));
  const kind = mapped.size === 1 ? ([...mapped][0] ?? 'unknown') : 'mixed';
  track(EVENTS.SHARE_INTENT_RECEIVED, { media_kind: kind, count: kinds.length });
}

/**
 * MA30: one `file_selected` per page batch the document scanner or the photo picker hands the page strip
 * (after the re-encode, so `size_bytes` is what will upload). `source` = `camera` for scanner pages,
 * `picker` for gallery pages. Scanner cancel = no event.
 */
export function trackPagesSelected(totalBytes: number, source: 'camera' | 'picker'): void {
  track(EVENTS.FILE_SELECTED, {
    file_extension: 'jpg',
    size_bytes: totalBytes,
    file_size_mb: mb(totalBytes),
    media_kind: 'image',
    source,
  });
}

/**
 * MA30: a page refused by the strip. `too_large` = a page over the server's per-image cap, or a batch that
 * pushed the strip over its request budget (`limit_bytes` = that cap); `too_many_pages` = pages past the
 * server's page cap; `scanner_unavailable` = the system scanner could not start.
 */
export function trackPageRejected(
  reason: 'too_large' | 'too_many_pages' | 'scanner_unavailable',
  opts: { sizeBytes?: number; limitBytes?: number } = {},
): void {
  track(EVENTS.FILE_REJECTED, {
    reason,
    file_extension: reason === 'scanner_unavailable' ? undefined : 'jpg',
    size_bytes: opts.sizeBytes,
    limit_bytes: reason === 'too_large' ? opts.limitBytes : undefined,
  });
}
