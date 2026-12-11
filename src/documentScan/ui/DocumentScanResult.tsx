/**
 * A finished document scan (ticket MA30 decision 8): `GET /document-scan/:id/results` drives one card per
 * output (PDF -> the system PDF viewer, Word and the AI summary -> the share sheet, each also savable to
 * Files), the handwriting confidence note, a page table ("Page 3 · Handwriting · low confidence · 2 unclear
 * words") and the server's notes verbatim under an "About this result" disclosure. No in-app PDF render
 * (TOOLS_V1 §9). Delete / Run another stay in the shared actions bar below (ResultBody).
 */
import type { File } from 'expo-file-system';
import { FileText, FileType2, FileDown } from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import type { ResultContext, ResultSurface } from '@/analytics/resultEvents';
import { trackResultPreviewed } from '@/analytics/resultEvents';
import { trackDownloadClicked } from '@/analytics/saveEvents';
import { useGetDocumentScanResultsQuery } from '@/api/endpoints/documentScan';
import type { DocumentScanPage, DocumentScanResults } from '@/api/schemas/documentScan';
import { saveResult, shareResult } from '@/files/save';
import { realSaveDeps } from '@/files/saveDeps';
import { formatBytes } from '@/lib/format';
import { openPdf, sharePdf } from '@/results/viewers/openPdf';
import { Button } from '@/ui/components/Button';
import { ProcessingIndicator } from '@/ui/components/ProcessingIndicator';
import { Num, Text } from '@/ui/components/Text';
import { showNotice } from '@/ui/notice';
import { colors, hitTarget, motion } from '@/ui/tokens';
import {
  downloadOutput,
  orderedOutputs,
  OutputGoneError,
  realOutputDeps,
  type OutputDownloadDeps,
  type OutputSpec,
} from '../outputs';

const ICON = { pdf: FileText, docx: FileType2, summary: FileDown } as const;

/** "Page 3 · Handwriting · Low confidence · 2 unclear words" (the parts that apply). */
export function pageLine(
  p: DocumentScanPage,
  t: (k: string, o?: Record<string, unknown>) => string,
) {
  const parts = [t('interface:documentScan.pageOrder.pageLabel', { n: p.index })];
  if (p.kind === 'printed' || p.kind === 'handwriting')
    parts.push(t(`tools.documentScan.kind.${p.kind}`));
  if (p.confidence === 'high' || p.confidence === 'medium' || p.confidence === 'low')
    parts.push(t(`tools.documentScan.confidence.${p.confidence}`));
  if (p.illegibleCount > 0)
    parts.push(t('tools.documentScan.unclear', { count: p.illegibleCount }));
  return parts.join(' · ');
}

function OutputCard({
  jobId,
  spec,
  context,
  surface,
  deps,
}: {
  jobId: string;
  spec: OutputSpec;
  context: ResultContext;
  surface: ResultSurface;
  deps: () => OutputDownloadDeps;
}) {
  const { t } = useTranslation();
  const [progress, setProgress] = useState<number | null>(null);
  const [noApp, setNoApp] = useState<File | null>(null);
  const Icon = ICON[spec.format];
  const title =
    spec.format === 'pdf'
      ? t('interface:resultPanel.kind.pdf')
      : spec.format === 'docx'
        ? t('interface:documentScan.options.docx')
        : t('tools.documentScan.summaryTitle');

  const fetchFile = useCallback(async (): Promise<File | null> => {
    trackDownloadClicked(context, spec.kind, surface);
    setProgress(0);
    try {
      return await downloadOutput(jobId, spec, context, deps(), (f) => setProgress(f));
    } catch (e) {
      showNotice(t(e instanceof OutputGoneError ? 'download.gone' : 'download.failed'), 'error');
      return null;
    } finally {
      setProgress(null);
    }
  }, [jobId, spec, context, surface, deps, t]);

  const primary = useCallback(async () => {
    if (progress !== null) return;
    const file = await fetchFile();
    if (!file) return;
    if (spec.format === 'pdf') {
      const outcome = await openPdf(file);
      if (outcome !== 'failed') trackResultPreviewed(context, 'pdf');
      if (outcome === 'no_app') setNoApp(file);
      if (outcome === 'failed') showNotice(t('save.shareFailed'), 'error');
      return;
    }
    const out = await shareResult({
      file,
      kind: spec.kind,
      mime: spec.mime,
      context,
      deps: realSaveDeps(),
    });
    if (out.status === 'failed') showNotice(t('save.shareFailed'), 'error');
  }, [progress, fetchFile, spec, context, t]);

  const save = useCallback(async () => {
    if (progress !== null) return;
    const file = await fetchFile();
    if (!file) return;
    const out = await saveResult({
      file,
      kind: spec.kind,
      fileName: spec.fileName,
      mime: spec.mime,
      context,
      deps: realSaveDeps(),
    });
    if (out.status === 'saved' && out.destination === 'files')
      showNotice(t('save.toFolder', { folder: out.folder }));
    else if (out.status === 'failed') showNotice(t('save.failed'), 'error');
  }, [progress, fetchFile, spec, context, t]);

  return (
    <View
      className="gap-3 rounded-lg border border-edge bg-surface-1 p-3"
      testID={`doc-output-${spec.format}`}
    >
      <View className="flex-row items-center gap-3">
        <Icon size={28} color={spec.format === 'pdf' ? colors.data : colors.mutedFg} />
        <View className="flex-1 gap-0.5">
          <Text className="font-semibold">{title}</Text>
          {spec.sizeBytes !== undefined ? (
            <Num className="text-sm text-muted-fg">{formatBytes(spec.sizeBytes)}</Num>
          ) : null}
        </View>
      </View>
      {progress !== null ? (
        <Num className="text-sm text-muted-fg">
          {t('download.progress', { percent: `${Math.round(progress * 100)}%` })}
        </Num>
      ) : null}
      {noApp ? (
        <View className="gap-2">
          <Text className="text-danger">{t('result.noPdfApp')}</Text>
          <Button
            variant="secondary"
            label={t('result.sharePdf')}
            onPress={() => void sharePdf(noApp)}
          />
        </View>
      ) : null}
      <View className="flex-row gap-3">
        <View className="flex-1">
          <Button
            label={spec.format === 'pdf' ? t('result.openPdf') : t('actions.share')}
            loading={progress !== null}
            onPress={() => void primary()}
            testID={`doc-output-${spec.format}-open`}
          />
        </View>
        <View className="flex-1">
          <Button
            variant="secondary"
            label={t('actions.save')}
            disabled={progress !== null}
            onPress={() => void save()}
            testID={`doc-output-${spec.format}-save`}
          />
        </View>
      </View>
    </View>
  );
}

