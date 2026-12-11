/**
 * `/api/document-scan/*` reads (ticket MA30; `internal/handlers/document_scan.go`, public `/api` group) on the
 * one RTK Query API. The multipart `POST /document-scan/start` is the job engine's `documentScan` starter
 * (`src/jobs/starters/documentScan.ts`); result files download through `src/documentScan/outputs.ts`.
 */
import { mmApi } from '../mmApi';
import {
  documentScanCapabilitiesSchema,
  documentScanResultsSchema,
  type DocumentScanCapabilities,
  type DocumentScanResults,
} from '../schemas/documentScan';

export const documentScanApi = mmApi.injectEndpoints({
  endpoints: (build) => ({
    /** Cheap server probes; always 200. Refetched on focus like the voices capabilities. */
    getDocumentScanCapabilities: build.query<DocumentScanCapabilities, void>({
      query: () => ({
        url: '/document-scan/capabilities',
        schema: documentScanCapabilitiesSchema,
        skipAccountInvalidation: true,
      }),
      keepUnusedDataFor: 60,
    }),
    /** Owner headers (`authorizeJobAccess`); 400 until the job has completed. */
    getDocumentScanResults: build.query<DocumentScanResults, string>({
      query: (jobId) => ({
        url: `/document-scan/${encodeURIComponent(jobId)}/results`,
        schema: documentScanResultsSchema,
        skipAccountInvalidation: true,
      }),
      keepUnusedDataFor: 300,
    }),
  }),
});

export const { useGetDocumentScanCapabilitiesQuery, useGetDocumentScanResultsQuery } =
  documentScanApi;
