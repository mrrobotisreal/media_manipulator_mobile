/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * The `documentScan` job starter (ticket MA30 decision 7), on the MA50 starter seam in `jobEngine.ts`:
 * `POST /document-scan/start` (public `/api` group), multipart parts `image_0 … image_{n-1}` (JPEG files, in
 * strip order) + `options` (JSON string, `models.DocumentScanOptions`) -> 202 `{jobId}`. From the 202 on, MA12
 * tracks the job like any other and the result screen reads `/document-scan/:id/results`.
 *
 * The MA12 uploader (expo-file-system `createUploadTask`) sends one file per request, so the body is an XHR
 * `FormData` of file URIs, which still reports upload progress (recorded in TOOLS_V1 §10). The record's
 * `options` carry the page URIs, so a retry (also after a relaunch, while the 24 h intake sweep has not run)
 * re-sends them. The starter emits the `upload_*` events itself (the engine does not for starter jobs), with
 * `transport: 'post'` and `size_bytes` = all pages, the web's recipe. Never a file name.
 */
import { buildHeaders as realBuildHeaders, headerBag, parseQuota } from '@/api/baseQuery';
import { API_BASE_URL } from '@/api/config';
import { contractMismatch, networkError, normaliseError, type MmError } from '@/api/errors';
import { documentScanStartSchema } from '@/api/schemas/documentScan';
import * as events from '@/analytics/jobEvents';
import type { JobStarter } from '@/jobs/jobEngine';
import type { Failure } from '@/jobs/transport';
import type { JobRecord } from '@/jobs/types';
import { partName, type DocumentScanRequestOptions } from '@/tools/options/documentScan';

export const DOCUMENT_SCAN_STARTER = 'documentScan';

/** What the record's `options` carry: the request options plus the local page files (never analytics). */
export type DocumentScanJobOptions = {
  /** `quotaMetricForJob` keys on it (`ai_ops`, `cmd/api/main.go` quota row). */
  tool: 'document_scan';
  request: DocumentScanRequestOptions;
  /** `file://` JPEGs, in upload order. */
  pages: string[];
  /** The intake session dir the pages live in (deleted once the server has them). */
  session: string;
};

export const isDocumentScanJobOptions = (o: unknown): o is DocumentScanJobOptions =>
  !!o &&
  typeof o === 'object' &&
  (o as { tool?: unknown }).tool === 'document_scan' &&
  Array.isArray((o as { pages?: unknown }).pages);

/** One RN `FormData` file part. */
export interface FilePart {
  uri: string;
  name: string;
  type: string;
}

/** The multipart body, as ordered parts (tests assert names and order; the real path builds `FormData`). */
export function documentScanParts(
  o: DocumentScanJobOptions,
): ({ name: string; file: FilePart } | { name: 'options'; value: string })[] {
  const files = o.pages.map((uri, i) => ({
    name: partName(i),
    file: { uri, name: `page-${String(i + 1).padStart(3, '0')}.jpg`, type: 'image/jpeg' },
  }));
  const request: DocumentScanRequestOptions = {
    ...o.request,
    order: o.pages.map((_, i) => partName(i)),
  };
  return [...files, { name: 'options', value: JSON.stringify(request) }];
}

export interface MultipartResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export interface DocumentScanDeps {
  /** Sends the parts as `multipart/form-data`; rejects on a network error or an abort. */
  send(
    url: string,
    parts: ReturnType<typeof documentScanParts>,
    headers: Record<string, string>,
    opts: { signal: AbortSignal; onProgress?: (fraction: number) => void },
  ): Promise<MultipartResponse>;
  buildHeaders?: typeof realBuildHeaders;
  baseUrl?: string;
  /** Quota headers of a 2xx / 429 and a refreshed Account on any other answer. */
  onResponse?: (status: number, headers: Record<string, string>) => void;
  /** Deletes the page files once the server has them. */
  discardPages?: (o: DocumentScanJobOptions) => void;
  now?: () => number;
}

function failure(error: MmError): Failure {
  const rejected =
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408;
  return {
    ok: false,
    kind: rejected ? 'rejected' : 'failed',
    error,
    reason: error.status === 'FETCH_ERROR' ? 'network' : error.code,
    status: typeof error.status === 'number' ? error.status : undefined,
  };
}

const cancelled = (): Failure => ({
  ok: false,
  kind: 'cancelled',
  error: { status: 'FETCH_ERROR', code: 'network', details: {} },
  reason: 'cancelled',
});

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

