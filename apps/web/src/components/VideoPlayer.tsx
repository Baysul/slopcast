import {
  AlertTriangle,
  Maximize,
  Minimize,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Settings2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { playWithMuteFallback } from '../lib/autoplay';
import { AudioVisualizer, unlockAudioContexts } from './AudioVisualizer';
import { REPLAY_BLOCKED_MESSAGE } from './replay/replay-ownership';
import { useViewerReplay } from './replay/use-viewer-replay';
import type { UseViewerReplayResult } from './replay/use-viewer-replay';
import { REPLAY_LIVE_TOLERANCE_SECONDS, REPLAY_MAX_SECONDS, REPLAY_STEP_SECONDS } from './replay/viewer-replay';
import type { ViewerReplaySnapshot } from './replay/viewer-replay';
import { SpectatorTelemetryBar, computeTelemetry, createStatsPrev } from './SpectatorTelemetryBar';
import type { SpectatorTelemetry } from './SpectatorTelemetryBar';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { Slider } from './ui/slider';
import { Switch } from './ui/switch';

interface VideoPlayerProps {
  mediaStream: MediaStream | null;
  isLive: boolean;
  statusText?: string;
  onResync?: () => void;
  fullBleed?: boolean;
  getStatsFn?: () => Promise<RTCStatsReport | null>;
  getVideoMimeType?: (stream: MediaStream) => string | null;
  decoderStalled?: boolean;
  stalledCodec?: string | null;
  isFullscreen?: boolean;
  showControls?: boolean;
  onControlsActivity?: () => void;
  onPausedChange?: (isPaused: boolean) => void;
}

const STATS_POLL_MS = 2000;
const MAX_PRESENTATION_TRACE_FRAMES = 20_000;
// Telemetry starts hidden on every visit. The toggle only lasts for this tab (reloads included).
const TELEMETRY_VISIBILITY_STORAGE_KEY = 'slopcast:spectator-telemetry-visible';

const readTelemetryVisibility = (): boolean => {
  try {
    // Earlier versions kept the toggle in localStorage, so one opt-in turned it on for good.
    window.localStorage.removeItem(TELEMETRY_VISIBILITY_STORAGE_KEY);
    return window.sessionStorage.getItem(TELEMETRY_VISIBILITY_STORAGE_KEY) === 'true';
  } catch (error) {
    console.warn('[VideoPlayer] Could not read the telemetry preference:', error);
    return false;
  }
};

const saveTelemetryVisibility = (isVisible: boolean): void => {
  try {
    window.sessionStorage.setItem(TELEMETRY_VISIBILITY_STORAGE_KEY, String(isVisible));
  } catch (error) {
    console.warn('[VideoPlayer] Could not save the telemetry preference:', error);
  }
};

interface PresentationFrame {
  callbackTime: number;
  callbackGap: number | null;
  mediaTime: number;
  mediaTimeGap: number | null;
  presentationTime: number;
  presentationGap: number | null;
  expectedDisplayTime: number;
  expectedDisplayLead: number;
  presentedFrames: number;
  processingDuration: number | null;
}

interface PresentationSummary {
  frameInterval: number;
  medianGap: number | null;
  p95Gap: number | null;
  p99Gap: number | null;
  maximumGap: number | null;
  aboveOnePointFiveIntervals: number;
  aboveTwoIntervals: number;
  presentedFrames: number;
}

interface PlaybackDiagnostics {
  frames: PresentationFrame[];
  summary: (fps?: number) => PresentationSummary;
}

declare global {
  interface Window {
    slopcastPlaybackDiagnostics?: PlaybackDiagnostics;
  }
}

const diagnosticEnabled = (): boolean => new URLSearchParams(window.location.search).has('diagnostics');

const percentile = (values: number[], percentileValue: number): number | null => {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * percentileValue))] ?? null;
};

const summarizePresentation = (frames: PresentationFrame[], fps = 60): PresentationSummary => {
  const frameInterval = 1000 / fps;
  const gaps = frames.flatMap((frame) => (frame.presentationGap === null ? [] : [frame.presentationGap]));
  const maximumGap = gaps.length === 0 ? null : Math.max(...gaps);

  return {
    aboveOnePointFiveIntervals: gaps.filter((gap) => gap > frameInterval * 1.5).length,
    aboveTwoIntervals: gaps.filter((gap) => gap > frameInterval * 2).length,
    frameInterval,
    maximumGap,
    medianGap: percentile(gaps, 0.5),
    p95Gap: percentile(gaps, 0.95),
    p99Gap: percentile(gaps, 0.99),
    presentedFrames: frames.length,
  };
};

const usePlaybackDiagnostics = (videoRef: React.RefObject<HTMLVideoElement | null>): void => {
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !diagnosticEnabled()) {
      return undefined;
    }

    const frames: PresentationFrame[] = [];
    let previous: PresentationFrame | null = null;
    let callbackId = 0;
    const diagnostics: PlaybackDiagnostics = {
      frames,
      summary: (fps = 60) => summarizePresentation(frames, fps),
    };
    window.slopcastPlaybackDiagnostics = diagnostics;

    const recordFrame = (now: DOMHighResTimeStamp, metadata: VideoFrameCallbackMetadata): void => {
      const frame: PresentationFrame = {
        callbackGap: previous === null ? null : now - previous.callbackTime,
        callbackTime: now,
        expectedDisplayLead: metadata.expectedDisplayTime - now,
        expectedDisplayTime: metadata.expectedDisplayTime,
        mediaTime: metadata.mediaTime,
        mediaTimeGap: previous === null ? null : metadata.mediaTime - previous.mediaTime,
        presentationGap: previous === null ? null : metadata.presentationTime - previous.presentationTime,
        presentationTime: metadata.presentationTime,
        presentedFrames: metadata.presentedFrames,
        processingDuration: metadata.processingDuration ?? null,
      };
      frames.push(frame);
      if (frames.length > MAX_PRESENTATION_TRACE_FRAMES) {
        frames.shift();
      }
      previous = frame;
      callbackId = video.requestVideoFrameCallback(recordFrame);
    };

    callbackId = video.requestVideoFrameCallback(recordFrame);
    return () => {
      video.cancelVideoFrameCallback(callbackId);
    };
  }, [videoRef]);
};

