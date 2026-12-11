/** MA30: the API marks document scans with `mode: document_scan` (also on a History re-open). */
export function isDocumentScanJob(src: { job: { mode?: string }; webTask?: string }): boolean {
  return src.job.mode === 'document_scan' || src.webTask === 'document_scan';
}
