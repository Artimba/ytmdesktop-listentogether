import { PLAYLIST_ID_RE, VIDEO_ID_RE } from "../ytm-actions";
import {
  extractLocalMetaFromPlayerResponse,
  findQueueAddEndpoint,
} from "./extractors";
import type { InnertubeClient } from "./innertube";
import type {
  ListeningMode,
  LoadExactVideoParams,
  LockState,
  SetupLogger,
} from "./types";

const ROOM_AUTO_ADVANCE_WINDOW_MS = 4000;

let sessionLocked = false;
let currentListeningMode: ListeningMode = "room";

/**
 * Returns whether the YTM player/navigation session is currently locked for Listen Together.
 */
export function isListenTogetherLocked(): boolean {
  return sessionLocked;
}

/**
 * Determines whether a history traversal onto `destinationUrl` should be blocked while locked.
 */
export function shouldBlockHistoryTraversal(
  destinationUrl: string | null | undefined,
  locked: boolean = sessionLocked,
  listeningMode: ListeningMode = currentListeningMode,
): boolean {
  if (!locked || listeningMode === "local" || !destinationUrl) return false;
  try {
    const parsed = new URL(destinationUrl, "https://music.youtube.com");
    return parsed.pathname.startsWith("/watch");
  } catch {
    return false;
  }
}

export function setModuleLockState(
  locked: boolean,
  listeningMode: ListeningMode,
): void {
  sessionLocked = locked;
  currentListeningMode = listeningMode;
}

export interface PlayerLockControllerDeps {
  ytmPlayerController: Record<string, any>;
  playerApi: Record<string, any>;
  win: {
    addEventListener: Window["addEventListener"];
    removeEventListener?: Window["removeEventListener"];
  };
  doc: {
    querySelector: Document["querySelector"];
    documentElement?: {
      setAttribute?: (k: string, v: string) => void;
      removeAttribute?: (k: string) => void;
    };
  };
  listenTogetherApi: {
    postMessage: (name: string, ...args: unknown[]) => void;
  };
  mediaSession?: Pick<MediaSession, "setActionHandler"> | null;
  mediaElementProto?: {
    play: (...args: any[]) => any;
  } | null;
  innertube: InnertubeClient;
  logger: SetupLogger;
  emitViewLog: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    context?: Record<string, unknown>,
  ) => void;
  isAdPlaying: () => boolean;
  cleanups: Array<() => void>;
}

export interface PlayerLockController {
  getLockState(): LockState;
  setLockState(next: LockState): void;
  getPendingLoadTrack(): LoadExactVideoParams | null;
  setPendingLoadTrack(next: LoadExactVideoParams | null): void;
  clearAwaitingSyncAnchor(): void;
  clearBarrierMuteIfOwned(): void;
  withAuthorizedAction<T>(fn: () => T): T;
  withInternalServiceRequestBypass(fn: () => void): void;
  applyLoadExactVideo(params: LoadExactVideoParams): void;
  resetTransientState(): void;
}

/**
 * Coordinates YTM player/navigation locking, local-mode transitions, and MediaSession guards.
 */