const getOverlayClass = (showControls: boolean): string =>
  showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none';

const applyPlayResult = (
  video: HTMLVideoElement,
  needsGesture: boolean,
  setIsPlaying: (v: boolean) => void,
  setIsMuted: (v: boolean) => void,
  setNeedsUserGesture: (v: boolean) => void,
  warn: boolean,
): void => {
  setIsPlaying(true);
  if (!needsGesture) {
    unlockAudioContexts();
    return;
  }
  video.muted = true;
  setIsMuted(true);
  setNeedsUserGesture(true);
  if (warn) {
    console.warn('[VideoPlayer] Play still blocked after user gesture:', needsGesture);
  }
};

interface SpectatorTelemetryState {
  telemetry: SpectatorTelemetry | null;
}

const useSpectatorTelemetry = (
  getStatsFn: () => Promise<RTCStatsReport | null>,
  mediaStream: MediaStream | null,
): SpectatorTelemetryState => {
  const [telemetrySnapshot, setTelemetrySnapshot] = useState<{
    getStatsFn: typeof getStatsFn;
    mediaStream: MediaStream | null;
    telemetry: SpectatorTelemetry;
  } | null>(null);
  const telemetry =
    telemetrySnapshot?.getStatsFn === getStatsFn && telemetrySnapshot.mediaStream === mediaStream
      ? telemetrySnapshot.telemetry
      : null;

  useEffect(() => {
    let isCancelled = false;
    let statsPrev: ReturnType<typeof createStatsPrev> = null;
    const pollTelemetry = async (): Promise<void> => {
      const report = await getStatsFn();
      if (report === null || isCancelled) {
        return;
      }

      const hasAudio = mediaStream?.getAudioTracks().some((track) => track.enabled) ?? false;
      const nextTelemetry = computeTelemetry(report, statsPrev, hasAudio);
      statsPrev = createStatsPrev(report) ?? statsPrev;

      setTelemetrySnapshot({ getStatsFn, mediaStream, telemetry: nextTelemetry });
    };
    const interval = setInterval(() => {
      void pollTelemetry();
    }, STATS_POLL_MS);

    void pollTelemetry();
    return () => {
      isCancelled = true;
      clearInterval(interval);
    };
  }, [getStatsFn, mediaStream]);

  return { telemetry };
};

const SpectatorTelemetryDisplay: React.FC<{
  getStatsFn: () => Promise<RTCStatsReport | null>;
  mediaStream: MediaStream | null;
}> = ({ getStatsFn, mediaStream }) => {
  const { telemetry } = useSpectatorTelemetry(getStatsFn, mediaStream);
  if (telemetry?.hasVideo !== true) {
    return <div className="hidden sm:block" />;
  }
  return (
    <div className="min-w-0">
      <SpectatorTelemetryBar telemetry={telemetry} />
    </div>
  );
};

interface PlaybackControls {
  containerRef: React.RefObject<HTMLDivElement | null>;
  isPlaying: boolean;
  isMuted: boolean;
  volume: number;
  hasVideoTrack: boolean;
  hasStarted: boolean;
  needsUserGesture: boolean;
  audioTrackCount: number;
  handleUserGesture: () => void;
  togglePlay: () => void;
  toggleMute: () => void;
  handleVolumeChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  toggleFullscreen: () => void;
}

const fullscreenTarget = (container: HTMLDivElement | null, fullBleed: boolean): HTMLElement => {
  if (!fullBleed) {
    return container ?? document.documentElement;
  }
  return container?.closest<HTMLElement>('.min-h-screen') ?? container ?? document.documentElement;
};

const hasPlayableVideo = (stream: MediaStream | null): boolean =>
  stream?.getVideoTracks().some((track) => track.enabled && track.readyState === 'live') ?? false;

