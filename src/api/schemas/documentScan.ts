import { z } from 'zod';

/**
 * Shapes of the `/api/document-scan/*` answers (ticket MA30). Mirrors the Go structs in
 * `media_manipulator_api/internal/models/document_scan.go` (`DocumentScanCapabilitiesResponse`,
 * `DocumentScanStartResponse`, `DocumentScanResultsResponse`) and the web's `lib/documentScanTypes.ts`.
 * The API is the source of truth; unknown extra fields are ignored, missing optional ones defaulted.
 */

/** `GET /document-scan/capabilities`: always 200 (also with the feature off, `enabled:false`). */
export const documentScanCapabilitiesSchema = z.object({
  enabled: z.boolean(),
  printedAvailable: z.boolean().default(false),
  handwritingAvailable: z.boolean().default(false),
  docxAvailable: z.boolean().default(false),
  paddleOcrAvailable: z.boolean().default(false),
  secondOpinionAvailable: z.boolean().default(false),
  precleanAvailable: z.boolean().default(false),
  summaryAvailable: z.boolean().default(false),
  /** Tesseract codes; the server defaults to `["eng"]`. */
  languages: z
    .array(z.string())
    .nullish()
    .transform((v) => (v && v.length > 0 ? v : ['eng'])),
  /** Server defaults (`DOCUMENT_SCAN_MAX_IMAGES` 50, `_MAX_PAGES` 100, `_MAX_IMAGE_BYTES` 25 MB). */
  maxImages: z.number().default(50),
  maxPages: z.number().default(100),
  maxImageBytes: z.number().default(25 * 1024 * 1024),
  unavailable: z.array(z.string()).nullish(),
});
export type DocumentScanCapabilities = z.infer<typeof documentScanCapabilitiesSchema>;

/** `POST /document-scan/start` -> 202. */
export const documentScanStartSchema = z.object({ jobId: z.string().min(1) });
export type DocumentScanStart = z.infer<typeof documentScanStartSchema>;

export const documentScanPageSchema = z.object({
  /** Final page index, 1-based. */
  index: z.number(),
  kind: z.string().default(''),
  engine: z.string().default(''),
  /** `high` | `medium` | `low` (handwriting); may be empty for printed pages. */
  confidence: z.string().default(''),
  illegibleCount: z.number().default(0),
});
export type DocumentScanPage = z.infer<typeof documentScanPageSchema>;

/** One artifact; `format` is `pdf` | `docx` | `summary-docx` (the download route takes `summary`). */
export const documentScanArtifactSchema = z.object({
  format: z.string(),
  fileName: z.string().default(''),
  sizeBytes: z.number().default(0),
  reconstructed: z.boolean().default(false),
  note: z.string().nullish(),
});
export type DocumentScanArtifact = z.infer<typeof documentScanArtifactSchema>;

/** `GET /document-scan/:jobId/results` (completed jobs only). */
export const documentScanResultsSchema = z.object({
  jobId: z.string(),
  contentMode: z.string().default('auto'),
  pageCount: z.number().default(0),
  pages: z
    .array(documentScanPageSchema)
    .nullish()
    .transform((v) => v ?? []),
  outputs: z
    .array(documentScanArtifactSchema)
    .nullish()
    .transform((v) => v ?? []),
  notes: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
});
export type DocumentScanResults = z.infer<typeof documentScanResultsSchema>;
