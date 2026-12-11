/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Native bindings for `preparePages` (expo-image-manipulator + expo-file-system), required lazily so the
 * pure modules and their tests need no native code. Each page is decoded once, resized only when its long
 * edge is over 3000 px, saved as JPEG 85 and moved into `cache/intake/<session>/`.
 */
import { Directory, File, Paths } from 'expo-file-system';
import { intakeDirFor, deleteIntakeDir } from '@/files/intake';
import { uuidv4 } from '@/lib/ids';
import { fitLongEdge, PAGE_JPEG_QUALITY, type EncodedPage, type PrepareDeps } from './pages';

/** A fresh session dir id; the dir itself is created on the first page. */
export const newScanSession = (): string => `docscan_${uuidv4()}`;

export function sessionDirUri(session: string): string {
  return intakeDirFor(session).uri;
}

/** Deletes a session's pages (a strip abandoned before Start, or pages the server already has). */
export function discardScanSession(session: string): void {
  deleteIntakeDir(session);
}

export function deletePageFile(uri: string): void {
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {
    // best effort
  }
}

/** Only our own cache / documents copies are ever deleted: never a file the user owns elsewhere. */
function isAppCopy(uri: string): boolean {
  return [Paths.cache.uri, Paths.document.uri].some((root) => uri.startsWith(root));
}

async function encode(uri: string, sessionDir: string, name: string): Promise<EncodedPage> {
  const { ImageManipulator, SaveFormat } =
    require('expo-image-manipulator') as typeof import('expo-image-manipulator');
  const first = ImageManipulator.manipulate(uri);
  const refs: { release(): void }[] = [first];
  try {
    const decoded = await first.renderAsync();
    refs.push(decoded);
    const fit = fitLongEdge(decoded.width, decoded.height);
    let image = decoded;
    if (fit) {
      const resize = ImageManipulator.manipulate(decoded).resize(fit);
      refs.push(resize);
      image = await resize.renderAsync();
      refs.push(image);
    }
    const saved = await image.saveAsync({ compress: PAGE_JPEG_QUALITY, format: SaveFormat.JPEG });
    const dir = new Directory(sessionDir);
    dir.create({ intermediates: true, idempotent: true });
    const target = new File(dir, name);
    // SDK 56+: `move()` returns a Promise; `moveSync` finishes before the size is read (an un-awaited
    // `move` reported 0 B on the S25 and would leave the budget check blind).
    new File(saved.uri).moveSync(target);
    const sizeBytes = new File(target.uri).size;
    if (!(sizeBytes > 0)) throw new Error('page re-encode produced an empty file');
    return { uri: target.uri, width: saved.width, height: saved.height, sizeBytes };
  } finally {
    for (const r of refs) {
      try {
        r.release();
      } catch {
        // already released
      }
    }
  }
}

export function realPrepareDeps(): PrepareDeps {
  return {
    encode,
    discardSource: (uri) => {
      if (isAppCopy(uri)) deletePageFile(uri);
    },
    newId: uuidv4,
  };
}
