/**
 * The page strip's model (ticket MA30 decision 4): ordered pages, each re-encoded once on intake to JPEG
 * quality 85 with the long edge at most 3000 px (**proposed** budget), so a 20-page scan stays well under the
 * ~100 MB request cap Cloudflare puts in front of the API. Order in the strip = upload order (`image_0..n`).
 *
 * Re-encoded pages live in `cache/intake/<session>/` so the intake sweep (24 h, unreferenced) owns them; the
 * job's starter deletes them once the server has the upload. Pure logic here; `reencode.ts` binds the native
 * modules.
 */

export type PageSource = 'camera' | 'picker';

export interface ScanPage {
  /** Stable key for the list and its animations. */
  id: string;
  /** `file://` JPEG inside the session dir. */
  uri: string;
  sizeBytes: number;
  width: number;
  height: number;
  source: PageSource;
}

/** JPEG quality 85 (expo-image-manipulator's `compress` is 0..1). */
export const PAGE_JPEG_QUALITY = 0.85;
export const PAGE_MAX_EDGE = 3000;
/** Client guard for the Cloudflare request cap the web documents (`SUMMARY_MULTIPART_MAX_BYTES`). */
export const TOTAL_BUDGET_BYTES = 90 * 1024 * 1024;

/** The resize that brings the long edge to `maxEdge`, or null when the page is already small enough. */
export function fitLongEdge(
  width: number,
  height: number,
  maxEdge: number = PAGE_MAX_EDGE,
): { width: number } | { height: number } | null {
  if (!(width > 0) || !(height > 0)) return null;
  if (Math.max(width, height) <= maxEdge) return null;
  return width >= height ? { width: maxEdge } : { height: maxEdge };
}

/** Moves the page at `from` to `to` (both clamped); returns the same array when nothing moves. */
export function movePage<T>(pages: readonly T[], from: number, to: number): T[] {
  const last = pages.length - 1;
  const f = Math.max(0, Math.min(last, from));
  const t = Math.max(0, Math.min(last, to));
  if (f === t || pages.length < 2) return pages as T[];
  const next = pages.slice();
  const [item] = next.splice(f, 1);
  next.splice(t, 0, item as T);
  return next;
}

export const totalBytes = (pages: readonly Pick<ScanPage, 'sizeBytes'>[]) =>
  pages.reduce((s, p) => s + p.sizeBytes, 0);

/** Why Start is blocked for this strip, or null when it can run. */
export type BudgetBlock =
  | { reason: 'empty' }
  | { reason: 'too_many_pages'; max: number }
  | { reason: 'too_large'; limitBytes: number };

/**
 * `maxPages` = the server's page cap (`min(maxImages, maxPages)`); `maxRequestBytes` = the caller's tier
 * `maxFileBytes` when known (the API caps the whole multipart body at it), the 90 MB budget otherwise.
 */
export function budgetBlock(
  pages: readonly Pick<ScanPage, 'sizeBytes'>[],
  limits: { maxPages: number; maxRequestBytes?: number },
): BudgetBlock | null {
  if (pages.length === 0) return { reason: 'empty' };
  if (pages.length > limits.maxPages) return { reason: 'too_many_pages', max: limits.maxPages };
  const cap = Math.min(TOTAL_BUDGET_BYTES, limits.maxRequestBytes ?? TOTAL_BUDGET_BYTES);
  if (totalBytes(pages) > cap) return { reason: 'too_large', limitBytes: cap };
  return null;
}

/** One re-encoded page as the native side reports it. */
export interface EncodedPage {
  uri: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface PrepareDeps {
  /** Re-encodes `uri` into the session dir as `name` (JPEG 85, long edge <= 3000) and reports the result. */
  encode(uri: string, sessionDir: string, name: string): Promise<EncodedPage>;
  /** Deletes the scanner's / picker's cache copy once the page is re-encoded (never a user's own file). */
  discardSource(uri: string): void;
  newId(): string;
}

export interface PrepareResult {
  pages: ScanPage[];
  /** Pages over `maxImageBytes` after the re-encode (refused, `file_rejected too_large`). */
  tooLarge: number;
  /** Pages that could not be decoded or written. */
  failed: number;
}

/**
 * Re-encodes incoming pages one at a time (a 12 MP decode is ~48 MB of native memory; never in parallel),
 * in order. `onProgress(done, total)` drives the "Preparing…" line.
 */
export async function preparePages(
  uris: readonly string[],
  opts: {
    source: PageSource;
    sessionDir: string;
    maxImageBytes: number;
    onProgress?: (done: number, total: number) => void;
  },
  deps: PrepareDeps,
): Promise<PrepareResult> {
  const pages: ScanPage[] = [];
  let tooLarge = 0;
  let failed = 0;
  for (let i = 0; i < uris.length; i++) {
    const src = uris[i]!;
    const id = deps.newId();
    try {
      const out = await deps.encode(src, opts.sessionDir, `page-${id}.jpg`);
      if (out.sizeBytes > opts.maxImageBytes) tooLarge += 1;
      else pages.push({ id, ...out, source: opts.source });
    } catch {
      failed += 1;
    }
    deps.discardSource(src);
    opts.onProgress?.(i + 1, uris.length);
  }
  return { pages, tooLarge, failed };
}
