import { scanPages, SCAN_QUALITY, type ScanDeps, type ScannerModule } from '../scan';

function deps(
  platform: 'android' | 'ios',
  impl: ScannerModule['scanDocument'],
): ScanDeps & { calls: Parameters<ScannerModule['scanDocument']>[0][] } {
  const calls: Parameters<ScannerModule['scanDocument']>[0][] = [];
  return {
    calls,
    platform,
    module: () => ({
      scanDocument: (o) => {
        calls.push(o);
        return impl(o);
      },
    }),
  };
}

describe('scanPages (MA30)', () => {
  it('returns the scanned pages in scan order as file:// URIs', async () => {
    const d = deps('android', async () => ({
      status: 'success',
      scannedImages: [
        'file:///data/user/0/app/cache/mlkit_docscan/p1.jpg',
        'file:///data/user/0/app/cache/mlkit_docscan/p2.jpg',
        '/var/mobile/Documents/p3.jpg',
      ],
    }));
    const out = await scanPages(50, d);
    expect(out).toEqual({
      status: 'pages',
      uris: [
        'file:///data/user/0/app/cache/mlkit_docscan/p1.jpg',
        'file:///data/user/0/app/cache/mlkit_docscan/p2.jpg',
        'file:///var/mobile/Documents/p3.jpg',
      ],
      dropped: 0,
    });
  });

  it('asks for file paths at full quality; Android gets the page cap up front', async () => {
    const d = deps('android', async () => ({
      status: 'success',
      scannedImages: ['file:///a.jpg'],
    }));
    await scanPages(7, d);
    expect(d.calls).toEqual([
      { croppedImageQuality: SCAN_QUALITY, responseType: 'imageFilePath', maxNumDocuments: 7 },
    ]);
  });

  it('iOS has no cap option: the extra pages are dropped after the scan', async () => {
    const d = deps('ios', async () => ({
      status: 'success',
      scannedImages: ['file:///1.jpg', 'file:///2.jpg', 'file:///3.jpg', 'file:///4.jpg'],
    }));
    const out = await scanPages(2, d);
    expect(d.calls[0]).not.toHaveProperty('maxNumDocuments');
    expect(out).toEqual({ status: 'pages', uris: ['file:///1.jpg', 'file:///2.jpg'], dropped: 2 });
  });

  it('a cancel (or a success with no pages) returns no pages', async () => {
    expect(
      await scanPages(
        5,
        deps('android', async () => ({ status: 'cancel' })),
      ),
    ).toEqual({
      status: 'cancel',
    });
    expect(
      await scanPages(
        5,
        deps('ios', async () => ({ status: 'success', scannedImages: [] })),
      ),
    ).toEqual({ status: 'cancel' });
  });

  it('a scanner error is scanner_unavailable, never a throw', async () => {
    const out = await scanPages(
      5,
      deps('android', async () => {
        throw new Error('Failed to install the document scanner module');
      }),
    );
    expect(out).toEqual({
      status: 'unavailable',
      message: 'Failed to install the document scanner module',
    });
  });

  it('a missing native module (older binary) is unavailable too', async () => {
    const out = await scanPages(5, {
      platform: 'android',
      module: () => {
        throw new Error(
          "TurboModuleRegistry.getEnforcing(...): 'DocumentScanner' could not be found",
        );
      },
    });
    expect(out.status).toBe('unavailable');
  });

  it('a full strip does not open the scanner', async () => {
    const d = deps('android', async () => ({
      status: 'success',
      scannedImages: ['file:///a.jpg'],
    }));
    expect(await scanPages(0, d)).toEqual({ status: 'pages', uris: [], dropped: 0 });
    expect(d.calls).toHaveLength(0);
  });
});
