// IMPORTANT NOTES ABOUT THIS FILE
//
// This file contains all logic related to interacting with YTM itself and works under the assumption of a trusted environment and data.
// Anything passed to this file does not necessarily need to be or will be validated.
//
// If adding new things to this file ensure best security practices are followed.
// - executeJavaScript is used to enter the main world when you need to interact with YTM APIs or anything from YTM that would otherwise need the prototypes or events from YTM.
//   - Always wrap your executeJavaScript code in an IIFE calling it from outside executeJavaScript when it returns
// - Add functions to exposeInMainWorld when you need to call back to the main program. By nature you should not trust data coming from this.

// Early bail if the page isn't YTM. This could be an account login or something else
if (
  window.location.protocol !== "https:" ||
  window.location.hostname !== "music.youtube.com"
) {
  throw new Error(
    "[YTMDFastFail]: THIS IS NOT AN ERROR! Location not applicable bailing preload",
  );
}

import { ipcRenderer, webFrame } from "electron";
import Store from "../store-ipc/store";
import { StoreSchema } from "~shared/store/schema";

import scriptsRaw from "./scripts?raw";

const store = new Store<StoreSchema>();

let protectedApiBound = false;
let ytmReadyHandled = false;
let ytmErroredHandled = false;
window.addEventListener("message", async (event) => {
  if (
    event.source !== window ||
    event.origin !== "https://music.youtube.com"
  ) {
    return;
  }

  if (
    event.data === "ytmd-protected-api-port" &&
    !protectedApiBound &&
    event.ports &&
    event.ports.length > 0
  ) {
    ipcRenderer.postMessage("protectedApi:bindPort", null, [...event.ports]);
    protectedApiBound = true;
  }

  if (event.data?.op === "ytmd-ready" && !ytmReadyHandled) {
    ytmReadyHandled = true;
    ipcRenderer.send("ytmView:ready", event.data.completions);

    const listenTogetherPendingColdStart = Boolean(
      await ipcRenderer.invoke(
        "memoryStore:get",
        "listenTogetherPendingColdStart",
      ),
    );

    // TODO: Move all the below be part of the ProtectedAPI system within this block
    const state = await store.get("state");
    const playback = await store.get("playback");
    const continueWhereYouLeftOff = playback.continueWhereYouLeftOff;
    const continueWhereYouLeftOffPaused = playback.continueWhereYouLeftOffPaused;

    if (listenTogetherPendingColdStart) {
      console.info(
        "[YTMView Preload] listenTogetherPendingColdStart active; suppressing continueWhereYouLeftOff auto-resume",
        { continueWhereYouLeftOff },
      );
    }

    if (continueWhereYouLeftOff && !listenTogetherPendingColdStart) {
      if (continueWhereYouLeftOffPaused) {
        (
          await webFrame.executeJavaScript(`
          (function() {
            const playerApi = window.__YTMD_HOOK__?.ytmPlayerController?.playerApi;
            if (!playerApi) return;
            let done = false;
            const cleanup = () => {
              done = true;
              window.removeEventListener("pointerdown", cleanup, true);
              window.removeEventListener("keydown", cleanup, true);
              playerApi.removeEventListener?.("onStateChange", onState);
            };
            const onState = (s) => {
              if (done) return;
              if (document.documentElement.hasAttribute("data-ytmd-lt-mode")) {
                cleanup();
                return;
              }
              if (s === 1) {
                cleanup();
                playerApi.pauseVideo?.();
              }
            };
            window.addEventListener("pointerdown", cleanup, { capture: true, once: true });
            window.addEventListener("keydown", cleanup, { capture: true, once: true });
            playerApi.addEventListener?.("onStateChange", onState);
            setTimeout(cleanup, 10000);
            if (playerApi.getPlayerState?.() === 1 && !document.documentElement.hasAttribute("data-ytmd-lt-mode")) {
              cleanup();
              playerApi.pauseVideo?.();
            }
          })
        `)
        )();
      }
      // The last page the user was on is already a page where it will be playing a song from (no point telling YTM to play it again)
      if (!window.location.pathname.startsWith("/watch")) {
        if (state.lastVideoId) {
          document.dispatchEvent(
            new CustomEvent("yt-navigate", {
              detail: {
                endpoint: {
                  watchEndpoint: {
                    videoId: state.lastVideoId,
                    playlistId: state.lastPlaylistId,
                  },
                },
              },
            }),
          );
        }
      } else {
        (
          await webFrame.executeJavaScript(`
          (function() {
            const playerApi = window.__YTMD_HOOK__.ytmPlayerController.playerApi;
            if (playerApi.getPlayerResponse()) window.ytmd.sendVideoData(playerApi.getPlayerResponse().videoDetails, playerApi.getPlaylistId());
          })
        `)
        )();
      }
    }

    const alwaysShowVolumeSlider = (await store.get("appearance"))
      .alwaysShowVolumeSlider;
    if (alwaysShowVolumeSlider) {
      document
        .querySelector("ytmusic-app-layout>ytmusic-player-bar #volume-slider")
        ?.classList.add("ytmd-persist-volume-slider");
    }

    store.onDidAnyChange((newState) => {
      if (newState.appearance.alwaysShowVolumeSlider) {
        const volumeSlider = document.querySelector("#volume-slider");
        if (
          volumeSlider &&
          !volumeSlider.classList.contains("ytmd-persist-volume-slider")
        ) {
          volumeSlider.classList.add("ytmd-persist-volume-slider");
        }
      } else {
        const volumeSlider = document.querySelector("#volume-slider");
        if (
          volumeSlider &&
          volumeSlider.classList.contains("ytmd-persist-volume-slider")
        ) {
          volumeSlider.classList.remove("ytmd-persist-volume-slider");
        }
      }
    });

    ipcRenderer.on("ytmView:executeScript", async (_event, script) => {
      (await webFrame.executeJavaScript(script))();
    });
  }

  if (event.data?.op === "ytmd-errored" && !ytmErroredHandled) {
    ytmErroredHandled = true;
    console.error(
      "[YTMView Preload] Page-world setup errored",
      event.data.error,
    );
    ipcRenderer.send("ytmView:errored", event.data.error);
  }
});

webFrame.executeJavaScript(scriptsRaw);
