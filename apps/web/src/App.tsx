import {
  useCallback,
  startTransition,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from "react";
import type {
  BackgroundWatchSettings,
  ChatMessage,
  ChatStreamEvent,
  DesktopPreferences,
  DesktopDiagnosticsSnapshot,
  DesktopSimulationSettings,
  DesktopState,
  PlaybackSource,
  SessionState,
  WanLiveState
} from "@shared";
import { DEFAULT_DESKTOP_PREFERENCES } from "@shared";
import { ChatPane } from "./components/ChatPane";
import { DesktopControlPanel } from "./components/DesktopControlPanel";
import { RecoveryNoticeStrip } from "./components/RecoveryNoticeStrip";
import { ShellHeader } from "./components/ShellHeader";
import { VideoStage, type PlaybackRecoveryState } from "./components/VideoStage";
import { getChatMessageFlags } from "./lib/chat-feed";
import {
  markMessagesFromAuthor,
  mergeMessages,
  normalizeChatBody,
  reconcileIncomingMessages,
  type PendingOwnMessage
} from "./lib/chat-ownership";
import { buildLiveStreamIdentity } from "./lib/playback-identity";
import {
  bootstrapSession,
  cancelManagedConnect,
  completeManagedConnect,
  fetchWanLiveState,
  getSessionState,
  logoutSession,
  sendChatMessage,
  startManagedConnect
} from "./lib/api";

type RelayStatus = "idle" | "connecting" | "live" | "reconnecting";
type NoticeTone = "info" | "warning" | "error";
const FAST_DISCOVERY_REFRESH_MS = 5_000;
const LIVE_REFRESH_INTERVAL_MS = 15_000;
const HIDDEN_DISCOVERY_REFRESH_MS = 20_000;
const HIDDEN_LIVE_REFRESH_MS = 30_000;
const CHAT_PANEL_WIDTH_STORAGE_KEY = "wan-signal-chat-panel-width";
const DEFAULT_CHAT_PANEL_WIDTH_PERCENT = 30;
const MIN_CHAT_PANEL_WIDTH_PERCENT = 22;
const MAX_CHAT_PANEL_WIDTH_PERCENT = 46;
interface RecoveryNotice {
  id: string;
  title: string;
  message: string;
  tone: NoticeTone;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }

  return fallback;
}

function getCurrentUsername(messages: ChatMessage[]): string | null {
  return [...messages].reverse().find((message) => message.isOwn)?.authorName ?? null;
}