function AboutResult({ notes }: { notes: string[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (notes.length === 0) return null;
  return (
    <View className="gap-2" testID="doc-about">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((o) => !o)}
        className="flex-row items-center justify-between"
        style={{ minHeight: hitTarget }}
        testID="doc-about-toggle"
      >
        <Text className="font-semibold">{t('tools.documentScan.aboutResult')}</Text>
        <Text className="text-muted-fg">{open ? '−' : '+'}</Text>
      </Pressable>
      {open ? (
        <Animated.View
          entering={FadeIn.duration(motion.base)}
          exiting={FadeOut.duration(motion.fast)}
          style={{ gap: 6 }}
        >
          {notes.map((n, i) => (
            <Text key={i} className="text-sm text-muted-fg">
              {n}
            </Text>
          ))}
        </Animated.View>
      ) : null}
    </View>
  );
}

/** The body for loaded results (exported for tests). */
export function DocumentScanResultView({
  results,
  context,
  surface,
  deps = realOutputDeps,
}: {
  results: DocumentScanResults;
  context: ResultContext;
  surface: ResultSurface;
  deps?: () => OutputDownloadDeps;
}) {
  const { t } = useTranslation();
  const outputs = orderedOutputs(results.outputs);
  const handwriting = results.pages.filter((p) => p.kind === 'handwriting');
  const unclear = results.pages.reduce((s, p) => s + (p.illegibleCount || 0), 0);
  // The PDF's and Word's own notes ("reconstructed", "machine transcription") join the job's notes, once.
  const notes = [
    ...new Set([...outputs.map((o) => o.note).filter((n): n is string => !!n), ...results.notes]),
  ];
  return (
    <View className="gap-4" testID="doc-scan-result">
      <View className="gap-1">
        <Text className="text-base font-semibold">{t('interface:documentScan.viewer.title')}</Text>
        <Text className="text-sm text-muted-fg">
          {t('interface:documentScan.viewer.description')}
        </Text>
      </View>
      {handwriting.length > 0 ? (
        <View
          className="gap-1 rounded-md border border-premium/40 bg-premium/10 p-3"
          testID="doc-confidence"
        >
          <Text className="font-semibold text-premium">
            {t('interface:documentScan.viewer.confidenceTitle')}
          </Text>
          <Text className="text-sm text-muted-fg">
            {t('interface:documentScan.viewer.confidenceNote', {
              pages: handwriting.length,
              tokens: unclear,
            })}
          </Text>
        </View>
      ) : null}
      {outputs.length === 0 ? (
        <Text className="text-muted-fg">{t('interface:documentScan.viewer.noPdf')}</Text>
      ) : (
        outputs.map((o) => (
          <OutputCard
            key={o.format}
            jobId={results.jobId}
            spec={o}
            context={context}
            surface={surface}
            deps={deps}
          />
        ))
      )}
      {results.pages.length > 0 ? (
        <View className="gap-1" testID="doc-pages">
          {[...results.pages]
            .sort((a, b) => a.index - b.index)
            .map((p) => (
              <Text
                key={p.index}
                className={`text-sm ${p.confidence === 'low' ? 'text-premium' : 'text-muted-fg'}`}
                testID={`doc-page-${p.index}`}
              >
                {pageLine(p, t)}
              </Text>
            ))}
        </View>
      ) : null}
      <AboutResult notes={notes} />
    </View>
  );
}

/** Fetches the results listing for a completed job and renders it (or a retry on failure). */
export function DocumentScanResult({
  jobId,
  context,
  surface,
}: {
  jobId: string;
  context: ResultContext;
  surface: ResultSurface;
}) {
  const { t } = useTranslation();
  const q = useGetDocumentScanResultsQuery(jobId);
  if (q.data)
    return <DocumentScanResultView results={q.data} context={context} surface={surface} />;
  if (q.isError) {
    const status = (q.error as { status?: unknown } | undefined)?.status;
    if (status === 404 || status === 410)
      return <Text className="py-6 text-danger">{t('result.gone')}</Text>;
    return (
      <View className="items-start gap-3 py-4" testID="doc-results-error">
        <Text className="text-danger">{t('interface:resultPanel.loadFailed')}</Text>
        <Button
          label={t('interface:resultPanel.retry')}
          variant="secondary"
          onPress={() => void q.refetch()}
        />
      </View>
    );
  }
  return (
    <View className="items-center gap-2 py-8" testID="doc-results-loading">
      <ProcessingIndicator label={t('interface:resultPanel.loading')} />
    </View>
  );
}

// i18n-keys: tools.documentScan.kind.printed, tools.documentScan.kind.handwriting, tools.documentScan.confidence.high, tools.documentScan.confidence.medium, tools.documentScan.confidence.low
