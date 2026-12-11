/**
 * The multi-output result (ticket MA29 decision 6): one restoration job -> the original plus one output
 * per model. Pure: the chip list, the inline URLs and the per-output file names.
 */
import { API_BASE_URL } from '@/api/config';
import type { ImageRestoreResults, VideoRestoreResults } from '@/api/schemas/restore';

export type RestoreKind = 'video' | 'image';

export interface RestoreOutput {
  /** `original`, a video model id, or an image result id (`realesrgan`, `codeformer_on_original`...). */
  id: string;
  label: string;
  /** `completed` outputs have a file; anything else lists its `error`. */
  ok: boolean;
  error?: string;
  /** The file name the API reports (kept for the extension and the save name). */
  fileName: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  /** Server notes, shown as plain text under the output (generative / fidelity / downscale). */
  notes: string[];
}

const enc = encodeURIComponent;

/** The restoration a job is, from its mode (`restore` video, `image_restore` image) or the tool row. */
export function restoreKindOf(mode: string | undefined, toolId?: string): RestoreKind | null {
  const m = (mode ?? '').trim().toLowerCase();
  if (m === 'restore' || toolId === 'video-restore') return 'video';
  if (m === 'image_restore' || toolId === 'image-restore') return 'image';
  return null;
}

/** Original first, then every model in the server's order. Failed models stay listed (with their error). */
export function videoOutputs(
  r: VideoRestoreResults,
  displayName: (id: string) => string,
): RestoreOutput[] {
  const original: RestoreOutput = {
    id: 'original',
    label: '',
    ok: true,
    fileName: r.original.fileName || 'original.mp4',
    sizeBytes: r.original.sizeBytes || undefined,
    width: r.original.width || undefined,
    height: r.original.height || undefined,
    notes: [],
  };
  return [
    original,
    ...r.models.map<RestoreOutput>((m) => ({
      id: m.id,
      label: displayName(m.id),
      ok: m.status === 'completed' && Boolean(m.fileName),
      error: m.status === 'completed' ? undefined : m.error || undefined,
      fileName: m.fileName || `${m.id}.mp4`,
      sizeBytes: m.sizeBytes,
      width: m.width,
      height: m.height,
      durationSeconds: m.durationSeconds || undefined,
      notes: m.note ? [m.note] : [],
    })),
  ];
}

export function imageOutputs(r: ImageRestoreResults): RestoreOutput[] {
  const entry = (e: ImageRestoreResults['original'], isOriginal: boolean): RestoreOutput => ({
    id: isOriginal ? 'original' : e.id,
    label: isOriginal ? '' : e.label || e.id,
    ok: isOriginal || e.status === 'completed',
    error: isOriginal || e.status === 'completed' ? undefined : e.error || undefined,
    fileName: e.fileName || `${isOriginal ? 'original' : e.id}.png`,
    sizeBytes: e.sizeBytes || undefined,
    width: e.width || undefined,
    height: e.height || undefined,
    notes: [e.generativeNote, e.fidelityNote].filter((n): n is string => Boolean(n)),
  });
  return [entry(r.original, true), ...r.results.map((e) => entry(e, false))];
}

/** Inline stream/image URL of one output (`allowQuerySID`: works where headers cannot be set). */
export function outputUrl(
  kind: RestoreKind,
  jobId: string,
  id: string,
  sessionId?: string,
): string {
  const path =
    kind === 'video'
      ? `/video-restore/${enc(jobId)}/result/${enc(id)}`
      : `/image-restore/${enc(jobId)}/result/${enc(id)}`;
  return `${API_BASE_URL}${path}${sessionId ? `?sid=${enc(sessionId)}` : ''}`;
}

/** Cache/save name of one output: `<id>.<ext>` keeps outputs of one job apart in `results/<jobId>/`. */
export function outputCacheName(
  kind: RestoreKind,
  o: Pick<RestoreOutput, 'id' | 'fileName'>,
): string {
  const dot = o.fileName.lastIndexOf('.');
  const ext = dot > 0 ? o.fileName.slice(dot + 1).toLowerCase() : kind === 'video' ? 'mp4' : 'png';
  return `restore-${o.id}.${ext}`;
}

/** The bundle the whole job downloads as (`resultFileName`, else the pipelines' names). */
export function bundleName(kind: RestoreKind, resultFileName?: string): string {
  if (resultFileName) return resultFileName;
  return kind === 'video' ? 'restoration_results.tar.gz' : 'image_restoration_results.tar.gz';
}

/** A 400 "Job not completed" (results asked too early) is retried, never shown. */
export function isNotCompleted(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 400;
}
