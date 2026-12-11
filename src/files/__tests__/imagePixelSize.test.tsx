/**
 * MA96: one image size helper. The file header answers first (no probe, no decode; JPEG EXIF
 * rotations applied); only a format the reader does not know falls back to a hidden probe, which
 * must never be downsampled (MA29: the 1 px probe read 480 × 360 as 4 × 3 on Android). The crop,
 * remove-object and restore forms read the real size through it.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { I18nextProvider } from 'react-i18next';
import { Text, View } from 'react-native';
import { i18n } from '@/i18n';
import type { ImageRestoreCapabilities } from '@/api/schemas/restore';
import { imageRestoreDefaults, type ImageRestoreFormState } from '@/tools/options/restore';
import { cropDefaults, type CropForm } from '@/tools/options/image';
import {
  removeObjectDefaults,
  type RemoveObjectForm as RemoveObjectState,
} from '@/tools/options/ai';
import type { ToolContext } from '@/tools/types';
import { fileHeaderSize, headerSizeOf, useImagePixelSize } from '../imagePixelSize';

function pngHeader(w: number, h: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

/** A JPEG with an EXIF APP1 (orientation `o`) before its SOF0 (stored `w` × `h`). */
function jpegHeader(w: number, h: number, o: number): Uint8Array {
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0];
  const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const app1 = [0xff, 0xe1, 0, exif.length + 2, ...exif];
  const sof = [
    0xff,
    0xc0,
    0,
    17,
    8,
    h >> 8,
    h & 255,
    w >> 8,
    w & 255,
    3,
    1,
    0x22,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1,
  ];
  return new Uint8Array([0xff, 0xd8, ...app1, ...sof, 0xff, 0xd9]);
}

/** uri -> bytes the fake file system serves; a missing uri cannot be opened. */
const mockFiles = new Map<string, Uint8Array>();
jest.mock('expo-file-system', () => ({
  File: class {
    mockUri: string;
    constructor(u: string) {
      this.mockUri = u;
    }
    open() {
      const bytes = mockFiles.get(this.mockUri);
      if (!bytes) throw new Error('cannot open');
      return { readBytes: (n: number) => bytes.slice(0, n), close: () => undefined };
    }
  },
}));
// The probe: a View that keeps expo-image's props, so a test can read them and fire onLoad.
jest.mock('expo-image', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View: V } = require('react-native');
  return { Image: (p: object) => <V {...p} /> };
});
jest.mock('lucide-react-native', () => new Proxy({}, { get: () => () => null }));
// The native editors load gesture-handler/reanimated: stand-ins that print the size they get.
jest.mock('@/tools/native/CropRectEditor', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Text: T } = require('react-native');
  return {
    CropRectEditor: (p: { sourceWidth: number; sourceHeight: number }) => (
      <T testID="crop-editor">{`${p.sourceWidth}x${p.sourceHeight}`}</T>
    ),
  };
});
jest.mock('@/tools/native/RectDrawer', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Text: T } = require('react-native');
  return {
    RectDrawer: (p: { aspect: number }) => <T testID="rect-drawer">{p.aspect.toFixed(4)}</T>,
  };
});
jest.mock('@/tools/native/TrimRangeScrubber', () => ({ TrimRangeScrubber: () => null }));
jest.mock('@/analytics/track', () => ({ track: jest.fn() }));

function Probe({ uri }: { uri?: string }) {
  const { size, probe } = useImagePixelSize(uri);
  return (
    <View>
      {probe}
      <Text testID="size">{size ? `${size.width}x${size.height}` : 'none'}</Text>
    </View>
  );
}

const ctxFor = (
  uri: string,
  extra: Partial<NonNullable<ToolContext['input']>> = {},
): ToolContext => ({
  input: {
    id: uri,
    uri,
    name: uri.split('/').pop()!,
    extension: uri.split('.').pop()!,
    mime: 'image/jpeg',
    mediaKind: 'image',
    sizeBytes: 1000,
    ...extra,
  },
});

beforeEach(() => mockFiles.clear());

