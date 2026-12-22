import { ReplayMediaBuffer } from './replay-media-buffer';
import type { BufferedRange } from './replay-media-buffer';
import { createBrowserReplayOwnership } from './replay-ownership';
import type { ReplayOwnership, ReplayOwnershipState } from './replay-ownership';

export const REPLAY_DEFAULT_SECONDS = 120;
export const REPLAY_MAX_SECONDS = 300;
export const REPLAY_STEP_SECONDS = 30;
export const REPLAY_LIVE_TOLERANCE_SECONDS = 2;

const REPLAY_PREFERENCE_KEY = 'slopcast.replayWindowSeconds';
// Older versions also wrote every replay chunk here but never read them back.
const LEGACY_REPLAY_DATABASE = 'slopcast-viewer-replay';
const RECORDING_CHUNK_MS = 2000;
const RECORDING_CHUNK_SECONDS = RECORDING_CHUNK_MS / 1000;
const THUMBNAIL_INTERVAL_SECONDS = 5;
const THUMBNAIL_WIDTH = 256;
const THUMBNAIL_HEIGHT = 144;
const THUMBNAIL_QUALITY = 0.75;

export type ReplayAvailability = 'checking' | 'available' | 'blocked' | 'unavailable';
export type ReplayMode = 'live' | 'replay';

export interface ReplayThumbnail {
  mediaTime: number;
  url: string;
}

export interface ViewerReplaySnapshot {
  availability: ReplayAvailability;
  unavailableReason: string | null;
  mode: ReplayMode;
  windowSeconds: number;
  effectiveWindowSeconds: number;
  range: BufferedRange | null;
  position: number;
  isShareEnded: boolean;
  limitationReason: string | null;
  announcement: string | null;
  preview: ReplayThumbnail | null;
}

const sanitizeWindowSeconds = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const stepped = Math.round(value / REPLAY_STEP_SECONDS) * REPLAY_STEP_SECONDS;
  return Math.min(REPLAY_MAX_SECONDS, Math.max(REPLAY_STEP_SECONDS, stepped));
};

export const readReplayWindowSeconds = (): number => {
  try {
    const stored = window.localStorage.getItem(REPLAY_PREFERENCE_KEY);
    if (stored === null) {
      return REPLAY_DEFAULT_SECONDS;
    }

    const windowSeconds = sanitizeWindowSeconds(Number(stored));
    return windowSeconds > 0 ? windowSeconds : REPLAY_DEFAULT_SECONDS;
  } catch (error) {
    console.info('[Replay] Saved replay preference is unavailable; using two minutes:', error);
    return REPLAY_DEFAULT_SECONDS;
  }
};

const saveReplayWindowSeconds = (value: number): void => {
  if (value <= 0) {
    return;
  }

  try {
    window.localStorage.setItem(REPLAY_PREFERENCE_KEY, String(value));
  } catch (error) {
    console.info('[Replay] Replay preference could not be saved:', error);
  }
};

const recordingMimeTypes = (hasAudio: boolean): string[] => {
  if (hasAudio) {
    return ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'];
  }

  return ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/mp4;codecs=avc1.42E01E'];
};

const findReplayMimeType = (stream: MediaStream): string | null => {
  const hasAudio = stream.getAudioTracks().length > 0;
  for (const mimeType of recordingMimeTypes(hasAudio)) {
    if (MediaRecorder.isTypeSupported(mimeType) && MediaSource.isTypeSupported(mimeType)) {
      return mimeType;
    }
  }

  return null;
};

// Codecs that can be stored as received, in a container MediaSource can play.
const KEEPABLE_VIDEO = /^video\/(?:vp8|vp9|av1)$/iu;
// Re-encoding a track after storing it as received can stall live playback in Chromium.
const keptTracks = new WeakSet<MediaStreamTrack>();

// The type of an unmodified recording as MediaSource spells it, or null if it can't be replayed.
const replayableMimeType = (recordedType: string): string | null => {
  const mimeType = recordedType.replace(/\bav01\b(?!\.)/u, 'av01.0.13M.08');
  return mimeType.startsWith('video/webm') && MediaSource.isTypeSupported(mimeType) ? mimeType : null;
};

