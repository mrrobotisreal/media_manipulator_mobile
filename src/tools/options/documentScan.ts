/**
 * Document scan form state and options (ticket MA30 decision 6). Defaults equal the web's
 * `schemas/documentScanSchema.ts`; the mode-driven pre-clean default and the request shape follow
 * `components/document-scan/document-scan-panel.tsx` (pre-clean ON for auto/handwriting, OFF for printed,
 * unless the user touched it; `secondOpinionEngine: 'none'` when the second opinion is off; the PDF always).
 *
 * `preclean` and `verify` are always sent explicitly, so the server's `PrecleanSet` / `VerifySet` probe
 * honours them. Capabilities clamp what the request asks for: a switch the server reports unavailable
 * is sent off (the API answers 400 to DOCX or a summary it cannot build).
 */
import type { DocumentScanCapabilities } from '@/api/schemas/documentScan';

export type DocumentScanMode = 'auto' | 'printed' | 'handwriting';
export type StructureEngine = 'paddleocr-vl' | 'docling';
export type SecondOpinionEngine = 'paddleocr-vl' | 'trocr';

export interface DocumentScanForm {
  contentMode: DocumentScanMode;
  /** The PDF is always produced; DOCX is the optional second output. */
  wantDocx: boolean;
  /** Tesseract code from `caps.languages` (printed OCR). */
  language: string;
  deskew: boolean;
  rotate: boolean;
  clean: boolean;
  preclean: boolean;
  structureEngine: StructureEngine;
  secondOpinion: boolean;
  secondOpinionEngine: SecondOpinionEngine;
  verify: boolean;
  summarize: boolean;
}

/** The web schema's defaults (+ the panel's mode-driven pre-clean for `auto`). */
export const documentScanDefaults: DocumentScanForm = {
  contentMode: 'auto',
  wantDocx: false,
  language: 'eng',
  deskew: true,
  rotate: true,
  clean: false,
  preclean: true,
  structureEngine: 'paddleocr-vl',
  secondOpinion: false,
  secondOpinionEngine: 'paddleocr-vl',
  verify: true,
  summarize: false,
};

/**
 * Mode change: pre-clean follows the mode (ON for auto/handwriting, OFF for printed) until the user has
 * flipped it (`precleanTouched`, kept by the Form, not in the options: it is UI state, not a request field).
 */
export function withMode(
  form: DocumentScanForm,
  contentMode: DocumentScanMode,
  precleanTouched: boolean,
): DocumentScanForm {
  return {
    ...form,
    contentMode,
    preclean: precleanTouched ? form.preclean : contentMode !== 'printed',
  };
}

/** The panel shows the printed block (language, cleanup flags) for printed and auto. */
export const showsPrinted = (m: DocumentScanMode) => m === 'printed' || m === 'auto';
/** The panel shows the handwriting block (verify, second opinion) for handwriting and auto. */
export const showsHandwriting = (m: DocumentScanMode) => m === 'handwriting' || m === 'auto';

/** The `options` JSON of `POST /document-scan/start` (`models.DocumentScanOptions`). */
export interface DocumentScanRequestOptions {
  outputs: ('pdf' | 'docx')[];
  contentMode: DocumentScanMode;
  language: string;
  deskew: boolean;
  rotate: boolean;
  clean: boolean;
  preclean: boolean;
  structureEngine: StructureEngine;
  secondOpinion: boolean;
  secondOpinionEngine: SecondOpinionEngine | 'none';
  verify: boolean;
  summarize: boolean;
  /** Part names in page order: `image_0 … image_{n-1}` (the strip order is the upload order). */
  order: string[];
}

export type DocumentScanCaps = Pick<
  DocumentScanCapabilities,
  | 'docxAvailable'
  | 'paddleOcrAvailable'
  | 'secondOpinionAvailable'
  | 'precleanAvailable'
  | 'summaryAvailable'
  | 'languages'
>;

export const partName = (i: number) => `image_${i}`;

/**
 * Builds the request options for `pageCount` pages. Without capabilities (never in practice: the row is
 * hidden until they load) nothing is clamped and the server's own gates decide.
 */
export function buildDocumentScanOptions(
  form: DocumentScanForm,
  pageCount: number,
  caps?: DocumentScanCaps,
): DocumentScanRequestOptions {
  const docx = form.wantDocx && (caps?.docxAvailable ?? true);
  const second = form.secondOpinion && (caps?.secondOpinionAvailable ?? true);
  // PaddleOCR-VL is offered only when its endpoint is reachable (the panel lists TrOCR alone otherwise).
  const secondEngine: SecondOpinionEngine =
    caps && !caps.paddleOcrAvailable ? 'trocr' : form.secondOpinionEngine;
  const structureEngine: StructureEngine =
    caps && !caps.paddleOcrAvailable ? 'docling' : form.structureEngine;
  const language =
    caps && caps.languages.length > 0 && !caps.languages.includes(form.language)
      ? caps.languages[0]!
      : form.language;
  return {
    outputs: docx ? ['pdf', 'docx'] : ['pdf'],
    contentMode: form.contentMode,
    language,
    deskew: form.deskew,
    rotate: form.rotate,
    clean: form.clean,
    preclean: form.preclean && (caps?.precleanAvailable ?? true),
    structureEngine,
    secondOpinion: second,
    secondOpinionEngine: second ? secondEngine : 'none',
    verify: form.verify,
    summarize: form.summarize && (caps?.summaryAvailable ?? true),
    order: Array.from({ length: pageCount }, (_, i) => partName(i)),
  };
}

/**
 * The web's `options_hash` recipe for `job_started` (`lib/useDocumentScan.ts`):
 * `<contentMode>-<n>p[-preclean][-verify][-second][-summary]`. Counts and flags only.
 */
export function documentScanOptionsHash(o: DocumentScanRequestOptions): string {
  return [
    o.contentMode,
    `${o.order.length}p`,
    o.preclean ? 'preclean' : '',
    o.verify ? 'verify' : '',
    o.secondOpinion ? 'second' : '',
    o.summarize ? 'summary' : '',
  ]
    .filter(Boolean)
    .join('-');
}
