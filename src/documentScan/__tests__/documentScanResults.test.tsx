/**
 * MA30 decision 8: the result screen lists one card per output (PDF, Word, AI summary), the page table with
 * a low-confidence handwriting row, the handwriting note, and the server's notes verbatim under "About this
 * result"; a download goes to `/document-scan/:id/result?format=…` with the owner headers.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '@/i18n';
import { track } from '@/analytics/track';
import { documentScanResultsSchema } from '@/api/schemas/documentScan';
import { orderedOutputs, outputUrl, statusOfDownloadError } from '../outputs';
import { DocumentScanResultView, pageLine } from '../ui/DocumentScanResult';

jest.mock('react-native-reanimated', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  const builder: Record<string, unknown> = {};
  builder.duration = () => builder;
  return { __esModule: true, default: { View }, FadeIn: builder, FadeOut: builder };
});
jest.mock('lucide-react-native', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/analytics/track', () => ({ track: jest.fn() }));
jest.mock('@/ui/components/ProcessingIndicator', () => ({ ProcessingIndicator: () => null }));
const mockOpenPdf = jest.fn(async () => 'opened');
jest.mock('@/results/viewers/openPdf', () => ({
  openPdf: (...a: unknown[]) => mockOpenPdf(...(a as [])),
  sharePdf: jest.fn(),
}));
const mockShare = jest.fn(async () => ({ status: 'shared' }));
jest.mock('@/files/save', () => ({
  shareResult: (...a: unknown[]) => mockShare(...(a as [])),
  saveResult: jest.fn(async () => ({ status: 'cancelled' })),
}));
jest.mock('@/files/saveDeps', () => ({ realSaveDeps: () => ({}) }));
const mockFile = { uri: 'file:///cache/results/srv-9/document.pdf', size: 1234, exists: true };
jest.mock('@/results/cache', () => ({
  cachedResult: () => null,
  resultDir: () => ({ create: jest.fn() }),
  resultFile: () => mockFile,
}));

const RESULTS = documentScanResultsSchema.parse({
  jobId: 'srv-9',
  contentMode: 'auto',
  pageCount: 3,
  pages: [
    { index: 2, kind: 'handwriting', engine: 'qwen3-vl', confidence: 'low', illegibleCount: 2 },
    { index: 1, kind: 'printed', engine: 'tesseract', confidence: '', illegibleCount: 0 },
    { index: 3, kind: 'handwriting', engine: 'qwen3-vl', confidence: 'high', illegibleCount: 1 },
  ],
  outputs: [
    {
      format: 'summary-docx',
      fileName: 'summary.docx',
      sizeBytes: 9000,
      reconstructed: true,
      note: 'AI-generated summary — not a verbatim transcription.',
    },
    {
      format: 'pdf',
      fileName: 'document.pdf',
      sizeBytes: 120000,
      reconstructed: false,
      note: 'Original scans with searchable text layers.',
    },
    { format: 'docx', fileName: 'document.docx', sizeBytes: 40000, reconstructed: true },
  ],
  notes: [
    'Transcription is verbatim: [illegible] and [?: best guess] markers are preserved and never fabricated.',
  ],
});

const context = { jobId: 'srv-9', toolSlug: 'ai-document-scan', mediaKind: 'image' as const };

describe('document scan results (MA30)', () => {
  beforeEach(() => {
    (track as jest.Mock).mockClear();
    mockOpenPdf.mockClear();
    mockShare.mockClear();
  });

  it('orders outputs PDF, Word, summary and builds the format URLs', () => {
    expect(orderedOutputs(RESULTS.outputs).map((o) => o.format)).toEqual([
      'pdf',
      'docx',
      'summary',
    ]);
    expect(outputUrl('srv-9', 'summary', 'https://api.test/api')).toBe(
      'https://api.test/api/document-scan/srv-9/result?format=summary',
    );
    expect(statusOfDownloadError(new Error('response has status: 404'))).toBe(404);
    expect(statusOfDownloadError(new Error('socket closed'))).toBeUndefined();
  });

  it('shows three output cards, the handwriting note, the page table and the notes', async () => {
    const deps = () => ({ headers: async () => ({}), download: jest.fn() });
    await render(
      <I18nextProvider i18n={i18n}>
        <DocumentScanResultView
          results={RESULTS}
          context={context}
          surface="tool_page"
          deps={deps}
        />
      </I18nextProvider>,
    );
    for (const f of ['pdf', 'docx', 'summary'])
      expect(screen.getByTestId(`doc-output-${f}`)).toBeTruthy();
    expect(screen.getByTestId('doc-confidence')).toBeTruthy();
    expect(
      screen.getByText(/2 handwriting page\(s\) transcribed · 3 token\(s\) marked uncertain/),
    ).toBeTruthy();
    // Page table sorted by index; the low-confidence handwriting row reads in full.
    expect(screen.getByTestId('doc-page-2')).toHaveTextContent(
      'Page 2 · Handwriting · low confidence · 2 unclear words',
    );
    expect(screen.getByTestId('doc-page-1')).toHaveTextContent('Page 1 · Printed');
    expect(screen.getByTestId('doc-page-3')).toHaveTextContent(
      'Page 3 · Handwriting · high confidence · 1 unclear word',
    );
    // Notes are behind the disclosure, verbatim (outputs' notes first, then the job's).
    expect(screen.queryByText(/never fabricated/)).toBeNull();
    await fireEvent.press(screen.getByTestId('doc-about-toggle'));
    expect(screen.getByText(/never fabricated/)).toBeTruthy();
    expect(screen.getByText('AI-generated summary — not a verbatim transcription.')).toBeTruthy();
    expect(screen.getByText('Original scans with searchable text layers.')).toBeTruthy();
  });

  it('Open PDF downloads ?format=pdf with the owner headers, then opens the system viewer', async () => {
    const download = jest.fn(async () => undefined);
    const deps = () => ({ headers: async () => ({ 'X-MM-Session-ID': 's1' }), download });
    await render(
      <I18nextProvider i18n={i18n}>
        <DocumentScanResultView
          results={RESULTS}
          context={context}
          surface="tool_page"
          deps={deps}
        />
      </I18nextProvider>,
    );
    await act(async () => {
      fireEvent.press(screen.getByTestId('doc-output-pdf-open'));
    });
    expect(download).toHaveBeenCalledWith(
      expect.stringMatching(/\/document-scan\/srv-9\/result\?format=pdf$/),
      mockFile,
      expect.objectContaining({ headers: { 'X-MM-Session-ID': 's1' } }),
    );
    expect(mockOpenPdf).toHaveBeenCalledWith(mockFile);
    const names = (track as jest.Mock).mock.calls.map((c) => c[0]);
    expect(names).toEqual(
      expect.arrayContaining(['result_download_clicked', 'download_started', 'download_completed']),
    );
  });

  it('Word shares through the share sheet', async () => {
    const deps = () => ({ headers: async () => ({}), download: jest.fn(async () => undefined) });
    await render(
      <I18nextProvider i18n={i18n}>
        <DocumentScanResultView results={RESULTS} context={context} surface="history" deps={deps} />
      </I18nextProvider>,
    );
    await act(async () => {
      fireEvent.press(screen.getByTestId('doc-output-docx-open'));
    });
    expect(mockShare).toHaveBeenCalledWith(
      expect.objectContaining({
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    );
  });

  it('pageLine skips the parts a page does not have', () => {
    const t = i18n.getFixedT('en-US');
    expect(
      pageLine({ index: 4, kind: 'printed', engine: '', confidence: '', illegibleCount: 0 }, t),
    ).toBe('Page 4 · Printed');
  });
});