const replaySupportFailure = (stream: MediaStream): string | null => {
  if (!('MediaRecorder' in window)) {
    return 'MediaRecorder is unavailable';
  }
  if (!('MediaSource' in window)) {
    return 'MediaSource is unavailable';
  }
  const mimeType = findReplayMimeType(stream);
  if (mimeType === null || mimeType === '') {
    return 'No recording format is supported by both MediaRecorder and MediaSource';
  }

  return null;
};

let legacyReplaysDiscarded = false;
const discardLegacyReplays = (): void => {
  if (legacyReplaysDiscarded) {
    return;
  }
  legacyReplaysDiscarded = true;
  try {
    indexedDB.deleteDatabase(LEGACY_REPLAY_DATABASE);
  } catch (error) {
    console.info('[Replay] Old replay storage could not be removed:', error);
  }
};

const createThumbnailBlob = async (video: HTMLVideoElement): Promise<Blob> => {
  if (video.videoWidth === 0 || video.videoHeight === 0) {
    throw new Error('The live video has no decoded frame for a replay thumbnail');
  }

  const scale = Math.min(THUMBNAIL_WIDTH / video.videoWidth, THUMBNAIL_HEIGHT / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const x = (THUMBNAIL_WIDTH - width) / 2;
  const y = (THUMBNAIL_HEIGHT - height) / 2;

  if ('OffscreenCanvas' in window) {
    const canvas = new OffscreenCanvas(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      throw new Error('The browser could not create a thumbnail canvas');
    }

    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.fillStyle = '#000';
    context.fillRect(0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
    context.drawImage(video, x, y, width, height);

    const blob = await canvas.convertToBlob({ quality: THUMBNAIL_QUALITY, type: 'image/jpeg' });
    return blob;
  }

  const canvas = document.createElement('canvas');
  canvas.width = THUMBNAIL_WIDTH;
  canvas.height = THUMBNAIL_HEIGHT;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) {
    throw new Error('The browser could not create a thumbnail canvas');
  }

  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.fillStyle = '#000';
  context.fillRect(0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
  context.drawImage(video, x, y, width, height);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (encodedBlob) => {
        if (encodedBlob) {
          resolve(encodedBlob);
          return;
        }
        reject(new Error('The browser could not encode a replay thumbnail'));
      },
      'image/jpeg',
      THUMBNAIL_QUALITY,
    );
  });
  return blob;
};

const createInitialSnapshot = (windowSeconds: number): ViewerReplaySnapshot => ({
  announcement: null,
  availability: 'checking',
  effectiveWindowSeconds: windowSeconds,
  isShareEnded: false,
  limitationReason: null,
  mode: 'live',
  position: 0,
  preview: null,
  range: null,
  unavailableReason: null,
  windowSeconds,
});

export class ViewerReplay {
  private snapshot: ViewerReplaySnapshot;
  private stream: MediaStream | null = null;
  private videoMimeType: string | null = null;
  private recorder: MediaRecorder | null = null;
  private mediaBuffer: ReplayMediaBuffer | null = null;
  private thumbnailEpoch = 0;
  private thumbnailCaptureEpoch: number | null = null;
  private thumbnailCaptureFailed = false;
  private lastThumbnailAt = 0;
  private thumbnails: ReplayThumbnail[] = [];
  private writeQueue: Promise<void> = Promise.resolve();
  private generation = 0;
  private readonly states = new Set<'destroyed' | 'ending'>();
  private readonly ownership: ReplayOwnership;
  private readonly replayVideo: HTMLVideoElement;
  private readonly thumbnailVideo: HTMLVideoElement;
  private readonly onChange: (snapshot: ViewerReplaySnapshot) => void;

  constructor(
    replayVideo: HTMLVideoElement,
    thumbnailVideo: HTMLVideoElement,
    windowSeconds: number,
    onChange: (snapshot: ViewerReplaySnapshot) => void,
  ) {
    this.replayVideo = replayVideo;
    this.thumbnailVideo = thumbnailVideo;
    this.onChange = onChange;
    this.snapshot = createInitialSnapshot(sanitizeWindowSeconds(windowSeconds));
    this.ownership = createBrowserReplayOwnership(this.handleOwnershipChange);
    this.replayVideo.addEventListener('timeupdate', this.handleReplayTimeUpdate);
    this.replayVideo.addEventListener('ended', this.handleReplayEnded);
  }

