import { memo, useEffect, useRef, useState } from "react";
import type { PlaybackDiagnostics, PlaybackSource, WanLiveState } from "@shared";
import {
  LogLevel as IvsLogLevel,
  PlayerEventType as IvsPlayerEventType,
  PlayerState as IvsPlayerState,
  create as createIvsPlayer,
  isPlayerSupported as isIvsPlayerSupported
} from "amazon-ivs-player";
import ivsWasmBinaryUrl from "amazon-ivs-player/dist/assets/amazon-ivs-wasmworker.min.wasm?url";
import ivsWasmWorkerUrl from "amazon-ivs-player/dist/assets/amazon-ivs-wasmworker.min.js?url";
import {
  evaluateIvsStabilityTuning,
  evaluateHlsLiveCatchUp,
  evaluateNativeLiveCatchUp,
  type LiveCatchUpState
} from "../lib/live-playback";
import {
  classifyHtmlMediaError,
  classifyIvsPlaybackError,
  type PlaybackErrorRecoveryKind
} from "../lib/playback-errors";
import { buildLivePlaybackIdentity } from "../lib/playback-identity";
import { shouldTreatPauseAsUserPause } from "../lib/playback-startup";

interface VideoStageProps {
  liveState: WanLiveState | null;
  sessionMessage: string;
  launchSequence?: number;
  compactMode?: boolean;
  relayStatus?: "idle" | "connecting" | "live" | "reconnecting";
  onRecoveryChange?: (state: PlaybackRecoveryState) => void;
  onPlaybackSourceRefresh?: () => void;
  playbackReloadSequence?: number;
}

export interface PlaybackRecoveryState {
  state:
    | "idle"
    | "buffering"
    | "recovering-network"
    | "recovering-media"
    | "refreshing-source"
    | "error";
  message: string | null;
}

type IvsHandle = ReturnType<typeof createIvsPlayer> & {
  setLiveMaxLatency?: (seconds: number) => void;
  setLiveSpeedUpRate?: (rate: number) => void;
};

type HlsHandle = {
  destroy: () => void;
  loadSource: (url: string) => void;
  attachMedia: (media: HTMLMediaElement) => void;
  startLoad: (startPosition?: number, skipSeekToStartPosition?: boolean) => void;
  recoverMediaError: () => void;
  on: (
    event: string,
    handler: (_event: string, data: { fatal?: boolean; type?: string }) => void
  ) => void;
  latency: number;
  targetLatency: number | null;
  liveSyncPosition: number | null;
  currentLevel: number;
  levels: Array<{
    width?: number;
    height?: number;
    bitrate?: number;
    name?: string;
  }>;
};

interface PlaybackTelemetry {
  resolution: string | null;
  bitrateKbps: number | null;
  droppedFrames: number | null;
  bufferAheadSeconds: number | null;
  playbackRate: number | null;
}

type PlaybackEngine = PlaybackDiagnostics["engine"];

const PLAYER_MUTED_STORAGE_KEY = "wan-signal-player-muted";
const PLAYER_VOLUME_STORAGE_KEY = "wan-signal-player-volume";
const PLAYER_AUTO_LIVE_EDGE_STORAGE_KEY = "wan-signal-player-auto-live-edge";
const AUTO_HLS_SAFE_LIVE_SYNC_OFFSET_SECONDS = 0.3;
const MANUAL_HLS_SAFE_LIVE_SYNC_OFFSET_SECONDS = 0.05;
const AUTO_FALLBACK_EDGE_PADDING_SECONDS = 0.4;
const MANUAL_FALLBACK_EDGE_PADDING_SECONDS = 0.08;
const MANUAL_IVS_EDGE_PADDING_SECONDS = 0.05;
const IVS_REBUFFER_WINDOW_MS = 30_000;
const IVS_EMERGENCY_CATCH_UP_COOLDOWN_MS = 12_000;

function clampVolume(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

function toFiniteLatency(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function getSeekableEdge(media: HTMLVideoElement): number | null {
  if (media.seekable.length === 0) {
    return null;
  }

  const edge = media.seekable.end(media.seekable.length - 1);
  return Number.isFinite(edge) ? edge : null;
}

function humanizeLabel(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase())
    .trim();
}

function formatStreamTimestamp(timestamp?: string): string {
  if (!timestamp) {
    return "Unavailable";
  }

  const parsed = Date.parse(timestamp);

  if (Number.isNaN(parsed)) {
    return "Unknown";
  }

  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  }).format(parsed);
}

