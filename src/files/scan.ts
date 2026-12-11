/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * The document scanner (ticket MA30 decisions 2-3): one call over `react-native-document-scanner-plugin`,
 * which opens Google's ML Kit Document Scanner on Android (Play services' own UI, no CAMERA permission in our
 * manifest) and VisionKit's `VNDocumentCameraViewController` on iOS. Pages come back as cropped JPEG file
 * URIs, in the order they were scanned.
 *
 * Platform differences live here only: Android takes the page cap up front (`maxNumDocuments`, ML Kit's
 * `setPageLimit`); iOS has no cap option, so the extra pages are dropped after the scan returns. A scanner
 * that cannot start (no Play services module on a de-Googled phone, an old binary without the native
 * module, a VisionKit error) is `unavailable`: the form then offers "Choose photos" instead.
 */
import { Platform } from 'react-native';

/** The plugin's response (`ScanDocumentResponse`). */
export interface ScannerResponse {
  scannedImages?: string[];
  status?: 'success' | 'cancel' | string;
}

/** The slice of the plugin's default export the wrapper uses. */
export interface ScannerModule {
  scanDocument(options: {
    croppedImageQuality?: number;
    maxNumDocuments?: number;
    responseType?: 'imageFilePath' | 'base64';
  }): Promise<ScannerResponse>;
}

export interface ScanDeps {
  /** Throws when the native module is missing (an older binary). */
  module: () => ScannerModule;
  platform: 'android' | 'ios';
}

export type ScanOutcome =
  /** `dropped` = pages past the cap (iOS only; Android stops the scan at the cap). */
  | { status: 'pages'; uris: string[]; dropped: number }
  | { status: 'cancel' }
  | { status: 'unavailable'; message?: string };

/**
 * Full quality from the scanner: every page is re-encoded once afterwards (JPEG 85, long edge <= 3000 px,
 * `src/tools/documentScan/pages.ts`), so a lossy step here would only compound.
 */
export const SCAN_QUALITY = 100;

export function realScanDeps(): ScanDeps {
  return {
    module: () =>
      (require('react-native-document-scanner-plugin') as { default: ScannerModule }).default,
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
  };
}

/** A bare path (some iOS builds) becomes a `file://` URI; anything with a scheme is kept. */
function toFileUri(path: string): string {
  return /^[a-z][a-z0-9+.-]*:/i.test(path) ? path : `file://${path}`;
}

/**
 * Opens the system scanner for at most `maxPages` pages (the room left in the page strip).
 * Never throws: a cancel is `cancel` (no event), a scanner failure `unavailable`.
 */
export async function scanPages(
  maxPages: number,
  deps: ScanDeps = realScanDeps(),
): Promise<ScanOutcome> {
  const cap = Math.floor(maxPages);
  if (cap < 1) return { status: 'pages', uris: [], dropped: 0 };
  let res: ScannerResponse;
  try {
    const scanner = deps.module();
    res = await scanner.scanDocument({
      croppedImageQuality: SCAN_QUALITY,
      responseType: 'imageFilePath',
      ...(deps.platform === 'android' ? { maxNumDocuments: cap } : {}),
    });
  } catch (e) {
    return { status: 'unavailable', message: e instanceof Error ? e.message : String(e) };
  }
  const images = (res?.scannedImages ?? []).filter(
    (p): p is string => typeof p === 'string' && p.length > 0,
  );
  if (res?.status !== 'success' || images.length === 0) return { status: 'cancel' };
  const uris = images.slice(0, cap).map(toFileUri);
  return { status: 'pages', uris, dropped: images.length - uris.length };
}