  getSnapshot(): ViewerReplaySnapshot {
    return this.snapshot;
  }

  async startShare(stream: MediaStream, videoMimeType: string | null): Promise<void> {
    const generation = ++this.generation;
    this.videoMimeType = videoMimeType;
    this.stream = stream;
    this.states.delete('ending');
    this.update({
      announcement: null,
      availability: 'checking',
      effectiveWindowSeconds: this.snapshot.windowSeconds,
      isShareEnded: false,
      limitationReason: null,
      mode: 'live',
      position: 0,
      preview: null,
      range: null,
      unavailableReason: null,
    });

    this.clearSession();
    if (this.states.has('destroyed') || generation !== this.generation) {
      return;
    }
    this.stream = stream;

    const failure = replaySupportFailure(stream);
    if (failure !== null && failure !== '') {
      this.markUnavailable(failure);
      return;
    }
    if (this.snapshot.windowSeconds === 0) {
      this.update({ availability: 'available', unavailableReason: null });
      return;
    }

    const ownershipState = this.ownership.getState();
    if (ownershipState.status === 'unsupported' || ownershipState.status === 'failed') {
      this.markUnavailable(ownershipState.reason);
      return;
    }
    if (ownershipState.status === 'owned') {
      this.update({ availability: 'available', unavailableReason: null });
      await this.beginRecording(generation);
      return;
    }

    this.ownership.claim();
  }

  endShare(): void {
    if (this.states.has('ending') || this.snapshot.isShareEnded) {
      return;
    }

    this.states.add('ending');
    this.stream = null;

    if (this.recorder?.state === 'recording') {
      this.recorder.stop();
      return;
    }

    this.finishShare();
  }

  setWindowSeconds(value: number): void {
    const windowSeconds = sanitizeWindowSeconds(value);
    saveReplayWindowSeconds(windowSeconds);
    this.update({
      effectiveWindowSeconds: windowSeconds,
      limitationReason: null,
      windowSeconds,
    });

    if (windowSeconds === 0) {
      this.stopRecording();
      this.mediaBuffer?.destroy();
      this.mediaBuffer = null;
      this.resetThumbnailCapture();
      this.releaseThumbnails();
      this.ownership.release();
      this.update({
        availability: 'available',
        mode: 'live',
        position: 0,
        preview: null,
        range: null,
        unavailableReason: null,
      });
      return;
    }

    this.mediaBuffer?.setWindowSeconds(windowSeconds);
    this.pruneToWindow();
    if (this.stream && !this.recorder) {
      const ownershipState = this.ownership.getState();
      if (ownershipState.status === 'owned') {
        const { generation } = this;
        this.beginRecording(generation).catch((error) => {
          this.markUnavailable(error instanceof Error ? error.message : 'Replay recording failed');
        });
        return;
      }
      this.ownership.claim();
    }
  }

  seek(mediaTime: number, shouldPlay: boolean): void {
    const { range } = this.snapshot;
    if (!range) {
      return;
    }

    const clampedTime = Math.min(range.end, Math.max(range.start, mediaTime));
    this.replayVideo.currentTime = clampedTime;
    this.update({ announcement: null, mode: 'replay', position: clampedTime });
    if (shouldPlay) {
      this.playReplay();
      return;
    }
    this.replayVideo.pause();
  }

  goLive(): void {
    const { range } = this.snapshot;
    const position = range ? range.end : 0;

    this.replayVideo.pause();
    this.update({
      announcement: null,
      mode: 'live',
      position,
      preview: null,
    });
  }

  playReplay(): void {
    const { range } = this.snapshot;
    if (!range) {
      return;
    }

    if (this.replayVideo.currentTime < range.start) {
      this.replayVideo.currentTime = range.start;
      this.update({
        announcement: 'Replay window advanced to the oldest available moment',
        position: range.start,
      });
    }
    this.replayVideo.play().catch((error) => {
      console.warn('[Replay] Buffered playback could not start:', error);
    });
  }

  pauseReplay(): void {
    this.replayVideo.pause();
  }