const usePlaybackControls = (
  mediaStream: MediaStream | null,
  fullBleed: boolean | undefined,
  liveVideoRef: React.RefObject<HTMLVideoElement | null>,
  replayVideoRef: React.RefObject<HTMLVideoElement | null>,
  replay: UseViewerReplayResult,
): PlaybackControls => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [trackSnapshot, setTrackSnapshot] = useState<{ stream: MediaStream | null; hasVideoTrack: boolean } | null>(
    null,
  );
  const [playSnapshot, setPlaySnapshot] = useState<{
    isPlaying: boolean;
    needsUserGesture: boolean;
    stream: MediaStream | null;
  } | null>(null);
  // The stream that has actually rendered at least once. Until then, a paused element only means
  // Playback has not started yet, not that the viewer paused it.
  const [startedStream, setStartedStream] = useState<MediaStream | null>(null);
  const hasStarted = mediaStream !== null && startedStream === mediaStream;
  // Playback and track state describe a specific stream. Reading it during render keeps a new
  // Stream from briefly showing the previous stream's state.
  const hasVideoTrack =
    trackSnapshot?.stream === mediaStream ? trackSnapshot.hasVideoTrack : hasPlayableVideo(mediaStream);
  const playStateForStream = playSnapshot?.stream === mediaStream ? playSnapshot : null;
  const isPlaying = playStateForStream !== null && playStateForStream.isPlaying;
  const needsUserGesture = playStateForStream !== null && playStateForStream.needsUserGesture;
  const setIsPlaying = useCallback(
    (value: boolean): void => {
      setPlaySnapshot((current) => ({
        ...(current?.stream === mediaStream ? current : { isPlaying: false, needsUserGesture: false }),
        isPlaying: value,
        stream: mediaStream,
      }));
    },
    [mediaStream],
  );
  const setNeedsUserGesture = useCallback(
    (value: boolean): void => {
      setPlaySnapshot((current) => ({
        ...(current?.stream === mediaStream ? current : { isPlaying: false, needsUserGesture: false }),
        needsUserGesture: value,
        stream: mediaStream,
      }));
    },
    [mediaStream],
  );
  const audioTrackCount = mediaStream?.getAudioTracks().length ?? 0;
  // True while the live video is muted only because the browser blocked autoplay with sound, as
  // Opposed to the viewer muting it. Each new stream then tries again with sound, so the viewer
  // Either hears it or gets the prompt, instead of silently inheriting the earlier block.
  const autoMutedRef = useRef(false);
  const replayModeRef = useRef(replay.snapshot.mode);
  useEffect(() => {
    replayModeRef.current = replay.snapshot.mode;
  }, [replay.snapshot.mode]);

  useEffect(() => {
    const video = liveVideoRef.current;
    if (!video) {
      return undefined;
    }

    const applyTracks = (): void => {
      setTrackSnapshot({ hasVideoTrack: hasPlayableVideo(mediaStream), stream: mediaStream });
    };

    if (!mediaStream) {
      video.srcObject = null;
      return undefined;
    }

    video.srcObject = mediaStream;

    const markStarted = (): void => {
      setStartedStream(mediaStream);
    };
    video.addEventListener('playing', markStarted);
    // A newer stream may replace this one before play() settles; its result is then stale.
    let isCurrent = true;
    const retryWithSound = autoMutedRef.current && replayModeRef.current === 'live';
    if (retryWithSound) {
      video.muted = false;
    }
    void playWithMuteFallback(video).then((needsGesture) => {
      if (!isCurrent || needsGesture === null) {
        return;
      }
      if (needsGesture) {
        autoMutedRef.current = true;
      } else if (retryWithSound) {
        autoMutedRef.current = false;
        setIsMuted(false);
      }
      applyPlayResult(video, needsGesture, setIsPlaying, setIsMuted, setNeedsUserGesture, false);
    });
    mediaStream.addEventListener('addtrack', applyTracks);
    mediaStream.addEventListener('removetrack', applyTracks);
    return () => {
      isCurrent = false;
      video.removeEventListener('playing', markStarted);
      mediaStream.removeEventListener('addtrack', applyTracks);
      mediaStream.removeEventListener('removetrack', applyTracks);
    };
  }, [liveVideoRef, mediaStream, setNeedsUserGesture, setIsPlaying]);

  useEffect(() => {
    const liveVideo = liveVideoRef.current;
    const replayVideo = replayVideoRef.current;
    const activeVideo = replay.snapshot.mode === 'replay' ? replayVideo : liveVideo;
    if (!activeVideo) {
      return undefined;
    }

    if (liveVideo) {
      liveVideo.volume = volume;
      liveVideo.muted = replay.snapshot.mode === 'replay' || isMuted;
    }
    if (replayVideo) {
      replayVideo.volume = volume;
      replayVideo.muted = replay.snapshot.mode === 'live' || isMuted;
    }

    const syncPlaying = (): void => {
      setIsPlaying(!activeVideo.paused);
    };
    syncPlaying();
    activeVideo.addEventListener('play', syncPlaying);
    activeVideo.addEventListener('pause', syncPlaying);
    return () => {
      activeVideo.removeEventListener('play', syncPlaying);
      activeVideo.removeEventListener('pause', syncPlaying);
    };
  }, [isMuted, liveVideoRef, replay.snapshot.mode, replayVideoRef, setIsPlaying, volume]);

  const handleUserGesture = () => {
    const video = liveVideoRef.current;
    if (!video) {
      return;
    }

    video.muted = false;
    setIsMuted(false);
    autoMutedRef.current = false;

    playWithMuteFallback(video)
      .then((needsGesture) => {
        if (needsGesture !== null) {
          autoMutedRef.current = needsGesture;
          applyPlayResult(video, needsGesture, setIsPlaying, setIsMuted, setNeedsUserGesture, true);
        }
      })
      .catch((error) => {
        console.warn('[VideoPlayer] Play blocked after user gesture:', error);
      });

    setNeedsUserGesture(false);
  };

  const toggleReplayPlayback = (): void => {
    const replayVideo = replayVideoRef.current;
    if (!replayVideo) {
      return;
    }

    if (replayVideo.paused) {
      replay.playReplay();
      return;
    }
    replay.pauseReplay();
  };

  const toggleLivePlayback = (): void => {
    const liveVideo = liveVideoRef.current;
    if (!liveVideo) {
      return;
    }

    if (!liveVideo.paused) {
      const { range } = replay.snapshot;
      if (range) {
        replay.seek(Math.max(range.start, range.end - 0.05), false);
        return;
      }
      liveVideo.pause();
      return;
    }

    liveVideo.play().catch((error) => {
      console.warn('[VideoPlayer] Live playback could not resume:', error);
    });
  };

  const togglePlay = () => {
    if (needsUserGesture && replay.snapshot.mode === 'live') {
      handleUserGesture();
      return;
    }
    if (replay.snapshot.mode === 'replay') {
      toggleReplayPlayback();
      return;
    }
    toggleLivePlayback();
  };

  const toggleMute = () => {
    const nextMuted = !isMuted;
    // From here on, muting is the viewer's choice.
    autoMutedRef.current = false;
    const liveVideo = liveVideoRef.current;
    const replayVideo = replayVideoRef.current;

    setIsMuted(nextMuted);
    if (liveVideo) {
      liveVideo.muted = replay.snapshot.mode === 'replay' || nextMuted;
    }
    if (replayVideo) {
      replayVideo.muted = replay.snapshot.mode === 'live' || nextMuted;
    }
  };

  const handleVolumeChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const nextVolume = Number(event.target.value);
    const nextMuted = nextVolume === 0;
    const liveVideo = liveVideoRef.current;
    const replayVideo = replayVideoRef.current;

    setVolume(nextVolume);
    setIsMuted(nextMuted);
    if (liveVideo) {
      liveVideo.volume = nextVolume;
      liveVideo.muted = replay.snapshot.mode === 'replay' || nextMuted;
    }
    if (replayVideo) {
      replayVideo.volume = nextVolume;
      replayVideo.muted = replay.snapshot.mode === 'live' || nextMuted;
    }
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(console.error);
      return;
    }
    fullscreenTarget(containerRef.current, Boolean(fullBleed)).requestFullscreen().catch(console.error);
  };

  return {
    audioTrackCount,
    containerRef,
    handleUserGesture,
    handleVolumeChange,
    hasStarted,
    hasVideoTrack,
    isMuted,
    isPlaying,
    needsUserGesture,
    toggleFullscreen,
    toggleMute,
    togglePlay,
    volume,
  };
};

