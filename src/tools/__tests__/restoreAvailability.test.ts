import { TOOL_BY_ID } from '../registry';
import { isRestoreRunnable, isToolAvailable } from '../availability';

const video = TOOL_BY_ID.get('video-restore')!;
const image = TOOL_BY_ID.get('image-restore')!;
const gate = (enabled: boolean, ...available: boolean[]) => ({
  enabled,
  models: available.map((a) => ({ available: a })),
});

describe('restoration capability gate (MA29 decision 2, on availability.ts)', () => {
  it('rows carry their capability', () => {
    expect(video.capability).toBe('videoRestore');
    expect(image.capability).toBe('imageRestore');
  });

  it('hidden while loading or after a failed call (503 = not configured)', () => {
    expect(isToolAvailable(video, {})).toBe(false);
    expect(isToolAvailable(image, {})).toBe(false);
  });

  it('hidden when enabled is false or every model is unavailable', () => {
    expect(isToolAvailable(video, { videoRestore: gate(false, true) })).toBe(false);
    expect(isToolAvailable(video, { videoRestore: gate(true, false, false) })).toBe(false);
    expect(isToolAvailable(image, { imageRestore: gate(true) })).toBe(false);
  });

  it('shown when enabled with at least one model available; each row reads its own answer', () => {
    expect(isToolAvailable(video, { videoRestore: gate(true, false, true) })).toBe(true);
    expect(isToolAvailable(image, { imageRestore: gate(true, true) })).toBe(true);
    expect(isToolAvailable(image, { videoRestore: gate(true, true) })).toBe(false);
    expect(isRestoreRunnable(undefined)).toBe(false);
  });

  it('other rows are untouched by the restoration answers', () => {
    expect(isToolAvailable(TOOL_BY_ID.get('image-convert')!, {})).toBe(true);
  });
});
