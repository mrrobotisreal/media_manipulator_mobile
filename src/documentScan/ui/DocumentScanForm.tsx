/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Document scan (ticket MA30 decisions 4-6). The form owns its input and its start (`noFileArea`,
 * `noRunButton`): **Scan pages** (the system document scanner, `src/files/scan.ts`) and **Choose photos**
 * (Photo Picker, multi-select) fill the page strip; every page is re-encoded once (JPEG 85, long edge
 * <= 3000 px); the options mirror the web panel; Start runs the `documentScan` starter and opens the job.
 *
 * Copy is the web's `panels:documentScan.*` (synced into `interface:`), plus app keys under
 * `tools.documentScan.*` for what the web does not have (the scanner, the budget, the strip's state).
 */
import type { Href } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import { Camera, CheckCircle2, ImagePlus } from 'lucide-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { trackPageRejected, trackPagesSelected } from '@/analytics/fileEvents';
import { useGetDocumentScanCapabilitiesQuery } from '@/api/endpoints/documentScan';
import type { DocumentScanCapabilities } from '@/api/schemas/documentScan';
import { scanPages } from '@/files/scan';
import { useAccountLimits } from '@/files/useAccountLimits';
import { formatBytes } from '@/lib/format';
import { MoreSection } from '@/tools/components/OptionControls';
import {
  documentScanDefaults,
  showsHandwriting,
  showsPrinted,
  withMode,
  type DocumentScanForm as Form,
  type DocumentScanMode,
} from '@/tools/options/documentScan';
import type { ToolFormProps } from '@/tools/types';
import { Button } from '@/ui/components/Button';
import { Chips } from '@/ui/components/Chips';
import { ProgressBar } from '@/ui/components/ProgressBar';
import { Segmented } from '@/ui/components/Segmented';
import { Num, Text } from '@/ui/components/Text';
import { ToggleRow } from '@/ui/components/ToggleRow';
import { colors } from '@/ui/tokens';
import {
  budgetBlock,
  movePage,
  preparePages,
  totalBytes,
  type PageSource,
  type ScanPage,
} from '../pages';
import {
  discardScanSession,
  deletePageFile,
  newScanSession,
  realPrepareDeps,
  sessionDirUri,
} from '../reencode';
import { startDocumentScan } from '../startScan';
import { PageStrip } from './PageStrip';

type Notice =
  | { kind: 'unavailable' }
  | { kind: 'tooLarge'; count: number }
  | { kind: 'tooMany'; max: number }
  | { kind: 'failed'; count: number }
  | null;

/** The server's page cap: both `maxImages` (uploads) and `maxPages` (rendered pages) bound one job. */
export const pageCapOf = (caps: Pick<DocumentScanCapabilities, 'maxImages' | 'maxPages'>) =>
  Math.max(1, Math.min(caps.maxImages, caps.maxPages));

function FieldLabel({ children }: { children: string }) {
  return <Text className="text-sm text-muted-fg">{children}</Text>;
}

/** The form body once capabilities are known (the row is hidden until they are). */
export function DocumentScanBody({
  value,
  onChange,
  caps,
  maxFileBytes,
  deps,
}: ToolFormProps<Form> & {
  caps: DocumentScanCapabilities;
  maxFileBytes?: number;
  /** Test seams. */
  deps?: {
    scan?: typeof scanPages;
    pick?: (limit: number) => Promise<string[] | null>;
    prepare?: typeof preparePages;
    start?: typeof startDocumentScan;
    open?: (jobId: string) => void;
  };
}) {
  const { t } = useTranslation();
  const form = value ?? documentScanDefaults;
  const [pages, setPages] = useState<ScanPage[]>([]);
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [starting, setStarting] = useState(false);
  const precleanTouched = useRef(false);
  const session = useRef<string>(newScanSession());

  // Leaving the screen without Start: the re-encoded pages go (the sweep would take them after 24 h anyway).
  // After a Start the job owns its session and `session.current` is already a fresh, empty one.
  useEffect(() => () => discardScanSession(session.current), []);

  const cap = pageCapOf(caps);
  const room = cap - pages.length;
  const block = budgetBlock(pages, { maxPages: cap, maxRequestBytes: maxFileBytes });

  const set = useCallback(
    (patch: Partial<Form>) => onChange({ ...form, ...patch }),
    [form, onChange],
  );

  const addPages = useCallback(
    async (uris: string[], source: PageSource) => {
      if (uris.length === 0) return;
      let incoming = uris;
      if (incoming.length > room) {
        trackPageRejected('too_many_pages');
        setNotice({ kind: 'tooMany', max: cap });
        // The extras are someone else's files (picker) or scanner cache: only cache copies are deleted.
        const prepareDeps = realPrepareDeps();
        incoming.slice(Math.max(0, room)).forEach((u) => prepareDeps.discardSource(u));
        incoming = incoming.slice(0, Math.max(0, room));
      } else setNotice(null);
      if (incoming.length === 0) return;
      setBusy({ done: 0, total: incoming.length });
      try {
        const res = await (deps?.prepare ?? preparePages)(
          incoming,
          {
            source,
            sessionDir: sessionDirUri(session.current),
            maxImageBytes: caps.maxImageBytes,
            onProgress: (done, total) => setBusy({ done, total }),
          },
          realPrepareDeps(),
        );
        if (res.pages.length > 0) {
          trackPagesSelected(totalBytes(res.pages), source);
          setPages((prev) => [...prev, ...res.pages]);
        }
        if (res.tooLarge > 0) {
          trackPageRejected('too_large', { limitBytes: caps.maxImageBytes });
          setNotice({ kind: 'tooLarge', count: res.tooLarge });
        } else if (res.failed > 0) setNotice({ kind: 'failed', count: res.failed });
      } finally {
        setBusy(null);
      }
    },
    [room, cap, caps.maxImageBytes, deps],
  );

  const onScan = useCallback(async () => {
    const out = await (deps?.scan ?? scanPages)(room);
    if (out.status === 'unavailable') {
      trackPageRejected('scanner_unavailable');
      setNotice({ kind: 'unavailable' });
      return;
    }
    if (out.status === 'cancel') return;
    if (out.dropped > 0) {
      trackPageRejected('too_many_pages');
      setNotice({ kind: 'tooMany', max: cap });
    }
    await addPages(out.uris, 'camera');
  }, [room, cap, addPages, deps]);

  const onPick = useCallback(async () => {
    const pick =
      deps?.pick ??
      (async (limit: number) => {
        const res = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          allowsMultipleSelection: true,
          orderedSelection: true,
          selectionLimit: limit,
          quality: 1,
          allowsEditing: false,
        });
        return res.canceled ? null : res.assets.map((a) => a.uri);
      });
    const uris = await pick(room);
    if (uris) await addPages(uris, 'picker');
  }, [room, addPages, deps]);

  const onMove = useCallback((from: number, to: number) => {
    setPages((prev) => movePage(prev, from, to));
  }, []);

  const onRemove = useCallback((id: string) => {
    setPages((prev) => {
      const gone = prev.find((p) => p.id === id);
      if (gone) deletePageFile(gone.uri);
      return prev.filter((p) => p.id !== id);
    });
    setNotice(null);
  }, []);

  const onStart = useCallback(() => {
    if (block || starting) return;
    setStarting(true);
    try {
      const id = (deps?.start ?? startDocumentScan)(pages, form, session.current, caps);
      if (!id) return;
      // The next scan on this screen gets a fresh session; the job owns the old one.
      session.current = newScanSession();
      setPages([]);
      if (deps?.open) deps.open(id);
      else {
        // Lazy: keeps expo-router out of pure imports of the registry.
        const { router } = require('expo-router') as typeof import('expo-router');
        router.push(`/(app)/job/${id}` as Href);
      }
    } finally {
      setStarting(false);
    }
  }, [block, starting, pages, form, caps, deps]);

  const modes = useMemo(
    () =>
      (
        [
          ['auto', 'modeAuto', true],
          ['printed', 'modePrinted', caps.printedAvailable],
          ['handwriting', 'modeHandwriting', caps.handwritingAvailable],
        ] as const
      ).map(([v, key, ok]) => ({
        value: v as DocumentScanMode,
        label: t(`interface:documentScan.options.${key}`),
        disabled: !ok,
      })),
    [caps.printedAvailable, caps.handwritingAvailable, t],
  );

  const blockText =
    block?.reason === 'too_large'
      ? t('tools.documentScan.overBudget', { max: formatBytes(block.limitBytes) })
      : block?.reason === 'too_many_pages'
        ? t('interface:documentScan.panel.tooManyPages', { max: block.max })
        : null;

  return (
    <View className="gap-4" testID="document-scan-form">
      {/* Intake */}
      <View className="gap-2">
        <View className="flex-row gap-3">
          <View className="flex-1">
            <Button
              label={t('tools.documentScan.scanPages')}
              disabled={busy !== null || room <= 0}
              onPress={() => void onScan()}
              testID="doc-scan-camera"
            />
          </View>
          <View className="flex-1">
            <Button
              variant="secondary"
              label={t('tools.documentScan.choosePhotos')}
              disabled={busy !== null || room <= 0}
              onPress={() => void onPick()}
              testID="doc-scan-pick"
            />
          </View>
        </View>
        <View className="flex-row items-center gap-2">
          <Camera size={14} color={colors.subtle} />
          <ImagePlus size={14} color={colors.subtle} />
          <Text className="flex-1 text-xs text-subtle">
            {t('tools.documentScan.intakeHint', { max: cap })}
          </Text>
        </View>
        {busy ? (
          <View className="gap-1" testID="doc-scan-preparing">
            <ProgressBar
              value={busy.total > 0 ? busy.done / busy.total : undefined}
              accent="data"
            />
            <Num className="text-sm text-muted-fg">
              {t('tools.documentScan.preparing', { done: busy.done, total: busy.total })}
            </Num>
          </View>
        ) : null}
        {notice?.kind === 'unavailable' ? (
          <View className="gap-2" testID="doc-scan-unavailable">
            <Text className="text-danger">{t('tools.documentScan.scannerUnavailable')}</Text>
            <Button
              variant="secondary"
              label={t('tools.documentScan.pickInstead')}
              onPress={() => void onPick()}
            />
          </View>
        ) : notice?.kind === 'tooLarge' ? (
          <Text className="text-danger" testID="doc-scan-notice">
            {t('interface:documentScan.panel.tooLarge', { max: formatBytes(caps.maxImageBytes) })}
          </Text>
        ) : notice?.kind === 'tooMany' ? (
          <Text className="text-danger" testID="doc-scan-notice">
            {t('interface:documentScan.panel.tooManyPages', { max: notice.max })}
          </Text>
        ) : notice?.kind === 'failed' ? (
          <Text className="text-danger" testID="doc-scan-notice">
            {t('tools.documentScan.unreadable', { count: notice.count })}
          </Text>
        ) : null}
      </View>

      <PageStrip pages={pages} onMove={onMove} onRemove={onRemove} />
      {pages.length > 0 ? (
        <Num className="text-sm text-muted-fg" testID="doc-scan-total">
          {t('tools.documentScan.total', {
            count: pages.length,
            size: formatBytes(totalBytes(pages)),
          })}
        </Num>
      ) : null}

      {/* Content */}
      <View className="gap-2">
        <FieldLabel>{t('interface:documentScan.options.contentMode')}</FieldLabel>
        <Chips
          options={modes}
          value={form.contentMode}
          onChange={(m) => onChange(withMode(form, m, precleanTouched.current))}
          testIDPrefix="doc-mode"
        />
        {!caps.printedAvailable ? (
          <Text className="text-xs text-subtle">
            {t('interface:documentScan.options.printedUnavailable')}
          </Text>
        ) : null}
        {!caps.handwritingAvailable ? (
          <Text className="text-xs text-subtle">
            {t('interface:documentScan.options.handwritingUnavailable')}
          </Text>
        ) : null}
      </View>

      {/* Outputs */}
      <View className="gap-2">
        <FieldLabel>{t('interface:documentScan.options.outputs')}</FieldLabel>
        <View className="flex-row items-center gap-2">
          <CheckCircle2 size={16} color={colors.data} />
          <Text className="text-muted-fg">{t('interface:documentScan.options.pdfAlways')}</Text>
        </View>
        <ToggleRow
          label={t('interface:documentScan.options.docx')}
          hint={caps.docxAvailable ? undefined : t('interface:documentScan.options.unavailable')}
          value={form.wantDocx && caps.docxAvailable}
          disabled={!caps.docxAvailable}
          onChange={(wantDocx) => set({ wantDocx })}
        />
      </View>

      {/* Language (printed / auto) */}
      {showsPrinted(form.contentMode) ? (
        <View className="gap-2">
          <FieldLabel>{t('interface:documentScan.options.language')}</FieldLabel>
          <Chips
            options={caps.languages.map((code) => ({ value: code, label: code }))}
            value={caps.languages.includes(form.language) ? form.language : caps.languages[0]!}
            onChange={(language) => set({ language })}
            testIDPrefix="doc-lang"
          />
        </View>
      ) : null}

      <ToggleRow
        label={t('interface:documentScan.options.summary')}
        hint={t('interface:documentScan.options.summaryHint')}
        value={form.summarize && caps.summaryAvailable}
        disabled={!caps.summaryAvailable}
        onChange={(summarize) => set({ summarize })}
      />

      <MoreSection label={t('interface:common.advanced')}>
        {showsPrinted(form.contentMode) ? (
          <View className="gap-2">
            <FieldLabel>{t('interface:documentScan.options.printedCleanup')}</FieldLabel>
            <ToggleRow
              label={t('interface:documentScan.options.deskew')}
              value={form.deskew}
              onChange={(deskew) => set({ deskew })}
            />
            <ToggleRow
              label={t('interface:documentScan.options.rotate')}
              value={form.rotate}
              onChange={(rotate) => set({ rotate })}
            />
            <ToggleRow
              label={t('interface:documentScan.options.clean')}
              value={form.clean}
              onChange={(clean) => set({ clean })}
            />
          </View>
        ) : null}
        {form.wantDocx && caps.docxAvailable && caps.paddleOcrAvailable ? (
          <View className="gap-2">
            <FieldLabel>{t('interface:documentScan.options.structureEngine')}</FieldLabel>
            <Segmented
              options={[
                { value: 'paddleocr-vl', label: t('interface:documentScan.options.enginePaddle') },
                { value: 'docling', label: t('interface:documentScan.options.engineDocling') },
              ]}
              value={form.structureEngine}
              onChange={(structureEngine) => set({ structureEngine })}
            />
          </View>
        ) : null}
        <ToggleRow
          label={t('interface:documentScan.options.preclean')}
          hint={t('interface:documentScan.options.precleanHint')}
          value={form.preclean && caps.precleanAvailable}
          disabled={!caps.precleanAvailable}
          onChange={(preclean) => {
            precleanTouched.current = true;
            set({ preclean });
          }}
        />
        {showsHandwriting(form.contentMode) ? (
          <View className="gap-2" testID="doc-handwriting">
            <FieldLabel>{t('interface:documentScan.options.handwritingTitle')}</FieldLabel>
            <ToggleRow
              label={t('interface:documentScan.options.verify')}
              hint={t('interface:documentScan.options.verifyHint')}
              value={form.verify}
              onChange={(verify) => set({ verify })}
            />
            <ToggleRow
              label={t('interface:documentScan.options.secondOpinion')}
              hint={t('interface:documentScan.options.secondOpinionHint')}
              value={form.secondOpinion && caps.secondOpinionAvailable}
              disabled={!caps.secondOpinionAvailable}
              onChange={(secondOpinion) => set({ secondOpinion })}
            />
            {form.secondOpinion && caps.secondOpinionAvailable ? (
              <Chips
                options={[
                  ...(caps.paddleOcrAvailable
                    ? [
                        {
                          value: 'paddleocr-vl' as const,
                          label: t('interface:documentScan.options.enginePaddle'),
                        },
                      ]
                    : []),
                  {
                    value: 'trocr' as const,
                    label: t('interface:documentScan.options.engineTrocr'),
                  },
                ]}
                value={caps.paddleOcrAvailable ? form.secondOpinionEngine : 'trocr'}
                onChange={(secondOpinionEngine) => set({ secondOpinionEngine })}
                testIDPrefix="doc-second"
              />
            ) : null}
          </View>
        ) : null}
      </MoreSection>

      {blockText ? (
        <Text className="text-danger" testID="doc-scan-block">
          {blockText}
        </Text>
      ) : null}
      <Button
        testID="tool-start"
        label={
          pages.length > 0
            ? t('interface:documentScan.panel.submit', { count: pages.length })
            : t('tools.documentScan.addPagesFirst')
        }
        disabled={block !== null || busy !== null}
        loading={starting}
        onPress={onStart}
      />
    </View>
  );
}

/** The registry Form: waits for the capabilities (the row is hidden until they load; a deep link may not be). */
export function DocumentScanForm(props: ToolFormProps<Form>) {
  const { t } = useTranslation();
  const q = useGetDocumentScanCapabilitiesQuery();
  const limits = useAccountLimits();
  const caps = q.isError ? undefined : q.data;
  if (!caps) {
    return q.isLoading ? (
      <Text className="text-muted-fg">{t('interface:documentScan.panel.loading')}</Text>
    ) : (
      <Text className="text-muted-fg" testID="doc-scan-disabled">
        {t('interface:documentScan.panel.disabled')}
      </Text>
    );
  }
  if (!caps.enabled || (!caps.printedAvailable && !caps.handwritingAvailable)) {
    return (
      <Text className="text-muted-fg" testID="doc-scan-disabled">
        {t('interface:documentScan.panel.disabled')}
      </Text>
    );
  }
  return <DocumentScanBody {...props} caps={caps} maxFileBytes={limits?.maxFileBytes} />;
}

// i18n-keys: interface:documentScan.options.modeAuto, interface:documentScan.options.modePrinted, interface:documentScan.options.modeHandwriting
