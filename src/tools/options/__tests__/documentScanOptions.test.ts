/**
 * MA30 decision 6: the document scan options equal the web's `documentScanSchema` defaults and the panel's
 * request shape; pre-clean follows the mode until touched; capabilities clamp what is asked for; `preclean`
 * and `verify` are always sent; `order` follows the strip.
 */
import {
  buildDocumentScanOptions,
  documentScanDefaults,
  documentScanOptionsHash,
  showsHandwriting,
  showsPrinted,
  withMode,
  type DocumentScanCaps,
} from '../documentScan';

const ALL: DocumentScanCaps = {
  docxAvailable: true,
  paddleOcrAvailable: true,
  secondOpinionAvailable: true,
  precleanAvailable: true,
  summaryAvailable: true,
  languages: ['eng', 'deu', 'eng+fra'],
};

describe('document scan options (MA30)', () => {
  it('defaults equal the web schema (+ the panel pre-clean default for auto)', () => {
    // web schemas/documentScanSchema.ts; the panel seeds preclean ON for auto.
    expect(buildDocumentScanOptions(documentScanDefaults, 1, ALL)).toEqual({
      outputs: ['pdf'],
      contentMode: 'auto',
      language: 'eng',
      deskew: true,
      rotate: true,
      clean: false,
      preclean: true,
      structureEngine: 'paddleocr-vl',
      secondOpinion: false,
      secondOpinionEngine: 'none',
      verify: true,
      summarize: false,
      order: ['image_0'],
    });
  });

  it('pre-clean re-defaults with the mode until the user touched it', () => {
    let f = withMode(documentScanDefaults, 'printed', false);
    expect(f.preclean).toBe(false);
    f = withMode(f, 'handwriting', false);
    expect(f.preclean).toBe(true);
    f = withMode({ ...f, preclean: false }, 'auto', true);
    expect(f.preclean).toBe(false);
    f = withMode({ ...f, preclean: true }, 'printed', true);
    expect(f.preclean).toBe(true);
  });

  it('always sends explicit preclean and verify (also when false)', () => {
    const o = buildDocumentScanOptions(
      { ...documentScanDefaults, preclean: false, verify: false },
      2,
      ALL,
    );
    expect(o).toHaveProperty('preclean', false);
    expect(o).toHaveProperty('verify', false);
    expect(JSON.parse(JSON.stringify(o))).toMatchObject({ preclean: false, verify: false });
  });

  it('DOCX, summary, second opinion and pre-clean are sent off when the server cannot do them', () => {
    const want = {
      ...documentScanDefaults,
      wantDocx: true,
      summarize: true,
      secondOpinion: true,
      preclean: true,
    };
    const on = buildDocumentScanOptions(want, 1, ALL);
    expect(on).toMatchObject({
      outputs: ['pdf', 'docx'],
      summarize: true,
      secondOpinion: true,
      secondOpinionEngine: 'paddleocr-vl',
      preclean: true,
    });
    const off = buildDocumentScanOptions(want, 1, {
      ...ALL,
      docxAvailable: false,
      summaryAvailable: false,
      secondOpinionAvailable: false,
      precleanAvailable: false,
    });
    expect(off).toMatchObject({
      outputs: ['pdf'],
      summarize: false,
      secondOpinion: false,
      secondOpinionEngine: 'none',
      preclean: false,
    });
  });

  it('without PaddleOCR-VL the engines fall back to TrOCR / Docling (the panel offers only those)', () => {
    const o = buildDocumentScanOptions(
      { ...documentScanDefaults, wantDocx: true, secondOpinion: true },
      1,
      { ...ALL, paddleOcrAvailable: false },
    );
    expect(o.secondOpinionEngine).toBe('trocr');
    expect(o.structureEngine).toBe('docling');
  });

  it('a language the server does not list falls back to its first language', () => {
    expect(
      buildDocumentScanOptions({ ...documentScanDefaults, language: 'fra' }, 1, ALL).language,
    ).toBe('eng');
    expect(
      buildDocumentScanOptions({ ...documentScanDefaults, language: 'eng+fra' }, 1, ALL).language,
    ).toBe('eng+fra');
  });

  it('order lists image_0..n in strip order', () => {
    expect(buildDocumentScanOptions(documentScanDefaults, 4, ALL).order).toEqual([
      'image_0',
      'image_1',
      'image_2',
      'image_3',
    ]);
  });

  it('options_hash is the web recipe <mode>-<n>p[-preclean][-verify][-second][-summary]', () => {
    expect(documentScanOptionsHash(buildDocumentScanOptions(documentScanDefaults, 3, ALL))).toBe(
      'auto-3p-preclean-verify',
    );
    expect(
      documentScanOptionsHash(
        buildDocumentScanOptions(
          {
            ...withMode(documentScanDefaults, 'printed', false),
            verify: false,
            secondOpinion: true,
            summarize: true,
          },
          12,
          ALL,
        ),
      ),
    ).toBe('printed-12p-second-summary');
  });

  it('printed / handwriting blocks show like the panel', () => {
    expect([showsPrinted('auto'), showsPrinted('printed'), showsPrinted('handwriting')]).toEqual([
      true,
      true,
      false,
    ]);
    expect([
      showsHandwriting('auto'),
      showsHandwriting('printed'),
      showsHandwriting('handwriting'),
    ]).toEqual([true, false, true]);
  });
});