export function makeDocumentScanStarter(getDeps: () => DocumentScanDeps): JobStarter {
  return {
    async start(record: JobRecord, signal: AbortSignal, hooks) {
      const o = record.options;
      if (!isDocumentScanJobOptions(o) || o.pages.length === 0) {
        return failure({
          status: 'PARSE_ERROR',
          code: 'contract_mismatch',
          details: { starter: DOCUMENT_SCAN_STARTER },
        });
      }
      if (signal.aborted) return cancelled();
      const deps = getDeps();
      const now = deps.now ?? Date.now;
      const t0 = now();
      // A real multipart POST (the web's `trackUploadStarted(total, 'post')`), not a JSON starter request.
      const asPost: JobRecord = { ...record, transport: 'post' };
      events.trackUploadStarted(asPost);
      const fail = (f: Failure) => {
        events.trackUploadFailed(asPost, f.reason, now() - t0, f.status);
        return f;
      };
      let res: MultipartResponse;
      try {
        const headers = await (deps.buildHeaders ?? realBuildHeaders)({});
        if (signal.aborted) return cancelled();
        res = await deps.send(
          `${deps.baseUrl ?? API_BASE_URL}/document-scan/start`,
          documentScanParts(o),
          headers,
          { signal, onProgress: hooks?.onProgress },
        );
      } catch (e) {
        if (signal.aborted) return cancelled();
        return fail(failure(networkError(e instanceof Error ? e.message : undefined)));
      }
      if (signal.aborted) return cancelled();
      deps.onResponse?.(res.status, res.headers);
      const body = parseJson(res.body);
      if (res.status >= 200 && res.status < 300) {
        const parsed = documentScanStartSchema.safeParse(body);
        if (!parsed.success) {
          const issues = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))];
          return fail(failure(contractMismatch('document-scan/start', issues)));
        }
        events.trackUploadCompleted(asPost, now() - t0);
        deps.discardPages?.(o);
        return { ok: true, jobId: parsed.data.jobId };
      }
      return fail(failure(normaliseError(res.status, body, headerBag(res.headers))));
    },
  };
}

/** Parses XHR's raw `getAllResponseHeaders()` block. */
export function parseRawHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

/** XHR + RN `FormData` (file parts by URI): the platform's multipart encoder, with upload progress. */
export function xhrSend(
  url: string,
  parts: ReturnType<typeof documentScanParts>,
  headers: Record<string, string>,
  opts: { signal: AbortSignal; onProgress?: (fraction: number) => void },
): Promise<MultipartResponse> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const p of parts) {
      // RN's FormData takes `{uri, name, type}` for a file part.
      if ('file' in p) form.append(p.name, p.file as unknown as Blob);
      else form.append(p.name, p.value);
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) opts.onProgress?.(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () =>
      resolve({
        status: xhr.status,
        body: typeof xhr.responseText === 'string' ? xhr.responseText : '',
        headers: parseRawHeaders(xhr.getAllResponseHeaders() ?? ''),
      });
    xhr.onerror = () => reject(new Error('network'));
    xhr.ontimeout = () => reject(new Error('timeout'));
    xhr.onabort = () => reject(new Error('cancelled'));
    const onAbort = () => xhr.abort();
    if (opts.signal.aborted) return xhr.abort();
    opts.signal.addEventListener('abort', onAbort, { once: true });
    xhr.send(form);
  });
}

/** Real bindings: XHR, owner headers, the quota slice and the intake session cleanup. */
export function realDocumentScanDeps(): DocumentScanDeps {
  const { store } = require('@/state/store') as typeof import('@/state/store');
  const { observed } = require('@/state/slices/quota') as typeof import('@/state/slices/quota');
  const { mmApi } = require('@/api/mmApi') as typeof import('@/api/mmApi');
  const { discardScanSession } =
    require('@/documentScan/reencode') as typeof import('@/documentScan/reencode');
  return {
    send: xhrSend,
    onResponse: (status, headers) => {
      if ((status >= 200 && status < 300) || status === 429) {
        const q = parseQuota(headerBag(headers));
        if (q) store.dispatch(observed(q));
      }
      if (status < 200 || status >= 300) store.dispatch(mmApi.util.invalidateTags(['Account']));
    },
    discardPages: (o) => discardScanSession(o.session),
  };
}
