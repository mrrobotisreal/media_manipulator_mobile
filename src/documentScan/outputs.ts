/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Document scan result files (ticket MA30 decision 8). Each artifact downloads from
 * `GET /document-scan/:jobId/result?format=pdf|docx|summary` with the owner headers (the generic
 * `/result/:id` and `/download/:id/link` resolve `converted<ext>` under the job's output dir and cannot see
 * these files), into the results cache (`cache/results/<jobId>/`), reused by Open / Share / Save.
 *
 * Analytics: the web's download links fire nothing; here each tap is the app's funnel
 * (`result_download_clicked` -> `download_started` -> `download_completed|failed`), with `output_format` =
 * the file's extension (`pdf`, `docx`). `media_saved` comes from `saveResult` / `shareResult`.
 */
import type { File } from 'expo-file-system';
import type { ResultContext } from '@/analytics/resultEvents';
import {
  trackDownloadCompleted,
  trackDownloadFailed,
  trackDownloadStarted,
} from '@/analytics/saveEvents';
import { API_BASE_URL } from '@/api/config';
import type { DocumentScanArtifact } from '@/api/schemas/documentScan';
import { cachedResult, resultDir, resultFile } from '@/results/cache';
import type { ResultKind } from '@/results/describe';

export type OutputFormat = 'pdf' | 'docx' | 'summary';

export interface OutputSpec {
  format: OutputFormat;
  /** Local cache name (also the saved file's name). */
  fileName: string;
  mime: string;
  /** Result kind for `media_saved` / `result_download_clicked` (`pdf` | `unknown` for Word). */
  kind: ResultKind;
  sizeBytes?: number;
  reconstructed: boolean;
  note?: string;
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** API artifact -> what the card needs. Unknown formats are dropped (the API may add one later). */
export function outputSpec(a: DocumentScanArtifact): OutputSpec | null {
  const common = {
    sizeBytes: a.sizeBytes > 0 ? a.sizeBytes : undefined,
    reconstructed: a.reconstructed,
    note: a.note ?? undefined,
  };
  switch (a.format) {
    case 'pdf':
      return {
        format: 'pdf',
        fileName: 'document.pdf',
        mime: 'application/pdf',
        kind: 'pdf',
        ...common,
      };
    case 'docx':
      return {
        format: 'docx',
        fileName: 'document.docx',
        mime: DOCX_MIME,
        kind: 'unknown',
        ...common,
      };
    case 'summary-docx':
    case 'summary':
      return {
        format: 'summary',
        fileName: 'document.summary.docx',
        mime: DOCX_MIME,
        kind: 'unknown',
        ...common,
      };
    default:
      return null;
  }
}

/** PDF first, then Word, then the summary (the web's button order). */
export function orderedOutputs(outputs: readonly DocumentScanArtifact[]): OutputSpec[] {
  const rank: Record<OutputFormat, number> = { pdf: 0, docx: 1, summary: 2 };
  return outputs
    .map(outputSpec)
    .filter((o): o is OutputSpec => o !== null)
    .sort((a, b) => rank[a.format] - rank[b.format]);
}

export function outputUrl(
  jobId: string,
  format: OutputFormat,
  base: string = API_BASE_URL,
): string {
  return `${base}/document-scan/${encodeURIComponent(jobId)}/result?format=${format}`;
}

export interface OutputDownloadDeps {
  download(
    url: string,
    dest: File,
    opts: { headers: Record<string, string>; onProgress?: (f: number) => void },
  ): Promise<void>;
  headers(): Promise<Record<string, string>>;
  now?: () => number;
}

export class OutputGoneError extends Error {
  constructor() {
    super('output_gone');
    this.name = 'OutputGoneError';
  }
}

const GONE = new Set([401, 403, 404, 410]);

/** Downloads (or reuses) one artifact; emits the download funnel events. */
export async function downloadOutput(
  jobId: string,
  spec: OutputSpec,
  context: ResultContext,
  deps: OutputDownloadDeps,
  onProgress?: (f: number) => void,
): Promise<File> {
  const ext = spec.format === 'pdf' ? 'pdf' : 'docx';
  const hit = cachedResult(jobId, spec.fileName, spec.sizeBytes);
  if (hit) {
    trackDownloadStarted(context, ext, hit.size);
    trackDownloadCompleted(context, ext, hit.size, 0, 'memory');
    return hit;
  }
  const now = deps.now ?? Date.now;
  const t0 = now();
  trackDownloadStarted(context, ext, spec.sizeBytes);
  const dest = resultFile(jobId, spec.fileName);
  try {
    resultDir(jobId).create({ intermediates: true, idempotent: true });
    await deps.download(outputUrl(jobId, spec.format), dest, {
      headers: await deps.headers(),
      onProgress,
    });
  } catch (e) {
    try {
      if (dest.exists) dest.delete();
    } catch {
      // best effort
    }
    const status = (e as { status?: number } | undefined)?.status;
    if (typeof status === 'number' && GONE.has(status)) {
      trackDownloadFailed(context, 'gone', status);
      throw new OutputGoneError();
    }
    trackDownloadFailed(context, 'download', typeof status === 'number' ? status : undefined);
    throw e;
  }
  trackDownloadCompleted(context, ext, dest.size, now() - t0, 'link');
  return dest;
}

/** expo-file-system rejects a non-2xx with "response has status: 404"; anything else has no status. */
export function statusOfDownloadError(e: unknown): number | undefined {
  const m = /status:?\s*(\d{3})/i.exec(e instanceof Error ? e.message : String(e ?? ''));
  return m ? Number(m[1]) : undefined;
}

export function realOutputDeps(): OutputDownloadDeps {
  const { File: FsFile } = require('expo-file-system') as typeof import('expo-file-system');
  const { buildHeaders } = require('@/api/baseQuery') as typeof import('@/api/baseQuery');
  return {
    headers: () => buildHeaders(),
    download: async (url, dest, { headers, onProgress }) => {
      try {
        await FsFile.downloadFileAsync(url, dest, {
          idempotent: true,
          headers,
          onProgress: ({ bytesWritten, totalBytes }) => {
            if (onProgress && totalBytes > 0) onProgress(Math.min(1, bytesWritten / totalBytes));
          },
        });
      } catch (e) {
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), {
          status: statusOfDownloadError(e),
        });
      }
    },
  };
}
