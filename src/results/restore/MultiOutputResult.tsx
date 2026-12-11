import { Image } from 'expo-image';
import { router, type Href } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import {
  trackResultCompare,
  trackResultPreviewed,
  trackResultViewed,
  type ResultContext,
  type ResultSurface,
} from '@/analytics/resultEvents';
import { trackDownloadClicked } from '@/analytics/saveEvents';
import { buildHeaders } from '@/api/baseQuery';
import {
  useGetImageRestoreResultsQuery,
  useGetVideoRestoreResultsQuery,
} from '@/api/endpoints/restore';
import type { ConversionJob } from '@/api/schemas/job';
import { downloadResult, ResultGoneError } from '@/files/download';
import { saveResult, type SaveOutcome } from '@/files/save';
import { realSaveDeps } from '@/files/saveDeps';
import { formatBytes, formatDateTime } from '@/lib/format';
import { useAppSelector } from '@/state/hooks';
import { Button } from '@/ui/components/Button';
import { Chips } from '@/ui/components/Chips';
import { ProgressBar } from '@/ui/components/ProgressBar';
import { Sheet } from '@/ui/components/Sheet';
import { Num, Text } from '@/ui/components/Text';
import { showNotice } from '@/ui/notice';
import { realDeleteDeps } from '../actionDeps';
import { ImageCompare } from '../compare/ImageCompare';
import { deleteResult } from '../deleteJob';
import type { OriginalRef, ResultDescriptor } from '../describe';
import { ArchiveViewer } from '../viewers/ArchiveViewer';
import { LoadState } from '../viewers/LoadState';
import { ZoomContainer, useZoomState } from '../ZoomContainer';
import {
  bundleName,
  imageOutputs,
  isNotCompleted,
  outputCacheName,
  outputUrl,
  videoOutputs,
  type RestoreKind,
  type RestoreOutput,
} from './outputs';
import { RestoreVideoPlayer } from './RestoreVideoPlayer';
import { fetchOutputFile, realOutputDeps, useOutputFile } from './useOutputFile';

const TOOLS_TAB = '/(app)/(tabs)';
/** A 400 "Job not completed" right after the terminal snapshot is retried this often (never shown). */
const NOT_COMPLETED_RETRY_MS = 3000;

const VIDEO_NAMES: Record<string, string> = {
  realesrgan: 'Real-ESRGAN',
  swinir: 'SwinIR',
  hat: 'HAT',
  basicvsrpp: 'BasicVSR++',
  rvrt: 'RVRT',
  vrt: 'VRT',
};

/**
 * The video bundle's presigned URL: the snapshot's, or a fresh `GET /job/:id` when the snapshot has none
 * (a History re-open) — the ticket's "re-fetch the job". An expired link fails as "gone" (S3 403).
 */
async function freshResultUrl(job: ConversionJob): Promise<string | undefined> {
  if (job.resultUrl && /^https?:/i.test(job.resultUrl)) return job.resultUrl;
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { store } = require('@/state/store') as typeof import('@/state/store');
    const { jobsApi } = require('@/api/endpoints/jobs') as typeof import('@/api/endpoints/jobs');
    /* eslint-enable @typescript-eslint/no-require-imports */
    const fresh = await store
      .dispatch(jobsApi.endpoints.getJob.initiate(job.id, { subscribe: false, forceRefetch: true }))
      .unwrap();
    return fresh.resultUrl && /^https?:/i.test(fresh.resultUrl) ? fresh.resultUrl : undefined;
  } catch {
    return undefined;
  }
}

function useResults(kind: RestoreKind, jobId: string) {
  const video = useGetVideoRestoreResultsQuery(jobId, { skip: kind !== 'video' });
  const image = useGetImageRestoreResultsQuery(jobId, { skip: kind !== 'image' });
  const q = kind === 'video' ? video : image;
  // 400 "Job not completed": the results file lands a moment after the job flips; ask again quietly.
  const retry = isNotCompleted(q.error);
  const { refetch } = q;
  useEffect(() => {
    if (!retry) return;
    const h = setTimeout(() => void refetch(), NOT_COMPLETED_RETRY_MS);
    return () => clearTimeout(h);
  }, [retry, refetch, q.fulfilledTimeStamp, q.startedTimeStamp]);
  const outputs = useMemo<RestoreOutput[] | null>(() => {
    if (kind === 'video' && video.data)
      return videoOutputs(video.data, (id) => VIDEO_NAMES[id] ?? id);
    if (kind === 'image' && image.data) return imageOutputs(image.data);
    return null;
  }, [kind, video.data, image.data]);
  return {
    outputs,
    error: q.isError && !retry,
    loading: !outputs && (q.isLoading || q.isFetching || retry),
    refetch,
  };
}

