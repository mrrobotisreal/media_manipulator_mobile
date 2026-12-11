/**
 * MA80: give the GPU memory an editor session used back to the system once the editor is gone.
 *
 * Why it stays held (react-native-skia 3.10.2 on Skia m158 Graphite, read in the installed source
 * and Skia's `ResourceCache.cpp` / `Recorder.cpp`): every offscreen surface Aperture draws on JS
 * is made on the JS thread's drawing recorder (`DawnContext::getRecorder`, thread-local). When its
 * last wrapper is disposed, a texture is not freed: it goes onto that recorder's *return queue*.
 * The queue is only processed when that recorder works again (its next snap, i.e. the next
 * `flush()` / `makeImageSnapshot()` on a JS-thread surface), and a processed texture is only freed
 * when the cache is over its budget (Skia's default 256 MB) at its next texture allocation. Only
 * the render thread pool trims its own recorders when idle (`trimThreadRecorders`); nothing does it
 * for the JS thread, and no JS API exposes `freeGpuResources`. So after the editor closes, every
 * texture it used stays in that queue until the next editor session draws (measured on the S25,
 * preview build vc17: 431 MB held after a light session, 1.92 GB after a detail-heavy one; opening
 * a 400 × 300 photo dropped the heavy figure to 0.50 GB at once).
 *
 * What JS can do: make the JS recorder allocate and snap a few textures of its own. The first
 * allocation processes the return queue; each later one finds the cache over budget and purges the
 * least recently used textures down to the budget. Distinct sizes (never reused from the cache)
 * make each probe a real allocation. What stays is at most the recorder's budget (256 MB), which no
 * JS API can lower; that remainder needs the upstream change drafted in MA60's evidence.
 */
import type { SkiaApi } from './shaderChain';

/** Wait after the editor's last objects are released (the canvas may draw the old picture for a frame). */
export const TRIM_DELAY_MS = 1500;
/** Probes per trim: the first processes the return queue, the rest purge down to the budget. */
export const TRIM_PROBES = 3;
const PROBE_SIDE = 4;
const BLEND_SRC = 1;
const RGBA_8888 = 4;
const ALPHA_OPAQUE = 1;
let stamp = 0;

/**
 * Nudge the calling thread's Graphite recorder: process its returned textures and purge down to its
 * budget. Call on the JS thread, after the objects to free have been disposed. Best effort; never
 * throws (a lost device or a raster-only API just does nothing useful).
 */
export function trimJsRecorder(api: SkiaApi, probes = TRIM_PROBES): void {
  for (let i = 0; i < probes; i += 1) {
    let surface: ReturnType<SkiaApi['Surface']['MakeOffscreen']> = null;
    try {
      // A size the editor never uses, different per probe, so the cache has nothing to reuse.
      surface = api.Surface.MakeOffscreen(PROBE_SIDE + i, PROBE_SIDE);
      if (!surface) return;
      const paint = api.Paint();
      // A fresh 1-pixel CPU image: drawing it is an image-cache miss, so it is uploaded on this
      // thread's upload recorder, whose insert processes that recorder's returned textures and
      // purges them (its budget is 0, `makeRecorderLocked(forUploads)`): the decoded photo and the
      // brush rasters the image cache let go of 10 s after their last draw.
      const px = api.Image.MakeRaster(
        { width: 1, height: 1, colorType: RGBA_8888, alphaType: ALPHA_OPAQUE },
        api.Data.fromBytes(new Uint8Array([(stamp += 1) & 255, i, 0, 255])),
        4,
      );
      try {
        paint.setBlendMode(BLEND_SRC);
        surface.getCanvas().drawRect(api.XYWHRect(0, 0, 1, 1), paint);
        if (px) surface.getCanvas().drawImage(px, 1, 1);
      } finally {
        paint.dispose?.();
        px?.dispose?.();
      }
      // The snap processes the return queue (`Recorder::snap` → `forceProcessReturnedResources`).
      surface.flush();
    } catch {
      return;
    } finally {
      try {
        surface?.dispose?.();
      } catch {
        // already disposed
      }
    }
  }
}

/**
 * When to trim after the editor is gone: once its objects are disposed (they go 1 s after unmount),
 * and again once RN Skia's image cache has let go of the textures it uploaded for the editor (it
 * releases an entry 10 s after its last draw, `ImageProvider::kMaxUnusedAge`).
 */
export const TRIM_AFTER_EDITOR_MS = [TRIM_DELAY_MS + 1000, 12_000] as const;

/** Trim the JS thread's recorders at each of `delays` (ms from now). */
export function scheduleGpuTrim(
  api: SkiaApi,
  delays: readonly number[] = TRIM_AFTER_EDITOR_MS,
): () => void {
  const timers = delays.map((ms) => setTimeout(() => trimJsRecorder(api), ms));
  return () => timers.forEach(clearTimeout);
}
