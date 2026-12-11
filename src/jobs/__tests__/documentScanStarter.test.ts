/**
 * MA30 decision 7: the `documentScan` starter sends multipart `image_0..n` (JPEG files, strip order) +
 * `options` (JSON, `order` = those names) to `POST /document-scan/start`, reports upload progress, emits
 * the `upload_*` funnel itself (transport post, size = all pages, media_kind document), and hands the 202
 * job id to the engine, which tracks it like any other job (job_started with the web options_hash).
 */
import { track } from '@/analytics/track';
import { documentScanDefaults } from '@/tools/options/documentScan';
import { createJobEngine, type JobEngineDeps, type JobStore } from '../jobEngine';
import {
  DOCUMENT_SCAN_STARTER,
  documentScanParts,
  makeDocumentScanStarter,
  parseRawHeaders,
  type DocumentScanDeps,
  type MultipartResponse,
} from '../starters/documentScan';
import type { EventHandlers, JobTransport } from '../transport';
import type { JobRecord } from '../types';
import { snapshot } from '../testFixtures';
import { documentScanJobOptions, pageSetFile } from '@/documentScan/startScan';
import { documentScanOptionsHash } from '@/tools/options/documentScan';
import type { ScanPage } from '@/documentScan/pages';

jest.mock('@/analytics/track', () => ({ track: jest.fn() }));
jest.mock('@/jobs/runtime', () => ({ getJobEngine: jest.fn() }));

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const MB = 1024 * 1024;
const pages: ScanPage[] = [3, 1, 2].map((n) => ({
  id: `p${n}`,
  uri: `file:///cache/intake/docscan_s1/page-p${n}.jpg`,
  sizeBytes: n * MB,
  width: 2000,
  height: 3000,
  source: 'camera',
}));

const tool = {
  id: 'document-scan',
  family: 'ai' as const,
  analyticsSlug: 'ai-document-scan',
  endpoint: 'upload' as const,
  optionsBuilder: (f: Record<string, unknown>) => f,
};

function setup(respond: (parts: ReturnType<typeof documentScanParts>) => MultipartResponse) {
  const records = new Map<string, JobRecord>();
  const store: JobStore = {
    get: (id) => records.get(id),
    all: () => [...records.values()],
    put: (r) => void records.set(r.localId, r),
  };
  const streams: { jobId: string; h: EventHandlers }[] = [];
  const transport: JobTransport = {
    uploadMultipart: () => Promise.reject(new Error('a starter job must not use the uploader')),
    presign: () => Promise.reject(new Error('no presign')),
    putBinary: () => Promise.reject(new Error('no put')),
    completePresign: () => Promise.reject(new Error('no complete')),
    fetchJob: () =>
      Promise.resolve({ ok: true, job: snapshot({ id: 'srv-9', status: 'pending' }) }),
    openJobEvents: (jobId, h) => {
      streams.push({ jobId, h });
      return { close: () => undefined };
    },
  };
  const sent: { url: string; parts: ReturnType<typeof documentScanParts>; headers: object }[] = [];
  const discarded: string[] = [];
  const quota: number[] = [];
  let clock = 1_000;
  const deps: DocumentScanDeps = {
    buildHeaders: async () => ({ 'X-MM-Session-ID': 's1' }),
    baseUrl: 'https://api.test/api',
    now: () => (clock += 500),
    send: async (url, parts, headers, { onProgress }) => {
      sent.push({ url, parts, headers });
      onProgress?.(0.5);
      onProgress?.(1);
      return respond(parts);
    },
    onResponse: (status) => void quota.push(status),
    discardPages: (o) => void discarded.push(o.session),
  };
  const files = { exists: jest.fn(() => false), release: jest.fn(), keepOriginal: jest.fn() };
  const engineDeps: JobEngineDeps = {
    transport,
    store,
    now: () => 5_000,
    appState: { current: () => 'active', subscribe: () => () => undefined },
    network: { subscribe: () => () => undefined },
    files,
    onSettled: () => undefined,
    activation: { uid: () => null, signupAt: () => null, claim: async () => false },
    newId: () => 'n1',
    starters: { [DOCUMENT_SCAN_STARTER]: makeDocumentScanStarter(() => deps) },
  };
  const engine = createJobEngine(engineDeps);
  return { engine, records, sent, discarded, quota, files };
}

function start(engine: ReturnType<typeof createJobEngine>) {
  const options = documentScanJobOptions(
    pages,
    { ...documentScanDefaults, wantDocx: true },
    'docscan_s1',
  );
  return engine.startJobs([
    {
      tool,
      file: pageSetFile(pages, 'docscan_s1', 0),
      options,
      starter: DOCUMENT_SCAN_STARTER,
      optionsHash: documentScanOptionsHash(options.request),
    },
  ])[0]!;
}