/** Image output: compare (wipe/toggle) against the original output, else a pinch-zoom image. */
function ImageOutput({
  jobId,
  output,
  original,
  context,
}: {
  jobId: string;
  output: RestoreOutput;
  original: RestoreOutput | undefined;
  context: ResultContext;
}) {
  const { t } = useTranslation();
  const zoom = useZoomState();
  const file = useOutputFile('image', jobId, output);
  const base = useOutputFile('image', jobId, output.id === 'original' ? undefined : original);
  useEffect(() => {
    if (file.state.status === 'ready') trackResultPreviewed(context, 'image');
  }, [file.state.status, context]);
  if (file.state.status !== 'ready') return <LoadState state={file.state} onRetry={file.reload} />;
  const uri = file.state.file.uri;
  if (output.id !== 'original' && base.state.status === 'ready') {
    const originalRef: OriginalRef = {
      uri: base.state.file.uri,
      name: original?.fileName ?? 'original.png',
      mime: 'image/png',
      kind: 'image',
    };
    const descriptor = {
      kind: 'image',
      mime: 'image/png',
      fileName: output.fileName,
      jobId,
      downloadUrl: '',
      mimeFromServer: false,
      sizeBytes: output.sizeBytes,
      original: originalRef,
    } as ResultDescriptor;
    return (
      <ImageCompare
        key={output.id}
        descriptor={descriptor}
        context={context}
        resultUri={uri}
        resultBytes={output.sizeBytes}
        zoom={zoom}
      />
    );
  }
  return (
    <ZoomContainer zoom={zoom} style={{ aspectRatio: 1, borderRadius: 8 }}>
      <Image
        source={{ uri }}
        style={{ width: '100%', height: '100%' }}
        contentFit="contain"
        accessibilityLabel={output.label || t('interface:imageRestore.results.compareOriginal')}
      />
    </ZoomContainer>
  );
}

/** Video output: streamed from the inline route with the owner headers (Range-capable, `?sid=` too). */
function VideoOutput({
  jobId,
  output,
  context,
}: {
  jobId: string;
  output: RestoreOutput;
  context: ResultContext;
}) {
  const { t } = useTranslation();
  const sessionId = useAppSelector((s) => s.session.sessionId);
  const [headers, setHeaders] = useState<Record<string, string> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void buildHeaders().then((h) => live && setHeaders(h));
    return () => {
      live = false;
    };
  }, [jobId]);
  const onReady = useCallback(() => trackResultPreviewed(context, 'video'), [context]);
  const onError = useCallback(() => setFailed(true), []);
  if (!headers)
    return <LoadState state={{ status: 'loading', progress: 0 }} onRetry={() => undefined} />;
  return (
    <View className="gap-2">
      <RestoreVideoPlayer
        source={{ uri: outputUrl('video', jobId, output.id, sessionId), headers }}
        onReady={onReady}
        onError={onError}
      />
      {failed ? <Text className="text-sm text-danger">{t('result.playFailed')}</Text> : null}
    </View>
  );
}

/**
 * The multi-output result (ticket MA29 decision 6, layout proposed): a chip row "Original · <model> …",
 * the selected output in the image viewer (with compare against the original) or one shared video
 * player (switching keeps the moment), notes and failures under it, Save for the shown output, and
 * "Download everything" for the job's bundle.
 */
