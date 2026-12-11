import { File } from 'expo-file-system';
import { useEffect, useState } from 'react';
import { buildHeaders } from '@/api/baseQuery';
import { cachedResult, resultDir, resultFile } from '../cache';
import type { ResultFileState } from '../useResultFile';
import { outputCacheName, outputUrl, type RestoreKind, type RestoreOutput } from './outputs';

const GONE = new Set([401, 403, 404, 410]);

/** The deps one output download needs (jest injects a fake). */
export interface OutputFetchDeps {
  headers(): Promise<Record<string, string>>;
  download(
    url: string,
    dest: File,
    opts: { headers: Record<string, string>; onProgress: (f: number) => void; signal: AbortSignal },
  ): Promise<void>;
}

export const realOutputDeps: OutputFetchDeps = {
  headers: () => buildHeaders(),
  download: async (url, dest, { headers, onProgress, signal }) => {
    await File.downloadFileAsync(url, dest, {
      idempotent: true,
      signal,
      headers,
      onProgress: ({ bytesWritten, totalBytes }) => {
        if (totalBytes > 0) onProgress(Math.min(1, bytesWritten / totalBytes));
      },
    });
  },
};

/**
 * Downloads ONE restoration output into `results/<jobId>/restore-<id>.<ext>` (owner headers on the
 * inline route; a viewer, not a counted download) and reuses a complete copy. Never into memory.
 */
export async function fetchOutputFile(
  kind: RestoreKind,
  jobId: string,
  output: Pick<RestoreOutput, 'id' | 'fileName' | 'sizeBytes'>,
  deps: OutputFetchDeps,
  onProgress: (f: number) => void = () => undefined,
  signal: AbortSignal = new AbortController().signal,
): Promise<File> {
  const name = outputCacheName(kind, output);
  const hit = cachedResult(jobId, name, output.sizeBytes);
  if (hit) return hit;
  const dest = resultFile(jobId, name);
  try {
    resultDir(jobId).create({ intermediates: true, idempotent: true });
    await deps.download(outputUrl(kind, jobId, output.id), dest, {
      headers: await deps.headers(),
      onProgress,
      signal,
    });
    return dest;
  } catch (e) {
    try {
      if (dest.exists) dest.delete();
    } catch {
      // best effort
    }
    const status = (e as { status?: number } | undefined)?.status;
    throw Object.assign(
      new Error(typeof status === 'number' && GONE.has(status) ? 'gone' : 'error'),
      {
        status,
      },
    );
  }
}

/** One output's local file for the image viewer and compare; `reload` retries after an error. */
export function useOutputFile(
  kind: RestoreKind,
  jobId: string,
  output: RestoreOutput | undefined,
  deps: OutputFetchDeps = realOutputDeps,
): { state: ResultFileState; reload: () => void } {
  const [state, setState] = useState<ResultFileState>({ status: 'loading', progress: 0 });
  const [attempt, setAttempt] = useState(0);
  const id = output?.id;
  const fileName = output?.fileName;
  const sizeBytes = output?.sizeBytes;
  useEffect(() => {
    if (!id || !fileName) return;
    const abort = new AbortController();
    let live = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState({ status: 'loading', progress: 0 });
    let last = 0;
    fetchOutputFile(
      kind,
      jobId,
      { id, fileName, sizeBytes },
      deps,
      (f) => {
        if (!live || f - last < 0.05) return;
        last = f;
        setState({ status: 'loading', progress: f });
      },
      abort.signal,
    )
      .then((file) => live && setState({ status: 'ready', file }))
      .catch((e: Error) => live && setState({ status: e.message === 'gone' ? 'gone' : 'error' }));
    return () => {
      live = false;
      abort.abort();
    };
  }, [kind, jobId, id, fileName, sizeBytes, deps, attempt]);
  return { state, reload: () => setAttempt((n) => n + 1) };
}