describe('useImagePixelSize (MA96)', () => {
  it('reads a PNG header on the first render, with no probe', async () => {
    mockFiles.set('file:///a.png', pngHeader(480, 360));
    await render(<Probe uri="file:///a.png" />);
    expect(screen.getByTestId('size')).toHaveTextContent('480x360');
    expect(screen.queryByTestId('image-size-probe')).toBeNull();
  });

  it('applies the JPEG EXIF rotation (orientation 6 swaps width and height)', async () => {
    mockFiles.set('file:///r.jpg', jpegHeader(4000, 3000, 6));
    await render(<Probe uri="file:///r.jpg" />);
    expect(screen.getByTestId('size')).toHaveTextContent('3000x4000');
  });

  it('falls back to a full-size probe for an unknown format, then drops it', async () => {
    mockFiles.set('file:///h.heic', new Uint8Array(64));
    await render(<Probe uri="file:///h.heic" />);
    const probe = screen.getByTestId('image-size-probe');
    expect(probe.props.allowDownscaling).toBe(false);
    expect(screen.getByTestId('size')).toHaveTextContent('none');
    await fireEvent(probe, 'onLoad', { source: { width: 4032, height: 3024 } });
    expect(screen.getByTestId('size')).toHaveTextContent('4032x3024');
    expect(screen.queryByTestId('image-size-probe')).toBeNull();
  });

  it('measures again when another photo is picked', async () => {
    mockFiles.set('file:///a.png', pngHeader(480, 360));
    mockFiles.set('file:///b.png', pngHeader(1920, 1080));
    const r = await render(<Probe uri="file:///a.png" />);
    await r.rerender(<Probe uri="file:///b.png" />);
    expect(screen.getByTestId('size')).toHaveTextContent('1920x1080');
  });

  it('a probe answer for an old photo is not used for a new one', async () => {
    const r = await render(<Probe uri="file:///x.heic" />);
    await fireEvent(screen.getByTestId('image-size-probe'), 'onLoad', {
      source: { width: 100, height: 50 },
    });
    await r.rerender(<Probe uri="file:///y.heic" />);
    expect(screen.getByTestId('size')).toHaveTextContent('none');
    expect(screen.getByTestId('image-size-probe')).toBeTruthy();
  });

  it('nothing without a uri; headerSizeOf / fileHeaderSize never throw', async () => {
    await render(<Probe />);
    expect(screen.getByTestId('size')).toHaveTextContent('none');
    expect(screen.queryByTestId('image-size-probe')).toBeNull();
    expect(fileHeaderSize('file:///missing.png')).toBeNull();
    const close = jest.fn();
    expect(
      headerSizeOf({ open: () => ({ readBytes: () => pngHeader(7, 9), close }) } as never),
    ).toEqual({
      width: 7,
      height: 9,
    });
    expect(close).toHaveBeenCalled();
  });
});

describe('forms read the real size (MA96)', () => {
  const wrap = (ui: React.ReactElement) =>
    render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);

  it('crop: the editor gets the header size, never the downsampled decode or the picker size', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ImageCropForm } = require('@/tools/forms/image/ImageCropForm');
    mockFiles.set('file:///p.png', pngHeader(480, 360));
    const value: CropForm = cropDefaults;
    await wrap(
      <ImageCropForm
        value={value}
        onChange={jest.fn()}
        ctx={ctxFor('file:///p.png', { width: 4, height: 3 })}
      />,
    );
    expect(screen.getByTestId('crop-editor')).toHaveTextContent('480x360');
    expect(screen.queryByTestId('image-size-probe')).toBeNull();
  });

  it('crop: a HEIC uses the picker size until the full-size probe answers', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ImageCropForm } = require('@/tools/forms/image/ImageCropForm');
    await wrap(
      <ImageCropForm
        value={cropDefaults}
        onChange={jest.fn()}
        ctx={ctxFor('file:///p.heic', { width: 3024, height: 4032 })}
      />,
    );
    expect(screen.getByTestId('crop-editor')).toHaveTextContent('3024x4032');
    const probe = screen.getByTestId('image-size-probe');
    expect(probe.props.allowDownscaling).toBe(false);
    await fireEvent(probe, 'onLoad', { source: { width: 4032, height: 3024 } });
    expect(screen.getByTestId('crop-editor')).toHaveTextContent('4032x3024');
  });

  it('remove object: the drawer aspect is the header size (16:9), not a rounded decode', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { RemoveObjectForm } = require('@/tools/forms/ai/ImageAiForms');
    mockFiles.set('file:///w.png', pngHeader(1920, 1080));
    const value: RemoveObjectState = removeObjectDefaults;
    await wrap(
      <RemoveObjectForm value={value} onChange={jest.fn()} ctx={ctxFor('file:///w.png')} />,
    );
    expect(screen.getByTestId('rect-drawer')).toHaveTextContent((1920 / 1080).toFixed(4));
  });

  it('restore: the size follows the file picked now, and a crop from the old photo is dropped', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ImageRestoreForm } = require('@/tools/forms/ai/RestoreForms');
    mockFiles.set('file:///a.png', pngHeader(480, 360));
    mockFiles.set('file:///b.png', pngHeader(1200, 800));
    const caps: ImageRestoreCapabilities = {
      enabled: true,
      maxSourceWidth: 0,
      maxSourceHeight: 0,
      maxUploadSizeBytes: 0,
      maxOutputPixels: 0,
      maxOutputs: 0,
      chainSupported: false,
      models: [],
    };
    let state: ImageRestoreFormState = imageRestoreDefaults;
    const onChange = jest.fn((next: ImageRestoreFormState) => {
      state = next;
    });
    const ctx = (uri: string): ToolContext => ({ ...ctxFor(uri), caps: { imageRestore: caps } });
    const ui = (uri: string) => (
      <I18nextProvider i18n={i18n}>
        <ImageRestoreForm value={state} onChange={onChange} ctx={ctx(uri)} />
      </I18nextProvider>
    );
    const r = await render(ui('file:///a.png'));
    expect(state.imageSize).toEqual({ width: 480, height: 360 });
    await r.rerender(ui('file:///a.png'));
    expect(screen.getByTestId('restore-crop-readout')).toHaveTextContent(/480×360/);

    state = { ...state, crop: { x: 0, y: 0, width: 100, height: 100 } };
    await r.rerender(ui('file:///b.png'));
    expect(state.imageSize).toEqual({ width: 1200, height: 800 });
    expect(state.crop).toBeNull();
    await r.rerender(ui('file:///b.png'));
    expect(screen.getByTestId('restore-crop-readout')).toHaveTextContent(/1200×800/);
  });
});
