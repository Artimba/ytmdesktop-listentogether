import protectedapimanager, {
  type ProtectedAPIMessageEvent,
} from "../protectedapimanager";
import ytmhook from "../ytmhook";
import { createAdObserver } from "./listentogether/ad-observer";
import { createInnertubeClient } from "./listentogether/innertube";
import {
  createPlayerLockController,
  setModuleLockState,
} from "./listentogether/player-lock";
import { createQuickAddManager } from "./listentogether/quick-add";
import {
  defaultConsoleLogger,
  getErrorMessage,
  type AdObserverTimers,
  type ListeningMode,
  type LoadExactVideoParams,
  type SetSessionLockParams,
  type SetupListenTogetherDeps,
  type SyncPlaybackParams,
} from "./listentogether/types";
import {
  RESOLVE_TIMEOUT_MS,
  VIDEO_ID_RE,
  dispatchOpenPopup,
  dispatchServiceRequest,
} from "./ytm-actions";

export { AD_END_DEBOUNCE_MS, createAdObserver } from "./listentogether/ad-observer";
export {
  extractAutoplayCandidatesFromNext,
  extractQueueCandidateFromResponse,
  extractQuickAddTargetFromEndpoint,
  extractQuickAddTargetFromRenderer,
  parseDurationTextToSec,
} from "./listentogether/extractors";
export {
  isListenTogetherLocked,
  shouldBlockHistoryTraversal,
} from "./listentogether/player-lock";
export type {
  AdObserver,
  AdObserverOptions,
  AdObserverTimers,
  ListeningMode,
  ListenTogetherResult,
  LoadExactVideoParams,
  QuickAddTarget,
  SetSessionLockParams,
  SetupListenTogetherDeps,
  SetupLogger,
  SyncPlaybackParams,
} from "./listentogether/types";

/**
 * Registers the `ListenTogether` ProtectedAPI and playback/navigation locks in `ytmview`.
 */