const WaitingOverlay: React.FC<{ statusText: string | undefined; onResync: (() => void) | undefined }> = ({
  statusText,
  onResync,
}) => (
  <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/90 p-6 text-center z-10">
    <Radio className="w-8 h-8 text-white/20 mb-3" />
    <p className="max-w-sm text-base font-medium leading-relaxed text-white/60">
      {statusText !== undefined && statusText !== '' ? statusText : 'Waiting for presenter...'}
    </p>
    {onResync && (
      <Button
        variant="outline"
        size="sm"
        onClick={onResync}
        className="gap-2 mt-6 border-white/10 text-white/50 hover:text-white/80 hover:bg-white/5"
      >
        <RefreshCw className="w-3.5 h-3.5" />
        <span>Reconnect</span>
      </Button>
    )}
  </div>
);

const GestureOverlay: React.FC<{
  isPlaying: boolean;
  audioTrackCount: number;
  onUserGesture: () => void;
}> = ({ isPlaying, audioTrackCount, onUserGesture }) => {
  const GestureIcon = isPlaying ? Volume2 : Play;
  const title = isPlaying ? 'Click to enable audio' : 'Click to watch';
  const subtitle = isPlaying ? 'Video is playing — tap to hear audio' : 'Video and audio will play after click';
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-black/70 z-20">
      <button
        type="button"
        onClick={onUserGesture}
        className="flex flex-col items-center gap-4 px-8 py-6 bg-safelight/20 border border-safelight/40 rounded-2xl
                   text-white hover:bg-safelight/30 transition-all backdrop-blur-md cursor-pointer"
      >
        <GestureIcon className="w-10 h-10 text-safelight" />
        <span className="text-lg font-semibold leading-tight tracking-tight">{title}</span>
        {audioTrackCount > 0 && <span className="max-w-xs text-sm leading-relaxed text-white/60">{subtitle}</span>}
      </button>
    </div>
  );
};

const DecoderStallOverlay: React.FC<{
  stalledCodec: string | null | undefined;
  onResync: (() => void) | undefined;
}> = ({ stalledCodec, onResync }) => {
  const detail =
    stalledCodec !== undefined && stalledCodec !== null && stalledCodec !== ''
      ? `Receiving ${stalledCodec} packets but no frames are decoding. The stream may use an incompatible codec profile.`
      : 'Receiving video data but frames are not displaying.';
  return (
    <div
      data-decoder-stalled="true"
      className="absolute inset-0 flex flex-col items-center justify-center bg-black/85 z-20 p-6"
    >
      <AlertTriangle className="w-8 h-8 text-safelight mb-3" />
      <p className="mb-1 text-base font-semibold leading-tight tracking-tight text-white/90">Video decoder issue</p>
      <p className="mb-5 max-w-sm text-center text-sm leading-relaxed text-white/60">{detail}</p>
      {onResync && (
        <Button
          variant="outline"
          size="sm"
          onClick={onResync}
          className="gap-2 border-safelight/20 text-safelight hover:text-safelight-hover hover:bg-safelight/10"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Reconnect</span>
        </Button>
      )}
    </div>
  );
};

const formatReplayTime = (seconds: number): string => {
  const rounded = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  const remainingSeconds = rounded % 60;

  return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
};

const PAUSE_CLOCK_MS = 1000;
const MS_PER_SECOND = 1000;
const PAUSED_TITLE_PREFIX = '⏸ Paused · ';

