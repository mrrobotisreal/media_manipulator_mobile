/**
 * MA82 (MM143 ticket decision 2 on the phone): a version 1 document (masks in the geometry-corrected
 * frame) is converted to version 2 (masks in source-image space) when the editor opens it, on every
 * open path: a server project, "Load theirs", and a crash-recovery draft (`photoDraft:<id>` and
 * `photoDraft:local:<intakeId>`). The conversion is the web's synced `upgradePhotoDoc`
 * (`geometryOps.ts`); the phone injects its own PNG encoder and brush decoder (Skia), because the
 * web defaults use the DOM.
 *
 * Every Skia object the decoder makes (the decoded PNG, its data) is released before it returns
 * (Skia 3 rule, `lifetime.ts`); the web module's alpha cache it fills is cleared after each
 * conversion (the phone reads brush pixels through `MaskAssetStore`, never through that cache).
 */
import type { SkImage } from 'react-native-skia';
import type { PngEncoder } from './brushEngine';
import type { AlphaImage } from './colorMath';
import { upgradePhotoDoc } from './geometryOps';
import { alphaFromRgba, clearMaskAssets } from './maskAssets';
import type { PhotoDoc } from './photoTypes';
import { disposeNow } from './skia/lifetime';
import { pixelBytes } from './skia/readback';
import type { SkiaApi } from './skia/shaderChain';
import { skiaPngEncoder } from './tools/brush';

/** Version 1 → 2; a version 2 document comes back unchanged (the same object). */
export type DocUpgrader = (doc: PhotoDoc) => Promise<PhotoDoc>;

/** A brush PNG data URI → its 8-bit alpha (coverage), or null when it cannot be decoded. */
export type BrushDecoder = (png: string) => Promise<AlphaImage | null>;

const RGBA_8888 = 4;
const UNPREMUL = 3;

/** Brush PNGs decoded by Skia: alpha channel, like the web's `loadBrushAlpha`. */
export function skiaBrushDecoder(api: SkiaApi): BrushDecoder {
  return async (png) => {
    const m = /^data:image\/png;base64,(.*)$/.exec(png);
    if (!m) return null;
    const data = api.Data.fromBase64(m[1]!);
    let img: SkImage | null = null;
    try {
      img = api.Image.MakeFromEncoded(data);
      if (!img) return null;
      const w = img.width();
      const h = img.height();
      const px = pixelBytes(
        await img.readPixels(0, 0, {
          width: w,
          height: h,
          colorType: RGBA_8888,
          alphaType: UNPREMUL,
        }),
      );
      return px ? alphaFromRgba(w, h, px, true) : null;
    } catch {
      return null;
    } finally {
      disposeNow([img, data as { dispose?: () => void }]);
    }
  };
}

/**
 * The upgrader over an encoder and a decoder. A conversion that throws (a brush that cannot be
 * re-encoded) keeps the version 1 document: every renderer still draws it as before and the tools
 * store version 1 coordinates for it (`toolFrame` is null), so nothing is drawn in the wrong place;
 * only the old behaviour (masks not following a later geometry edit) remains for that document.
 */
export function makeDocUpgrader(encode: PngEncoder, decode: BrushDecoder): DocUpgrader {
  return async (doc) => {
    if (doc.version === 2) return doc;
    try {
      return await upgradePhotoDoc(doc, encode, decode);
    } catch {
      return doc;
    } finally {
      clearMaskAssets();
    }
  };
}

/** The phone's upgrader: Skia's PNG encoder (the brush bake's) and decoder. */
export const phoneDocUpgrader = (api: SkiaApi): DocUpgrader =>
  makeDocUpgrader(skiaPngEncoder(api as never), skiaBrushDecoder(api));
