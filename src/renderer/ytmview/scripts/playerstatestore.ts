import ytmhook from "./ytmhook";
import protectedapimanager from "./protectedapimanager";
import {
  getYtmLikeStatus,
  unwrapPlaylistPanelVideoRenderer,
} from "./setup/ytm-actions";

async function remapThumbnailsToDataUrl(thumbnails: any[]) {
  for (const thumbnail of thumbnails) {
    if (thumbnail.url) {
      try {
        // YTM utilizes CacheStorage and more specifically for thumbnails it's from `caches.open("yt-player-local-img:${yt.config_.DATASYNC_ID}")`
        const response = await caches.match(thumbnail.url);
        if (response && response.ok) {
          const blob = await response.blob();
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
          thumbnail.url = dataUrl;
        }
      } catch (err) {
        console.error(
          "[ytmd-err(sendVideoData)] Could not update thumbnail url to data url",
          err,
        );
      }
    }
  }
}

const UNAVAILABLE_PLAYABILITY_STATUSES = new Set([
  "UNPLAYABLE",
  "LOGIN_REQUIRED",
  "ERROR",
]);

export type TrackLifecycleSignal =
  | { type: "NEW_PLAYBACK" }
  | { type: "TRACK_ENDED"; videoId: string }
  | {
      type: "TRACK_UNAVAILABLE";
      videoId: string | null;
      reason: string | number;
    };

export interface TrackLifecycleTracker {
  setHydratedState(videoState: number): void;
  onStateChange(
    state: number,
    context: { currentVideoId: string | null; adPlaying: boolean },
  ): TrackLifecycleSignal | null;
  onVideoDataChange(event: { playertype?: number; type?: string }): {
    emitNewPlayback: boolean;
    shouldSendVideoData: boolean;
  };
  checkPlayabilityStatus(
    playerResponse:
      | {
          playabilityStatus?: { status?: string };
          videoDetails?: { videoId?: string };
        }
      | null
      | undefined,
    fallbackVideoId: string | null,
  ): Extract<TrackLifecycleSignal, { type: "TRACK_UNAVAILABLE" }> | null;
  onError(
    code: string | number,
    currentVideoId: string | null,
  ): Extract<TrackLifecycleSignal, { type: "TRACK_UNAVAILABLE" }>;
}

/**
 * Tracks edge-triggered track end transitions and unavailable track conditions
 * independently of YTM player and DOM globals.
 */
export function createTrackLifecycleTracker(): TrackLifecycleTracker {
  let previousVideoState = -1;
  let trackEndedForVideoId: string | null = null;

  return {
    setHydratedState(videoState: number): void {
      previousVideoState = videoState;
    },

    onStateChange(
      state: number,
      context: { currentVideoId: string | null; adPlaying: boolean },
    ): TrackLifecycleSignal | null {
      if (state === 1) {
        trackEndedForVideoId = null;
      }

      let signal: TrackLifecycleSignal | null = null;
      if (
        (previousVideoState === 1 || previousVideoState === 2) &&
        state === 0 &&
        !context.adPlaying &&
        context.currentVideoId &&
        trackEndedForVideoId !== context.currentVideoId
      ) {
        trackEndedForVideoId = context.currentVideoId;
        signal = { type: "TRACK_ENDED", videoId: context.currentVideoId };
      }

      previousVideoState = state;
      return signal;
    },

    onVideoDataChange(event: { playertype?: number; type?: string }): {
      emitNewPlayback: boolean;
      shouldSendVideoData: boolean;
    } {
      if (event.playertype !== 1) {
        return { emitNewPlayback: false, shouldSendVideoData: false };
      }

      const emitNewPlayback = event.type === "newdata";
      if (emitNewPlayback) {
        trackEndedForVideoId = null;
      }

      const shouldSendVideoData =
        event.type === "dataloaded" || event.type === "dataupdated";
      return { emitNewPlayback, shouldSendVideoData };
    },

    checkPlayabilityStatus(
      playerResponse,
      fallbackVideoId: string | null,
    ): Extract<TrackLifecycleSignal, { type: "TRACK_UNAVAILABLE" }> | null {
      const playabilityStatus = playerResponse?.playabilityStatus?.status;
      if (
        playabilityStatus &&
        UNAVAILABLE_PLAYABILITY_STATUSES.has(playabilityStatus)
      ) {
        return {
          type: "TRACK_UNAVAILABLE",
          videoId: playerResponse?.videoDetails?.videoId ?? fallbackVideoId,
          reason: playabilityStatus,
        };
      }
      return null;
    },

    onError(
      code: string | number,
      currentVideoId: string | null,
    ): Extract<TrackLifecycleSignal, { type: "TRACK_UNAVAILABLE" }> {
      return {
        type: "TRACK_UNAVAILABLE",
        videoId: currentVideoId,
        reason: code,
      };
    },
  };
}

