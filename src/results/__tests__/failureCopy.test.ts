import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOB_STATES, type JobRecord } from '@/jobs/types';
import type { ConversionJob } from '@/api/schemas/job';
import { conversionJobSchema } from '@/api/schemas/job';
import { localeDir, locales } from '@/i18n/locales';
import {
  ALL_ERROR_CODES,
  FAILURE_KEYS,
  INTERRUPTED_BY_RESTART,
  INTERRUPTED_BY_RESTART_KEY,
  failedJobMessageKey,
  failureKeyFor,
  failureKeyForCode,
  failureMessageKey,
} from '../failureCopy';

const en = JSON.parse(readFileSync(join(__dirname, '../../../locales/en-us/app.json'), 'utf8'));
const errorShard = (locale: string) =>
  JSON.parse(
    readFileSync(join(__dirname, `../../i18n/generated/${locale}/error/_core.json`), 'utf8'),
  );

describe('failure copy map', () => {
  it('every key it can return exists in en-US result.failed', () => {
    for (const k of FAILURE_KEYS) expect(typeof en.result.failed[k]).toBe('string');
  });

  it('every MmError code (client + API) and an unknown api: code resolve to a real key', () => {
    for (const code of [...ALL_ERROR_CODES, 'api:brand_new_code']) {
      expect(FAILURE_KEYS).toContain(failureKeyForCode(code));
    }
    expect(failureKeyForCode(undefined)).toBe('generic');
  });

  it('maps the notable codes', () => {
    expect(failureKeyForCode('network')).toBe('network');
    expect(failureKeyForCode('quota_exceeded')).toBe('quota');
    expect(failureKeyForCode('file_too_large')).toBe('tooLarge');
    expect(failureKeyForCode('interrupted')).toBe('interrupted');
    expect(failureKeyForCode('file_gone')).toBe('fileGone');
  });

  it('every MA12 job state maps to a real key', () => {
    for (const state of JOB_STATES) {
      const key = failureKeyFor({ state, error: undefined } as Pick<JobRecord, 'state' | 'error'>);
      expect(FAILURE_KEYS).toContain(key);
    }
    expect(failureKeyFor({ state: 'failed', error: undefined })).toBe('processing');
    expect(failureKeyFor({ state: 'lost', error: undefined })).toBe('lost');
    expect(
      failureKeyFor({
        state: 'rejected',
        error: { status: 413, code: 'payload_too_large', details: {} },
      }),
    ).toBe('tooLarge');
    expect(failureKeyFor({ state: 'rejected', error: undefined })).toBe('rejected');
  });

  describe('MM237: a job cut off by an API restart', () => {
    // The snapshot GET /api/job/:id answers from the durable record after the restart.
    const restarted = conversionJobSchema.parse({
      id: 'j1',
      status: 'failed',
      error: 'The server restarted while this job was running, so it stopped.',
      errorCode: INTERRUPTED_BY_RESTART,
      originalFile: { name: '', size: 0, type: '' },
      options: {},
      createdAt: '2026-12-11T10:00:00Z',
    });

    it('keeps errorCode through the schema and maps it to the synced web string', () => {
      expect(restarted.errorCode).toBe(INTERRUPTED_BY_RESTART);
      expect(failedJobMessageKey(restarted)).toBe(INTERRUPTED_BY_RESTART_KEY);
      expect(
        failureMessageKey({ state: 'failed', error: undefined, job: restarted as ConversionJob }),
      ).toBe(INTERRUPTED_BY_RESTART_KEY);
    });

    it('any other failure keeps the generic processing copy', () => {
      expect(failedJobMessageKey(undefined)).toBe('result.failed.processing');
      expect(failedJobMessageKey({ errorCode: 'something_new' })).toBe('result.failed.processing');
      expect(
        failureMessageKey({
          state: 'failed',
          error: undefined,
          job: { ...restarted, errorCode: undefined },
        }),
      ).toBe('result.failed.processing');
      expect(failureMessageKey({ state: 'lost', error: undefined })).toBe('result.failed.lost');
    });

    it('the string is in every locale, translated', () => {
      expect(INTERRUPTED_BY_RESTART_KEY).toBe('error:conversion.interruptedByRestart');
      const group = 'conversion';
      const leaf = 'interruptedByRestart';
      const english = errorShard('en-us')[group][leaf];
      expect(typeof english).toBe('string');
      expect(locales).toHaveLength(18);
      for (const locale of locales.map((l) => localeDir(l.code))) {
        const value = errorShard(locale)[group][leaf];
        expect(typeof value).toBe('string');
        if (locale !== 'en-us') expect(value).not.toBe(english);
      }
    });
  });
});