export default function setupListenTogether(
  deps: SetupListenTogetherDeps = {},
): { cleanup: () => void } {
  const listenTogetherApi =
    deps.listenTogetherApi ??
    protectedapimanager.createOrGetAPI("ListenTogether");
  const ytmStore = deps.ytmStore ?? ytmhook.ytmStateStore.store;
  const ytmPlayerController =
    deps.ytmPlayerController ?? ytmhook.ytmPlayerController;
  const playerApi = ytmPlayerController.playerApi;
  const win = deps.windowObj ?? (window as any);
  const doc = deps.documentObj ?? document;
  const fetchImpl = deps.fetchFn ?? fetch;
  const timers: AdObserverTimers = deps.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const logger = deps.logger ?? defaultConsoleLogger;
  const shouldForwardViewLogs =
    deps.forwardViewLogs ?? !deps.listenTogetherApi;
  const cleanups: Array<() => void> = [];

  function emitViewLog(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    context?: Record<string, unknown>,
  ): void {
    logger[level]?.(message, context);
    if (!shouldForwardViewLogs || level === "debug") return;
    try {
      listenTogetherApi.postMessage("ytmViewLog", {
        level,
        message: message.replace(/^\[ListenTogether\]\[YTMView\]\s*/, ""),
        context,
      });
    } catch {
      // Never break playback on log forwarding errors
    }
  }

  function isAdPlaying(): boolean {
    try {
      return Boolean(ytmStore.getState()?.player?.adPlaying);
    } catch {
      return false;
    }
  }

  let playerLock: ReturnType<typeof createPlayerLockController>;

  const innertube = createInnertubeClient({
    win,
    doc,
    fetchImpl,
    timers,
    logger,
    playerApi,
    withInternalServiceRequestBypass: (fn) =>
      playerLock.withInternalServiceRequestBypass(fn),
  });

  playerLock = createPlayerLockController({
    ytmPlayerController,
    playerApi,
    win,
    doc,
    listenTogetherApi,
    mediaSession: deps.mediaSession,
    mediaElementProto: deps.mediaElementProto,
    innertube,
    logger,
    emitViewLog,
    isAdPlaying,
    cleanups,
  });

  const quickAdd = createQuickAddManager({
    doc,
    win,
    timers,
    logger,
    listenTogetherApi,
    playerApi,
    getLockState: () => playerLock.getLockState(),
  });
  cleanups.push(() => quickAdd.cleanup());

  const adObserver = createAdObserver({
    timers,
    logger,
    onAdStarted: () => {
      const lockState = playerLock.getLockState();
      if (lockState.locked && lockState.listeningMode !== "local") {
        // Ensure a pre-roll ad that starts while pausedForBarrier is active actually plays instead of freezing paused.
        playerApi.playVideo?.();
        listenTogetherApi.postMessage("adStarted");
      }
    },
    onAdBreakEnded: () => {
      const localVideoId =
        playerApi.getPlayerResponse?.()?.videoDetails?.videoId ?? null;
      const lockState = playerLock.getLockState();
      if (!lockState.locked || lockState.listeningMode === "local") return;

      const pendingLoadTrack = playerLock.getPendingLoadTrack();
      if (pendingLoadTrack) {
        playerLock.setPendingLoadTrack(null);
        logger.info?.(
          "[ListenTogether][YTMView] Applying deferred loadExactVideo after ad break",
          { videoId: pendingLoadTrack.videoId, localVideoId },
        );
        playerLock.applyLoadExactVideo(pendingLoadTrack);
        listenTogetherApi.postMessage("adPostRollEnded", {
          appliedPendingLoad: true,
          videoId: pendingLoadTrack.videoId,
          localVideoId,
        });
        return;
      }

      logger.info?.(
        "[ListenTogether][YTMView] Emitting adEnded after ad break",
        { localVideoId },
      );
      listenTogetherApi.postMessage("adEnded", { localVideoId });
    },
  });

  const storeUnsub = ytmStore.subscribe(() => {
    try {
      adObserver.onAdStateUpdate(isAdPlaying());
    } catch {
      // Never propagate errors back to YTM store
    }
  });
  if (typeof storeUnsub === "function") {
    cleanups.push(storeUnsub);
  }

  listenTogetherApi.handleMessage("loadExactVideo", async (event: Event) => {
    try {
      const params = ((event as CustomEvent<ProtectedAPIMessageEvent>).detail
        ?.args?.[0] ?? {}) as Partial<LoadExactVideoParams>;
      if (!params.videoId || !VIDEO_ID_RE.test(params.videoId)) {
        logger.warn?.(
          "[ListenTogether][YTMView] Rejected loadExactVideo with invalid videoId",
        );
        return [{ ok: false, error: "INVALID_VIDEO_ID" }];
      }

      const loadParams: LoadExactVideoParams = {
        videoId: params.videoId,
        startPosSec: params.startPosSec ?? 0,
        pausedForBarrier: params.pausedForBarrier ?? true,
      };

      if (isAdPlaying()) {
        playerLock.setPendingLoadTrack(loadParams);
        const current = playerLock.getLockState();
        playerLock.setLockState({
          ...current,
          currentRoomVideoId: loadParams.videoId,
        });
        logger.info?.(
          "[ListenTogether][YTMView] Deferred loadExactVideo during active ad",
          {
            videoId: loadParams.videoId,
            startPosSec: loadParams.startPosSec,
          },
        );
        return [{ ok: true, deferredForAd: true }];
      }

      playerLock.setPendingLoadTrack(null);
      playerLock.applyLoadExactVideo(loadParams);
      return [{ ok: true, deferredForAd: false }];
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.("[ListenTogether][YTMView] loadExactVideo failed", {
        error: message,
      });
      return [{ ok: false, error: message }];
    }
  });

  listenTogetherApi.handleMessage("syncPlayback", async (event: Event) => {
    try {
      const params = ((event as CustomEvent<ProtectedAPIMessageEvent>).detail
        ?.args?.[0] ?? {}) as Partial<SyncPlaybackParams>;

      if (
        params.action !== "play" &&
        params.action !== "pause" &&
        params.action !== "seek"
      ) {
        logger.warn?.(
          "[ListenTogether][YTMView] Rejected syncPlayback with invalid action",
          { action: String(params.action ?? "") },
        );
        return [{ ok: false, error: "INVALID_SYNC_ACTION" }];
      }

      if (isAdPlaying()) {
        logger.debug?.(
          "[ListenTogether][YTMView] Deferred syncPlayback during active ad",
          { action: params.action },
        );
        return [{ ok: true, deferredForAd: true }];
      }

      logger.debug?.("[ListenTogether][YTMView] Applied syncPlayback", {
        action: params.action,
        posSec: params.posSec ?? null,
      });
      playerLock.clearAwaitingSyncAnchor();
      playerLock.withAuthorizedAction(() => {
        playerLock.clearBarrierMuteIfOwned();

        if (
          typeof params.posSec === "number" &&
          Number.isFinite(params.posSec) &&
          params.posSec >= 0
        ) {
          const currentPos = Number(playerApi.getCurrentTime?.() ?? 0);
          if (
            params.action === "seek" ||
            Math.abs(currentPos - params.posSec) > 0.35
          ) {
            playerApi.seekTo?.(params.posSec);
          }
        }

        if (params.action === "play") {
          playerApi.playVideo?.();
          playerLock.clearBarrierMuteIfOwned();
        } else if (params.action === "pause") {
          playerApi.pauseVideo?.();
        }
      });

      return [{ ok: true }];
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.("[ListenTogether][YTMView] syncPlayback failed", {
        error: message,
      });
      return [{ ok: false, error: message }];
    }
  });

  listenTogetherApi.handleMessage("setSessionLock", async (event: Event) => {
    try {
      const params = ((event as CustomEvent<ProtectedAPIMessageEvent>).detail
        ?.args?.[0] ?? {}) as Partial<SetSessionLockParams>;
      const locked = Boolean(params.locked);
      const prev = playerLock.getLockState();
      const nextListeningMode: ListeningMode = locked
        ? (params.listeningMode ?? prev.listeningMode ?? "room")
        : "room";

      const nextState = {
        locked,
        isHost: locked && Boolean(params.isHost),
        canAddSongs: locked && Boolean(params.canAddSongs ?? params.isHost),
        currentRoomVideoId: locked
          ? params.currentRoomVideoId === undefined
            ? prev.currentRoomVideoId
            : params.currentRoomVideoId
          : null,
        listeningMode: nextListeningMode,
      };
      playerLock.setLockState(nextState);
      setModuleLockState(locked, nextListeningMode);

      emitViewLog("debug", "[ListenTogether][YTMView] Session lock updated", {
        locked,
        isHost: nextState.isHost,
        canAddSongs: nextState.canAddSongs,
        listeningMode: nextState.listeningMode,
        currentRoomVideoId: nextState.currentRoomVideoId,
      });

      const docEl = (
        doc as {
          documentElement?: {
            setAttribute?: (k: string, v: string) => void;
            removeAttribute?: (k: string) => void;
          };
        }
      ).documentElement;
      if (docEl) {
        if (locked) {
          docEl.setAttribute?.("data-ytmd-lt-mode", nextListeningMode);
        } else {
          docEl.removeAttribute?.("data-ytmd-lt-mode");
        }
      }
      quickAdd.syncQueueButtons();

      if (!locked || nextListeningMode === "local") {
        playerLock.resetTransientState();
        playerLock.clearBarrierMuteIfOwned();
        if (!locked) {
          adObserver.reset();
        }
      }

      return [{ ok: true, locked, listeningMode: nextListeningMode }];
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.("[ListenTogether][YTMView] setSessionLock failed", {
        error: message,
      });
      return [{ ok: false, error: message }];
    }
  });

  listenTogetherApi.handleMessage("resumeBlockedAudio", async () => {
    try {
      playerLock.clearAwaitingSyncAnchor();
      let playPromise: Promise<unknown> | undefined;

      playerLock.withAuthorizedAction(() => {
        playerLock.clearBarrierMuteIfOwned();
        playerApi.playVideo?.();
        const videoEl = doc.querySelector("video");
        if (videoEl && videoEl.paused) {
          playPromise = videoEl.play();
        }
      });

      if (playPromise) {
        await playPromise;
      }

      logger.info?.("[ListenTogether][YTMView] Resumed blocked audio");
      return [{ ok: true }];
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.("[ListenTogether][YTMView] resumeBlockedAudio failed", {
        error: message,
      });
      return [{ ok: false, error: message }];
    }
  });

  listenTogetherApi.handleMessage("resolveVideoMeta", async (event: Event) => {
    try {
      const arg = (event as CustomEvent<ProtectedAPIMessageEvent>).detail
        ?.args?.[0];
      const videoId =
        typeof arg === "string"
          ? arg
          : typeof (arg as { videoId?: unknown } | undefined)?.videoId ===
              "string"
            ? (arg as { videoId: string }).videoId
            : "";
      return [await innertube.resolveVideoMeta(videoId)];
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.(
        "[ListenTogether][YTMView] resolveVideoMeta handler threw",
        { error: message },
      );
      return [{ ok: false, error: message }];
    }
  });

  listenTogetherApi.handleMessage(
    "fetchAutoplayCandidates",
    async (event: Event) => {
      try {
        const arg = ((event as CustomEvent<ProtectedAPIMessageEvent>).detail
          ?.args?.[0] ?? {}) as { videoId?: unknown; limit?: unknown };
        const videoId = typeof arg.videoId === "string" ? arg.videoId : "";
        const limit = typeof arg.limit === "number" ? arg.limit : 5;
        return [await innertube.fetchAutoplayCandidates(videoId, limit)];
      } catch (error) {
        const message = getErrorMessage(error);
        logger.warn?.(
          "[ListenTogether][YTMView] fetchAutoplayCandidates handler threw",
          { error: message },
        );
        return [{ ok: false, error: message }];
      }
    },
  );

  listenTogetherApi.handleMessage(
    "openAddToPlaylist",
    async (event: Event) => {
      try {
        const params = ((event as CustomEvent<ProtectedAPIMessageEvent>).detail
          ?.args?.[0] ?? {}) as { videoId?: string };
        const videoId =
          typeof params.videoId === "string" ? params.videoId.trim() : "";
        if (!VIDEO_ID_RE.test(videoId)) {
          return [{ ok: false, error: "INVALID_VIDEO_ID" }];
        }
        emitViewLog("info", "[ListenTogether][YTMView] openAddToPlaylist invoked", {
          videoId,
        });
        const ytApp = doc.querySelector?.("ytmusic-app") as
          | (Element & { dispatchEvent?: (ev: Event) => boolean })
          | null;
        if (!ytApp?.dispatchEvent || typeof CustomEvent === "undefined") {
          emitViewLog("warn", "[ListenTogether][YTMView] openAddToPlaylist missing ytmusic-app", {
            videoId,
            hasYtApp: Boolean(ytApp),
          });
          return [{ ok: false, error: "YTM_APP_UNAVAILABLE" }];
        }
        const serviceRes = await dispatchServiceRequest<{
          data?: { contents?: Array<{ addToPlaylistRenderer?: unknown }> };
        }>(
          { addToPlaylistEndpoint: { videoId } },
          { target: ytApp, timers, timeoutMs: RESOLVE_TIMEOUT_MS },
        );
        if (!serviceRes.ok) {
          emitViewLog("warn", "[ListenTogether][YTMView] openAddToPlaylist no ajaxPromise", {
            videoId,
            error: serviceRes.error,
          });
          return [{ ok: false, error: "YTM_SERVICE_REQUEST_FAILED" }];
        }
        const renderer =
          serviceRes.data?.data?.contents?.[0]?.addToPlaylistRenderer;
        if (!renderer) {
          emitViewLog("warn", "[ListenTogether][YTMView] openAddToPlaylist missing renderer", {
            videoId,
            hasData: Boolean(serviceRes.data?.data),
          });
          return [{ ok: false, error: "ADD_TO_PLAYLIST_RENDERER_MISSING" }];
        }
        dispatchOpenPopup(
          { addToPlaylistRenderer: renderer },
          "DIALOG",
          { dispatchTarget: ytApp, anchorElement: ytApp },
        );
        emitViewLog("info", "[ListenTogether][YTMView] openAddToPlaylist dialog dispatched", {
          videoId,
        });
        return [{ ok: true }];
      } catch (err) {
        return [{ ok: false, error: getErrorMessage(err) }];
      }
    },
  );

  listenTogetherApi.handleMessage(
    "resolvePlaylistTracks",
    async (event: Event) => {
      try {
        const arg = ((event as CustomEvent<ProtectedAPIMessageEvent>).detail
          ?.args?.[0] ?? {}) as { playlistId?: unknown; limit?: unknown };
        const playlistId =
          typeof arg.playlistId === "string" ? arg.playlistId : "";
        const limit = typeof arg.limit === "number" ? arg.limit : 25;
        return [await innertube.resolvePlaylistTracks(playlistId, limit)];
      } catch (error) {
        const message = getErrorMessage(error);
        logger.warn?.(
          "[ListenTogether][YTMView] resolvePlaylistTracks handler threw",
          { error: message },
        );
        return [{ ok: false, error: message }];
      }
    },
  );

  return {
    cleanup: () => {
      setModuleLockState(false, "room");
      playerLock.setLockState({
        locked: false,
        isHost: false,
        canAddSongs: false,
        currentRoomVideoId: null,
        listeningMode: "room",
      });
      playerLock.resetTransientState();
      adObserver.reset();
      for (const fn of cleanups.splice(0).reverse()) {
        try {
          fn();
        } catch {
          // Best-effort teardown of remaining listeners/wrappers
        }
      }
    },
  };
}