// Shown for as long as the viewer has playback paused, independent of the auto-hiding controls, so
// Someone coming back to the tab cannot mistake a frozen frame for the live stream.
const PausedOverlay: React.FC<{
  behindLiveSeconds: number | null;
  isShareEnded: boolean;
  onResume: () => void;
  onGoLive: (() => void) | undefined;
}> = ({ behindLiveSeconds, isShareEnded, onResume, onGoLive }) => {
  // The overlay mounts when playback pauses and unmounts when it resumes.
  const [pausedAt] = useState(() => Date.now());
  const [now, setNow] = useState(pausedAt);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, PAUSE_CLOCK_MS);
    return () => {
      clearInterval(timer);
    };
  }, []);

  const pausedFor = formatReplayTime((now - pausedAt) / MS_PER_SECOND);
  let detail = `Paused for ${pausedFor}. Resuming jumps back to live.`;
  let resumeLabel = 'Resume live';
  if (isShareEnded) {
    detail = `Paused for ${pausedFor}.`;
    resumeLabel = 'Resume';
  } else if (behindLiveSeconds !== null) {
    detail = `Paused for ${pausedFor} · ${formatReplayTime(behindLiveSeconds)} behind live`;
    resumeLabel = 'Resume';
  }

  return (
    <div
      data-playback-paused="true"
      className="pointer-events-none absolute inset-0 z-[15] flex items-center justify-center bg-black/55 p-6 ring-4 ring-inset ring-safelight/60"
    >
      <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-4 rounded-2xl border border-white/10 bg-black/75 px-8 py-7 text-center shadow-2xl backdrop-blur-md">
        <span
          aria-hidden="true"
          className="grid size-16 place-items-center rounded-full bg-safelight text-safelight-foreground"
        >
          <Pause className="size-8" />
        </span>
        <div>
          <output className="block text-2xl font-semibold leading-tight tracking-tight text-white">Paused</output>
          <p className="mt-1 text-sm leading-relaxed tabular-nums text-white/70">{detail}</p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button onClick={onResume} className="hover:bg-safelight-hover">
            <Play />
            <span>{resumeLabel}</span>
          </Button>
          {onGoLive && (
            <Button
              variant="outline"
              onClick={onGoLive}
              className="border-white/15 bg-transparent text-white/80 hover:bg-white/10 hover:text-white"
            >
              <Radio />
              <span>Go live</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};

const replayPositionLabel = (snapshot: ViewerReplaySnapshot, mediaTime: number): string => {
  const { range } = snapshot;
  if (!range) {
    return 'LIVE';
  }

  const behindSeconds = Math.max(0, range.end - mediaTime);
  if (!snapshot.isShareEnded && behindSeconds <= REPLAY_LIVE_TOLERANCE_SECONDS) {
    return 'LIVE';
  }

  return `-${formatReplayTime(behindSeconds)}`;
};

const ReplayTimeline: React.FC<{
  replay: UseViewerReplayResult;
  isPlaying: boolean;
}> = ({ replay, isPlaying }) => {
  const { goLive: handleGoLive, snapshot } = replay;
  const { range } = snapshot;
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const timelineBoundsRef = useRef<DOMRect | null>(null);
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const [hoverPosition, setHoverPosition] = useState<number | null>(null);
  if (!range) {
    return null;
  }

  const position = Math.min(range.end, Math.max(range.start, dragPosition ?? snapshot.position));
  const previewPosition = hoverPosition ?? dragPosition;
  const behindSeconds = Math.max(0, range.end - position);
  const isBehindLive = snapshot.mode === 'replay' && behindSeconds > REPLAY_LIVE_TOLERANCE_SECONDS;
  let previewPercent = 0;
  if (previewPosition !== null && range.end !== range.start) {
    previewPercent = ((previewPosition - range.start) / (range.end - range.start)) * 100;
  }
  let positionStatus = replayPositionLabel(snapshot, position);
  if (snapshot.isShareEnded) {
    positionStatus = 'Stream ended';
  }
  const shouldShowPositionStatus = positionStatus !== 'LIVE';

  const seekByKeyboard = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    let target: number | null = null;
    if (event.key === 'ArrowLeft') {
      target = position - 5;
    }
    if (event.key === 'ArrowRight') {
      target = position + 5;
    }
    if (event.key === 'Home') {
      target = range.start;
    }
    if (event.key === 'End') {
      target = range.end;
    }
    if (target === null) {
      return;
    }

    event.preventDefault();
    const clamped = Math.min(range.end, Math.max(range.start, target));
    if (event.key === 'End' && !snapshot.isShareEnded) {
      replay.goLive();
      return;
    }
    replay.seek(clamped, isPlaying);
  };

  const updatePointerPreview = (event: React.PointerEvent<HTMLDivElement>): void => {
    const bounds = timelineBoundsRef.current ?? timelineRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width === 0) {
      return;
    }

    timelineBoundsRef.current = bounds;
    const ratio = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
    const mediaTime = range.start + ratio * (range.end - range.start);
    setHoverPosition(mediaTime);
    replay.preview(mediaTime);
  };

  const clearPointerPreview = (): void => {
    timelineBoundsRef.current = null;
    setHoverPosition(null);
    replay.preview(null);
  };

  return (
    <div
      ref={timelineRef}
      className="relative h-11 w-full"
      data-replay-timeline="true"
      onPointerMove={updatePointerPreview}
      onPointerLeave={clearPointerPreview}
    >
      {previewPosition !== null && (
        <div
          className="pointer-events-none absolute bottom-[calc(50%+0.75rem)] z-10 -translate-x-1/2"
          style={{ left: `clamp(8rem, ${previewPercent}%, calc(100% - 8rem))` }}
        >
          <div className="overflow-hidden rounded-md border border-white/15 bg-black/90 shadow-lg">
            {snapshot.preview && (
              <img
                src={snapshot.preview.url}
                alt=""
                className="block aspect-video w-56 max-w-[calc(100vw-2rem)] bg-black object-contain sm:w-64"
                aria-hidden="true"
              />
            )}
            <div className="px-2 py-1 text-center text-xs font-mono tabular-nums text-foreground">
              {replayPositionLabel(snapshot, previewPosition)}
            </div>
          </div>
        </div>
      )}

      <Slider
        min={range.start}
        max={range.end}
        step={0.1}
        value={[position]}
        aria-label="Replay position"
        aria-valuetext={replayPositionLabel(snapshot, position)}
        onKeyDown={seekByKeyboard}
        onValueChange={(values) => {
          const [next] = values;
          if (next === undefined) {
            return;
          }
          setDragPosition(next);
          replay.preview(next);
        }}
        onValueCommit={(values) => {
          const [next] = values;
          setDragPosition(null);
          if (next !== undefined) {
            replay.seek(next, isPlaying);
          }
        }}
        className="h-11 cursor-pointer [&_[data-slot=slider-track]]:h-1 [&_[data-slot=slider-range]]:bg-white/70 [&_[data-slot=slider-thumb]]:size-4 [&_[data-slot=slider-thumb]]:border-white/80 [&_[data-slot=slider-thumb]]:bg-white"
      />

      <div className="absolute inset-x-0 top-[calc(50%+0.625rem)] grid grid-cols-[1fr_auto_1fr] items-center gap-3 text-xs font-mono tabular-nums text-white/55">
        <span>-{formatReplayTime(range.end - range.start)}</span>
        {shouldShowPositionStatus ? (
          <output className="min-w-0 truncate text-center text-white/75">{positionStatus}</output>
        ) : (
          <span aria-hidden="true" />
        )}
        {isBehindLive && !snapshot.isShareEnded ? (
          <button
            type="button"
            onClick={handleGoLive}
            className="justify-self-end rounded-sm font-sans font-semibold text-safelight hover:text-safelight-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-safelight/70"
          >
            Go Live
          </button>
        ) : (
          <span aria-hidden="true" />
        )}
      </div>
    </div>
  );
};

