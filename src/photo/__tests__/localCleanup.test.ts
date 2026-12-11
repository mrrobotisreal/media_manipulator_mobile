/**
 * MA77: an Aperture project's draft and pending heal go with it, and one guarded sweep removes
 * drafts orphaned before this shipped (decision 3: complete successful list only, nothing newer
 * than 24 h, never `photoDraft:local:*`, once per app version).
 */
import { draftKey, localDraftKey } from '../drafts';
import { HEAL_JOBS_KEY, pendingHealKey, savePendingHeal } from '../healPending';
import {
  forgetProjectLocally,
  ORPHAN_MIN_AGE_MS,
  ORPHAN_SWEEP_FLAG,
  SWEEP_PAGE,
  sweepOrphanDrafts,
  type LocalKv,
} from '../localCleanup';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60_000;

function memory(): LocalKv & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    setItem: async (k, v) => void map.set(k, v),
    getItem: async (k) => map.get(k),
    removeItem: async (k) => void map.delete(k),
  };
}
const draft = (savedAt: number) => JSON.stringify({ v: 1, doc: '{}', baseRevision: 1, savedAt });

function sweepWith(kv: ReturnType<typeof memory>, pages: string[][] | Error, version = '1.0.0+19') {
  const listPage = jest.fn(async (limit: number, offset: number) => {
    if (pages instanceof Error) throw pages;
    expect(limit).toBe(SWEEP_PAGE);
    return pages[offset / SWEEP_PAGE] ?? [];
  });
  const run = () =>
    sweepOrphanDrafts({
      kv,
      keys: () => [...kv.map.keys()],
      listPage,
      appVersion: version,
      now: NOW,
    });
  return { run, listPage };
}

describe('forgetProjectLocally (decision 1)', () => {
  it('removes the draft and the pending heal with its index entry; other projects untouched', async () => {
    const kv = memory();
    kv.map.set(draftKey('p1'), draft(NOW));
    kv.map.set(draftKey('p2'), draft(NOW));
    await savePendingHeal(kv, { jobId: 'j1', projectId: 'p1', base: '', startedAt: NOW });
    await savePendingHeal(kv, { jobId: 'j2', projectId: 'p2', base: '', startedAt: NOW });
    await forgetProjectLocally(kv, 'p1');
    expect(kv.map.has(draftKey('p1'))).toBe(false);
    expect(kv.map.has(pendingHealKey('p1'))).toBe(false);
    expect(JSON.parse(kv.map.get(HEAL_JOBS_KEY)!)).toEqual({ j2: 'p2' });
    expect(kv.map.has(draftKey('p2'))).toBe(true);
    expect(kv.map.has(pendingHealKey('p2'))).toBe(true);
  });

  it('is a no-op for a project with nothing stored, and never throws', async () => {
    const kv = memory();
    await expect(forgetProjectLocally(kv, 'none')).resolves.toBeUndefined();
    const broken: LocalKv = {
      getItem: async () => {
        throw new Error('io');
      },
      setItem: async () => undefined,
      removeItem: async () => {
        throw new Error('io');
      },
    };
    await expect(forgetProjectLocally(broken, 'p1')).resolves.toBeUndefined();
  });
});

