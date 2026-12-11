/**
 * MA77: an Aperture project's local state goes with the project.
 *
 * - `forgetProjectLocally`: after the API confirmed a delete, the crash-recovery draft
 *   (`photoDraft:<id>`) and any pending heal (`photoHealPending:<id>` and its `photoHealJobs` index
 *   entry) are removed. A failed delete removes nothing (the caller only calls this on success).
 * - `sweepOrphanDrafts`: one clean-up of drafts already orphaned before this shipped (projects
 *   deleted on this phone or elsewhere). Guarded so it never removes a draft the user could still
 *   want: it runs only on a complete, successful server list (all pages, never a cached or failed
 *   one), never removes a draft saved in the last 24 hours or a local one (`photoDraft:local:*`,
 *   a session not uploaded yet), and runs at most once per app version (an MMKV flag).
 *
 * Pure over an injected key-value store (`mmkvStorage` + the MMKV key list in the app, a Map in
 * tests). No strings, no analytics (ticket decision 4).
 */
import { clearDraft, draftKey, type DraftStorage } from './drafts';
import { clearPendingHeal, type HealKv } from './healPending';

export type LocalKv = DraftStorage & HealKv;

export async function forgetProjectLocally(kv: LocalKv, projectId: string): Promise<void> {
  await clearDraft(kv, draftKey(projectId)).catch(() => undefined);
  await clearPendingHeal(kv, projectId).catch(() => undefined);
}

const DRAFT_PREFIX = 'photoDraft:';
const LOCAL_PREFIX = 'photoDraft:local:';
/** A draft this recent is kept even when the list lacks it (a project created a moment ago). */
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60_000;
/** Set to the app version once the sweep has run for it. */
export const ORPHAN_SWEEP_FLAG = 'photoDraftSweep';
/** The API's largest page (`photoListMax`); the sweep pages with it. */
export const SWEEP_PAGE = 200;
/** A list longer than this is not swept (a runaway pager never deletes anything). */
const SWEEP_MAX_PAGES = 50;

export interface SweepDeps {
  kv: LocalKv;
  /** Every key in the store (MMKV `getAllKeys`). */
  keys: () => string[];
  /** One page of the server's projects (ids); throws or rejects on any failure. */
  listPage: (limit: number, offset: number) => Promise<string[]>;
  appVersion: string;
  now: number;
}

export type SweepResult =
  | { ran: false; reason: 'already_ran' | 'list_failed' | 'nothing_to_sweep' }
  | { ran: true; removed: number; kept: number };

/** The `savedAt` of a draft, or null when it cannot be read (an unreadable draft is kept). */
async function savedAtOf(kv: LocalKv, key: string): Promise<number | null> {
  try {
    const raw = await kv.getItem(key);
    if (!raw) return null;
    const o = JSON.parse(raw) as { savedAt?: unknown };
    return typeof o.savedAt === 'number' && Number.isFinite(o.savedAt) ? o.savedAt : null;
  } catch {
    return null;
  }
}

export async function sweepOrphanDrafts(deps: SweepDeps): Promise<SweepResult> {
  const { kv, now } = deps;
  if ((await kv.getItem(ORPHAN_SWEEP_FLAG).catch(() => null)) === deps.appVersion)
    return { ran: false, reason: 'already_ran' };
  const drafts = deps
    .keys()
    .filter((k) => k.startsWith(DRAFT_PREFIX) && !k.startsWith(LOCAL_PREFIX));
  if (drafts.length === 0) {
    await kv.setItem(ORPHAN_SWEEP_FLAG, deps.appVersion).catch(() => undefined);
    return { ran: false, reason: 'nothing_to_sweep' };
  }
  // Every page, fresh from the server; any failure or a page past the cap means "do nothing".
  const live = new Set<string>();
  try {
    for (let page = 0; ; page += 1) {
      if (page >= SWEEP_MAX_PAGES) return { ran: false, reason: 'list_failed' };
      const ids = await deps.listPage(SWEEP_PAGE, page * SWEEP_PAGE);
      if (!Array.isArray(ids)) return { ran: false, reason: 'list_failed' };
      for (const id of ids) live.add(id);
      if (ids.length < SWEEP_PAGE) break;
    }
  } catch {
    return { ran: false, reason: 'list_failed' };
  }
  let removed = 0;
  let kept = 0;
  for (const key of drafts) {
    const id = key.slice(DRAFT_PREFIX.length);
    if (live.has(id)) continue;
    const savedAt = await savedAtOf(kv, key);
    if (savedAt === null || now - savedAt < ORPHAN_MIN_AGE_MS) {
      kept += 1;
      continue;
    }
    await forgetProjectLocally(kv, id);
    removed += 1;
  }
  await kv.setItem(ORPHAN_SWEEP_FLAG, deps.appVersion).catch(() => undefined);
  return { ran: true, removed, kept };
}