const PlayerSettings: React.FC<{
  replay: UseViewerReplayResult;
  controlClass: string;
  isTelemetryVisible: boolean;
  onTelemetryVisibilityChange: (isVisible: boolean) => void;
}> = ({ replay, controlClass, isTelemetryVisible, onTelemetryVisibilityChange }) => {
  const { snapshot } = replay;
  const [isOpen, setIsOpen] = useState(false);
  const isReplayAvailable = snapshot.availability === 'available';
  const settingLabel = snapshot.windowSeconds === 0 ? 'Off' : formatReplayTime(snapshot.windowSeconds);
  const retainedSeconds = snapshot.range ? snapshot.range.end - snapshot.range.start : 0;

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <button type="button" className={controlClass} title="Player settings" aria-label="Player settings">
          <Settings2 className="w-4 h-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Player settings"
        side="top"
        align="end"
        sideOffset={12}
        className="w-72 border-white/10 bg-black/90 text-foreground backdrop-blur-md shadow-xl"
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <label
                htmlFor="spectator-telemetry"
                className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                Telemetry
              </label>
              <p className="mt-1 text-sm leading-relaxed text-caption-text">Show incoming stream statistics.</p>
            </div>
            <Switch
              id="spectator-telemetry"
              data-testid="spectator-telemetry-toggle"
              checked={isTelemetryVisible}
              onCheckedChange={onTelemetryVisibilityChange}
              aria-label="Show telemetry"
            />
          </div>

          {snapshot.availability === 'blocked' && (
            <div className="border-t border-white/10 pt-4" data-testid="replay-owner-notice">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Replay</p>
              <output className="mt-1 block text-sm leading-relaxed text-caption-text">{REPLAY_BLOCKED_MESSAGE}</output>
            </div>
          )}

          {snapshot.availability === 'unavailable' &&
            snapshot.unavailableReason !== null &&
            snapshot.unavailableReason !== '' && (
              <div className="border-t border-white/10 pt-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Replay unavailable
                </p>
                <output className="mt-1 block text-sm leading-relaxed text-caption-text">
                  {snapshot.unavailableReason}
                </output>
              </div>
            )}

          {isReplayAvailable && (
            <div className="space-y-4 border-t border-white/10 pt-4">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Replay window</p>
                  <p className="mt-1 text-sm leading-relaxed text-caption-text">Temporary media stays in this tab.</p>
                </div>
                <span className="text-sm font-mono font-semibold tabular-nums text-foreground">{settingLabel}</span>
              </div>

              <Slider
                min={0}
                max={REPLAY_MAX_SECONDS}
                step={REPLAY_STEP_SECONDS}
                value={[snapshot.windowSeconds]}
                aria-label="Replay buffer duration"
                aria-valuetext={settingLabel}
                onValueChange={(values) => {
                  const [next] = values;
                  if (next !== undefined) {
                    replay.setWindowSeconds(next);
                  }
                }}
              />

              <div className="flex justify-between text-xs text-caption-text">
                <span>Off</span>
                <span>5 min</span>
              </div>

              {snapshot.limitationReason !== null && snapshot.limitationReason !== '' && (
                <output className="block text-sm leading-relaxed text-safelight">{snapshot.limitationReason}</output>
              )}
              {(snapshot.limitationReason === null || snapshot.limitationReason === '') &&
                retainedSeconds > 0 &&
                snapshot.windowSeconds > 0 && (
                  <p className="text-sm leading-relaxed text-caption-text">
                    {formatReplayTime(retainedSeconds)} currently available
                  </p>
                )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
};

const MediaControls: React.FC<{
  getStatsFn: VideoPlayerProps['getStatsFn'];
  mediaStream: MediaStream | null;
  isLive: boolean;
  isTelemetryVisible: boolean;
  onTelemetryVisibilityChange: (isVisible: boolean) => void;
  replay: UseViewerReplayResult;
  isPlaying: boolean;
  isMuted: boolean;
  volume: number;
  isFullscreen: boolean;
  onTogglePlay: () => void;
  onToggleMute: () => void;
  onVolumeChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onToggleFullscreen: () => void;
  onResync: (() => void) | undefined;
  areControlsVisible: boolean;
  overlayClass: string;
}> = ({
  getStatsFn,
  mediaStream,
  isLive,
  isTelemetryVisible,
  onTelemetryVisibilityChange,
  replay,
  isPlaying,
  isMuted,
  volume,
  isFullscreen,
  onTogglePlay,
  onToggleMute,
  onVolumeChange,
  onToggleFullscreen,
  onResync,
  areControlsVisible,
  overlayClass,
}) => {
  const playLabel = isPlaying ? 'Pause' : 'Play';
  const muteLabel = isMuted ? 'Unmute' : 'Mute';
  const fullscreenLabel = isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen';
  const PlayIcon = isPlaying ? Pause : Play;
  const VolumeIcon = isMuted || volume === 0 ? VolumeX : Volume2;
  const FullscreenIcon = isFullscreen ? Minimize : Maximize;
  const volumeValue = isMuted ? 0 : volume;
  const controlClass =
    'p-2 text-white/70 hover:text-white bg-black/30 hover:bg-black/50 rounded-xl transition-colors backdrop-blur-sm cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-safelight/70 focus-visible:ring-offset-2 focus-visible:ring-offset-black';
  const showTimeline =
    replay.snapshot.availability === 'available' && replay.snapshot.windowSeconds > 0 && replay.snapshot.range !== null;

  return (
    <div
      className={`absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-4 pt-20 pb-4 z-20 transition-opacity duration-300 ${overlayClass}`}
    >
      <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-2">
        {showTimeline && <ReplayTimeline replay={replay} isPlaying={isPlaying} />}

        <div className="flex flex-col items-stretch gap-3 sm:grid sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:items-end sm:gap-4">
          {isTelemetryVisible && isLive && getStatsFn ? (
            <SpectatorTelemetryDisplay getStatsFn={getStatsFn} mediaStream={mediaStream} />
          ) : (
            <div className="hidden sm:block" />
          )}

          <button
            type="button"
            onClick={onTogglePlay}
            className={`${controlClass} self-center`}
            title={playLabel}
            aria-label={playLabel}
          >
            <PlayIcon className="w-5 h-5" />
          </button>

          <div className="flex w-full items-center justify-end gap-2 sm:w-auto sm:min-w-max sm:shrink-0 sm:justify-self-end">
            <div className="flex items-center gap-2 bg-black/30 px-3 py-1.5 rounded-xl backdrop-blur-sm">
              <button
                type="button"
                onClick={onToggleMute}
                className="text-white/60 hover:text-white transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-safelight/70 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-md"
                title={muteLabel}
                aria-label={muteLabel}
              >
                <VolumeIcon className="w-4 h-4" />
              </button>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={volumeValue}
                onChange={onVolumeChange}
                aria-label="Volume"
                className="w-14 accent-safelight h-1 bg-white/20 rounded-full cursor-pointer"
              />
            </div>

            {areControlsVisible && (
              <PlayerSettings
                replay={replay}
                controlClass={controlClass}
                isTelemetryVisible={isTelemetryVisible}
                onTelemetryVisibilityChange={onTelemetryVisibilityChange}
              />
            )}

            {onResync && (
              <button
                type="button"
                onClick={onResync}
                className={controlClass}
                title="Reconnect stream"
                aria-label="Reconnect stream"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={onToggleFullscreen}
              className={controlClass}
              title={fullscreenLabel}
              aria-label={fullscreenLabel}
            >
              <FullscreenIcon className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const VideoLayers: React.FC<{
  liveVideoRef: React.RefObject<HTMLVideoElement | null>;
  replayVideoRef: React.RefObject<HTMLVideoElement | null>;
  liveVideoClass: string;
  replayVideoClass: string;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onToggleFullscreen: () => void;
}> = ({
  liveVideoRef,
  replayVideoRef,
  liveVideoClass,
  replayVideoClass,
  isPlaying,
  onTogglePlay,
  onToggleFullscreen,
}) => {
  const playbackLabel = isPlaying ? 'Pause video' : 'Play video';
  const layerClass =
    'absolute inset-0 w-full h-full cursor-pointer border-0 bg-black p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-safelight/70';

  return (
    <>
      <button
        type="button"
        onClick={onTogglePlay}
        onDoubleClick={onToggleFullscreen}
        className={`${layerClass} ${liveVideoClass}`}
        aria-label={playbackLabel}
      >
        {/* Biome-ignore lint/a11y/useMediaCaption: streamed screen-share video does not provide captions */}
        <video ref={liveVideoRef} playsInline className="h-full w-full pointer-events-none object-contain" />
      </button>
      <button
        type="button"
        onClick={onTogglePlay}
        onDoubleClick={onToggleFullscreen}
        className={`${layerClass} ${replayVideoClass}`}
        aria-label={playbackLabel}
      >
        {/* Biome-ignore lint/a11y/useMediaCaption: locally buffered screen-share video does not provide captions */}
        <video ref={replayVideoRef} playsInline className="h-full w-full pointer-events-none object-contain" />
      </button>
    </>
  );
};

const PlayerOverlays: React.FC<{
  showWaiting: boolean;
  showGesture: boolean;
  showStall: boolean;
  statusText: string | undefined;
  onResync: (() => void) | undefined;
  isPlaying: boolean;
  audioTrackCount: number;
  onUserGesture: () => void;
  stalledCodec: string | null | undefined;
  visualizerStream: MediaStream | null;
  playerRef: React.RefObject<HTMLDivElement | null>;
  onControlsActivity: (() => void) | undefined;
  overlayClass: string;
  announcement: string | null;
}> = ({
  showWaiting,
  showGesture,
  showStall,
  statusText,
  onResync,
  isPlaying,
  audioTrackCount,
  onUserGesture,
  stalledCodec,
  visualizerStream,
  playerRef,
  onControlsActivity,
  overlayClass,
  announcement,
}) => (
  <>
    {showWaiting && <WaitingOverlay statusText={statusText} onResync={onResync} />}
    {showGesture && (
      <GestureOverlay isPlaying={isPlaying} audioTrackCount={audioTrackCount} onUserGesture={onUserGesture} />
    )}
    {showStall && <DecoderStallOverlay stalledCodec={stalledCodec} onResync={onResync} />}
    {visualizerStream && (
      <AudioVisualizer
        mediaStream={visualizerStream}
        playerRef={playerRef}
        showStatus
        onInteraction={onControlsActivity}
        className={`absolute z-40 hidden transition-opacity duration-300 sm:flex ${overlayClass}`}
      />
    )}
    {announcement !== null && announcement !== '' && (
      <output className="sr-only" aria-live="polite">
        {announcement}
      </output>
    )}
  </>
);

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  mediaStream,
  isLive,
  statusText,
  onResync,
  fullBleed = false,
  getStatsFn,
  getVideoMimeType,
  decoderStalled = false,
  stalledCodec,
  isFullscreen: propIsFullscreen,
  showControls = true,
  onControlsActivity,
  onPausedChange,
}) => {
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const replayVideoRef = useRef<HTMLVideoElement | null>(null);
  const isFullscreen = propIsFullscreen ?? false;
  const [isTelemetryVisible, setIsTelemetryVisible] = useState(readTelemetryVisibility);
  const replay = useViewerReplay({ getVideoMimeType, isLive, liveVideoRef, mediaStream, replayVideoRef });
  const {
    containerRef,
    isPlaying,
    isMuted,
    volume,
    hasVideoTrack,
    hasStarted,
    needsUserGesture,
    audioTrackCount,
    handleUserGesture,
    togglePlay,
    toggleMute,
    handleVolumeChange,
    toggleFullscreen,
  } = usePlaybackControls(mediaStream, fullBleed, liveVideoRef, replayVideoRef, replay);
  usePlaybackDiagnostics(liveVideoRef);

  const handleTelemetryVisibilityChange = (isVisible: boolean): void => {
    setIsTelemetryVisible(isVisible);
    saveTelemetryVisibility(isVisible);
    onControlsActivity?.();
  };
  const overlayControlsClass = getOverlayClass(showControls);
  const hasReplay = replay.snapshot.availability === 'available' && replay.snapshot.range !== null;
  const isShowingReplay = replay.snapshot.mode === 'replay' && hasReplay;
  const showWaiting = (!isLive || !hasVideoTrack) && !hasReplay;
  const showGesture = needsUserGesture && isLive && hasVideoTrack && !isShowingReplay;
  const showStall = decoderStalled && isLive && hasVideoTrack && !isShowingReplay;
  const visualizerStream = isLive && mediaStream && !isShowingReplay ? mediaStream : null;
  // Paused by the viewer, as opposed to playback that has not started or needs a click to start.
  const isPaused =
    hasStarted && !isPlaying && !needsUserGesture && !showStall && ((isLive && hasVideoTrack) || isShowingReplay);
  const { range: replayRange } = replay.snapshot;
  let behindLiveSeconds: number | null = null;
  if (isShowingReplay && replayRange) {
    behindLiveSeconds = Math.max(0, replayRange.end - replay.snapshot.position);
  }
  const canGoLive = isShowingReplay && !replay.snapshot.isShareEnded;

  useEffect(() => {
    onPausedChange?.(isPaused);
  }, [isPaused, onPausedChange]);

  // The tab title is what a viewer sees first when they come back to the browser.
  useEffect(() => {
    if (!isPaused) {
      return undefined;
    }
    const { title } = document;
    document.title = `${PAUSED_TITLE_PREFIX}${title}`;
    return () => {
      document.title = title;
    };
  }, [isPaused]);

  const goLiveFromPause = (): void => {
    replay.goLive();
    liveVideoRef.current?.play().catch((error) => {
      console.warn('[VideoPlayer] Live playback could not resume:', error);
    });
  };
  const containerClass = fullBleed
    ? 'h-screen max-h-screen'
    : 'aspect-video rounded-2xl overflow-hidden border border-border';
  const liveVideoClass = replay.snapshot.mode === 'live' && hasVideoTrack && isLive ? 'visible' : 'invisible';
  const replayVideoClass = isShowingReplay ? 'visible' : 'invisible';
  const cursorClass = isFullscreen && !showControls ? 'cursor-none' : '';

  return (
    <div
      ref={containerRef}
      className={`relative w-full bg-black select-none flex items-center justify-center group ${cursorClass} ${containerClass}`}
    >
      <VideoLayers
        liveVideoRef={liveVideoRef}
        replayVideoRef={replayVideoRef}
        liveVideoClass={liveVideoClass}
        replayVideoClass={replayVideoClass}
        isPlaying={isPlaying}
        onTogglePlay={togglePlay}
        onToggleFullscreen={toggleFullscreen}
      />
      <PlayerOverlays
        showWaiting={showWaiting}
        showGesture={showGesture}
        showStall={showStall}
        statusText={statusText}
        onResync={onResync}
        isPlaying={isPlaying}
        audioTrackCount={audioTrackCount}
        onUserGesture={handleUserGesture}
        stalledCodec={stalledCodec}
        visualizerStream={visualizerStream}
        playerRef={containerRef}
        onControlsActivity={onControlsActivity}
        overlayClass={overlayControlsClass}
        announcement={replay.snapshot.announcement}
      />
      {isPaused && (
        <PausedOverlay
          behindLiveSeconds={behindLiveSeconds}
          isShareEnded={replay.snapshot.isShareEnded}
          onResume={togglePlay}
          onGoLive={canGoLive ? goLiveFromPause : undefined}
        />
      )}

      <MediaControls
        getStatsFn={getStatsFn}
        mediaStream={mediaStream}
        isLive={isLive}
        isTelemetryVisible={isTelemetryVisible}
        onTelemetryVisibilityChange={handleTelemetryVisibilityChange}
        replay={replay}
        isPlaying={isPlaying}
        isMuted={isMuted}
        volume={volume}
        isFullscreen={isFullscreen}
        onTogglePlay={togglePlay}
        onToggleMute={toggleMute}
        onVolumeChange={handleVolumeChange}
        onToggleFullscreen={toggleFullscreen}
        onResync={onResync}
        areControlsVisible={showControls}
        overlayClass={overlayControlsClass}
      />
    </div>
  );
};
