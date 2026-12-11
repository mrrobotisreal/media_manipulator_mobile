/**
 * Starts a document scan job (ticket MA30 decision 7) through the job engine's `documentScan` starter and
 * returns the local job id (the caller opens `/(app)/job/<id>`).
 *
 * The job's `file` describes the whole page set: `sizeBytes` = every page (the web's `upload_started`
 * `size_bytes`), `mediaKind` `pdf` so the job funnel carries `media_kind: document` exactly like the web's
 * `upload_*` / `job_started` for this tool (and no page is kept as a compare original). `options.format` =
 * the outputs joined with `+`, the web's `job_started.target_format`.
 */
import type { DocumentScanCapabilities } from '@/api/schemas/documentScan';
import type { IntakeFile } from '@/files/types';
import { getJobEngine } from '@/jobs/runtime';
import { DOCUMENT_SCAN_STARTER, type DocumentScanJobOptions } from '@/jobs/starters/documentScan';
import {
  buildDocumentScanOptions,
  documentScanOptionsHash,
  type DocumentScanForm,
} from '@/tools/options/documentScan';
import { getTool } from '@/tools/registry';
import { totalBytes, type ScanPage } from './pages';

export const DOCUMENT_SCAN_TOOL_ID = 'document-scan';

/** The job's `file` for a page set (never uploaded as one file: the starter sends every page). */
export function pageSetFile(pages: readonly ScanPage[], session: string, now: number): IntakeFile {
  return {
    id: session,
    uri: pages[0]?.uri ?? '',
    name: 'document.pdf',
    extension: 'jpg',
    mimeType: 'image/jpeg',
    mediaKind: 'pdf',
    sizeBytes: totalBytes(pages),
    source: 'picker',
    copiedAt: now,
  };
}

export function documentScanJobOptions(
  pages: readonly ScanPage[],
  form: DocumentScanForm,
  session: string,
  caps?: DocumentScanCapabilities,
): DocumentScanJobOptions & { format: string } {
  const request = buildDocumentScanOptions(form, pages.length, caps);
  return {
    tool: 'document_scan',
    format: request.outputs.join('+'),
    request,
    pages: pages.map((p) => p.uri),
    session,
  };
}

export function startDocumentScan(
  pages: readonly ScanPage[],
  form: DocumentScanForm,
  session: string,
  caps?: DocumentScanCapabilities,
  now: number = Date.now(),
): string | undefined {
  const tool = getTool(DOCUMENT_SCAN_TOOL_ID);
  if (!tool || pages.length === 0) return undefined;
  const options = documentScanJobOptions(pages, form, session, caps);
  const ids = getJobEngine().startJobs([
    {
      tool,
      file: pageSetFile(pages, session, now),
      options,
      starter: DOCUMENT_SCAN_STARTER,
      optionsHash: documentScanOptionsHash(options.request),
    },
  ]);
  return ids[0];
}
