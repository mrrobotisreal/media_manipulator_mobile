/**
 * MA30 decisions 1, 5 and 8: the `document-scan` registry row, its capability gate in `availability.ts`
 * (hidden while loading, on error, when disabled or with neither recognizer), the History mapping, the
 * result-screen routing and the `ai_ops` quota metric.
 */
import { isDocumentScanAvailable, isToolAvailable } from '@/tools/availability';
import { quotaMetricForJob } from '@/tools/metric';
import { getTool } from '@/tools/registry';
import { toolLabel } from '@/history/toolLabel';
import { isDocumentScanJob } from '../isDocumentScanJob';
import { snapshot } from '@/jobs/testFixtures';

describe('document-scan row (MA30)', () => {
  const row = getTool('document-scan')!;

  it('is an ai_ops GPU row that owns its intake and start', () => {
    expect(row).toMatchObject({
      family: 'ai',
      metric: 'ai_ops',
      gpu: true,
      analyticsSlug: 'ai-document-scan',
      webTask: 'document_scan',
      starter: 'documentScan',
      capability: 'documentScan',
      noFileArea: true,
      noRunButton: true,
      noIntake: true,
    });
    expect(row.accepts.kinds).toEqual(['image']);
    expect(quotaMetricForJob(row.optionsBuilder(row.defaults))).toBe('ai_ops');
  });

  it('is hidden until the capabilities say enabled with printed or handwriting', () => {
    const on = { enabled: true, printedAvailable: true, handwritingAvailable: false };
    expect(isToolAvailable(row, {})).toBe(false); // loading / failed
    expect(isToolAvailable(row, { documentScan: on })).toBe(true);
    expect(isToolAvailable(row, { documentScan: { ...on, enabled: false } })).toBe(false);
    expect(
      isDocumentScanAvailable({
        enabled: true,
        printedAvailable: false,
        handwritingAvailable: false,
      }),
    ).toBe(false);
    expect(
      isDocumentScanAvailable({
        enabled: true,
        printedAvailable: false,
        handwritingAvailable: true,
      }),
    ).toBe(true);
  });

  it('History re-opens API tool document_scan under the row', () => {
    expect(toolLabel({ tool: 'document_scan' }).toolId).toBe('document-scan');
  });

  it('the result screen routes document scans (mode document_scan, also from History) to their view', () => {
    expect(isDocumentScanJob({ job: snapshot({ mode: 'document_scan' }) })).toBe(true);
    expect(isDocumentScanJob({ job: snapshot(), webTask: 'document_scan' })).toBe(true);
    expect(
      isDocumentScanJob({ job: snapshot({ mode: 'convert' }), webTask: 'image_converter' }),
    ).toBe(false);
  });
});