function formatRelativeFreshness(timestamp?: string): string {
  if (!timestamp) {
    return "Unavailable";
  }

  const parsed = Date.parse(timestamp);

  if (Number.isNaN(parsed)) {
    return "Unknown";
  }

  const elapsedMs = Math.max(Date.now() - parsed, 0);
  const elapsedSeconds = Math.floor(elapsedMs / 1000);

  if (elapsedSeconds < 5) {
    return "Just now";
  }

  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s ago`;
  }

  const elapsedMinutes = Math.floor(elapsedSeconds / 60);

  if (elapsedMinutes < 60) {
    return `${elapsedMinutes}m ago`;
  }

  const elapsedHours = Math.floor(elapsedMinutes / 60);
  const remainingMinutes = elapsedMinutes % 60;

  if (elapsedHours < 24) {
    return remainingMinutes > 0 ? `${elapsedHours}h ${remainingMinutes}m ago` : `${elapsedHours}h ago`;
  }

  const elapsedDays = Math.floor(elapsedHours / 24);
  return `${elapsedDays}d ago`;
}

function formatUptime(timestamp?: string): string {
  if (!timestamp) {
    return "Not live";
  }

  const parsed = Date.parse(timestamp);

  if (Number.isNaN(parsed)) {
    return "Unknown";
  }

  const elapsedMs = Math.max(Date.now() - parsed, 0);
  const totalMinutes = Math.floor(elapsedMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours <= 0) {
    return `${Math.max(minutes, 1)}m`;
  }

  return `${hours}h ${minutes}m`;
}

function getPlaybackEngine(source: PlaybackSource | null): PlaybackEngine {
  if (!source?.url) {
    return "unknown";
  }

  return source.preferredPlayer;
}

function getRecoveryStateForErrorKind(
  kind: PlaybackErrorRecoveryKind
): PlaybackRecoveryState["state"] {
  switch (kind) {
    case "media":
      return "recovering-media";
    case "network":
      return "recovering-network";
    case "source":
      return "refreshing-source";
    default:
      return "error";
  }
}

function formatQualityLabel(source: PlaybackSource | null, resolution: string | null, bitrateKbps: number | null): string | null {
  if (resolution) {
    return bitrateKbps ? `${resolution} @ ${bitrateKbps} kbps` : resolution;
  }

  return source?.label ?? null;
}

function VideoStageInner({
  liveState,
  sessionMessage,
  launchSequence = 0,
  compactMode = false,
  relayStatus = "idle",
  onRecoveryChange,
  onPlaybackSourceRefresh,
  playbackReloadSequence = 0
}: VideoStageProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<HlsHandle | null>(null);
  const ivsRef = useRef<IvsHandle | null>(null);
  const playerMutedRef = useRef(false);
  const playerVolumeRef = useRef(1);
  const onPlaybackSourceRefreshRef = useRef(onPlaybackSourceRefresh);
  const previousMetadataSignatureRef = useRef<string | null>(null);
  const lastLoadedPlaybackIdentityRef = useRef<string | null>(null);
  const lastAppliedReloadSequenceRef = useRef<number>(0);
  const lastSourceRefreshRequestAtRef = useRef(0);
  const lastIvsEmergencyCatchUpAtRef = useRef(0);
  const autoplayRecoveryAttemptedRef = useRef(false);
  const playbackDiagnosticLastAtRef = useRef<Record<string, number>>({});
  const userPausedRef = useRef(false);
  const hasPlayedSinceSourceLoadRef = useRef(false);
  const suspendPauseTrackingRef = useRef(false);
  const recentRebufferTimestampsRef = useRef<number[]>([]);
  const ivsAutoEdgePaddingRef = useRef(0.45);
  const hlsCatchUpStateRef = useRef<LiveCatchUpState>({
    overshootCount: 0,
    lastHardSeekAt: 0
  });
  const nativeCatchUpStateRef = useRef<LiveCatchUpState>({
    overshootCount: 0,
    lastHardSeekAt: 0
  });
  const source = liveState?.playbackSources.find((candidate) => candidate.kind !== "unresolved");
  const playbackIdentity = buildLivePlaybackIdentity(liveState, source ?? null);
  const sourceUrl = source?.url;
  const resolvedSourceUrl = sourceUrl ? resolvePlaybackUrl(sourceUrl) : null;
  const sourceKind = source?.kind;
  const sourceLabel = source?.label ?? null;
  const sourceMimeType = source?.mimeType;
  const latencyTarget = source?.latencyTarget;
  const playbackEngine = getPlaybackEngine(source ?? null);
  const [latencySeconds, setLatencySeconds] = useState<number | null>(null);
  const [targetLatencySeconds, setTargetLatencySeconds] = useState<number | null>(null);
  const [canJumpToLive, setCanJumpToLive] = useState(false);
  const [activeSourceUrl, setActiveSourceUrl] = useState<string | null>(sourceUrl ?? null);
  const [activeSourceLoadSequence, setActiveSourceLoadSequence] = useState(0);
  const [telemetry, setTelemetry] = useState<PlaybackTelemetry>({
    resolution: null,
    bitrateKbps: null,
    droppedFrames: null,
    bufferAheadSeconds: null,
    playbackRate: null
  });
  const [diagnostics, setDiagnostics] = useState<PlaybackDiagnostics>({
    engine: playbackEngine,
    measuredLatencySeconds: null,
    qualityLabel: null,
    rebufferCount: 0,
    sessionId: null,
    recoveryState: "idle"
  });
  const [playerMuted, setPlayerMuted] = useState(false);
  const [playerVolume, setPlayerVolume] = useState(1);
  const [autoLiveEdgeChasing, setAutoLiveEdgeChasing] = useState(true);
  const [autoplayNotice, setAutoplayNotice] = useState<string | null>(null);
  const [metadataUpdatePulse, setMetadataUpdatePulse] = useState(0);
  const [recoveryState, setRecoveryState] = useState<PlaybackRecoveryState>({
    state: "idle",
    message: null
  });

  function reportPlaybackDiagnostic(event: string, details: Record<string, unknown> = {}) {
    const now = Date.now();
    const noisyEvent = event === "waiting" || event === "stalled" || event === "buffering";
    const lastReportedAt = playbackDiagnosticLastAtRef.current[event] ?? 0;

    if (noisyEvent && now - lastReportedAt < 5_000) {
      return;
    }

    playbackDiagnosticLastAtRef.current[event] = now;
    const element = videoRef.current;
    const safeSourceUrl = activeSourceUrl
      ? (() => {
          try {
            const parsed = new URL(activeSourceUrl, window.location.href);
            return `${parsed.origin}${parsed.pathname}`;
          } catch {
            return activeSourceUrl.split("?")[0];
          }
        })()
      : null;

    window.desktopBridge?.reportPlaybackEvent({
      event,
      capturedAt: new Date(now).toISOString(),
      launchSequence,
      liveStatus: liveState?.status ?? null,
      playbackEngine,
      sourceKind: sourceKind ?? null,
      sourceUrl: safeSourceUrl,
      muted: element?.muted ?? null,
      paused: element?.paused ?? null,
      readyState: element?.readyState ?? null,
      networkState: element?.networkState ?? null,
      currentTime: element && Number.isFinite(element.currentTime) ? element.currentTime : null,
      ...details
    });
  }

  function updateRecoveryState(nextState: PlaybackRecoveryState) {
    setRecoveryState((current) => {
      if (current.state === nextState.state && current.message === nextState.message) {
        return current;
      }

      return nextState;
    });
    setDiagnostics((current) => ({
      ...current,
      recoveryState: nextState.state
    }));
  }

  function requestPlaybackSourceRefresh() {
    const now = Date.now();

    if (now - lastSourceRefreshRequestAtRef.current < 10_000) {
      return;
    }

    lastSourceRefreshRequestAtRef.current = now;
    updateRecoveryState({
      state: "refreshing-source",
      message: "Refreshing the live playback URL from Floatplane."
    });
    onPlaybackSourceRefreshRef.current?.();
  }

  function attemptMutedAutoplayRecovery(message: string) {
    const element = videoRef.current;

    if (!element || autoplayRecoveryAttemptedRef.current) {
      setAutoplayNotice(
        "Browser autoplay rules blocked playback. Bring this tab forward if the stream does not start."
      );
      return;
    }

    autoplayRecoveryAttemptedRef.current = true;
    reportPlaybackDiagnostic("autoplay-recovery-muted", { message });
    setPlayerMuted(true);
    element.muted = true;
    ivsRef.current?.setMuted(true);
    setAutoplayNotice(message);

    if (ivsRef.current) {
      reportPlaybackDiagnostic("play-request", { player: "ivs", recovery: "muted" });
      ivsRef.current.play();
      return;
    }

    reportPlaybackDiagnostic("play-request", { player: "html-media", recovery: "muted" });
    void element.play().then(() => {
      reportPlaybackDiagnostic("play-resolved", { player: "html-media", recovery: "muted" });
    }).catch((error: unknown) => {
      const errorMessage = error instanceof Error ? error.message : String(error);
      reportPlaybackDiagnostic("play-rejected", {
        player: "html-media",
        recovery: "muted",
        message: errorMessage
      });

      if (/interrupted by a new load request/i.test(errorMessage)) {
        return;
      }

      setAutoplayNotice(
        "Browser autoplay rules blocked playback. Bring this tab forward if the stream does not start."
      );
    });
  }

  useEffect(() => {
    onPlaybackSourceRefreshRef.current = onPlaybackSourceRefresh;
  }, [onPlaybackSourceRefresh]);

  useEffect(() => {
    const metadataSignature =
      liveState?.streamTitle || liveState?.summary || liveState?.posterUrl
        ? [
            liveState?.streamTitle ?? "",
            liveState?.summary ?? "",
            liveState?.posterUrl ?? ""
          ].join("|")
        : null;

    if (!metadataSignature) {
      previousMetadataSignatureRef.current = null;
      return;
    }

    if (!previousMetadataSignatureRef.current) {
      previousMetadataSignatureRef.current = metadataSignature;
      return;
    }

    if (previousMetadataSignatureRef.current !== metadataSignature) {
      previousMetadataSignatureRef.current = metadataSignature;
      setMetadataUpdatePulse((current) => current + 1);
    }
  }, [liveState?.posterUrl, liveState?.streamTitle, liveState?.summary]);

  useEffect(() => {
    setDiagnostics((current) => ({
      ...current,
      engine: playbackEngine
    }));
  }, [playbackEngine]);

  useEffect(() => {
    autoplayRecoveryAttemptedRef.current = false;

    if (!resolvedSourceUrl || !playbackIdentity) {
      userPausedRef.current = false;
      hasPlayedSinceSourceLoadRef.current = false;
      lastLoadedPlaybackIdentityRef.current = null;
      setActiveSourceUrl(null);
      return;
    }

    if (
      playbackIdentity !== lastLoadedPlaybackIdentityRef.current ||
      playbackReloadSequence > lastAppliedReloadSequenceRef.current
    ) {
      const previousPlaybackIdentity = lastLoadedPlaybackIdentityRef.current;
      userPausedRef.current = false;
      hasPlayedSinceSourceLoadRef.current = false;
      lastLoadedPlaybackIdentityRef.current = playbackIdentity;
      lastAppliedReloadSequenceRef.current = playbackReloadSequence;
      lastIvsEmergencyCatchUpAtRef.current = 0;
      recentRebufferTimestampsRef.current = [];
      setActiveSourceUrl(resolvedSourceUrl);
      setActiveSourceLoadSequence((current) => current + 1);
      reportPlaybackDiagnostic("source-selected", {
        reloadSequence: playbackReloadSequence,
        sourceChanged: playbackIdentity !== previousPlaybackIdentity
      });
    }
  }, [playbackIdentity, playbackReloadSequence, resolvedSourceUrl]);

  useEffect(() => {
    onRecoveryChange?.(recoveryState);
  }, [onRecoveryChange, recoveryState]);

  useEffect(() => {
    try {
      const storedMuted = window.localStorage.getItem(PLAYER_MUTED_STORAGE_KEY);
      const storedVolume = window.localStorage.getItem(PLAYER_VOLUME_STORAGE_KEY);
      const storedAutoLiveEdge = window.localStorage.getItem(PLAYER_AUTO_LIVE_EDGE_STORAGE_KEY);

      if (storedMuted !== null) {
        // Intentionally not restoring muted state from storage.
        // Starting with volume on is a hard requirement for this app.
        // storedMuted is still read above so the volume-corruption guard
        // below can detect the (muted=false, volume=0) invalid combo.
      }

      if (storedVolume !== null) {
        const parsedVolume = Number(storedVolume);

        if (Number.isFinite(parsedVolume)) {
          // Guard against a previously corrupted volume of 0: if the player
          // is not explicitly muted but the stored volume is 0, the value was
          // almost certainly clobbered by a mute-triggered volumechange event
          // in an earlier session. Reset to full volume in that case.
          const effectiveMuted = storedMuted === "1";
          const restoredVolume = !effectiveMuted && parsedVolume === 0 ? 1 : clampVolume(parsedVolume);
          setPlayerVolume(restoredVolume);
        }
      }

      if (storedAutoLiveEdge !== null) {
        setAutoLiveEdgeChasing(storedAutoLiveEdge !== "0");
      }
    } catch {
      // Storage can be unavailable in hardened browsing contexts.
    }
  }, []);

  useEffect(() => {
    playerMutedRef.current = playerMuted;
    playerVolumeRef.current = playerVolume;

    const element = videoRef.current;

    if (!element) {
      return;
    }

    element.muted = playerMuted;
    element.volume = clampVolume(playerVolume);
    ivsRef.current?.setMuted(playerMuted);
    ivsRef.current?.setVolume(clampVolume(playerVolume));
  }, [playerMuted, playerVolume]);

  function persistAudioPreferences(nextMuted: boolean, nextVolume: number) {
    try {
      window.localStorage.setItem(PLAYER_MUTED_STORAGE_KEY, nextMuted ? "1" : "0");
      window.localStorage.setItem(PLAYER_VOLUME_STORAGE_KEY, clampVolume(nextVolume).toString());
    } catch {
      // Storage can be unavailable in hardened browsing contexts.
    }
  }

  function persistAutoLiveEdgePreference(nextValue: boolean) {
    try {
      window.localStorage.setItem(PLAYER_AUTO_LIVE_EDGE_STORAGE_KEY, nextValue ? "1" : "0");
    } catch {
      // Storage can be unavailable in hardened browsing contexts.
    }
  }

  function syncAudioPreferenceFromElement() {
    const element = videoRef.current;

    if (!element) {
      return;
    }

    const nextMuted = element.muted;
    setPlayerMuted(nextMuted);

    if (!nextMuted) {
      // Only update volume from the element when unmuted. Some Chromium builds
      // report element.volume=0 while muted, which would permanently clobber
      // the user's saved volume level once persisted to localStorage.
      const nextVolume = clampVolume(element.volume);
      setPlayerVolume(nextVolume);
      persistAudioPreferences(nextMuted, nextVolume);
      setAutoplayNotice(null);
    } else {
      persistAudioPreferences(nextMuted, playerVolumeRef.current);
    }
  }

  function tryStartPlayback(options: { ignoreUserPause?: boolean } = {}) {
    const element = videoRef.current;

    if (!element) {
      return;
    }

    if (userPausedRef.current && !options.ignoreUserPause) {
      return;
    }

    element.muted = playerMutedRef.current;
    element.volume = clampVolume(playerVolumeRef.current);

    if (ivsRef.current) {
      reportPlaybackDiagnostic("play-request", { player: "ivs", ignoreUserPause: Boolean(options.ignoreUserPause) });
      ivsRef.current.play();
    } else {
      reportPlaybackDiagnostic("play-request", { player: "html-media", ignoreUserPause: Boolean(options.ignoreUserPause) });
      void element.play().then(() => {
        reportPlaybackDiagnostic("play-resolved", { player: "html-media" });
      }).catch((error: unknown) => {
        const errorMessage = error instanceof Error ? error.message : String(error);
        reportPlaybackDiagnostic("play-rejected", {
          player: "html-media",
          message: errorMessage
        });

        if (/interrupted by a new load request/i.test(errorMessage)) {
          return;
        }

        if (!element.muted) {
          attemptMutedAutoplayRecovery(
            "Background autoplay started muted so the stream could launch reliably. Unmute when ready."
          );
          return;
        }

        setAutoplayNotice(
          "Browser autoplay rules blocked playback. Bring this tab forward if the stream does not start."
        );
      });
    }
  }

  function jumpToLiveEdge(mode: "auto" | "manual" = "manual") {
    const element = videoRef.current;
    const activeIvs = ivsRef.current;
    const isManual = mode === "manual";

    if (!element) {
      return;
    }

    if (mode === "auto" && userPausedRef.current) {
      return;
    }

    if (isManual) {
      userPausedRef.current = false;
    }

    if (playbackEngine === "ivs") {
      const liveLatency = activeIvs ? toFiniteLatency(activeIvs.getLiveLatency()) : null;
      const ivsPosition = activeIvs?.getPosition();
      const autoEdgePaddingSeconds = ivsAutoEdgePaddingRef.current;
      const computedLiveTarget =
        liveLatency !== null && typeof ivsPosition === "number" && Number.isFinite(ivsPosition)
          ? Math.max(
              0,
              ivsPosition +
                liveLatency -
                (isManual ? MANUAL_IVS_EDGE_PADDING_SECONDS : autoEdgePaddingSeconds)
            )
          : null;
      const seekableEdge = getSeekableEdge(element);
      const fallbackTarget =
        seekableEdge !== null
          ? Math.max(
              0,
              seekableEdge - (isManual ? MANUAL_IVS_EDGE_PADDING_SECONDS : autoEdgePaddingSeconds)
            )
          : null;
      const nextTarget = computedLiveTarget ?? fallbackTarget;

      if (nextTarget !== null) {
        if (activeIvs) {
          activeIvs.seekTo(nextTarget);
        } else {
          element.currentTime = nextTarget;
        }
      }

      tryStartPlayback({ ignoreUserPause: isManual });
      return;
    }

    const liveSyncPosition = hlsRef.current?.liveSyncPosition;

    if (liveSyncPosition !== null && liveSyncPosition !== undefined && Number.isFinite(liveSyncPosition)) {
      const safeLiveTarget = Math.max(
        0,
        liveSyncPosition -
          (isManual ? MANUAL_HLS_SAFE_LIVE_SYNC_OFFSET_SECONDS : AUTO_HLS_SAFE_LIVE_SYNC_OFFSET_SECONDS)
      );

      if (Math.abs(element.currentTime - safeLiveTarget) > 0.2) {
        element.currentTime = safeLiveTarget;
      }

      element.playbackRate = 1;
      tryStartPlayback({ ignoreUserPause: isManual });
      return;
    }

    const seekableEdge = getSeekableEdge(element);

    if (seekableEdge === null) {
      return;
    }

    element.currentTime = Math.max(
      0,
      seekableEdge - (isManual ? MANUAL_FALLBACK_EDGE_PADDING_SECONDS : AUTO_FALLBACK_EDGE_PADDING_SECONDS)
    );
    element.playbackRate = 1;
    tryStartPlayback({ ignoreUserPause: isManual });
  }

  useEffect(() => {
    if (!launchSequence || liveState?.status !== "live" || !autoLiveEdgeChasing) {
      return;
    }

    jumpToLiveEdge("auto");
  }, [autoLiveEdgeChasing, launchSequence, liveState?.status, playbackEngine]);

  useEffect(() => {
    const element = videoRef.current;
    let disposed = false;
    let activeHls: HlsHandle | null = null;
    let activeIvs: IvsHandle | null = null;
    let telemetryHandle: number | undefined;
    let canPlayHandler: (() => void) | undefined;
    let playingHandler: (() => void) | undefined;
    let pauseHandler: (() => void) | undefined;
    let waitingHandler: (() => void) | undefined;
    let stalledHandler: (() => void) | undefined;
    let errorHandler: (() => void) | undefined;
    const removeIvsListeners: Array<() => void> = [];

    hlsCatchUpStateRef.current = {
      overshootCount: 0,
      lastHardSeekAt: 0
    };
    nativeCatchUpStateRef.current = {
      overshootCount: 0,
      lastHardSeekAt: 0
    };
    recentRebufferTimestampsRef.current = [];

    function syncTelemetry(
      nextLatencySeconds: number | null,
      nextTargetLatencySeconds: number | null,
      nextCanJumpToLive: boolean
    ) {
      setLatencySeconds(nextLatencySeconds);
      setTargetLatencySeconds(nextTargetLatencySeconds);
      setCanJumpToLive(nextCanJumpToLive);
      setDiagnostics((current) => ({
        ...current,
        measuredLatencySeconds: nextLatencySeconds
      }));
    }

    function updatePlaybackTelemetry(
      qualityLabelOverride?: string | null,
      sessionIdOverride?: string | null
    ) {
      const video = videoRef.current;
      const activeHandle = hlsRef.current;

      if (!video) {
        return;
      }

      const currentLevel =
        activeHandle && activeHandle.currentLevel >= 0
          ? activeHandle.levels[activeHandle.currentLevel]
          : undefined;
      const resolution =
        video.videoWidth > 0 && video.videoHeight > 0
          ? `${video.videoWidth}×${video.videoHeight}`
          : currentLevel?.width && currentLevel?.height
            ? `${currentLevel.width}×${currentLevel.height}`
            : null;
      const playbackQuality = video.getVideoPlaybackQuality?.();
      const droppedFrames =
        playbackQuality?.droppedVideoFrames ??
        ((video as HTMLVideoElement & { webkitDroppedFrameCount?: number }).webkitDroppedFrameCount ?? null);
      const bufferAheadSeconds =
        video.buffered.length > 0
          ? Math.max(0, video.buffered.end(video.buffered.length - 1) - video.currentTime)
          : null;

      setTelemetry({
        resolution,
        bitrateKbps: currentLevel?.bitrate ? Math.round(currentLevel.bitrate / 1000) : null,
        droppedFrames,
        bufferAheadSeconds,
        playbackRate: Number.isFinite(video.playbackRate) ? video.playbackRate : null
      });

      setDiagnostics((current) => ({
        ...current,
        qualityLabel:
          qualityLabelOverride ??
          formatQualityLabel(
            source ? { ...source, label: sourceLabel ?? source.label, mimeType: sourceMimeType } : null,
            resolution,
            currentLevel?.bitrate ? Math.round(currentLevel.bitrate / 1000) : null
          ),
        sessionId: sessionIdOverride ?? current.sessionId
      }));
    }

    function recordRebuffer() {
      const now = Date.now();
      const nextTimestamps = [
        ...recentRebufferTimestampsRef.current.filter((timestamp) => now - timestamp < IVS_REBUFFER_WINDOW_MS),
        now
      ];
      recentRebufferTimestampsRef.current = nextTimestamps;
      setDiagnostics((current) => ({
        ...current,
        rebufferCount: current.rebufferCount + 1
      }));

      if (
        playbackEngine === "ivs" &&
        evaluateIvsStabilityTuning({
          recentRebufferCount: nextTimestamps.length,
          msSinceLastRebuffer: 0
        }).shouldRefreshPlaybackSource
      ) {
        requestPlaybackSourceRefresh();
      }
    }

    function applyIvsStabilityTuning(now = Date.now()) {
      const lastRebufferAt =
        recentRebufferTimestampsRef.current.length > 0
          ? recentRebufferTimestampsRef.current[recentRebufferTimestampsRef.current.length - 1]
          : null;
      const tuning = evaluateIvsStabilityTuning({
        recentRebufferCount: recentRebufferTimestampsRef.current.length,
        msSinceLastRebuffer: lastRebufferAt === null ? null : now - lastRebufferAt
      });

      ivsAutoEdgePaddingRef.current = tuning.autoEdgePaddingSeconds;
      activeIvs?.setLiveMaxLatency?.(tuning.maxLatencySeconds);
      activeIvs?.setLiveSpeedUpRate?.(tuning.speedUpRate);

      return tuning;
    }

    function onIvsEvent<K extends Parameters<IvsHandle["addEventListener"]>[0]>(
      name: K,
      handler: Parameters<IvsHandle["addEventListener"]>[1]
    ) {
      if (!activeIvs) {
        return;
      }

      activeIvs.addEventListener(name, handler as never);
      removeIvsListeners.push(() => {
        activeIvs?.removeEventListener(name, handler as never);
      });
    }

    if (!element || !activeSourceUrl) {
      element?.removeAttribute("src");
      element?.load();
      syncTelemetry(null, null, false);
      setAutoplayNotice(null);
      updateRecoveryState({
        state: "idle",
        message: null
      });
      setTelemetry({
        resolution: null,
        bitrateKbps: null,
        droppedFrames: null,
        bufferAheadSeconds: null,
        playbackRate: null
      });
      setDiagnostics((current) => ({
        ...current,
        measuredLatencySeconds: null,
        qualityLabel: null,
        rebufferCount: 0,
        sessionId: null
      }));
      return;
    }

    canPlayHandler = () => {
      reportPlaybackDiagnostic("canplay");
      updateRecoveryState({
        state: "idle",
        message: null
      });
      tryStartPlayback();
    };
    playingHandler = () => {
      reportPlaybackDiagnostic("playing");
      hasPlayedSinceSourceLoadRef.current = true;
      userPausedRef.current = false;
      updateRecoveryState({
        state: "idle",
        message: null
      });
    };
    pauseHandler = () => {
      reportPlaybackDiagnostic("pause", {
        treatedAsUserPause: shouldTreatPauseAsUserPause({
          pauseTrackingSuspended: suspendPauseTrackingRef.current,
          playbackEnded: element.ended,
          hasPlayedSinceSourceLoad: hasPlayedSinceSourceLoadRef.current
        })
      });
      if (
        !shouldTreatPauseAsUserPause({
          pauseTrackingSuspended: suspendPauseTrackingRef.current,
          playbackEnded: element.ended,
          hasPlayedSinceSourceLoad: hasPlayedSinceSourceLoadRef.current
        })
      ) {
        return;
      }

      userPausedRef.current = true;
      updateRecoveryState({
        state: "idle",
        message: "Playback paused."
      });
    };
    waitingHandler = () => {
      reportPlaybackDiagnostic("waiting");
      if (liveState?.status !== "live") {
        return;
      }

      recordRebuffer();
      updateRecoveryState({
        state: "buffering",
        message: "Playback is buffering and trying to catch back up to the live edge."
      });
    };
    stalledHandler = () => {
      reportPlaybackDiagnostic("stalled");
      updateRecoveryState({
        state: "recovering-network",
        message: "Playback stalled. Reconnecting to the live stream now."
      });
    };
    errorHandler = () => {
      const decision = classifyHtmlMediaError(element.error);
      reportPlaybackDiagnostic("media-error", {
        code: element.error?.code ?? null,
        message: element.error?.message ?? null,
        recoveryKind: decision.kind,
        recoveryMessage: decision.message
      });
      updateRecoveryState({
        state: getRecoveryStateForErrorKind(decision.kind),
        message: decision.message
      });
      requestPlaybackSourceRefresh();
    };
    element.addEventListener("canplay", canPlayHandler);
    element.addEventListener("playing", playingHandler);
    element.addEventListener("pause", pauseHandler);
    element.addEventListener("waiting", waitingHandler);
    element.addEventListener("stalled", stalledHandler);
    element.addEventListener("error", errorHandler);
    element.muted = playerMutedRef.current;
    element.volume = clampVolume(playerVolumeRef.current);
    setAutoplayNotice(null);

    if (playbackEngine === "ivs" && sourceKind === "hls" && isIvsPlayerSupported) {
      reportPlaybackDiagnostic("player-created", { player: "ivs" });
      activeIvs = createIvsPlayer({
        wasmWorker: ivsWasmWorkerUrl,
        wasmBinary: ivsWasmBinaryUrl,
        logLevel: IvsLogLevel.ERROR
      }) as IvsHandle;
      ivsRef.current = activeIvs;
      hlsRef.current = null;
      activeIvs.attachHTMLVideoElement(element);
      activeIvs.setAutoplay(true);
      activeIvs.setLiveLowLatencyEnabled(true);
      activeIvs.setRebufferToLive(true);
      activeIvs.setInitialBufferDuration(
        evaluateIvsStabilityTuning({
          recentRebufferCount: 0,
          msSinceLastRebuffer: null
        }).initialBufferSeconds
      );
      activeIvs.setAutoQualityMode(true);
      activeIvs.setMuted(playerMutedRef.current);
      activeIvs.setVolume(clampVolume(playerVolumeRef.current));
      applyIvsStabilityTuning();

      onIvsEvent(IvsPlayerState.READY, () => {
        reportPlaybackDiagnostic("ivs-ready", {
          sessionId: activeIvs?.getSessionId() ?? null
        });
        updateRecoveryState({
          state: "idle",
          message: null
        });
        updatePlaybackTelemetry(
          formatQualityLabel(
            source ? { ...source, label: sourceLabel ?? source.label, mimeType: sourceMimeType } : null,
            element.videoWidth > 0 && element.videoHeight > 0 ? `${element.videoWidth}×${element.videoHeight}` : null,
            null
          ),
          activeIvs?.getSessionId() ?? null
        );
      });
      onIvsEvent(IvsPlayerState.PLAYING, () => {
        reportPlaybackDiagnostic("ivs-playing", { player: "ivs" });
        updateRecoveryState({
          state: "idle",
          message: null
        });
      });
      onIvsEvent(IvsPlayerState.BUFFERING, () => {
        reportPlaybackDiagnostic("buffering", { player: "ivs" });
        updateRecoveryState({
          state: "buffering",
          message: "The IVS player is buffering while staying near the live edge."
        });
      });
      onIvsEvent(IvsPlayerEventType.REBUFFERING, () => {
        reportPlaybackDiagnostic("rebuffering", { player: "ivs" });
        recordRebuffer();
        updateRecoveryState({
          state: "recovering-network",
          message: "The IVS player rebuffered and is recovering the live stream."
        });
      });
      onIvsEvent(IvsPlayerEventType.QUALITY_CHANGED, () => {
        const quality = activeIvs?.getQuality();
        const resolution =
          quality?.width && quality?.height ? `${quality.width}×${quality.height}` : null;
        const bitrateKbps = quality?.bitrate ? Math.round(quality.bitrate / 1000) : null;

        updatePlaybackTelemetry(
          formatQualityLabel(
            source ? { ...source, label: sourceLabel ?? source.label, mimeType: sourceMimeType } : null,
            resolution,
            bitrateKbps
          ),
          activeIvs?.getSessionId() ?? null
        );
      });
      onIvsEvent(IvsPlayerEventType.PLAYBACK_BLOCKED, () => {
        reportPlaybackDiagnostic("autoplay-blocked", { player: "ivs", reason: "playback-blocked" });
        attemptMutedAutoplayRecovery(
          "Background autoplay started muted so the stream could launch reliably. Unmute when ready."
        );
      });
      onIvsEvent(IvsPlayerEventType.AUDIO_BLOCKED, () => {
        reportPlaybackDiagnostic("autoplay-blocked", { player: "ivs", reason: "audio-blocked" });
        attemptMutedAutoplayRecovery(
          "Background autoplay started muted so the stream could launch reliably. Unmute when ready."
        );
      });
      onIvsEvent(IvsPlayerEventType.ERROR, (payload) => {
        const decision = classifyIvsPlaybackError({
          type: payload.type,
          message: payload.message
        });

        reportPlaybackDiagnostic("ivs-error", {
          type: payload.type ?? null,
          message: payload.message ?? null,
          recoveryKind: decision.kind,
          recoveryMessage: decision.message
        });

        updateRecoveryState({
          state: getRecoveryStateForErrorKind(decision.kind),
          message: decision.message
        });
        requestPlaybackSourceRefresh();
      });

      telemetryHandle = window.setInterval(() => {
        const video = videoRef.current;

        if (!video || !activeIvs) {
          return;
        }

        const quality = activeIvs.getQuality();
        const qualityResolution =
          quality?.width && quality?.height ? `${quality.width}×${quality.height}` : null;
        const qualityBitrateKbps = quality?.bitrate ? Math.round(quality.bitrate / 1000) : null;
        const nextLatencySeconds = toFiniteLatency(activeIvs.getLiveLatency());
        const nextCanJumpToLive = nextLatencySeconds !== null || getSeekableEdge(video) !== null;

        syncTelemetry(nextLatencySeconds, latencyTarget === "low" ? 2 : null, nextCanJumpToLive);
        updatePlaybackTelemetry(
          formatQualityLabel(
            source ? { ...source, label: sourceLabel ?? source.label, mimeType: sourceMimeType } : null,
            qualityResolution,
            qualityBitrateKbps
          ),
          activeIvs?.getSessionId() ?? null
        );

        const now = Date.now();
        const tuning = applyIvsStabilityTuning(now);

        if (
          autoLiveEdgeChasing &&
          nextLatencySeconds !== null &&
          nextLatencySeconds > tuning.emergencyCatchUpThresholdSeconds &&
          now - lastIvsEmergencyCatchUpAtRef.current > IVS_EMERGENCY_CATCH_UP_COOLDOWN_MS
        ) {
          lastIvsEmergencyCatchUpAtRef.current = now;
          jumpToLiveEdge("auto");
        }
      }, 500);

      activeIvs.load(activeSourceUrl, {
        mediaType: sourceMimeType ?? "application/x-mpegURL"
      });
      tryStartPlayback();

      return () => {
        disposed = true;
        hlsRef.current = null;
        ivsRef.current = null;
        if (canPlayHandler) {
          element.removeEventListener("canplay", canPlayHandler);
        }
        if (playingHandler) {
          element.removeEventListener("playing", playingHandler);
        }
        if (pauseHandler) {
          element.removeEventListener("pause", pauseHandler);
        }
        if (waitingHandler) {
          element.removeEventListener("waiting", waitingHandler);
        }
        if (stalledHandler) {
          element.removeEventListener("stalled", stalledHandler);
        }
        if (errorHandler) {
          element.removeEventListener("error", errorHandler);
        }
        if (telemetryHandle !== undefined) {
          window.clearInterval(telemetryHandle);
        }
        removeIvsListeners.forEach((remove) => remove());
        activeIvs?.delete();
        suspendPauseTrackingRef.current = true;
        element.removeAttribute("src");
        element.load();
        suspendPauseTrackingRef.current = false;
        syncTelemetry(null, null, false);
      };
    }

    if (sourceKind === "hls") {
      void import("hls.js").then(({ default: Hls }) => {
        if (disposed || !videoRef.current) {
          return;
        }

        if (Hls.isSupported()) {
          reportPlaybackDiagnostic("player-created", { player: "hls" });
          const useLowLatencyProfile = latencyTarget === "low";
          activeHls = new Hls({
            startPosition: -1,
            lowLatencyMode: useLowLatencyProfile,
            liveSyncMode: useLowLatencyProfile ? "edge" : "buffered",
            liveDurationInfinity: true,
            backBufferLength: useLowLatencyProfile ? 30 : 90,
            maxBufferLength: useLowLatencyProfile ? 6 : 12,
            maxMaxBufferLength: useLowLatencyProfile ? 10 : 24,
            liveSyncDurationCount: useLowLatencyProfile ? 1 : 2,
            liveMaxLatencyDurationCount: useLowLatencyProfile ? 2 : 5,
            liveSyncOnStallIncrease: useLowLatencyProfile ? 0.2 : 1,
            maxLiveSyncPlaybackRate: useLowLatencyProfile ? 1.35 : 1.01
          });
          hlsRef.current = activeHls;

          activeHls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal || !activeHls) {
              return;
            }

            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              updateRecoveryState({
                state: "recovering-network",
                message: "Playback lost the live connection. Refreshing the Floatplane playback URL."
              });
              activeHls.startLoad();
              requestPlaybackSourceRefresh();
              return;
            }

            if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              updateRecoveryState({
                state: "recovering-media",
                message: "Playback decoder issue detected. Recovering the video pipeline."
              });
              activeHls.recoverMediaError();
              return;
            }

            updateRecoveryState({
              state: "error",
              message: "Playback encountered a fatal stream error. Refreshing the Floatplane playback URL."
            });
            requestPlaybackSourceRefresh();
          });

          telemetryHandle = window.setInterval(() => {
            const video = videoRef.current;

            if (!video || !activeHls) {
              return;
            }

            const nextLatencySeconds = toFiniteLatency(activeHls.latency);
            const nextTargetLatencySeconds = toFiniteLatency(activeHls.targetLatency);
            const liveSyncPosition = activeHls.liveSyncPosition;
            const canSeekToLive =
              liveSyncPosition !== null &&
              liveSyncPosition !== undefined &&
              Number.isFinite(liveSyncPosition);

            syncTelemetry(nextLatencySeconds, nextTargetLatencySeconds, canSeekToLive);
            updatePlaybackTelemetry();

            if (nextLatencySeconds === null || nextTargetLatencySeconds === null || !canSeekToLive) {
              hlsCatchUpStateRef.current = {
                ...hlsCatchUpStateRef.current,
                overshootCount: 0
              };
              return;
            }

            if (!autoLiveEdgeChasing) {
              hlsCatchUpStateRef.current = {
                ...hlsCatchUpStateRef.current,
                overshootCount: 0
              };
              video.playbackRate = 1;
              return;
            }

            const catchUpDecision = evaluateHlsLiveCatchUp({
              latencySeconds: nextLatencySeconds,
              targetLatencySeconds: nextTargetLatencySeconds,
              latencyTarget: latencyTarget ?? "standard",
              state: hlsCatchUpStateRef.current,
              nowMs: Date.now()
            });
            hlsCatchUpStateRef.current = catchUpDecision.state;

            if (catchUpDecision.hardSeek) {
              if (window.localStorage?.getItem("wan-verbose-logging") === "1") {
                console.warn(`[Player] Hard-seek jump to live edge (latency: ${nextLatencySeconds}s)`);
              }
              jumpToLiveEdge("auto");
              return;
            }

            if (useLowLatencyProfile) {
              return;
            }

            if (video.playbackRate !== catchUpDecision.playbackRate) {
              if (window.localStorage?.getItem("wan-verbose-logging") === "1" && catchUpDecision.playbackRate > 1) {
                console.warn(`[Player] Speeding up playback to ${catchUpDecision.playbackRate}x (latency: ${nextLatencySeconds}s)`);
              }
              video.playbackRate = catchUpDecision.playbackRate;
            }
          }, useLowLatencyProfile ? 750 : 1_500);

          activeHls.loadSource(activeSourceUrl);
          activeHls.attachMedia(videoRef.current);
          activeHls.startLoad(-1);
          tryStartPlayback();
          return;
        }

        reportPlaybackDiagnostic("player-created", { player: "native" });
        videoRef.current.src = activeSourceUrl;
        tryStartPlayback();
      });

      return () => {
        disposed = true;
        hlsRef.current = null;
        if (canPlayHandler) {
          element.removeEventListener("canplay", canPlayHandler);
        }
        if (playingHandler) {
          element.removeEventListener("playing", playingHandler);
        }
        if (pauseHandler) {
          element.removeEventListener("pause", pauseHandler);
        }
        if (waitingHandler) {
          element.removeEventListener("waiting", waitingHandler);
        }
        if (stalledHandler) {
          element.removeEventListener("stalled", stalledHandler);
        }
        if (errorHandler) {
          element.removeEventListener("error", errorHandler);
        }
        if (telemetryHandle !== undefined) {
          window.clearInterval(telemetryHandle);
        }
        activeHls?.destroy();
        suspendPauseTrackingRef.current = true;
        element.removeAttribute("src");
        element.load();
        suspendPauseTrackingRef.current = false;
        syncTelemetry(null, null, false);
      };
    }

    reportPlaybackDiagnostic("player-created", { player: "native" });
    element.src = activeSourceUrl;
    tryStartPlayback();

    telemetryHandle = window.setInterval(() => {
      const video = videoRef.current;

      if (!video) {
        return;
      }

      const seekableEdge = getSeekableEdge(video);
      const nextLatencySeconds =
        seekableEdge === null ? null : Math.max(0, seekableEdge - video.currentTime);

      syncTelemetry(nextLatencySeconds, null, seekableEdge !== null);
      updatePlaybackTelemetry();

      if (nextLatencySeconds === null) {
        nativeCatchUpStateRef.current = {
          ...nativeCatchUpStateRef.current,
          overshootCount: 0
        };
        return;
      }

      if (!autoLiveEdgeChasing) {
        nativeCatchUpStateRef.current = {
          ...nativeCatchUpStateRef.current,
          overshootCount: 0
        };
        video.playbackRate = 1;
        return;
      }

      const catchUpDecision = evaluateNativeLiveCatchUp({
        latencySeconds: nextLatencySeconds,
        state: nativeCatchUpStateRef.current,
        nowMs: Date.now()
      });
      nativeCatchUpStateRef.current = catchUpDecision.state;

      if (catchUpDecision.hardSeek) {
        jumpToLiveEdge("auto");
        return;
      }

      video.playbackRate = catchUpDecision.playbackRate;
    }, 1_500);

    return () => {
      disposed = true;
      hlsRef.current = null;
      if (canPlayHandler) {
        element.removeEventListener("canplay", canPlayHandler);
      }
      if (playingHandler) {
        element.removeEventListener("playing", playingHandler);
      }
      if (pauseHandler) {
        element.removeEventListener("pause", pauseHandler);
      }
      if (waitingHandler) {
        element.removeEventListener("waiting", waitingHandler);
      }
      if (stalledHandler) {
        element.removeEventListener("stalled", stalledHandler);
      }
      if (errorHandler) {
        element.removeEventListener("error", errorHandler);
      }
      if (telemetryHandle !== undefined) {
        window.clearInterval(telemetryHandle);
      }
      suspendPauseTrackingRef.current = true;
      element.removeAttribute("src");
      element.load();
      suspendPauseTrackingRef.current = false;
      syncTelemetry(null, null, false);
    };
  }, [activeSourceLoadSequence, activeSourceUrl, autoLiveEdgeChasing, latencyTarget, liveState?.status, playbackEngine, sourceKind, sourceLabel, sourceMimeType]);

  const latencyLabel = activeSourceUrl
    ? latencySeconds !== null
      ? `${latencySeconds.toFixed(1)}s behind`
      : "Measuring live edge"
    : "Awaiting source";
  const isNearLive =
    latencySeconds !== null &&
    latencySeconds <=
      Math.max(targetLatencySeconds ?? (latencyTarget === "low" ? 3 : 5), latencyTarget === "low" ? 3 : 5);
  const hasConfirmedStartTime = Boolean(liveState?.startedAt);
  const streamInfoItems = [
    {
      label: "Status",
      value: humanizeLabel(liveState?.status ?? "standby")
    },
    {
      label: "Creator",
      value: liveState?.creatorName ?? "WAN Show"
    },
    {
      label: hasConfirmedStartTime ? "Started" : "Last refresh",
      value: hasConfirmedStartTime
        ? formatStreamTimestamp(liveState?.startedAt)
        : formatRelativeFreshness(liveState?.refreshedAt)
    },
    {
      label: hasConfirmedStartTime ? "Uptime" : "Start time",
      value: hasConfirmedStartTime
        ? liveState?.status === "live"
          ? formatUptime(liveState?.startedAt)
          : "Awaiting launch"
        : liveState?.status === "live"
          ? "Unavailable from Floatplane"
          : "Awaiting launch"
    },
    {
      label: "Playback",
      value: sourceLabel ?? "Awaiting source"
    },
    {
      label: "Engine",
      value: diagnostics.engine === "ivs" ? "Amazon IVS" : diagnostics.engine === "hls" ? "hls.js" : diagnostics.engine === "native" ? "Native" : "Pending"
    },
    {
      label: "Chat",
      value: liveState?.chatCapability.canSend
        ? "Interactive"
        : liveState?.chatCapability.canRead
          ? "Read only"
          : "Offline"
    },
    {
      label: "Relay",
      value: humanizeLabel(relayStatus)
    },
    {
      label: "Audio",
      value: autoplayNotice ?? (playerMuted ? "Muted" : "Live through player")
    },
    {
      label: "Recovery",
      value: humanizeLabel(diagnostics.recoveryState)
    }
  ];
  const telemetryItems = [
    {
      label: "Quality",
      value: diagnostics.qualityLabel ?? "Measuring"
    },
    {
      label: "Resolution",
      value: telemetry.resolution ?? "Waiting"
    },
    {
      label: "Bitrate",
      value: telemetry.bitrateKbps ? `${telemetry.bitrateKbps} kbps` : "Adaptive"
    },
    {
      label: "Buffer ahead",
      value:
        telemetry.bufferAheadSeconds !== null ? `${telemetry.bufferAheadSeconds.toFixed(1)}s` : "Measuring"
    },
    {
      label: "Dropped frames",
      value: telemetry.droppedFrames !== null ? telemetry.droppedFrames.toString() : "n/a"
    },
    {
      label: "Playback rate",
      value: telemetry.playbackRate !== null ? `${telemetry.playbackRate.toFixed(2)}x` : "n/a"
    },
    {
      label: "Rebuffers",
      value: diagnostics.rebufferCount.toString()
    },
    {
      label: "Session ID",
      value: diagnostics.sessionId ? `${diagnostics.sessionId.slice(0, 12)}…` : "Pending"
    }
  ];
  const metadataPulseClass =
    metadataUpdatePulse > 0
      ? metadataUpdatePulse % 2 === 0
        ? "metadata-refresh-a"
        : "metadata-refresh-b"
      : "";

  return (
    <section className={`video-stage ${compactMode ? "is-compact" : ""}`.trim()}>
      <div className="video-frame">
        <video
          ref={videoRef}
          className={`video-player ${activeSourceUrl ? "" : "is-idle"}`.trim()}
          controls={Boolean(activeSourceUrl)}
          autoPlay
          muted={playerMuted}
          onVolumeChange={syncAudioPreferenceFromElement}
          playsInline
        />
        {!activeSourceUrl ? (
          <div className="video-placeholder">
            <span>Playback source pending capture</span>
            <p>
              The UI is ready for a captured Floatplane playback URL. Until then, the fixture relay
              keeps the session flow, chat handling, and layout testable.
            </p>
          </div>
        ) : null}
      </div>

      <div className="stream-info-panel">
        <div className="stream-overview">
          {!compactMode ? (
            <div className={`stream-poster-shell ${metadataPulseClass}`.trim()}>
              {resolvePosterUrl(liveState?.posterUrl) ? (
                <img
                  alt={`${liveState.streamTitle} poster`}
                  className="stream-poster"
                  src={resolvePosterUrl(liveState.posterUrl)!}
                />
              ) : (
                <div className="stream-poster-fallback">{(liveState?.creatorName ?? "WAN").slice(0, 3)}</div>
              )}
            </div>
          ) : null}

          <div className={`stream-overview-copy ${metadataPulseClass}`.trim()}>
            <h2>{liveState?.streamTitle ?? "Bootstrapping local relay"}</h2>
            <p>{liveState?.summary ?? sessionMessage}</p>
          </div>

          <div className="stream-live-rail">
            <span className="meta-label">Live edge</span>
            <strong className="stream-live-value">{latencyLabel}</strong>
            <div className="live-edge-controls">
              <button
                className={`live-edge-button ${isNearLive ? "is-live" : ""}`.trim()}
                disabled={!canJumpToLive}
                onClick={() => jumpToLiveEdge("manual")}
                type="button"
              >
                {isNearLive ? "Live" : "Catch up"}
              </button>
              {playbackEngine !== "ivs" ? (
                <button
                  aria-pressed={autoLiveEdgeChasing}
                  className={`live-edge-button live-edge-toggle ${autoLiveEdgeChasing ? "is-enabled" : ""}`.trim()}
                  onClick={() => {
                    const nextValue = !autoLiveEdgeChasing;
                    setAutoLiveEdgeChasing(nextValue);
                    persistAutoLiveEdgePreference(nextValue);
                  }}
                  type="button"
                >
                  Auto chase {autoLiveEdgeChasing ? "on" : "off"}
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {recoveryState.message ? (
          <div className={`player-recovery-banner is-${recoveryState.state}`.trim()}>
            <strong>
              {recoveryState.state === "error"
                ? "Recovery needed"
                : recoveryState.state === "refreshing-source"
                  ? "Refreshing source"
                : recoveryState.state === "recovering-network"
                  ? "Reconnecting stream"
                  : recoveryState.state === "recovering-media"
                    ? "Recovering playback"
                    : "Buffering"}
            </strong>
            <span>{recoveryState.message}</span>
          </div>
        ) : null}

        {!compactMode ? (
          <div className="stream-info-bar">
            {streamInfoItems.map((item) => (
              <div className="stream-info-item" key={item.label}>
                <span className="meta-label">{item.label}</span>
                <strong>{item.value}</strong>
              </div>
            ))}
          </div>
        ) : null}

        {!compactMode ? (
          <div className="telemetry-strip">
            {telemetryItems.map((item) => (
              <div className="telemetry-inline" key={item.label}>
                <span className="meta-label">{item.label}</span>
                <strong>{item.value}</strong>
              </div>
            ))}
          </div>
        ) : null}
      </div>

    </section>
  );
}

function resolvePlaybackUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate, window.location.href);
    return parsed.protocol === "http:" &&
      parsed.origin === window.location.origin &&
      parsed.pathname.startsWith("/wan/playback/")
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function resolvePosterUrl(candidate: string | undefined): string | null {
  if (!candidate) {
    return null;
  }

  try {
    const parsed = new URL(candidate, window.location.href);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export const VideoStage = memo(VideoStageInner);
