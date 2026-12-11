// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/geometryOps.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * Geometry edits (MM98): doc mutations for rotate/flip/fill/perspective/crop.
 *
 * MM143: a version 2 document stores every mask in source-image space, so no
 * geometry edit touches a mask: the renderers sample each mask through the
 * geometry, and it stays on the picture through rotate, straighten, flip,
 * perspective and crop, in any order and through undo. `upgradePhotoDoc`
 * converts a version 1 document (masks in the geometry-corrected frame) once,
 * when the editor opens it.
 */
import { geometryOutputSize, type AlphaImage } from './colorMath';
import { canvasPngEncoder, type PngEncoder } from './brushEngine';
import { getCachedAlpha, loadBrushAlpha, setCachedAlpha } from './maskAssets';
import { brushToSource, docFrame, listBrushes, masksToSourceSpace, replaceBrushPng, type CropRect } from './maskOps';
import { normalizeCrop } from './toolMath';
import type { Geometry, PhotoDoc } from './photoTypes';

export const patchGeometry = (doc: PhotoDoc, patch: Partial<Geometry>): PhotoDoc => {
  const g = { ...doc.geometry, ...patch };
  return (Object.keys(patch) as (keyof Geometry)[]).every((k) => doc.geometry[k] === g[k]) ? doc : { ...doc, geometry: g };
};

/** 90-degree steps add to the rotation, wrapped into (-360, 360). */
export function rotateBy(doc: PhotoDoc, deg: number): PhotoDoc {
  let r = doc.geometry.rotate + deg;
  while (r > 360) r -= 360;
  while (r < -360) r += 360;
  return patchGeometry(doc, { rotate: Math.round(r * 100) / 100 });
}

/** Crop of the displayed canvas, or null. */
export const cropOf = (doc: PhotoDoc): CropRect | null => doc.geometry.crop;

/** Set the crop (normalized to the post-rotate canvas; a full-canvas rect is "no crop"). Masks need nothing (MM143). */
export const applyCrop = (doc: PhotoDoc, next: CropRect | null): PhotoDoc => patchGeometry(doc, { crop: next ? normalizeCrop(next) : null });

/**
 * Version 1 → 2 (MM143, ticket decision 2): parametric masks are mapped through the inverse
 * geometry (`masksToSourceSpace`), each brush raster is re-sampled ONCE into source space
 * (`brushToSource`) and re-encoded. A version 2 document comes back unchanged; an identity
 * geometry only changes the version. A brush whose PNG cannot be decoded is kept as it is (it
 * then reads as source space; nothing better is possible without its pixels). The result is
 * meant to replace the loaded document without a history entry; it is saved as version 2 on the
 * next save.
 */
export async function upgradePhotoDoc(doc: PhotoDoc, encode: PngEncoder = canvasPngEncoder, load: (png: string) => Promise<AlphaImage | null> = loadBrushAlpha): Promise<PhotoDoc> {
  if (doc.version === 2) return doc;
  let out = masksToSourceSpace(doc);
  const g = doc.geometry;
  if (g.rotate === 0 && !g.flipH && !g.flipV && !g.perspective && !g.crop) return out;
  const plan = docFrame(doc);
  for (const b of listBrushes(out)) {
    const img = getCachedAlpha(b.png) ?? (await load(b.png));
    if (!img) continue;
    const re = brushToSource(img, plan);
    const rgba = new Uint8ClampedArray(re.width * re.height * 4);
    for (let i = 0; i < re.alpha.length; i += 1) {
      rgba[i * 4] = 255;
      rgba[i * 4 + 1] = 255;
      rgba[i * 4 + 2] = 255;
      rgba[i * 4 + 3] = re.alpha[i] as number;
    }
    const png = await encode(rgba, re.width, re.height);
    setCachedAlpha(png, re);
    out = replaceBrushPng(out, b.where, b.index, png, re.width, re.height);
  }
  return out;
}

export const outputSize = (doc: PhotoDoc, sourceW: number, sourceH: number) => geometryOutputSize(doc.geometry, sourceW, sourceH);