describe('sweepOrphanDrafts (decision 3)', () => {
  it('removes old drafts of projects not on the account, with their pending heals', async () => {
    const kv = memory();
    kv.map.set(draftKey('live'), draft(NOW - 3 * DAY));
    kv.map.set(draftKey('gone'), draft(NOW - 3 * DAY));
    await savePendingHeal(kv, { jobId: 'jg', projectId: 'gone', base: '', startedAt: NOW });
    kv.map.set('photoPresets', '[]');
    const { run } = sweepWith(kv, [['live', 'other']]);
    expect(await run()).toEqual({ ran: true, removed: 1, kept: 0 });
    expect(kv.map.has(draftKey('live'))).toBe(true);
    expect(kv.map.has(draftKey('gone'))).toBe(false);
    expect(kv.map.has(pendingHealKey('gone'))).toBe(false);
    expect(kv.map.has('photoPresets')).toBe(true);
    expect(kv.map.get(ORPHAN_SWEEP_FLAG)).toBe('1.0.0+19');
  });

  it('reads every page before deciding (a project on page 2 keeps its draft)', async () => {
    const kv = memory();
    kv.map.set(draftKey('p250'), draft(NOW - 3 * DAY));
    kv.map.set(draftKey('gone'), draft(NOW - 3 * DAY));
    const page1 = Array.from({ length: SWEEP_PAGE }, (_, i) => `p${i}`);
    const { run, listPage } = sweepWith(kv, [page1, ['p250']]);
    expect(await run()).toEqual({ ran: true, removed: 1, kept: 0 });
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(listPage).toHaveBeenLastCalledWith(SWEEP_PAGE, SWEEP_PAGE);
    expect(kv.map.has(draftKey('p250'))).toBe(true);
    expect(kv.map.has(draftKey('gone'))).toBe(false);
  });

  it('a failed list (any page) removes nothing and does not set the flag', async () => {
    const kv = memory();
    kv.map.set(draftKey('gone'), draft(NOW - 3 * DAY));
    expect(await sweepWith(kv, new Error('503')).run()).toEqual({
      ran: false,
      reason: 'list_failed',
    });
    // Page 1 fine, page 2 fails.
    const page1 = Array.from({ length: SWEEP_PAGE }, (_, i) => `p${i}`);
    let n = 0;
    const r = await sweepOrphanDrafts({
      kv,
      keys: () => [...kv.map.keys()],
      listPage: async () => {
        n += 1;
        if (n === 2) throw new Error('offline');
        return page1;
      },
      appVersion: '1.0.0+19',
      now: NOW,
    });
    expect(r).toEqual({ ran: false, reason: 'list_failed' });
    expect(kv.map.has(draftKey('gone'))).toBe(true);
    expect(kv.map.has(ORPHAN_SWEEP_FLAG)).toBe(false);
  });

  it('keeps a draft newer than 24 h, and an unreadable one', async () => {
    const kv = memory();
    kv.map.set(draftKey('fresh'), draft(NOW - ORPHAN_MIN_AGE_MS + 60_000));
    kv.map.set(draftKey('garbled'), 'not json');
    kv.map.set(draftKey('old'), draft(NOW - ORPHAN_MIN_AGE_MS - 60_000));
    expect(await sweepWith(kv, [[]]).run()).toEqual({ ran: true, removed: 1, kept: 2 });
    expect(kv.map.has(draftKey('fresh'))).toBe(true);
    expect(kv.map.has(draftKey('garbled'))).toBe(true);
    expect(kv.map.has(draftKey('old'))).toBe(false);
  });

  it('never touches local (not yet uploaded) drafts', async () => {
    const kv = memory();
    kv.map.set(localDraftKey('intake-1'), draft(NOW - 30 * DAY));
    const { run, listPage } = sweepWith(kv, [[]]);
    expect(await run()).toEqual({ ran: false, reason: 'nothing_to_sweep' });
    expect(listPage).not.toHaveBeenCalled();
    expect(kv.map.has(localDraftKey('intake-1'))).toBe(true);
  });

  it('runs once per app version: a second run is a no-op, a new version runs again', async () => {
    const kv = memory();
    kv.map.set(draftKey('gone'), draft(NOW - 3 * DAY));
    const first = sweepWith(kv, [[]]);
    expect(await first.run()).toEqual({ ran: true, removed: 1, kept: 0 });
    kv.map.set(draftKey('gone2'), draft(NOW - 3 * DAY));
    const again = sweepWith(kv, [[]]);
    expect(await again.run()).toEqual({ ran: false, reason: 'already_ran' });
    expect(again.listPage).not.toHaveBeenCalled();
    expect(kv.map.has(draftKey('gone2'))).toBe(true);
    expect(await sweepWith(kv, [[]], '1.0.1+20').run()).toEqual({
      ran: true,
      removed: 1,
      kept: 0,
    });
  });
});