const ok = (): MultipartResponse => ({ status: 202, body: '{"jobId":"srv-9"}', headers: {} });

beforeEach(() => (track as jest.Mock).mockClear());

describe('documentScan starter (MA30)', () => {
  it('parts are image_0..n in strip order + options with the same order', () => {
    const o = documentScanJobOptions(pages, documentScanDefaults, 'docscan_s1');
    const parts = documentScanParts(o);
    expect(parts.map((p) => p.name)).toEqual(['image_0', 'image_1', 'image_2', 'options']);
    expect(parts.slice(0, 3).map((p) => ('file' in p ? p.file : null))).toEqual([
      { uri: pages[0]!.uri, name: 'page-001.jpg', type: 'image/jpeg' },
      { uri: pages[1]!.uri, name: 'page-002.jpg', type: 'image/jpeg' },
      { uri: pages[2]!.uri, name: 'page-003.jpg', type: 'image/jpeg' },
    ]);
    const opts = JSON.parse((parts[3] as { value: string }).value);
    expect(opts).toEqual({
      outputs: ['pdf'],
      contentMode: 'auto',
      language: 'eng',
      deskew: true,
      rotate: true,
      clean: false,
      preclean: true,
      structureEngine: 'paddleocr-vl',
      secondOpinion: false,
      secondOpinionEngine: 'none',
      verify: true,
      summarize: false,
      order: ['image_0', 'image_1', 'image_2'],
    });
  });

  it('posts once to /document-scan/start, then the engine tracks the job; funnel events in order', async () => {
    const { engine, records, sent, discarded, quota, files } = setup(ok);
    await engine.start();
    const id = start(engine);
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://api.test/api/document-scan/start');
    expect(sent[0]!.headers).toEqual({ 'X-MM-Session-ID': 's1' });
    const rec = records.get(id)!;
    expect(rec).toMatchObject({
      state: 'pending',
      jobId: 'srv-9',
      transport: 'starter',
      starter: 'documentScan',
      sizeBytes: 6 * MB,
      mediaKind: 'pdf',
      optionsHash: 'auto-3p-preclean-verify',
      uploadProgress: 1,
    });
    expect(rec.options).toMatchObject({ tool: 'document_scan', format: 'pdf+docx' });
    expect(discarded).toEqual(['docscan_s1']); // the server has the pages
    expect(quota).toEqual([202]);
    expect(files.exists).not.toHaveBeenCalled();
    const calls = (track as jest.Mock).mock.calls;
    expect(calls.map((c) => c[0])).toEqual(['upload_started', 'upload_completed', 'job_started']);
    expect(calls[0]).toEqual([
      'upload_started',
      { size_bytes: 6 * MB, transport: 'post' },
      { tool_slug: 'ai-document-scan', media_kind: 'document' },
    ]);
    expect(calls[2]![1]).toMatchObject({
      job_id: 'srv-9',
      options_hash: 'auto-3p-preclean-verify',
      target_format: 'pdf+docx',
    });
  });

  it('a 413 is rejected with upload_failed (transport post); the pages are not discarded', async () => {
    const { engine, records, discarded } = setup(() => ({
      status: 413,
      body: '{"error":"The upload is too large or the form is malformed"}',
      headers: {},
    }));
    await engine.start();
    const id = start(engine);
    await flush();
    expect(records.get(id)!.state).toBe('rejected');
    expect(discarded).toEqual([]);
    const failed = (track as jest.Mock).mock.calls.find((c) => c[0] === 'upload_failed');
    expect(failed?.[1]).toMatchObject({ status: 413, size_bytes: 6 * MB, transport: 'post' });
  });

  it('a network error is upload_failed (retryable); a 2xx without jobId is a contract mismatch', async () => {
    const net = setup(() => {
      throw new Error('network');
    });
    await net.engine.start();
    const a = start(net.engine);
    await flush();
    expect(net.records.get(a)!.state).toBe('upload_failed');

    const bad = setup(() => ({ status: 202, body: '{}', headers: {} }));
    await bad.engine.start();
    const b = start(bad.engine);
    await flush();
    expect(bad.records.get(b)!.state).toBe('upload_failed');
    expect(bad.records.get(b)!.error?.code).toBe('contract_mismatch');
  });

  it('parses XHR response headers case-insensitively', () => {
    expect(parseRawHeaders('X-MM-Tier: pro\r\nX-MM-Quota-Remaining: 9\r\n')).toEqual({
      'x-mm-tier': 'pro',
      'x-mm-quota-remaining': '9',
    });
  });
});
