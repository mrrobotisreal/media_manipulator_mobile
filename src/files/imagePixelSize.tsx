/**
 * MA96: one way to learn a local image's real pixel size, for every form and viewer that needs it.
 *
 * 1. **The file's header first** (MA79's `imageSizeOf`): PNG, JPEG (EXIF rotations 5–8 applied),
 *    GIF, WebP and BMP, read synchronously from the first bytes, so the size is right on the first
 *    render and nothing is decoded.
 * 2. **Otherwise a hidden probe** with `allowDownscaling={false}` (HEIC, AVIF, TIFF): expo-image's
 *    `onLoad` reports the EXIF-oriented size. Without that prop Android decodes the 1 px probe at
 *    the view's size and reports the decode: a 480 × 360 photo read as 4 × 3 on the S25 (MA29,
 *    `d2247d8`). The crop editor, the remove-object drawer and restore's output budget all need the
 *    real size.
 *
 * The answer is keyed by the URI, so picking another photo measures the new one.
 */
import { Image } from 'expo-image';
import { File } from 'expo-file-system';
import { useMemo, useState, type ReactElement } from 'react';
import { IMAGE_HEADER_BYTES, imageSizeOf, type PixelSize } from '@/results/imageSize';

export type { PixelSize } from '@/results/imageSize';

/**
 * The size an open-able file declares in its header (as displayed), or null for a format the reader
 * does not know, a file it cannot open, or too few bytes. Never throws.
 */
export function headerSizeOf(file: Pick<File, 'open'>): PixelSize | null {
  try {
    const h = file.open();
    try {
      return imageSizeOf(h.readBytes(IMAGE_HEADER_BYTES));
    } finally {
      h.close();
    }
  } catch {
    return null;
  }
}

/** `headerSizeOf` for a local `file://` URI (null for anything that cannot be opened). */
export function fileHeaderSize(uri: string): PixelSize | null {
  try {
    return headerSizeOf(new File(uri));
  } catch {
    return null;
  }
}

/**
 * The real pixel size of the image at `uri` (null while unknown). `probe` is the hidden measuring
 * image to render when the header could not say (null otherwise, or once it has measured); render it
 * anywhere in the form, it takes no space and is invisible.
 */
export function useImagePixelSize(uri: string | null | undefined): {
  size: PixelSize | null;
  probe: ReactElement | null;
} {
  // One small synchronous read per URI (at most IMAGE_HEADER_BYTES).
  const header = useMemo(() => (uri ? fileHeaderSize(uri) : null), [uri]);
  const [decoded, setDecoded] = useState<{ uri: string; size: PixelSize } | null>(null);
  const measured = uri && decoded?.uri === uri ? decoded.size : null;
  const size = header ?? measured;
  const probe =
    uri && !size ? (
      <Image
        key={`probe:${uri}`}
        testID="image-size-probe"
        source={{ uri }}
        style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
        allowDownscaling={false}
        onLoad={(e) => {
          const { width, height } = e.source;
          if (width > 0 && height > 0) setDecoded({ uri, size: { width, height } });
        }}
      />
    ) : null;
  return { size, probe };
}
