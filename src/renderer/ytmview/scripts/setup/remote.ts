import ytmhook from "../ytmhook";
import protectedapimanager from "../protectedapimanager";
import { getYTMTextRun } from "../utils";
import {
  dispatchServiceRequest,
  resolveLikeToggleEndpoint,
  unwrapPlaylistPanelVideoRenderer,
} from "./ytm-actions";

export default function init() {
  const remoteApi = protectedapimanager.createOrGetAPI("RemoteControl");

  remoteApi.addEventListener("execute", (event: any) => {
    const args = event.detail.args;
    const command = args.shift();

    const ytmStore = ytmhook.ytmStateStore.store;
    const playerApi = ytmhook.ytmPlayerController.playerApi;

    switch (command) {
      case "playPause": {
        if (playerApi.getPlayerState() === 1) {
          playerApi.pauseVideo();
        } else {
          playerApi.playVideo();
        }
        break;
      }

      case "play": {
        playerApi.playVideo();
        break;
      }

      case "pause": {
        playerApi.pauseVideo();
        break;
      }

      case "next": {
        playerApi.nextVideo();
        break;
      }

      case "previous": {
        playerApi.previousVideo();
        break;
      }

      case "toggleLike":
      case "toggleDislike": {
        const state = ytmStore.getState();
        const videoId = playerApi.getPlayerResponse()?.videoDetails?.videoId;
        const endpoint = resolveLikeToggleEndpoint(
          state,
          videoId,
          command === "toggleLike" ? "LIKE" : "DISLIKE",
        );
        if (endpoint) {
          void dispatchServiceRequest(endpoint, { awaitResponse: false });
        }
        break;
      }

      case "volumeUp": {
        const newVolume = Math.min(100, Math.max(0, playerApi.getVolume() + 10));
        playerApi.setVolume(newVolume);
        ytmStore.dispatch({ type: "SET_VOLUME", payload: newVolume });
        break;
      }

      case "volumeDown": {
        const newVolume = Math.max(0, Math.min(100, playerApi.getVolume() - 10));
        playerApi.setVolume(newVolume);
        ytmStore.dispatch({ type: "SET_VOLUME", payload: newVolume });
        break;
      }

      case "setVolume": {
        const valueInt: number = parseInt(args[0]);
        if (isNaN(valueInt) || valueInt < 0 || valueInt > 100) {
          return;
        }
        playerApi.setVolume(valueInt);
        ytmStore.dispatch({ type: "SET_VOLUME", payload: valueInt });
        break;
      }

      case "mute": {
        playerApi.mute();
        ytmStore.dispatch({ type: "SET_MUTED", payload: true });
        break;
      }

      case "unmute": {
        playerApi.unMute();
        ytmStore.dispatch({ type: "SET_MUTED", payload: false });
        break;
      }

      case "toggleMute": {
        const isMuted = playerApi.isMuted();
        if (isMuted) {
          playerApi.unMute();
          ytmStore.dispatch({ type: "SET_MUTED", payload: false });
        } else {
          playerApi.mute();
          ytmStore.dispatch({ type: "SET_MUTED", payload: true });
        }
        break;
      }

      case "repeatMode": {
        ytmStore.dispatch({ type: "SET_REPEAT", payload: args[0] });
        break;
      }

      case "cycleRepeatMode": {
        const currentRepeatMode = ytmStore.getState().queue.repeatMode;

        if (currentRepeatMode === "NONE") {
          ytmStore.dispatch({ type: "SET_REPEAT", payload: "ALL" });
        } else if (currentRepeatMode === "ALL") {
          ytmStore.dispatch({ type: "SET_REPEAT", payload: "ONE" });
        } else if (currentRepeatMode === "ONE") {
          ytmStore.dispatch({ type: "SET_REPEAT", payload: "NONE" });
        }
        break;
      }

      case "seekTo": {
        playerApi.seekTo(args[0]);
        break;
      }

      case "shuffle": {
        ytmhook.ytmPlayerController.queue.shuffle();
        break;
      }

      case "playQueueIndex": {
        let index = args[0];

        const state = ytmStore.getState();
        const queue = state.queue;

        const maxQueueIndex = state.queue.items.length - 1;
        let useAutoMix = false;
        if (index > maxQueueIndex) {
          index = index - state.queue.items.length;
          useAutoMix = true;
        }

        const song = useAutoMix
          ? queue.automixItems[index]
          : queue.items[index];

        if (song) {
          const renderer = unwrapPlaylistPanelVideoRenderer(song) as any;
          const watchEndpoint = renderer?.navigationEndpoint?.watchEndpoint;
          if (watchEndpoint) {
            document.dispatchEvent(
              new CustomEvent("yt-navigate", {
                detail: {
                  endpoint: { watchEndpoint },
                },
              }),
            );
          }
        }
        break;
      }

      case "navigate": {
        const endpoint = args[0];
        document.dispatchEvent(
          new CustomEvent("yt-navigate", {
            detail: { endpoint },
          }),
        );
        break;
      }

      case "queueAdd": {
        const videoId = args[0].videoId;
        const playlistId = args[0].playlistId;
        const index = args[0].index;

        void dispatchServiceRequest({
          queueAddEndpoint: {
            queueTarget: {
              videoId,
              playlistId,
            },
          },
        }).then((res) => {
          if (!res.ok) return;
          const items = res.data.data.queueDatas.map(
            (data: any) => data.content,
          );
          ytmStore.dispatch({
            type: "ADD_ITEMS",
            payload: {
              nextQueueItemId: ytmStore.getState().queue.nextQueueItemId,
              index,
              items,
              shuffleEnabled: ytmStore.getState().queue.shuffleEnabled,
              shouldAssignIds: true,
            },
          });
        });
        break;
      }

      case "queueRemove": {
        const index: number = parseInt(args[0]);

        ytmStore.dispatch({
          type: "REMOVE_ITEM",
          payload: index,
        });
        break;
      }

      case "queueMove": {
        const fromIndex: number = parseInt(args[0].fromIndex);
        const toIndex: number = parseInt(args[0].toIndex);

        ytmStore.dispatch({
          type: "MOVE_ITEM",
          payload: {
            fromIndex,
            toIndex,
          },
        });
        break;
      }
    }
  });

  remoteApi.handleMessage("getPlaylists", async () => {
    const playerApi = ytmhook.ytmPlayerController.playerApi;
    const videoId = playerApi.getPlayerResponse()?.videoDetails?.videoId;

    const res = await dispatchServiceRequest({
      addToPlaylistEndpoint: { videoId },
    });
    if (!res.ok) {
      throw res.cause ?? new Error(res.error);
    }

    try {
      const rawPlaylists =
        res.data.data.contents[0].addToPlaylistRenderer.playlists;
      const playlists: any[] = [];
      if (rawPlaylists) {
        for (const rawPlaylist of rawPlaylists) {
          const playlist = rawPlaylist.playlistAddToOptionRenderer;
          playlists.push({
            id: playlist.playlistId,
            title: getYTMTextRun(playlist.title.runs),
          });
        }
      }
      return [playlists];
    } catch (err) {
      console.error("[ytmd-err(getPlaylists)]", err);
      return [[]];
    }
  });
}