  preview(mediaTime: number | null): void {
    if (mediaTime === null || this.thumbnails.length === 0) {
      if (this.snapshot.preview) {
        this.update({ preview: null });
      }
      return;
    }

    let [nearest] = this.thumbnails;
    for (const thumbnail of this.thumbnails) {
      if (!nearest || Math.abs(thumbnail.mediaTime - mediaTime) < Math.abs(nearest.mediaTime - mediaTime)) {
        nearest = thumbnail;
      }
    }
    if (this.snapshot.preview === nearest) {
      return;
    }

    this.update({ preview: nearest ?? null });
  }

  clearAnnouncement(): void {
    if (this.snapshot.announcement !== null && this.snapshot.announcement !== '') {
      this.update({ announcement: null });
    }
  }

  destroy(): void {
    if (this.states.has('destroyed')) {
      return;
    }

    this.states.add('destroyed');
    this.generation += 1;
    this.stopRecording();
    this.mediaBuffer?.destroy();
    this.mediaBuffer = null;
    this.replayVideo.removeEventListener('timeupdate', this.handleReplayTimeUpdate);
    this.replayVideo.removeEventListener('ended', this.handleReplayEnded);
    this.resetThumbnailCapture();
    this.releaseThumbnails();
    this.ownership.destroy();
  }

  private async beginRecording(generation: number): Promise<void> {
    const { stream } = this;
    if (
      !stream ||
      this.states.has('destroyed') ||
      generation !== this.generation ||
      this.snapshot.windowSeconds === 0
    ) {
      return;
    }

    discardLegacyReplays();
    this.resetThumbnailCapture();

    const [track] = stream.getVideoTracks();
    if (this.videoMimeType === null || !KEEPABLE_VIDEO.test(this.videoMimeType)) {
      if (track && keptTracks.has(track)) {
        this.markUnavailable('The stream changed video format. Reload the page to use replay again.');
        return;
      }
      this.startReencoding(stream);
      return;
    }

    // Asked for no type, Chromium keeps the received video as it is. Re-encoding it takes most of a
    // CPU core. The exact type is only known once recording starts.
    if (track) {
      keptTracks.add(track);
    }
    const recorder = this.startRecorder(stream);
    recorder?.addEventListener(
      'start',
      () => {
        if (this.recorder !== recorder) {
          return;
        }
        const mimeType = replayableMimeType(recorder.mimeType);
        if (mimeType === null) {
          this.stopRecording();
          this.startReencoding(stream);
          return;
        }
        this.openMediaBuffer(mimeType);
      },
      { once: true },
    );
  }

  private startReencoding(stream: MediaStream): void {
    const mimeType = findReplayMimeType(stream);
    if (mimeType === null || mimeType === '') {
      this.markUnavailable('No recording format is supported by both MediaRecorder and MediaSource');
      return;
    }

    this.openMediaBuffer(mimeType);
    this.startRecorder(stream, { mimeType });
  }

  private openMediaBuffer(mimeType: string): void {
    this.mediaBuffer = new ReplayMediaBuffer({
      mimeType,
      onFailure: this.handleMediaBufferFailure,
      onRangeChange: this.handleRangeChange,
      onStoragePressure: this.reduceEffectiveWindow,
      video: this.replayVideo,
      windowSeconds: this.snapshot.effectiveWindowSeconds,
    });
  }

