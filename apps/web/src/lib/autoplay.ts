interface PlayableElement {
  muted: boolean;
  play: () => Promise<void>;
}

const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === 'AbortError';

// Starts playback, muting only when the browser's autoplay policy demands it. Resolves to whether
// The viewer must click to hear audio, or null when a new source (srcObject) superseded this
// Attempt: that rejects with AbortError, is not an autoplay block, and must not mute the element.
export const playWithMuteFallback = async (video: PlayableElement): Promise<boolean | null> => {
  try {
    await video.play();
    return false;
  } catch (error) {
    if (isAbort(error)) {
      return null;
    }
    video.muted = true;
    try {
      await video.play();
      return true;
    } catch (retryError) {
      return isAbort(retryError) ? null : true;
    }
  }
};