export function App() {
  const isDesktop = Boolean(window.desktopBridge?.isDesktop);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const [session, setSession] = useState<SessionState | null>(null);
  const [desktopState, setDesktopState] = useState<DesktopState | null>(null);
  const [diagnostics, setDiagnostics] = useState<DesktopDiagnosticsSnapshot | null>(null);
  const [liveState, setLiveState] = useState<WanLiveState | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [relayStatus, setRelayStatus] = useState<RelayStatus>("idle");
  const [composer, setComposer] = useState("");
  const [flash, setFlash] = useState<string | null>(null);
  const [liveRefreshIssue, setLiveRefreshIssue] = useState<string | null>(null);
  const [playbackRecovery, setPlaybackRecovery] = useState<PlaybackRecoveryState>({
    state: "idle",
    message: null
  });
  const [playbackReloadSequence, setPlaybackReloadSequence] = useState(0);
  const [sending, setSending] = useState(false);
  const [showDesktopControls, setShowDesktopControls] = useState(false);
  const [chatPanelWidthPercent, setChatPanelWidthPercent] = useState(() => {
    try {
      const stored = window.localStorage.getItem(CHAT_PANEL_WIDTH_STORAGE_KEY);
      const parsed = stored ? Number.parseFloat(stored) : Number.NaN;

      if (Number.isFinite(parsed)) {
        return clamp(parsed, MIN_CHAT_PANEL_WIDTH_PERCENT, MAX_CHAT_PANEL_WIDTH_PERCENT);
      }
    } catch {
      // Storage can be unavailable in hardened browsing contexts.
    }

    return DEFAULT_CHAT_PANEL_WIDTH_PERCENT;
  });
  const [isDocumentVisible, setIsDocumentVisible] = useState(
    () => document.visibilityState === "visible"
  );
  const [notificationPermission, setNotificationPermission] = useState<
    NotificationPermission | "unsupported"
  >(() => ("Notification" in window ? Notification.permission : "unsupported"));
  const liveRefreshRef = useRef<Promise<void> | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const pendingOwnMessagesRef = useRef<PendingOwnMessage[]>([]);
  const chatCapabilityModeRef = useRef<WanLiveState["chatCapability"]["mode"] | null>(null);
  const hasSyncedLiveChatCapabilityRef = useRef(false);
  const previousLiveKeyRef = useRef<string | null>(null);
  const previousLaunchSequenceRef = useRef<number>(0);
  const previousSessionStatusRef = useRef<SessionState["status"] | null>(null);
  const previousMetadataSignatureRef = useRef<string | null>(null);
  const hasPlaybackSource = Boolean(
    liveState?.playbackSources.some((candidate) => candidate.kind !== "unresolved" && candidate.url)
  );
  const activePlaybackSource =
    liveState?.playbackSources.find((candidate) => candidate.kind !== "unresolved" && candidate.url) ??
    null;
  const visibleRefreshIntervalMs =
    liveState?.status === "live" && hasPlaybackSource
      ? LIVE_REFRESH_INTERVAL_MS
      : FAST_DISCOVERY_REFRESH_MS;
  const hiddenRefreshIntervalMs =
    liveState?.status === "live" && hasPlaybackSource
      ? HIDDEN_LIVE_REFRESH_MS
      : HIDDEN_DISCOVERY_REFRESH_MS;
  const liveRefreshIntervalMs = isDocumentVisible
    ? visibleRefreshIntervalMs
    : hiddenRefreshIntervalMs;
  const desktopPreferences = desktopState?.preferences ?? DEFAULT_DESKTOP_PREFERENCES;
  const compactPlayerMode =
    Boolean(isDesktop && desktopState?.preferences.window.compactMode && session?.status === "authenticated");
  const workspaceStyle = compactPlayerMode
    ? undefined
    : ({
        "--chat-panel-width": `${chatPanelWidthPercent}%`
      } as CSSProperties);

  function persistChatPanelWidth(nextWidthPercent: number) {
    const clampedWidth = clamp(
      Number(nextWidthPercent.toFixed(2)),
      MIN_CHAT_PANEL_WIDTH_PERCENT,
      MAX_CHAT_PANEL_WIDTH_PERCENT
    );

    setChatPanelWidthPercent(clampedWidth);

    try {
      window.localStorage.setItem(CHAT_PANEL_WIDTH_STORAGE_KEY, clampedWidth.toString());
    } catch {
      // Storage can be unavailable in hardened browsing contexts.
    }
  }

  function updateChatPanelWidthFromPointer(clientX: number) {
    const workspace = workspaceRef.current;

    if (!workspace) {
      return;
    }

    const bounds = workspace.getBoundingClientRect();
    const minWidthPx = Math.max(320, bounds.width * (MIN_CHAT_PANEL_WIDTH_PERCENT / 100));
    const maxWidthPx = Math.min(860, bounds.width * (MAX_CHAT_PANEL_WIDTH_PERCENT / 100));
    const targetWidthPx = clamp(bounds.right - clientX, minWidthPx, maxWidthPx);
    persistChatPanelWidth((targetWidthPx / bounds.width) * 100);
  }

  function handleWorkspaceDividerPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (compactPlayerMode) {
      return;
    }

    resizeCleanupRef.current?.();
    document.body.classList.add("is-resizing-panels");
    updateChatPanelWidthFromPointer(event.clientX);

    const handlePointerMove = (moveEvent: PointerEvent) => {
      updateChatPanelWidthFromPointer(moveEvent.clientX);
    };

    const handlePointerUp = () => {
      resizeCleanupRef.current?.();
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
      document.body.classList.remove("is-resizing-panels");
      resizeCleanupRef.current = null;
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
  }

  function handleWorkspaceDividerKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const nudges: Record<string, number> = {
      ArrowLeft: 2,
      ArrowRight: -2
    };

    if (event.key in nudges) {
      event.preventDefault();
      persistChatPanelWidth(chatPanelWidthPercent + nudges[event.key]);
      return;
    }

    if (event.key === "Home") {
      event.preventDefault();
      persistChatPanelWidth(MIN_CHAT_PANEL_WIDTH_PERCENT);
      return;
    }

    if (event.key === "End") {
      event.preventDefault();
      persistChatPanelWidth(MAX_CHAT_PANEL_WIDTH_PERCENT);
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      persistChatPanelWidth(DEFAULT_CHAT_PANEL_WIDTH_PERCENT);
    }
  }

  function canShowDesktopNotification(enabled: boolean): boolean {
    if (!enabled || notificationPermission !== "granted" || !("Notification" in window)) {
      return false;
    }

    return !(document.visibilityState === "visible" && document.hasFocus());
  }

  function showDesktopNotification(title: string, options: NotificationOptions) {
    const notification = new Notification(title, options);
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  }

  async function refreshSessionState(currentDesktopState: DesktopState | null = desktopState) {
    const simulatedSession = currentDesktopState?.simulation.session;

    if (simulatedSession) {
      setSession(simulatedSession);
      return simulatedSession;
    }

    const nextSession = await getSessionState();
    setSession(nextSession);
    return nextSession;
  }

  async function refreshLiveState(
    currentDesktopState: DesktopState | null = desktopState,
    options: {
      force?: boolean;
    } = {}
  ) {
    if (liveRefreshRef.current) {
      return liveRefreshRef.current;
    }

    const request = (async () => {
      const simulatedLiveState = currentDesktopState?.simulation.liveState;

      if (simulatedLiveState) {
        setLiveState(simulatedLiveState);
        setLiveRefreshIssue(null);
        return;
      }

      try {
        const nextLiveState = await fetchWanLiveState(options.force);
        setLiveState(nextLiveState);
        setLiveRefreshIssue(null);
      } catch (error) {
        const payload = error as Partial<SessionState>;

        if (payload?.status) {
          setSession(payload as SessionState);

          if (payload.status !== "authenticated") {
            setLiveState(null);
          }
        }

        setLiveRefreshIssue(
          payload?.message ??
            "The local relay could not refresh live metadata. The app will retry automatically."
        );
      }
    })();

    liveRefreshRef.current = request;

    try {
      await request;
    } finally {
      if (liveRefreshRef.current === request) {
        liveRefreshRef.current = null;
      }
    }
  }

  useEffect(() => {
    let isActive = true;
    let unsubscribeDesktop: (() => void) | undefined;

    async function initialize() {
      try {
        let nextDesktopState: DesktopState | null = null;

        if (isDesktop && window.desktopBridge) {
          nextDesktopState = await window.desktopBridge.getState();

          if (!isActive) {
            return;
          }

          setDesktopState(nextDesktopState);
          setDiagnostics(await window.desktopBridge.getDiagnostics());
          unsubscribeDesktop = window.desktopBridge.onStateChange((nextState) => {
            setDesktopState(nextState);
          });
        }

        let nextSession = await refreshSessionState(nextDesktopState);

        if (!isActive) {
          return;
        }

        if (!isDesktop && nextSession.status === "unauthenticated") {
          nextSession = await bootstrapSession();
        }

        if (!isActive) {
          return;
        }

        if (nextSession.status === "authenticated") {
          await refreshLiveState(nextDesktopState, { force: true });
        }
      } catch {
        if (isActive) {
          setFlash("Initial bootstrap failed.");
        }
      }
    }

    void initialize();

    return () => {
      isActive = false;
      unsubscribeDesktop?.();
    };
  }, [isDesktop]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      document.body.classList.remove("is-resizing-panels");
    };
  }, []);

  useEffect(() => {
    if (!session) {
      return;
    }

    setShowDesktopControls(session.status !== "authenticated");
  }, [session?.status]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    const nextMode = liveState?.chatCapability.mode ?? null;
    chatCapabilityModeRef.current = nextMode;

    if (nextMode === "full") {
      hasSyncedLiveChatCapabilityRef.current = true;
    }
  }, [liveState?.chatCapability.mode]);

  useEffect(() => {
    const launchSequence = desktopState?.status.launchSequence ?? 0;

    if (launchSequence <= previousLaunchSequenceRef.current) {
      return;
    }

    previousLaunchSequenceRef.current = launchSequence;

    if (desktopState?.status.lastLaunchReason === "background_live") {
      setFlash("The WAN Show went live and the desktop app brought the player forward.");
      void refreshSessionState().then((nextSession) => {
        if (nextSession.status === "authenticated") {
          void refreshLiveState(undefined, { force: true }).then(() => {
            setPlaybackReloadSequence((current) => current + 1);
          });
        }
      });
      return;
    }

    if (desktopState?.status.lastLaunchReason === "reauth_required") {
      setFlash("Floatplane sign-in needs attention to keep auto-watch running.");
      void refreshSessionState();
    }
  }, [desktopState?.status.lastLaunchReason, desktopState?.status.launchSequence]);

  useEffect(() => {
    if (session?.status !== "authenticated") {
      setMessages([]);
      setLiveState(null);
      setPlaybackRecovery({
        state: "idle",
        message: null
      });
      pendingOwnMessagesRef.current = [];
      hasSyncedLiveChatCapabilityRef.current = false;
      return;
    }

    hasSyncedLiveChatCapabilityRef.current = liveState?.chatCapability.mode === "full";
    setRelayStatus("connecting");
    const stream = new EventSource("/wan/chat/stream");

    stream.onopen = () => {
      setRelayStatus("live");
    };

    stream.onmessage = (event) => {
      const payload = JSON.parse(event.data) as ChatStreamEvent;
      const reconciliation =
        payload.type === "snapshot"
          ? reconcileIncomingMessages(
              messagesRef.current,
              payload.messages,
              pendingOwnMessagesRef.current
            )
          : payload.type === "message"
            ? reconcileIncomingMessages(
                messagesRef.current,
                [payload.message],
                pendingOwnMessagesRef.current
              )
            : {
                messages: messagesRef.current,
                incomingMessages: [] as ChatMessage[],
                pending: pendingOwnMessagesRef.current
              };
      pendingOwnMessagesRef.current = reconciliation.pending;
      const nextMessages = markMessagesFromAuthor(
        reconciliation.messages,
        session.chatUsername ?? getCurrentUsername(reconciliation.messages)
      );
      messagesRef.current = nextMessages;
      const incomingMessage = payload.type === "message" ? reconciliation.incomingMessages[0] : null;

      if (
        payload.type === "message" &&
        !hasSyncedLiveChatCapabilityRef.current &&
        chatCapabilityModeRef.current !== "full"
      ) {
        hasSyncedLiveChatCapabilityRef.current = true;
        void refreshLiveState(undefined, { force: true });
      }

      if (incomingMessage) {
        const currentUsername = getCurrentUsername(nextMessages);
        const flags = getChatMessageFlags(incomingMessage, currentUsername);

        if (
          flags.isStaff &&
          flags.isMention &&
          !incomingMessage.isOwn &&
          canShowDesktopNotification(desktopPreferences.notifications.staffReply)
        ) {
          showDesktopNotification("Staff replied in chat", {
            body: "A staff member mentioned you in chat.",
            tag: "wan-client-staff-reply",
            renotify: false
          });
        }
      }

      startTransition(() => {
        setMessages(nextMessages);
      });
    };

    stream.onerror = () => {
      setRelayStatus("reconnecting");
    };

    return () => {
      stream.close();
      setRelayStatus("idle");
    };
  }, [desktopPreferences.notifications.staffReply, notificationPermission, session?.status]);

  useEffect(() => {
    if (session?.status !== "authenticating") {
      return;
    }

    const handle = window.setInterval(() => {
      void refreshSessionState();
    }, 3_000);

    return () => {
      window.clearInterval(handle);
    };
  }, [session?.status]);

  useEffect(() => {
    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      return;
    }

    setNotificationPermission(Notification.permission);
  }, []);

  useEffect(() => {
    function handleVisibilityChange() {
      const nextIsVisible = document.visibilityState === "visible";
      setIsDocumentVisible(nextIsVisible);

      if (nextIsVisible && session?.status === "authenticated") {
        void refreshLiveState(undefined, { force: true });
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleVisibilityChange);
    };
  }, [session?.status]);

  useEffect(() => {
    const currentLiveKey = buildLiveStreamIdentity(liveState, activePlaybackSource);
    const previousLiveKey = previousLiveKeyRef.current;
    previousLiveKeyRef.current = currentLiveKey;

    if (!currentLiveKey || currentLiveKey === previousLiveKey) {
      return;
    }

    if (!canShowDesktopNotification(desktopPreferences.notifications.live)) {
      return;
    }

    showDesktopNotification("WAN Show is live", {
      body: "Playback is ready in Unofficial WAN Client.",
      icon: liveState?.posterUrl,
      tag: "wan-client-live",
      renotify: false
    });
  }, [
    activePlaybackSource?.id,
    desktopPreferences.notifications.live,
    liveState?.posterUrl,
    liveState?.startedAt,
    liveState?.status,
    notificationPermission
  ]);

  useEffect(() => {
    const currentStatus = session?.status ?? null;
    const previousStatus = previousSessionStatusRef.current;
    previousSessionStatusRef.current = currentStatus;

    if (!currentStatus || currentStatus === previousStatus) {
      return;
    }

    if (
      (currentStatus === "expired" || currentStatus === "error") &&
      canShowDesktopNotification(desktopPreferences.notifications.reconnectRequired)
    ) {
      showDesktopNotification("Reconnect required", {
        body: "Open Unofficial WAN Client to restore your Floatplane session.",
        tag: "wan-client-reauth",
        renotify: false
      });
    }
  }, [
    desktopPreferences.notifications.reconnectRequired,
    notificationPermission,
    session?.message,
    session?.status
  ]);

  useEffect(() => {
    const metadataSignature =
      liveState?.streamTitle || liveState?.summary || liveState?.posterUrl
        ? [
            liveState?.streamTitle ?? "",
            liveState?.summary ?? "",
            liveState?.posterUrl ?? ""
          ].join("|")
        : null;
    const previousSignature = previousMetadataSignatureRef.current;
    previousMetadataSignatureRef.current = metadataSignature;

    if (!metadataSignature || !previousSignature || metadataSignature === previousSignature) {
      return;
    }

    if (!canShowDesktopNotification(desktopPreferences.notifications.metadataUpdated)) {
      return;
    }

    showDesktopNotification("WAN Show metadata updated", {
      body: "The live page details changed in Unofficial WAN Client.",
      icon: liveState?.posterUrl,
      tag: "wan-client-metadata",
      renotify: false
    });
  }, [
    desktopPreferences.notifications.metadataUpdated,
    liveState?.posterUrl,
    liveState?.streamTitle,
    liveState?.summary,
    notificationPermission
  ]);

  useEffect(() => {
    if (session?.status !== "authenticated") {
      return;
    }

    const intervalHandle = window.setInterval(() => {
      void refreshLiveState(undefined, { force: liveState?.status === "live" });
    }, liveRefreshIntervalMs);

    return () => {
      window.clearInterval(intervalHandle);
    };
  }, [liveRefreshIntervalMs, liveState?.status, session?.status]);

  async function handleSend() {
    const body = composer.trim();
    const createdAt = Date.now();

    if (!body) {
      setComposer("");
      return;
    }

    setComposer("");
    setSending(true);

    try {
      const result = await sendChatMessage(body);

      if (result.status === "sent") {
        pendingOwnMessagesRef.current = [
          ...pendingOwnMessagesRef.current.filter((candidate) => createdAt - candidate.createdAt <= 120_000),
          {
            body: normalizeChatBody(body),
            createdAt
          }
        ];

        if (
          liveState?.chatCapability.transport !== "websocket" ||
          liveState.chatCapability.mode !== "full"
        ) {
          setMessages((current) => mergeMessages(current, [result.message]));
        }

        setFlash("Message sent.");
      } else {
        setFlash(result.message);
      }
    } catch (error) {
      const payload = error as { message?: string };
      setFlash(payload.message ?? "Chat send failed.");
    } finally {
      setSending(false);
    }
  }

  async function handleLogout() {
    const nextSession = await logoutSession();
    setSession(nextSession);
    setLiveState(null);
    setMessages([]);
    setRelayStatus("idle");
    setFlash("Local session cleared.");
  }

  async function handleEnableNotifications() {
    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      setFlash("Desktop notifications are not supported in this browser.");
      return;
    }

    const permission = await Notification.requestPermission();
    setNotificationPermission(permission);
    setFlash(
      permission === "granted"
        ? "Desktop alerts enabled. Staff reply and metadata alerts stay off by default for privacy."
        : permission === "denied"
          ? "Desktop alerts were blocked by the browser."
          : "Desktop alerts remain disabled."
    );
  }

  async function handleStartConnect() {
    try {
      const nextSession = await startManagedConnect();
      setSession(nextSession);
      setFlash("Finish the Floatplane sign-in flow in the managed browser, then return here.");
    } catch (error) {
      setFlash(getErrorMessage(error, "Could not start the Floatplane sign-in flow."));
    }
  }

  async function handleCompleteConnect() {
    try {
      const nextSession = await completeManagedConnect();
      setSession(nextSession);
      setFlash("Floatplane account connected.");

      if (nextSession.status === "authenticated") {
        await refreshLiveState(undefined, { force: true });
      }
    } catch (error) {
      setFlash(getErrorMessage(error, "Could not finish the Floatplane sign-in flow."));
    }
  }

  async function handleCancelConnect() {
    try {
      const nextSession = await cancelManagedConnect();
      setSession(nextSession);
      setFlash("Floatplane sign-in cancelled.");
    } catch (error) {
      setFlash(getErrorMessage(error, "Could not cancel the Floatplane sign-in flow."));
    }
  }

  async function handleUpdateDesktopSettings(nextSettings: Partial<BackgroundWatchSettings>) {
    const nextState = await window.desktopBridge?.updateSettings(nextSettings);

    if (nextState) {
      setDesktopState(nextState);
      setFlash("Auto-watch settings updated.");
    }
  }

  async function handleUpdateDesktopPreferences(nextPreferences: Partial<DesktopPreferences>) {
    const nextState = await window.desktopBridge?.updatePreferences(nextPreferences);

    if (nextState) {
      setDesktopState(nextState);
      setFlash("Desktop preferences updated.");
    }
  }

  async function handleUpdateSimulation(nextSettings: Partial<DesktopSimulationSettings>) {
    const nextState = await window.desktopBridge?.updateSimulation(nextSettings);

    if (nextState) {
      setDesktopState(nextState);
      setFlash("Desktop simulation updated.");
      const nextSession = await refreshSessionState(nextState);

      if (nextSession.status === "authenticated") {
        await refreshLiveState(nextState, { force: true });
      } else {
        setLiveState(null);
      }
    }
  }

  async function handleResetSimulation() {
    const nextState = await window.desktopBridge?.resetSimulation();

    if (nextState) {
      setDesktopState(nextState);
      setFlash("Desktop simulation cleared.");
      const nextSession = await refreshSessionState(nextState);

      if (nextSession.status === "authenticated") {
        await refreshLiveState(nextState, { force: true });
      } else {
        setLiveState(null);
      }
    }
  }

  async function handleRunCheckNow() {
    const nextState = await window.desktopBridge?.checkNow();

    if (nextState) {
      setDesktopState(nextState);
      setFlash("Background watch check ran immediately.");
      const nextSession = await refreshSessionState(nextState);

      if (nextSession.status === "authenticated") {
        await refreshLiveState(nextState, { force: true });
      } else {
        setLiveState(null);
      }
    }
  }

  async function handleQuitDesktop() {
    await window.desktopBridge?.quit();
  }

  async function handleRefreshDiagnostics() {
    const nextDiagnostics = await window.desktopBridge?.getDiagnostics();

    if (nextDiagnostics) {
      setDiagnostics(nextDiagnostics);
      setFlash("Diagnostics refreshed.");
    }
  }

  async function handleCopyDiagnostics() {
    await window.desktopBridge?.copyDiagnostics();
    setFlash("Sanitized diagnostics copied to the clipboard.");
  }

  async function handleClearDiagnostics() {
    const nextDiagnostics = await window.desktopBridge?.clearDiagnostics();

    if (nextDiagnostics) {
      setDiagnostics(nextDiagnostics);
      setFlash("Diagnostics cleared.");
    }
  }

  const handleRequestPlaybackSourceRefresh = useCallback(async () => {
    setPlaybackRecovery({
      state: "refreshing-source",
      message: "Refreshing the live playback source from Floatplane."
    });

    try {
      await refreshLiveState(undefined, { force: true });
      setPlaybackReloadSequence((current) => current + 1);
    } catch (error) {
      setFlash(getErrorMessage(error, "Could not refresh the live playback source."));
    }
  }, []);

  const recoveryNotices: RecoveryNotice[] = [];

  if (session?.status === "authenticating") {
    recoveryNotices.push({
      id: "session-authenticating",
      title: "Waiting for Floatplane sign-in",
      message:
        session.message ??
        "Finish the managed browser sign-in flow, then return here and complete the connection.",
      tone: "info"
    });
  }

  if (session?.status === "expired") {
    recoveryNotices.push({
      id: "session-expired",
      title: "Reconnect required",
      message:
        session.message ??
        "Your saved Floatplane session expired. Reconnect to restore playback and chat.",
      tone: "warning"
    });
  }

  if (session?.status === "error") {
    recoveryNotices.push({
      id: "session-error",
      title: "Floatplane connection error",
      message: session.message ?? "The local Floatplane session needs attention.",
      tone: "error"
    });
  }

  if (relayStatus === "reconnecting") {
    recoveryNotices.push({
      id: "chat-reconnecting",
      title: "Chat reconnecting",
      message:
        liveState?.chatCapability.reason ??
        "The chat relay dropped and is retrying the live connection.",
      tone: "info"
    });
  }

  if (liveRefreshIssue && session?.status === "authenticated") {
    recoveryNotices.push({
      id: "live-refresh",
      title: "Live metadata unavailable",
      message: liveRefreshIssue,
      tone: "warning"
    });
  }

  if (playbackRecovery.message) {
    recoveryNotices.push({
      id: `playback-${playbackRecovery.state}`,
      title:
        playbackRecovery.state === "error"
          ? "Playback needs attention"
          : playbackRecovery.state === "refreshing-source"
            ? "Refreshing live source"
          : playbackRecovery.state === "recovering-network"
            ? "Playback reconnecting"
            : playbackRecovery.state === "recovering-media"
              ? "Playback recovering"
              : "Playback catching up",
      message: playbackRecovery.message,
      tone: playbackRecovery.state === "error" ? "error" : "warning"
    });
  }

  return (
    <main className={`app-shell ${compactPlayerMode ? "is-compact-mode" : ""}`.trim()}>
      <div className="background-orbit background-orbit-a" />
      <div className="background-orbit background-orbit-b" />

      <ShellHeader
        isDesktop={isDesktop}
        compactMode={desktopPreferences.window.compactMode}
        alwaysOnTop={desktopPreferences.window.alwaysOnTop}
        session={session}
        showDesktopControls={showDesktopControls}
        notificationPermission={notificationPermission}
        onEnableNotifications={() => void handleEnableNotifications()}
        onToggleDesktopControls={() => setShowDesktopControls((current) => !current)}
        onToggleCompactMode={() =>
          void handleUpdateDesktopPreferences({
            window: {
              ...desktopPreferences.window,
              compactMode: !desktopPreferences.window.compactMode
            }
          })
        }
        onToggleAlwaysOnTop={() =>
          void handleUpdateDesktopPreferences({
            window: {
              ...desktopPreferences.window,
              alwaysOnTop: !desktopPreferences.window.alwaysOnTop
            }
          })
        }
        onReconnect={() => {
          void refreshSessionState();
          if (session?.status === "authenticated") {
            void refreshLiveState(undefined, { force: true });
          }
        }}
        onLogout={() => void handleLogout()}
      />

      {!compactPlayerMode && showDesktopControls ? (
        <DesktopControlPanel
          desktopState={desktopState}
          notificationPermission={notificationPermission}
          onCancelConnect={() => void handleCancelConnect()}
          onCompleteConnect={() => void handleCompleteConnect()}
          onQuit={() => void handleQuitDesktop()}
          diagnostics={diagnostics}
          onClearDiagnostics={() => void handleClearDiagnostics()}
          onCopyDiagnostics={() => void handleCopyDiagnostics()}
          onRefreshDiagnostics={() => void handleRefreshDiagnostics()}
          onResetSimulation={() => void handleResetSimulation()}
          onRunCheckNow={() => void handleRunCheckNow()}
          onStartConnect={() => void handleStartConnect()}
          onUpdatePreferences={(preferences) => void handleUpdateDesktopPreferences(preferences)}
          onUpdateSimulation={(settings) => void handleUpdateSimulation(settings)}
          onUpdateSettings={(settings) => void handleUpdateDesktopSettings(settings)}
          session={session}
        />
      ) : null}

      {recoveryNotices.length > 0 ? <RecoveryNoticeStrip notices={recoveryNotices} /> : null}

      <section
        className={`workspace ${compactPlayerMode ? "is-compact" : ""}`.trim()}
        ref={workspaceRef}
        style={workspaceStyle}
      >
        <VideoStage
          compactMode={compactPlayerMode}
          launchSequence={desktopState?.status.launchSequence ?? 0}
          liveState={liveState}
          onPlaybackSourceRefresh={handleRequestPlaybackSourceRefresh}
          onRecoveryChange={setPlaybackRecovery}
          playbackReloadSequence={playbackReloadSequence}
          relayStatus={relayStatus}
          sessionMessage={session?.message ?? "Connecting to the local Floatplane relay"}
        />
        {!compactPlayerMode ? (
          <div
            aria-label="Resize chat panel"
            aria-orientation="vertical"
            aria-valuemax={MAX_CHAT_PANEL_WIDTH_PERCENT}
            aria-valuemin={MIN_CHAT_PANEL_WIDTH_PERCENT}
            aria-valuenow={Math.round(chatPanelWidthPercent)}
            className="workspace-divider"
            onDoubleClick={() => persistChatPanelWidth(DEFAULT_CHAT_PANEL_WIDTH_PERCENT)}
            onKeyDown={handleWorkspaceDividerKeyDown}
            onPointerDown={handleWorkspaceDividerPointerDown}
            role="separator"
            tabIndex={0}
          />
        ) : null}
        {!compactPlayerMode ? (
          <ChatPane
            liveState={liveState}
            session={session}
            messages={messages}
            composer={composer}
            setComposer={setComposer}
            onSend={() => void handleSend()}
            sending={sending}
            streamStatus={relayStatus}
          />
        ) : null}
      </section>
    </main>
  );
}
