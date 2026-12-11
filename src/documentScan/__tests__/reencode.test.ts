/**
 * MA30 device finding (S25, 2026-12-11): every page showed "—" and the strip total "0 B", because
 * expo-file-system 56+ made `File.move()` asynchronous and the encoder read the size before the move had
 * finished. The encoder now moves synchronously and refuses a page it cannot measure.
 */
import { realPrepareDeps } from '../reencode';

const mockFs = new Map<string, number>();
const mockMoves: string[] = [];

jest.mock('expo-file-system', () => {
  const join = (...parts: unknown[]) =>
    parts
      .map((p) => (typeof p === 'string' ? p : (p as { uri: string }).uri))
      .join('/')
      .replace(/([^:/])\/+/g, '$1/');
  class Directory {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(...parts);
    }
    create() {}
  }
  class File {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(...parts);
    }
    get exists() {
      return mockFs.has(this.uri);
    }
    get size() {
      return mockFs.get(this.uri) ?? 0;
    }
    delete() {
      mockFs.delete(this.uri);
    }
    // Like the real one since SDK 56: the bytes land after the returned promise resolves.
    move(dest: File) {
      mockMoves.push('async');
      return Promise.resolve().then(() => {
        mockFs.set(dest.uri, mockFs.get(this.uri) ?? 0);
        mockFs.delete(this.uri);
      });
    }
    moveSync(dest: File) {
      mockMoves.push('sync');
      mockFs.set(dest.uri, mockFs.get(this.uri) ?? 0);
      mockFs.delete(this.uri);
    }
  }
  return {
    Directory,
    File,
    Paths: { cache: new Directory('file:///cache'), document: new Directory('file:///docs') },
  };
});

jest.mock('@/files/intake', () => ({
  intakeDirFor: (id: string) => ({ uri: `file:///cache/intake/${id}` }),
  deleteIntakeDir: jest.fn(),
}));

let mockSavedSize = 123_456;
jest.mock('expo-image-manipulator', () => {
  const ref = (width: number, height: number) => ({
    width,
    height,
    release: jest.fn(),
    saveAsync: jest.fn(async () => {
      mockFs.set('file:///cache/ImageManipulator/out.jpg', mockSavedSize);
      return { uri: 'file:///cache/ImageManipulator/out.jpg', width, height };
    }),
  });
  interface Ctx {
    release(): void;
    renderAsync(): Promise<ReturnType<typeof ref>>;
    resize(size: { width?: number; height?: number }): Ctx;
  }
  const ctx = (w: number, h: number): Ctx => ({
    release: jest.fn(),
    renderAsync: jest.fn(async () => ref(w, h)),
    resize: jest.fn(({ width, height }: { width?: number; height?: number }) =>
      ctx(width ?? w, height ?? h),
    ),
  });
  return {
    ImageManipulator: { manipulate: jest.fn(() => ctx(4000, 3000)) },
    SaveFormat: { JPEG: 'jpeg' },
  };
});

beforeEach(() => {
  mockFs.clear();
  mockMoves.length = 0;
  mockSavedSize = 123_456;
});

describe('re-encode (native bindings)', () => {
  it('reports the size of the moved page, read after the move has finished', async () => {
    const out = await realPrepareDeps().encode(
      'file:///cache/scan/p.jpg',
      'file:///cache/intake/docscan_1',
      'page-a.jpg',
    );
    expect(mockMoves).toEqual(['sync']);
    expect(out.uri).toBe('file:///cache/intake/docscan_1/page-a.jpg');
    expect(out.sizeBytes).toBe(123_456);
    // Long edge 4000 -> 3000 (decision 4).
    expect(Math.max(out.width, out.height)).toBe(3000);
  });

  it('refuses a page it cannot measure instead of counting it as 0 bytes', async () => {
    mockSavedSize = 0;
    await expect(
      realPrepareDeps().encode(
        'file:///cache/scan/p.jpg',
        'file:///cache/intake/docscan_1',
        'x.jpg',
      ),
    ).rejects.toThrow('empty');
  });
});