function getSelectedQueueItem(state: any) {
  const items = state?.queue?.items;
  if (!Array.isArray(items)) return null;

  for (const item of items) {
    const renderer = unwrapPlaylistPanelVideoRenderer(item);
    if (renderer?.selected) {
      return renderer as any;
    }
  }
  return null;
}

export default function init() {
  const playerStateApi = protectedapimanager.createOrGetAPI("PlayerState");
  const ytmStore = ytmhook.ytmStateStore.store;
  const playerApi = ytmhook.ytmPlayerController.playerApi;
  const lifecycle = createTrackLifecycleTracker();

  let hasSentStoreState = false;
  let lastSentQueue: unknown = undefined;
  let lastSentLikeStatus: unknown = undefined;
  let lastSentVolume: unknown = undefined;
  let lastSentMuted: unknown = undefined;
  let lastSentAdPlaying: unknown = undefined;

  function getCurrentVideoId(): string | null {
    return (
      playerApi.getPlayerResponse()?.videoDetails?.videoId ??
      getSelectedQueueItem(ytmStore.getState())?.videoId ??
      null
    );
  }

  function sendStoreState(force = false) {
    // Only forward the store slices required by the main process
    const state = ytmStore.getState();

    const videoId = playerApi.getPlayerResponse()?.videoDetails?.videoId;
    const likeStatus = getYtmLikeStatus(state, videoId) ?? "UNKNOWN";
    const volume = state?.player?.volume;
    const adPlaying = state?.player?.adPlaying;
    const muted = state?.player?.muted;

    if (
      !force &&
      hasSentStoreState &&
      state?.queue === lastSentQueue &&
      likeStatus === lastSentLikeStatus &&
      volume === lastSentVolume &&
      muted === lastSentMuted &&
      adPlaying === lastSentAdPlaying
    ) {
      return;
    }

    hasSentStoreState = true;
    lastSentQueue = state?.queue;
    lastSentLikeStatus = likeStatus;
    lastSentVolume = volume;
    lastSentMuted = muted;
    lastSentAdPlaying = adPlaying;

    playerStateApi.postMessage(
      "updateFromStore",
      state.queue,
      likeStatus,
      volume,
      muted,
      adPlaying,
    );
  }

  async function sendVideoData() {
    const state = ytmStore.getState();
    const playerResponse = playerApi.getPlayerResponse();
    const unavailable = lifecycle.checkPlayabilityStatus(
      playerResponse,
      getCurrentVideoId(),
    );
    if (unavailable) {
      console.warn(
        `[ytmd-warn(sendVideoData)] Track unavailable (videoId=${unavailable.videoId ?? "unknown"}, status=${unavailable.reason})`,
      );
      playerStateApi.postMessage(
        "trackUnavailable",
        unavailable.videoId,
        unavailable.reason,
      );
    }
    if (!playerResponse?.videoDetails) return;

    const videoDetails = structuredClone(playerResponse.videoDetails);
    const playlistId = playerApi.getPlaylistId();
    let album: any | null = null;
    let hasFullMetadata = false;

    const currentItem = getSelectedQueueItem(state);
    if (currentItem !== null && currentItem !== undefined) {
      hasFullMetadata = true;

      // Fill out video details with better information
      videoDetails.title = currentItem.title.runs.map((v) => v.text).join(""); // Can contain featuring text which isn't in player response
      videoDetails.thumbnail = structuredClone(currentItem.thumbnail); // Can contain more thumbnails than player response

      // Maybe obtain the album information from a text run
      for (let i = 0; i < currentItem.longBylineText.runs.length; i++) {
        const item = currentItem.longBylineText.runs[i];
        if (item.navigationEndpoint) {
          if (
            item.navigationEndpoint.browseEndpoint
              .browseEndpointContextSupportedConfigs
              .browseEndpointContextMusicConfig.pageType ===
            "MUSIC_PAGE_TYPE_ALBUM"
          ) {
            album = {
              id: item.navigationEndpoint.browseEndpoint.browseId,
              text: item.text,
            };
          }
        }
      }
    }

    const likeStatus = getYtmLikeStatus(state, videoDetails.videoId) ?? "UNKNOWN";

    // Check if offline then convert the thumbnail url to data url if possible
    //
    // This provides a quality of life where at least when something is currently playing and we're offline the media service
    // or anything that may present the currently playing media thumbnail has something tangible to work with
    const networkStatusManager =
      window["yt"]?.networkStatusManager?.instance?.sharedNetworkStatusManager;
    if (networkStatusManager && !networkStatusManager.isNetworkAvailable()) {
      await remapThumbnailsToDataUrl(videoDetails.thumbnail?.thumbnails ?? []);
    }

    playerStateApi.postMessage(
      "updateVideoDetails",
      videoDetails,
      playlistId,
      album,
      likeStatus,
      hasFullMetadata,
    );
  }

  function hydrateApplicationState() {
    sendStoreState(true);

    const progressState = playerApi.getProgressState();
    playerStateApi.postMessage("updateVideoProgress", progressState.current);

    const videoState = playerApi.getPlayerState();
    lifecycle.setHydratedState(videoState);
    playerStateApi.postMessage("updateVideoState", videoState);

    sendVideoData();
  }

  // It is mandatory that try catch be used within these so that we handle errors for YTMD and not throw them back to YTM
  playerApi.addEventListener("onVideoProgress", (progress) => {
    try {
      playerStateApi.postMessage("updateVideoProgress", progress);
    } catch (err) {
      console.error("[ytmd-err(playerApi.onVideoProgress)]", err);
    }
  });
  playerApi.addEventListener("onStateChange", (state) => {
    try {
      playerStateApi.postMessage("updateVideoState", state);

      const signal = lifecycle.onStateChange(state, {
        currentVideoId: getCurrentVideoId(),
        adPlaying: Boolean(ytmStore.getState()?.player?.adPlaying),
      });
      if (signal?.type === "TRACK_ENDED") {
        console.info(
          `[ytmd-info(playerApi.onStateChange)] Track ended (videoId=${signal.videoId})`,
        );
        playerStateApi.postMessage(
          "playerSignal",
          "TRACK_ENDED",
          signal.videoId,
        );
      }
    } catch (err) {
      console.error("[ytmd-err(playerApi.onStateChange)]", err);
    }
  });
  playerApi.addEventListener("onError", (code) => {
    try {
      const unavailable = lifecycle.onError(code, getCurrentVideoId());
      console.warn(
        `[ytmd-warn(playerApi.onError)] Track unavailable (videoId=${unavailable.videoId ?? "unknown"}, code=${String(unavailable.reason)})`,
      );
      playerStateApi.postMessage(
        "trackUnavailable",
        unavailable.videoId,
        unavailable.reason,
      );
    } catch (err) {
      console.error("[ytmd-err(playerApi.onError)]", err);
    }
  });
  playerApi.addEventListener("onVideoDataChange", (event) => {
    try {
      const { emitNewPlayback, shouldSendVideoData } =
        lifecycle.onVideoDataChange(event);
      if (emitNewPlayback) {
        playerStateApi.postMessage("playerSignal", "NEW_PLAYBACK");
      }
      if (shouldSendVideoData) {
        sendVideoData();
      }
    } catch (err) {
      console.error("[ytmd-err(playerApi.onVideoDataChange)]", err);
    }
  });
  ytmStore.subscribe(() => {
    try {
      sendStoreState();
    } catch (err) {
      console.error("[ytmd-err(stateStore.subscribe)]", err);
    }
  });
  window.addEventListener("yt-action", (e: any) => {
    if (e.detail.actionName === "yt-service-request") {
      if (e.detail.args[1].createPlaylistServiceEndpoint) {
        const title = e.detail.args[2].create_playlist_title;
        const returnValue = e.detail.returnValue;
        returnValue[0].ajaxPromise.then((response) => {
          const id = response.data.playlistId;

          playerStateApi.postMessage("playlistCreated", {
            title,
            id,
          });
        });
      }
    } else if (e.detail.actionName === "yt-handle-playlist-deletion-command") {
      const playlistId =
        e.detail.args[0].handlePlaylistDeletionCommand.playlistId;
      playerStateApi.postMessage("playlistDeleted", playlistId);
    }
  });

  try {
    hydrateApplicationState();
  } catch (err) {
    console.error("[ytmd-err(hydrateApplicationState)]", err);
  }
}

const PLAYER_API_READY_TIMEOUT_MS = 30_000;

export async function waitForYTMPlayerApiReady(
  timeoutMs: number = PLAYER_API_READY_TIMEOUT_MS,
) {
  const playerApi = ytmhook.ytmPlayerController.playerApi;
  if (playerApi.isReady()) return;

  await new Promise<void>((resolve, reject) => {
    const startMs = Date.now();
    const interval = setInterval(() => {
      if (playerApi.isReady()) {
        clearInterval(interval);
        resolve();
        return;
      }
      if (Date.now() - startMs >= timeoutMs) {
        clearInterval(interval);
        reject(new Error("Timed out waiting for YTM playerApi to become ready"));
      }
    }, 250);
  });
}
