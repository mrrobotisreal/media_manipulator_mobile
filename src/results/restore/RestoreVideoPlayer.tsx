/* eslint-disable react-hooks/immutability -- the expo-video player is mutated by design (seek on source switch), as in TrimRangeScrubber. */
import { useEvent } from 'expo';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useEffect, useRef } from 'react';
import { View } from 'react-native';

/**
 * One expo-video player for every restoration output (MA29 decision 6). Switching chips replaces the
 * source and seeks back to where the previous output was, so flipping Original <-> a model is a cheap
 * "toggle compare" on the same moment (side-by-side video stays out of scope).
 */
export function RestoreVideoPlayer({
  source,
  onReady,
  onError,
}: {
  source: { uri: string; headers?: Record<string, string> };
  onReady: () => void;
  onError: () => void;
}) {
  const player = useVideoPlayer(null, (p) => {
    p.loop = true;
    p.timeUpdateEventInterval = 0.25;
  });
  const pending = useRef<{ at: number; play: boolean } | null>(null);
  const key = `${source.uri}`;
  const status = useEvent(player, 'statusChange', { status: player.status });

  useEffect(() => {
    // Remember the moment (and play state) of the output being left.
    const at = Number.isFinite(player.currentTime) ? player.currentTime : 0;
    pending.current = { at, play: player.playing };
    void player.replaceAsync({ uri: source.uri, headers: source.headers }).catch(() => onError());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (status.status === 'error') onError();
    if (status.status !== 'readyToPlay') return;
    const p = pending.current;
    if (p) {
      pending.current = null;
      if (p.at > 0) player.currentTime = Math.min(p.at, Math.max(0, player.duration - 0.05));
      if (p.play) player.play();
    }
    onReady();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.status]);

  return (
    <View testID="restore-video-player">
      <VideoView
        player={player}
        nativeControls
        fullscreenOptions={{ enable: true }}
        contentFit="contain"
        style={{ width: '100%', aspectRatio: 16 / 9, borderRadius: 8 }}
      />
    </View>
  );
}