  private startRecorder(stream: MediaStream, options?: MediaRecorderOptions): MediaRecorder | null {
    try {
      const recorder = new MediaRecorder(stream, options);
      recorder.addEventListener('dataavailable', this.handleRecordedData);
      recorder.addEventListener('error', this.handleRecorderError);
      recorder.addEventListener('stop', this.handleRecorderStop);
      recorder.start(RECORDING_CHUNK_MS);
      this.recorder = recorder;
      return recorder;
    } catch (error) {
      this.markUnavailable(
        `MediaRecorder initialization failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private readonly handleRecordedData = (event: BlobEvent): void => {
    if (event.data.size === 0 || this.states.has('destroyed')) {
      return;
    }

    const blob = event.data;
    const { generation } = this;
    this.writeQueue = this.writeQueue
      .then(async () => {
        if (generation !== this.generation) {
          return;
        }
        await this.appendChunk(blob);
      })
      .catch((error) => {
        if (generation !== this.generation) {
          return;
        }
        this.markUnavailable(error instanceof Error ? error.message : 'Replay chunk processing failed');
      });
  };

  private readonly handleRecorderError = (event: Event): void => {
    // SAFETY: MediaRecorder error events carry the DOMException that stopped recording.
    const recorderError = (event as Event & { error?: DOMException }).error;
    const isTrackChange =
      recorderError?.name === 'InvalidModificationError' ||
      recorderError?.message.includes('Tracks in MediaStream') === true;
    if (isTrackChange) {
      this.states.add('ending');
      this.stream = null;
      return;
    }

    const detail = recorderError?.message ?? 'unknown recording error';
    this.markUnavailable(`MediaRecorder failed: ${detail}`);
  };

  private readonly handleRecorderStop = (): void => {
    this.writeQueue
      .then(() => {
        if (this.states.has('ending')) {
          this.finishShare();
        }
      })
      .catch((error) => {
        this.markUnavailable(error instanceof Error ? error.message : 'Replay finalization failed');
      });
  };

  private async appendChunk(blob: Blob): Promise<void> {
    const { mediaBuffer } = this;
    if (!mediaBuffer) {
      return;
    }

    await mediaBuffer.append(blob);
    const range = mediaBuffer.getRange();
    if (!range) {
      return;
    }

    this.captureThumbnail(range.end, range.start);
    this.pruneThumbnails(range.start);
  }

  private readonly handleRangeChange = (range: BufferedRange | null): void => {
    let { position } = this.snapshot;
    if (this.snapshot.mode === 'live') {
      position = range ? range.end : 0;
    }
    if (
      range &&
      this.snapshot.mode === 'replay' &&
      !this.replayVideo.paused &&
      this.replayVideo.currentTime < range.start
    ) {
      this.replayVideo.currentTime = range.start;
      this.update({
        announcement: 'Replay window advanced to the oldest available moment',
        position: range.start,
        range,
      });
      return;
    }
    this.update({ position, range });
  };

  private readonly reduceEffectiveWindow = (): number | null => {
    const current = this.snapshot.effectiveWindowSeconds;
    if (current <= RECORDING_CHUNK_SECONDS) {
      return null;
    }

    const next = Math.max(RECORDING_CHUNK_SECONDS, current - REPLAY_STEP_SECONDS);
    this.update({
      effectiveWindowSeconds: next,
      limitationReason: `Storage pressure limited replay to ${Math.round(next)} seconds`,
    });
    this.mediaBuffer?.setWindowSeconds(next);

    return next;
  };

  private readonly handleMediaBufferFailure = (error: Error): void => {
    this.markUnavailable(`Seekable replay failed: ${error.message}`);
  };

  private readonly handleReplayTimeUpdate = (): void => {
    if (this.snapshot.mode !== 'replay') {
      return;
    }
    this.update({ position: this.replayVideo.currentTime });
  };

  private readonly handleReplayEnded = (): void => {
    if (this.snapshot.isShareEnded) {
      this.replayVideo.pause();
      return;
    }
    this.goLive();
  };

  private resetThumbnailCapture(): void {
    this.thumbnailEpoch += 1;
    this.thumbnailCaptureEpoch = null;
    this.thumbnailCaptureFailed = false;
    this.lastThumbnailAt = 0;
  }

  private captureThumbnail(mediaTime: number, cutoff: number): void {
    const video = this.thumbnailVideo;
    const { thumbnailEpoch } = this;
    if (this.thumbnailCaptureEpoch === thumbnailEpoch || this.thumbnailCaptureFailed) {
      return;
    }
    if (this.lastThumbnailAt > 0 && mediaTime - this.lastThumbnailAt < THUMBNAIL_INTERVAL_SECONDS) {
      return;
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth === 0 || video.videoHeight === 0) {
      return;
    }

    this.thumbnailCaptureEpoch = thumbnailEpoch;
    this.lastThumbnailAt = mediaTime;
    createThumbnailBlob(video)
      .then((blob) => {
        if (this.states.has('destroyed') || thumbnailEpoch !== this.thumbnailEpoch) {
          return;
        }

        this.thumbnails.push({ mediaTime, url: URL.createObjectURL(blob) });
        this.pruneThumbnails(cutoff);
      })
      .catch((error) => {
        if (this.states.has('destroyed') || thumbnailEpoch !== this.thumbnailEpoch) {
          return;
        }

        this.thumbnailCaptureFailed = true;
        console.info('[Replay] Thumbnail generation unavailable; using timestamp previews:', error);
      })
      .finally(() => {
        if (this.thumbnailCaptureEpoch === thumbnailEpoch) {
          this.thumbnailCaptureEpoch = null;
        }
      });
  }

  private pruneToWindow(): void {
    const { range } = this.snapshot;
    if (!range || this.snapshot.effectiveWindowSeconds <= 0) {
      return;
    }

    this.pruneThumbnails(Math.max(0, range.end - this.snapshot.effectiveWindowSeconds));
  }

  private pruneThumbnails(cutoff: number): void {
    const retained: ReplayThumbnail[] = [];
    let shouldClearPreview = false;
    for (const thumbnail of this.thumbnails) {
      if (thumbnail.mediaTime < cutoff) {
        shouldClearPreview ||= this.snapshot.preview === thumbnail;
        URL.revokeObjectURL(thumbnail.url);
      } else {
        retained.push(thumbnail);
      }
    }
    this.thumbnails = retained;
    if (shouldClearPreview) {
      this.update({ preview: null });
    }
  }

  private finishShare(): void {
    this.states.delete('ending');
    const { range } = this.snapshot;
    if (!range) {
      this.ownership.release();
      this.update({ availability: 'available', isShareEnded: true, mode: 'live' });
      return;
    }

    const finalPosition = Math.max(range.start, range.end - 0.05);
    this.replayVideo.currentTime = finalPosition;
    this.replayVideo.pause();
    this.update({
      announcement: 'Stream ended. Replay remains available.',
      isShareEnded: true,
      mode: 'replay',
      position: finalPosition,
    });
  }

  private stopRecording(): void {
    const { recorder } = this;
    this.recorder = null;
    if (!recorder) {
      return;
    }

    recorder.removeEventListener('dataavailable', this.handleRecordedData);
    recorder.removeEventListener('error', this.handleRecorderError);
    recorder.removeEventListener('stop', this.handleRecorderStop);
    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
  }

  private markUnavailable(reason: string): void {
    if (this.snapshot.availability === 'unavailable' && this.snapshot.unavailableReason === reason) {
      return;
    }

    console.info(`[Replay] Unavailable: ${reason}`);
    this.stopRecording();
    this.mediaBuffer?.destroy();
    this.mediaBuffer = null;
    this.resetThumbnailCapture();
    this.releaseThumbnails();
    this.ownership.release();
    this.update({
      availability: 'unavailable',
      limitationReason: null,
      mode: 'live',
      position: 0,
      preview: null,
      range: null,
      unavailableReason: reason,
    });
  }

  private releaseThumbnails(): void {
    for (const thumbnail of this.thumbnails) {
      URL.revokeObjectURL(thumbnail.url);
    }
    this.thumbnails = [];
  }

  private readonly handleOwnershipChange = (state: ReplayOwnershipState): void => {
    if (this.states.has('destroyed')) {
      return;
    }
    if (state.status === 'waiting') {
      this.update({ availability: 'blocked', unavailableReason: null });
      return;
    }
    if (state.status === 'owned') {
      this.update({ availability: 'available', unavailableReason: null });
      if (!this.stream || this.snapshot.windowSeconds === 0 || this.recorder) {
        return;
      }

      const { generation } = this;
      this.beginRecording(generation).catch((error) => {
        this.markUnavailable(error instanceof Error ? error.message : 'Replay recording failed');
      });
      return;
    }
    if (state.status === 'unsupported' || state.status === 'failed') {
      this.markUnavailable(state.reason);
    }
  };

  private clearSession(): void {
    this.stopRecording();
    this.mediaBuffer?.destroy();
    this.mediaBuffer = null;
    this.replayVideo.pause();
    this.resetThumbnailCapture();
    this.releaseThumbnails();

    this.writeQueue = Promise.resolve();
  }

  private update(changes: Partial<ViewerReplaySnapshot>): void {
    this.snapshot = { ...this.snapshot, ...changes };
    this.onChange(this.snapshot);
  }
}