export function createPlayerLockController(
  deps: PlayerLockControllerDeps,
): PlayerLockController {
  const {
    ytmPlayerController,
    playerApi,
    win,
    doc,
    listenTogetherApi,
    innertube,
    logger,
    emitViewLog,
    isAdPlaying,
    cleanups,
  } = deps;

  let lockState: LockState = {
    locked: false,
    isHost: false,
    canAddSongs: false,
    currentRoomVideoId: null,
    listeningMode: "room",
  };

  let authorizedDepth = 0;
  let internalNavBypass = false;
  let internalServiceRequestBypass = false;
  let awaitingSyncAnchor = false;
  let pendingStartPosSec: number | null = null;
  let barrierMutedByUs = false;
  let wasMutedBeforeBarrier = false;
  let roomTrackEndedAtMs = 0;
  let pendingLoadTrack: LoadExactVideoParams | null = null;
  let awaitingRoomLoadForId: string | null = null;
  let reloadedVideoIdForTrack: string | null = null;
  let wrappersInstalled = false;

  const mediaSessionHandlers = new Map<
    string,
    MediaSessionActionHandler | null
  >();

  function withAuthorizedAction<T>(fn: () => T): T {
    authorizedDepth += 1;
    try {
      return fn();
    } finally {
      authorizedDepth -= 1;
    }
  }

  function withInternalServiceRequestBypass(fn: () => void): void {
    internalServiceRequestBypass = true;
    try {
      fn();
    } finally {
      internalServiceRequestBypass = false;
    }
  }

  function clearBarrierMuteIfOwned(): void {
    if (barrierMutedByUs && !wasMutedBeforeBarrier) {
      playerApi.unMute?.();
      try {
        const videoEl = doc.querySelector("video");
        if (videoEl && videoEl.muted) {
          videoEl.muted = false;
        }
      } catch {
        // best-effort only
      }
      barrierMutedByUs = false;
    } else if (!awaitingSyncAnchor) {
      barrierMutedByUs = false;
    }
  }

  function applyLoadExactVideo(params: LoadExactVideoParams): void {
    const startPosSec =
      typeof params.startPosSec === "number" &&
      Number.isFinite(params.startPosSec) &&
      params.startPosSec >= 0
        ? params.startPosSec
        : 0;
    const pausedForBarrier = Boolean(params.pausedForBarrier ?? true);

    emitViewLog("info", "[ListenTogether][YTMView] Applying loadExactVideo", {
      videoId: params.videoId,
      startPosSec,
      pausedForBarrier,
    });

    lockState.currentRoomVideoId = params.videoId;
    lockState.listeningMode = "room";
    currentListeningMode = "room";
    awaitingRoomLoadForId = params.videoId;
    reloadedVideoIdForTrack = null;
    roomTrackEndedAtMs = 0;
    awaitingSyncAnchor = pausedForBarrier;
    pendingStartPosSec = startPosSec > 0 ? startPosSec : null;

    withAuthorizedAction(() => {
      internalNavBypass = true;
      try {
        if (!barrierMutedByUs) {
          wasMutedBeforeBarrier = Boolean(playerApi.isMuted?.());
        }
        if (!wasMutedBeforeBarrier) {
          playerApi.mute?.();
          barrierMutedByUs = true;
        }
        const ytmusicAppEl = doc.querySelector("ytmusic-app");
        if (
          ytmusicAppEl &&
          typeof ytmusicAppEl.dispatchEvent === "function" &&
          typeof CustomEvent !== "undefined"
        ) {
          ytmusicAppEl.dispatchEvent(
            new CustomEvent("yt-navigate", {
              bubbles: true,
              composed: true,
              detail: {
                endpoint: {
                  watchEndpoint: { videoId: params.videoId },
                },
              },
            }),
          );
          if (pausedForBarrier) {
            playerApi.pauseVideo?.();
          }
        } else {
          playerApi.loadVideoById(params.videoId, startPosSec);
          if (pausedForBarrier) {
            playerApi.pauseVideo?.();
          }
        }
      } finally {
        internalNavBypass = false;
      }
    });
  }

  function handleLockedPlayerCall(
    action: "play" | "pause" | "seek" | "next" | "previous" | "loadVideo",
    posSec?: number,
  ): void {
    if (
      lockState.isHost &&
      (action === "play" ||
        action === "pause" ||
        action === "seek" ||
        action === "next")
    ) {
      logger.debug?.(
        "[ListenTogether][YTMView] Forwarding locked host transport call",
        { action, posSec },
      );
      listenTogetherApi.postMessage("hostTransportRequested", {
        action: action === "next" ? "skip" : action,
        posSec,
      });
      return;
    }

    logger.warn?.("[ListenTogether][YTMView] Blocked locked player call", {
      action,
      isHost: lockState.isHost,
    });
    listenTogetherApi.postMessage("blockedAction", { action });
  }

  function enterLocalListeningMode(info: {
    kind: "track" | "playlist";
    videoId?: string | null;
    playlistId?: string | null;
    title?: string | null;
  }): void {
    emitViewLog("info", "[ListenTogether][YTMView] Entered local listening mode", {
      kind: info.kind,
      videoId: info.videoId ?? null,
      playlistId: info.playlistId ?? null,
    });
    lockState.listeningMode = "local";
    currentListeningMode = "local";
    doc.documentElement?.setAttribute?.("data-ytmd-lt-mode", "local");
    awaitingSyncAnchor = false;
    awaitingRoomLoadForId = null;
    pendingStartPosSec = null;
    pendingLoadTrack = null;
    clearBarrierMuteIfOwned();
    listenTogetherApi.postMessage("localPlaybackStarted", info);
  }

  function installWrappersOnce(): void {
    if (wrappersInstalled) return;
    wrappersInstalled = true;

    const wrapMethod = <T extends object>(
      target: T,
      methodName: keyof T,
      action: "play" | "pause" | "seek" | "next" | "previous" | "loadVideo",
    ) => {
      const original = target[methodName];
      if (typeof original !== "function") return;
      (target as any)[methodName] = function (...args: unknown[]) {
        if (
          !lockState.locked ||
          lockState.listeningMode === "local" ||
          authorizedDepth > 0 ||
          isAdPlaying()
        ) {
          return original.apply(this, args);
        }
        const posSec =
          action === "seek" && typeof args[0] === "number"
            ? args[0]
            : undefined;
        handleLockedPlayerCall(action, posSec);
        return undefined;
      };
      cleanups.push(() => {
        (target as any)[methodName] = original;
      });
    };

    wrapMethod(ytmPlayerController, "nextVideo", "next");
    wrapMethod(ytmPlayerController, "previousVideo", "previous");
    wrapMethod(playerApi, "playVideo", "play");
    wrapMethod(playerApi, "pauseVideo", "pause");
    wrapMethod(playerApi, "seekTo", "seek");
    wrapMethod(playerApi, "nextVideo", "next");
    wrapMethod(playerApi, "previousVideo", "previous");

    const wrapVideoLoadMethod = (methodName: string) => {
      const original = playerApi[methodName];
      if (typeof original !== "function") return;
      playerApi[methodName] = function (...args: unknown[]) {
        if (
          !lockState.locked ||
          lockState.listeningMode === "local" ||
          authorizedDepth > 0 ||
          internalNavBypass ||
          isAdPlaying()
        ) {
          return original.apply(this, args);
        }
        const firstArg = args[0] as
          | string
          | { videoId?: unknown; list?: unknown }
          | undefined;
        const requestedVideoId =
          typeof firstArg === "string"
            ? firstArg.trim()
            : typeof firstArg?.videoId === "string"
              ? firstArg.videoId.trim()
              : "";
        const requestedListId =
          typeof firstArg === "object" &&
          firstArg !== null &&
          typeof firstArg.list === "string"
            ? firstArg.list.trim()
            : null;
        if (
          VIDEO_ID_RE.test(requestedVideoId) &&
          requestedVideoId !== lockState.currentRoomVideoId
        ) {
          emitViewLog(
            "info",
            `[ListenTogether][YTMView] User loaded different track locally via ${methodName}`,
            { videoId: requestedVideoId, listId: requestedListId },
          );
          enterLocalListeningMode({
            kind: "track",
            videoId: requestedVideoId,
            ...(requestedListId ? { playlistId: requestedListId } : {}),
          });
          void innertube.resolveVideoMeta(requestedVideoId).then((res) => {
            if (res.ok && lockState.listeningMode === "local") {
              listenTogetherApi.postMessage("localTrackMetaResolved", res.meta);
            }
          });
          return original.apply(this, args);
        }
        if (requestedListId && PLAYLIST_ID_RE.test(requestedListId)) {
          emitViewLog(
            "info",
            `[ListenTogether][YTMView] User loaded playlist locally via ${methodName}`,
            { playlistId: requestedListId },
          );
          enterLocalListeningMode({
            kind: "playlist",
            playlistId: requestedListId,
            videoId: VIDEO_ID_RE.test(requestedVideoId)
              ? requestedVideoId
              : null,
          });
          return original.apply(this, args);
        }
        handleLockedPlayerCall("loadVideo");
        return undefined;
      };
      cleanups.push(() => {
        playerApi[methodName] = original;
      });
    };

    wrapVideoLoadMethod("loadVideoById");
    wrapVideoLoadMethod("loadVideoByPlayerVars");

    const mediaSession =
      deps.mediaSession !== undefined
        ? deps.mediaSession
        : typeof navigator !== "undefined"
          ? navigator.mediaSession
          : null;
    if (mediaSession && typeof mediaSession.setActionHandler === "function") {
      const origSetActionHandler =
        mediaSession.setActionHandler.bind(mediaSession);
      const lockedActions = new Set<string>([
        "play",
        "pause",
        "nexttrack",
        "previoustrack",
        "seekto",
        "seekbackward",
        "seekforward",
      ]);

      const rawOriginalSetActionHandler = mediaSession.setActionHandler;
      mediaSession.setActionHandler = function (
        action: MediaSessionAction,
        handler: MediaSessionActionHandler | null,
      ) {
        mediaSessionHandlers.set(action, handler);
        if (!lockedActions.has(action) || !handler) {
          return origSetActionHandler(action, handler);
        }
        return origSetActionHandler(action, (details) => {
          if (
            lockState.locked &&
            lockState.listeningMode !== "local" &&
            authorizedDepth === 0
          ) {
            const mapped =
              action === "play"
                ? "play"
                : action === "pause"
                  ? "pause"
                  : action === "nexttrack"
                    ? "next"
                    : action === "previoustrack"
                      ? "previous"
                      : "seek";
            handleLockedPlayerCall(mapped, details?.seekTime);
            return;
          }
          const latest = mediaSessionHandlers.get(action);
          return latest?.(details);
        });
      };
      cleanups.push(() => {
        mediaSession.setActionHandler = rawOriginalSetActionHandler;
      });
    }

    const mediaElementProto =
      deps.mediaElementProto !== undefined
        ? deps.mediaElementProto
        : typeof HTMLMediaElement !== "undefined"
          ? HTMLMediaElement.prototype
          : null;
    if (mediaElementProto && typeof mediaElementProto.play === "function") {
      const origMediaPlay = mediaElementProto.play;
      mediaElementProto.play = function (...args: []) {
        const result = origMediaPlay.apply(this, args);
        if (result && typeof result.catch === "function") {
          return result.catch((err: unknown) => {
            if (
              lockState.locked &&
              err instanceof Error &&
              err.name === "NotAllowedError"
            ) {
              logger.warn?.(
                "[ListenTogether][YTMView] HTMLMediaElement.play() blocked with NotAllowedError while locked",
              );
              listenTogetherApi.postMessage("audioBlocked");
            }
            throw err;
          });
        }
        return result;
      };
      cleanups.push(() => {
        mediaElementProto.play = origMediaPlay;
      });
    }

    const onYtNavigate = (event: Event) => {
      if (!lockState.locked || internalNavBypass) return;
      const endpoint = (event as CustomEvent)?.detail?.endpoint;
      if (!endpoint || typeof endpoint !== "object") return;

      if (
        "watchPlaylistEndpoint" in endpoint &&
        endpoint.watchPlaylistEndpoint
      ) {
        const playlistId =
          typeof endpoint.watchPlaylistEndpoint.playlistId === "string"
            ? endpoint.watchPlaylistEndpoint.playlistId.trim()
            : null;
        const videoId =
          typeof endpoint.watchPlaylistEndpoint.videoId === "string" &&
          VIDEO_ID_RE.test(endpoint.watchPlaylistEndpoint.videoId)
            ? endpoint.watchPlaylistEndpoint.videoId
            : null;
        logger.info?.(
          "[ListenTogether][YTMView] User opened playlist locally during session",
          { playlistId, videoId },
        );
        enterLocalListeningMode({
          kind: "playlist",
          playlistId,
          videoId,
        });
        if (playlistId) {
          void innertube.resolvePlaylistTracks(playlistId, 25).then((res) => {
            if (res.ok && lockState.listeningMode === "local") {
              listenTogetherApi.postMessage("localPlaylistResolved", {
                playlistId,
                title: res.title,
                trackCount: res.tracks.length,
              });
            }
          });
        }
        if (videoId) {
          void innertube.resolveVideoMeta(videoId).then((res) => {
            if (res.ok && lockState.listeningMode === "local") {
              listenTogetherApi.postMessage("localTrackMetaResolved", res.meta);
            }
          });
        }
        return;
      }

      if ("watchEndpoint" in endpoint && endpoint.watchEndpoint) {
        const videoId = endpoint.watchEndpoint.videoId;
        const playlistId =
          typeof endpoint.watchEndpoint.playlistId === "string"
            ? endpoint.watchEndpoint.playlistId.trim()
            : null;
        if (typeof videoId === "string" && VIDEO_ID_RE.test(videoId)) {
          logger.info?.(
            "[ListenTogether][YTMView] User clicked track to play locally during session",
            { videoId, playlistId },
          );
          enterLocalListeningMode({
            kind: "track",
            videoId,
            playlistId,
          });
          void innertube.resolveVideoMeta(videoId).then((res) => {
            if (res.ok && lockState.listeningMode === "local") {
              listenTogetherApi.postMessage("localTrackMetaResolved", res.meta);
            }
          });
        }
      }
    };
    win.addEventListener("yt-navigate", onYtNavigate, { capture: true });
    cleanups.push(() => {
      win.removeEventListener?.("yt-navigate", onYtNavigate, { capture: true });
    });

    const onYtAction = (event: Event) => {
      if (!lockState.locked || internalServiceRequestBypass) return;
      const detail = (event as CustomEvent)?.detail;
      const queueTarget = findQueueAddEndpoint(detail);
      if (!queueTarget) return;

      event.preventDefault();
      event.stopImmediatePropagation();

      if (queueTarget.playlistId && !queueTarget.videoId) {
        logger.warn?.(
          "[ListenTogether][YTMView] Blocked yt-action queueAddEndpoint for playlist while locked",
        );
        listenTogetherApi.postMessage("blockedAction", {
          action: "playlist",
        });
        return;
      }

      if (
        typeof queueTarget.videoId === "string" &&
        VIDEO_ID_RE.test(queueTarget.videoId)
      ) {
        const videoId = queueTarget.videoId;
        logger.info?.(
          "[ListenTogether][YTMView] Intercepted yt-action queueAddEndpoint while locked",
          { videoId },
        );
        void innertube.resolveVideoMeta(videoId).then((res) => {
          if (res.ok) {
            listenTogetherApi.postMessage("trackSelectedCandidate", res.meta);
          } else {
            logger.warn?.(
              "[ListenTogether][YTMView] Failed to resolve candidate from yt-action",
              { videoId, error: res.error },
            );
            listenTogetherApi.postMessage("blockedAction", {
              action: "invalidTrack",
              videoId,
              error: res.error,
            });
          }
        });
      }
    };
    win.addEventListener("yt-action", onYtAction, { capture: true });
    cleanups.push(() => {
      win.removeEventListener?.("yt-action", onYtAction, { capture: true });
    });

    const onStateChange = (state: number) => {
      try {
        if (
          state === 0 &&
          lockState.locked &&
          lockState.listeningMode === "room" &&
          !isAdPlaying()
        ) {
          roomTrackEndedAtMs = Date.now();
          emitViewLog(
            "debug",
            "[ListenTogether][YTMView] Room track ended locally",
            { videoId: lockState.currentRoomVideoId },
          );
        }
        if (
          lockState.locked &&
          lockState.listeningMode !== "local" &&
          awaitingSyncAnchor &&
          !isAdPlaying() &&
          state === 1
        ) {
          withAuthorizedAction(() => {
            playerApi.pauseVideo?.();
          });
        }
      } catch {
        // Never propagate errors back to YTM player
      }
    };
    playerApi.addEventListener("onStateChange", onStateChange);
    cleanups.push(() => {
      playerApi.removeEventListener?.("onStateChange", onStateChange);
    });

    const onVideoDataChange = (event: {
      playertype?: number;
      type?: string;
    }) => {
      try {
        if (
          !lockState.locked ||
          event?.playertype !== 1 ||
          (event?.type !== "dataloaded" && event?.type !== "dataupdated")
        ) {
          return;
        }
        if (isAdPlaying()) return;

        const response = playerApi.getPlayerResponse?.();
        const actualVideoId = response?.videoDetails?.videoId ?? null;
        const status = response?.playabilityStatus?.status ?? null;

        if (lockState.listeningMode === "local") {
          const localMeta = extractLocalMetaFromPlayerResponse(response);
          if (localMeta) {
            listenTogetherApi.postMessage("localTrackUpdated", localMeta);
          }
          return;
        }

        const expectedVideoId = lockState.currentRoomVideoId;
        if (!expectedVideoId) return;

        if (actualVideoId === expectedVideoId && status === "OK") {
          awaitingRoomLoadForId = null;
          if (pendingStartPosSec !== null && pendingStartPosSec > 0) {
            const seekPos = pendingStartPosSec;
            pendingStartPosSec = null;
            withAuthorizedAction(() => {
              playerApi.seekTo?.(seekPos);
              if (awaitingSyncAnchor) {
                playerApi.pauseVideo?.();
              }
            });
          } else {
            pendingStartPosSec = null;
          }
          if (!awaitingSyncAnchor) {
            withAuthorizedAction(() => {
              clearBarrierMuteIfOwned();
            });
          }
          emitViewLog(
            "info",
            "[ListenTogether][YTMView] Track ready for room video",
            { videoId: expectedVideoId },
          );
          listenTogetherApi.postMessage("trackReady", {
            videoId: expectedVideoId,
          });
          return;
        }

        if (actualVideoId && actualVideoId !== expectedVideoId) {
          if (
            awaitingSyncAnchor ||
            awaitingRoomLoadForId === expectedVideoId
          ) {
            if (reloadedVideoIdForTrack !== expectedVideoId) {
              emitViewLog(
                "warn",
                "[ListenTogether][YTMView] Mismatched video loaded while room track barrier pending; reloading expected room track",
                { expectedVideoId, actualVideoId, awaitingSyncAnchor },
              );
              reloadedVideoIdForTrack = expectedVideoId;
              withAuthorizedAction(() => {
                playerApi.loadVideoById(expectedVideoId, 0);
                if (awaitingSyncAnchor) {
                  playerApi.pauseVideo?.();
                }
              });
            }
            return;
          }

          if (isAdPlaying()) {
            return;
          }

          const playerState = Number(playerApi.getPlayerState?.() ?? -1);
          const justEndedRoomTrack =
            roomTrackEndedAtMs > 0 &&
            Date.now() - roomTrackEndedAtMs < ROOM_AUTO_ADVANCE_WINDOW_MS;
          if (justEndedRoomTrack || playerState === 0 || playerState === 3) {
            emitViewLog(
              "info",
              "[ListenTogether][YTMView] Suppressed YTM auto-advance at end of room track; waiting for room next track",
              {
                expectedVideoId,
                actualVideoId,
                playerState,
                msSinceEnded:
                  roomTrackEndedAtMs > 0
                    ? Date.now() - roomTrackEndedAtMs
                    : null,
              },
            );
            withAuthorizedAction(() => {
              playerApi.pauseVideo?.();
            });
            return;
          }

          emitViewLog(
            "info",
            "[ListenTogether][YTMView] Detected user local track switch via onVideoDataChange",
            { expectedVideoId, actualVideoId },
          );
          enterLocalListeningMode({
            kind: "track",
            videoId: actualVideoId,
          });
          const localMeta = extractLocalMetaFromPlayerResponse(response);
          if (localMeta) {
            listenTogetherApi.postMessage("localTrackUpdated", localMeta);
          }
        }
      } catch {
        // Never propagate errors back to YTM player
      }
    };
    playerApi.addEventListener("onVideoDataChange", onVideoDataChange);
    cleanups.push(() => {
      playerApi.removeEventListener?.("onVideoDataChange", onVideoDataChange);
    });
  }

  installWrappersOnce();

  return {
    getLockState: () => lockState,
    setLockState: (next) => {
      lockState = next;
    },
    getPendingLoadTrack: () => pendingLoadTrack,
    setPendingLoadTrack: (next) => {
      pendingLoadTrack = next;
    },
    clearAwaitingSyncAnchor: () => {
      awaitingSyncAnchor = false;
    },
    clearBarrierMuteIfOwned,
    withAuthorizedAction,
    withInternalServiceRequestBypass,
    applyLoadExactVideo,
    resetTransientState: () => {
      pendingLoadTrack = null;
      awaitingSyncAnchor = false;
      awaitingRoomLoadForId = null;
      pendingStartPosSec = null;
      reloadedVideoIdForTrack = null;
      roomTrackEndedAtMs = 0;
    },
  };
}