export function MultiOutputResult({
  kind,
  job,
  surface,
  toolSlug,
}: {
  kind: RestoreKind;
  job: ConversionJob;
  surface: ResultSurface;
  toolSlug?: string;
}) {
  const { t } = useTranslation();
  const jobId = job.id;
  const context = useMemo<ResultContext>(
    () => ({ jobId, toolSlug, mediaKind: kind }),
    [jobId, toolSlug, kind],
  );
  const { outputs, error, loading, refetch } = useResults(kind, jobId);
  const [selected, setSelected] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [bundle, setBundle] = useState<{ fileName: string; sizeBytes?: number } | null>(null);
  const [sheet, setSheet] = useState<'delete' | null>(null);
  const busy = useRef(false);
  const haptics = useAppSelector((s) => s.settings.haptics);

  useEffect(() => {
    trackResultViewed(context, 'archive', surface, true);
  }, [context, surface]);

  // The first completed model is the first thing shown; the Original chip sits first in the row.
  const current = useMemo(() => {
    if (!outputs) return undefined;
    return (
      outputs.find((o) => o.id === selected) ??
      outputs.find((o) => o.id !== 'original' && o.ok) ??
      outputs[0]
    );
  }, [outputs, selected]);
  const original = outputs?.find((o) => o.id === 'original');

  const choose = useCallback(
    (id: string) => {
      if (id === current?.id) return;
      setSelected(id);
      // Web parity: picking another output is the "ab" compare (RestoreCompare `onModelSelect`).
      trackResultCompare(context, kind === 'video' ? 'video' : 'image', 'ab');
    },
    [context, current?.id, kind],
  );

  const guarded = useCallback(
    async (fn: () => Promise<void>) => {
      if (busy.current) return;
      busy.current = true;
      try {
        await fn();
      } catch (e) {
        if (__DEV__)
          console.warn('[restore result] action failed', e instanceof Error ? e.message : e);
        showNotice(t(e instanceof ResultGoneError ? 'download.gone' : 'download.failed'), 'error');
      } finally {
        busy.current = false;
        setProgress(null);
      }
    },
    [t],
  );

  const report = useCallback(
    (o: SaveOutcome) => {
      if (o.status === 'saved')
        showNotice(
          o.destination === 'photos'
            ? t('save.toPhotos')
            : t('save.toFolder', { folder: o.folder }),
        );
      else if (o.status === 'permission_denied') showNotice(t('save.permissionBody'), 'error');
      else if (o.status === 'failed') showNotice(t('save.failed'), 'error');
    },
    [t],
  );

  /** Save the shown output: download it (headers, never into memory) and file it in Photos. */
  const saveOutput = useCallback(
    () =>
      guarded(async () => {
        if (!current || !current.ok) return;
        const resultKind = kind === 'video' ? 'video' : 'image';
        trackDownloadClicked(context, resultKind, surface);
        setProgress(0);
        const file = await fetchOutputFile(kind, jobId, current, realOutputDeps, setProgress);
        report(
          await saveResult({
            file,
            kind: resultKind,
            fileName: outputCacheName(kind, current),
            mime: kind === 'video' ? 'video/mp4' : 'image/png',
            context,
            deps: realSaveDeps(),
          }),
        );
      }),
    [guarded, current, kind, context, surface, jobId, report],
  );

  /** Download everything: the job's tar.gz (`POST /download/:jobId/link` mints a fresh link) -> Files. */
  const downloadAll = useCallback(
    () =>
      guarded(async () => {
        trackDownloadClicked(context, 'archive', surface);
        setProgress(0);
        const fileName = bundleName(kind, job.resultFileName);
        // Video: the job's presigned S3 `resultUrl` (`restore_pipeline.go`); `/download/:id/link` does not
        // serve a video restoration. Image: the minted link (`outputPath` knows `image_restore`).
        const presigned = kind === 'video' ? await freshResultUrl(job) : undefined;
        const file = await downloadResult({
          jobId,
          fileName,
          sizeBytes: job.resultSizeBytes,
          outputFormat: 'tar.gz',
          context,
          onProgress: setProgress,
          ...(presigned ? { link: { url: presigned, absoluteUrl: presigned } } : {}),
        });
        // The image bundle opens in the archive list; both are offered to Files.
        if (kind === 'image') setBundle({ fileName, sizeBytes: job.resultSizeBytes });
        report(
          await saveResult({
            file,
            kind: 'archive',
            fileName,
            mime: 'application/gzip',
            context,
            deps: realSaveDeps(),
          }),
        );
      }),
    [guarded, context, surface, kind, job, jobId, report],
  );

  const remove = useCallback(
    () =>
      guarded(async () => {
        setSheet(null);
        const res = await deleteResult(jobId, context, realDeleteDeps());
        if (res.status === 'failed') return showNotice(t('delete.failed'), 'error');
        showNotice(t(res.pending ? 'delete.pending' : 'delete.done'));
        router.replace(TOOLS_TAB as Href);
      }),
    [guarded, jobId, context, t],
  );

  if (error) {
    return (
      <View className="gap-3" testID="restore-results-error">
        <Text className="text-danger">{t('tools.multiOutput.loadFailed')}</Text>
        <Button label={t('common.retry')} variant="secondary" onPress={() => void refetch()} />
      </View>
    );
  }
  if (loading || !outputs || !current) {
    return <LoadState state={{ status: 'loading', progress: 0 }} onRetry={() => void refetch()} />;
  }

  const failed = outputs.filter((o) => !o.ok);
  const label = (o: RestoreOutput) =>
    o.id === 'original' ? t('interface:imageRestore.results.compareOriginal') : o.label;
  const pct = progress !== null ? Math.round(progress * 100) : 0;

  return (
    <View className="gap-4" testID="multi-output-result">
      <ScrollView horizontal showsHorizontalScrollIndicator={false} testID="restore-chip-row">
        <Chips
          testIDPrefix="restore-output"
          label={t('interface:resultPanel.restore.picker')}
          options={outputs.map((o) => ({ value: o.id, label: label(o), disabled: !o.ok }))}
          value={current.id}
          onChange={choose}
        />
      </ScrollView>

      {current.ok ? (
        kind === 'video' ? (
          <VideoOutput jobId={jobId} output={current} context={context} />
        ) : (
          <ImageOutput jobId={jobId} output={current} original={original} context={context} />
        )
      ) : (
        <Text className="text-danger" testID="restore-output-error">
          {current.error || t('interface:imageRestore.results.failed')}
        </Text>
      )}

      <View
        className="gap-1 rounded-lg border border-edge bg-surface-1 p-3"
        testID="restore-output-info"
      >
        <Text className="font-semibold">{label(current)}</Text>
        {current.width && current.height ? (
          <Num className="text-sm text-muted-fg">{`${current.width} × ${current.height}`}</Num>
        ) : null}
        {current.sizeBytes ? (
          <Num className="text-sm text-muted-fg">
            {t('interface:resultPanel.size')}: {formatBytes(current.sizeBytes)}
          </Num>
        ) : null}
        {current.notes.map((n) => (
          <Text key={n} className="text-sm text-subtle" testID="restore-output-note">
            {n}
          </Text>
        ))}
        {job.expiresAt ? (
          <Num className="text-sm text-muted-fg">
            {t('result.keepsUntil', { date: formatDateTime(job.expiresAt, 'dateTime') })}
          </Num>
        ) : null}
      </View>

      {failed.length > 0 ? (
        <View className="gap-1" testID="restore-failed-list">
          <Text className="text-sm font-semibold text-danger">
            {t('interface:resultPanel.restore.failedTitle')}
          </Text>
          {failed.map((o) => (
            <Text key={o.id} className="text-sm text-danger">
              {t('interface:resultPanel.restore.failedItem', {
                name: o.label,
                error: o.error || t('interface:imageRestore.results.failed'),
              })}
            </Text>
          ))}
        </View>
      ) : null}

      {progress !== null ? (
        <View className="gap-2" testID="download-progress">
          <ProgressBar value={progress} accent="data" />
          <Num className="text-sm text-muted-fg">
            {t('download.progress', { percent: `${pct}%` })}
          </Num>
        </View>
      ) : null}
      <View className="flex-row gap-3">
        <View className="flex-1">
          <Button
            testID="restore-save"
            label={t('actions.save')}
            haptics={haptics}
            disabled={!current.ok || progress !== null}
            onPress={() => void saveOutput()}
          />
        </View>
        <View className="flex-1">
          <Button
            testID="restore-download-all"
            variant="secondary"
            label={t('tools.multiOutput.downloadAll')}
            disabled={progress !== null}
            onPress={() => void downloadAll()}
          />
        </View>
      </View>
      {job.resultSizeBytes ? (
        <Num className="text-sm text-subtle">
          {t('interface:imageRestore.panel.downloadSize', {
            size: formatBytes(job.resultSizeBytes),
          })}
        </Num>
      ) : null}
      {bundle ? (
        <ArchiveViewer
          descriptor={{
            kind: 'archive',
            mime: 'application/gzip',
            fileName: bundle.fileName,
            sizeBytes: bundle.sizeBytes,
            jobId,
            downloadUrl: '',
            mimeFromServer: false,
          }}
          context={context}
        />
      ) : null}
      <Button
        testID="restore-delete"
        variant="ghost"
        label={t('actions.delete')}
        onPress={() => setSheet('delete')}
      />
      <Sheet visible={sheet === 'delete'} onClose={() => setSheet(null)}>
        <View className="gap-3" testID="delete-sheet">
          <Text className="text-base font-semibold">{t('delete.title')}</Text>
          <Text className="text-muted-fg">{t('delete.body')}</Text>
          <Button variant="danger" label={t('delete.confirm')} onPress={() => void remove()} />
          <Button variant="ghost" label={t('common.cancel')} onPress={() => setSheet(null)} />
        </View>
      </Sheet>
    </View>
  );
}
