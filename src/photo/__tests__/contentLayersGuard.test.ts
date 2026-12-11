/**
 * MM221: the web's Compose mode writes content layers (text; MM222 shapes) this build cannot draw or keep. A
 * project whose doc has one is refused with a message pointing to the web, never opened and
 * saved without them; every existing project (adjustment layers only) still opens.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PhotoProjectResponse } from '@/api/schemas/photo';
import en from '../../../locales/en-us/app.json';
import { docOf, hasContentLayers, PHOTO_DOC_HAS_CONTENT_LAYERS } from '../projectsApi';
import { makePhotoStore } from '../photoStore';
import { createSession, type SessionApi } from '../session';

const DOCS = join(__dirname, '..', 'fixtures', 'docs');
const isInvalid = (f: string) => f.startsWith('invalid-') || f === 'oversize-brush.json';

const project = {
  id: 'p1',
  name: 'IMG_1',
  revision: 3,
  status: 'ready',
  width: 4000,
  height: 3000,
};
const response = (doc: unknown): PhotoProjectResponse => ({ project, doc }) as PhotoProjectResponse;

const textDoc = {
  version: 1,
  source: { width: 4000, height: 3000, orientation: 1 },
  layers: [
    { id: 'grade', type: 'exposure', params: { ev: 0.3 } },
    { id: 'title', kind: 'text', params: { text: 'Hello' }, shaped: null },
  ],
};

const shapeDoc = {
  version: 1,
  source: { width: 4000, height: 3000, orientation: 1 },
  layers: [{ id: 'badge', kind: 'shape', params: { shape: 'rect', radius: 0.25 } }],
};

describe('content layers guard (MM221, MM222)', () => {
  it('detects a layer with `kind`, and only that', () => {
    expect(hasContentLayers(textDoc)).toBe(true);
    expect(hasContentLayers({ layers: [{ id: 'a', type: 'invert' }] })).toBe(false);
    expect(hasContentLayers({})).toBe(false);
    expect(hasContentLayers(null)).toBe(false);
  });

  it('docOf refuses a doc with a text layer', () => {
    expect(docOf(response(textDoc))).toEqual({ ok: false, error: PHOTO_DOC_HAS_CONTENT_LAYERS });
  });

  it('docOf refuses a doc with a shape layer (MM222), including the shared shape fixture', () => {
    expect(hasContentLayers(shapeDoc)).toBe(true);
    expect(docOf(response(shapeDoc))).toEqual({ ok: false, error: PHOTO_DOC_HAS_CONTENT_LAYERS });
    const fixture = JSON.parse(readFileSync(join(DOCS, 'shape-layers.json'), 'utf8'));
    expect(docOf(response(fixture))).toEqual({ ok: false, error: PHOTO_DOC_HAS_CONTENT_LAYERS });
  });

  it('every existing fixture doc still opens', () => {
    const files = readdirSync(DOCS).filter((f) => f.endsWith('.json') && !isInvalid(f));
    expect(files.length).toBeGreaterThanOrEqual(16);
    for (const f of files) {
      const doc = JSON.parse(readFileSync(join(DOCS, f), 'utf8'));
      if (hasContentLayers(doc)) continue; // web-only fixtures (text and shape layers) are refused by design
      const r = docOf(response(doc));
      expect([f, r.ok]).toEqual([f, true]);
    }
  });

  it('openProject returns the refusal and loads nothing', async () => {
    const store = makePhotoStore();
    const fail = async () => ({
      ok: false as const,
      error: { status: 500, code: 'api:x' as const, details: {} },
    });
    const api: SessionApi = {
      createProject: fail,
      getProject: async () => ({ ok: true, response: response(textDoc) }),
      saveProject: fail,
    };
    const drafts = {
      setItem: async () => undefined,
      getItem: async () => undefined,
      removeItem: async () => undefined,
    };
    const session = createSession({ api, store, drafts, now: () => 1000, upgrade: async (d) => d });
    const before = store.getState().doc;
    const r = await session.openProject('p1');
    expect(r).toEqual({ ok: false, error: PHOTO_DOC_HAS_CONTENT_LAYERS });
    expect(store.getState().doc).toBe(before);
  });

  it('the message points to the web', () => {
    expect(en.photo.refused.contentLayers).toBe(
      'This project has text or shape layers. Open it on the web to edit it.',
    );
  });
});
