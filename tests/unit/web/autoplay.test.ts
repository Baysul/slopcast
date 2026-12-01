import assert from 'node:assert/strict';

import { test } from 'vite-plus/test';

import { playWithMuteFallback } from '../../../apps/web/src/lib/autoplay.ts';

const element = (...outcomes: (DOMException | null)[]) => {
  const video = {
    muted: false,
    play: async (): Promise<void> => {
      const outcome = outcomes.shift() ?? null;
      if (outcome) {
        throw outcome;
      }
    },
  };
  return video;
};

test('playback that starts needs no gesture and keeps audio', async () => {
  const video = element(null);
  assert.equal(await playWithMuteFallback(video), false);
  assert.equal(video.muted, false);
});

test('an autoplay block mutes and asks for a gesture', async () => {
  const video = element(new DOMException('blocked', 'NotAllowedError'), null);
  assert.equal(await playWithMuteFallback(video), true);
  assert.equal(video.muted, true);
});

// The spectator page hands the player a new MediaStream whenever tracks change. Setting srcObject
// Aborts the previous play() with AbortError; that is not an autoplay block and must not mute the
// Element, which by then plays the new stream.
test('a play() superseded by a new stream leaves audio alone', async () => {
  const video = element(new DOMException('interrupted by a new load request', 'AbortError'), null);
  assert.equal(await playWithMuteFallback(video), null);
  assert.equal(video.muted, false);
});
