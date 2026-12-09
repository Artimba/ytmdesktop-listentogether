import ytmhook from "../ytmhook";
import {
  dispatchClosePopups,
  dispatchOpenPopup,
  dispatchServiceRequest,
} from "./ytm-actions";

const WAIT_FOR_ELEMENT_TIMEOUT_MS = 10_000;

export function overrideHistoryButtonDisplay() {
  const historyButton = document.querySelector<HTMLElement>(
    "#history-link .history-button",
  );
  if (historyButton) historyButton.style = "display: inline-block !important;";
  else
    console.warn(
      "Could not override history button display. Element not found",
    );
}

export function hideChromecastButton(): { cleanup: () => void } {
  const ytmStore = ytmhook.ytmStateStore.store;

  ytmStore.dispatch({ type: "SET_CAST_AVAILABLE", payload: false });
  // YTM has independent code which sets castAvailable, so subscribe to override any later updates
  const unsubscribe = ytmStore.subscribe(() => {
    try {
      const store = ytmhook.ytmStateStore.store;
      if (store.getState()?.castStatus?.castAvailable) {
        store.dispatch({ type: "SET_CAST_AVAILABLE", payload: false });
      }
    } catch (err) {
      console.error("[ytmd-err(hideChromecastButton)]", err);
    }
  });

  return {
    cleanup: () => {
      if (typeof unsubscribe === "function") {
        unsubscribe();
      }
    },
  };
}

function buildSleepTimerMenuItem(
  time: number,
  label: string,
  iconType: "CLOCK" | "DELETE" = "CLOCK",
) {
  return {
    menuServiceItemRenderer: {
      icon: { iconType },
      serviceEndpoint: {
        ytmdSleepTimerServiceEndpoint: { time },
      },
      text: {
        runs: [{ text: label }],
      },
    },
  };
}

export function createAdditionalPlayerBarControls(): { cleanup: () => void } {
  const ytmStore = ytmhook.ytmStateStore.store;
  const playerApi = ytmhook.ytmPlayerController.playerApi;

  let currentVideoId =
    playerApi.getPlayerResponse?.()?.videoDetails?.videoId ?? "";

  let libraryFeedbackDefaultToken = "";
  let libraryFeedbackToggledToken = "";

  let sleepTimerTimeout: ReturnType<typeof setTimeout> | null = null;

  const libraryButton = document.createElement("yt-button-shape") as any;
  libraryButton.classList.add("ytmd-player-bar-control");
  libraryButton.classList.add("library-button");
  const libraryButtonData = {
    focused: false,
    iconPosition: "icon-only",
    onTap: function () {
      dispatchClosePopups(["ytmusic-menu-popup-renderer"], libraryButton);
      void dispatchServiceRequest(
        {
          feedbackEndpoint: {
            feedbackToken: libraryButtonData.toggled
              ? libraryFeedbackToggledToken
              : libraryFeedbackDefaultToken,
          },
        },
        { target: libraryButton, awaitResponse: false },
      );
      ytmhook.ytmStateStore.store.dispatch({
        type: "SET_FEEDBACK_TOGGLE_STATE",
        payload: {
          defaultEndpointFeedbackToken: libraryFeedbackDefaultToken,
          isToggled: !libraryButtonData.toggled,
        },
      });
    },
    style: "mono",
    toggled: false,
    toggleable: true,
    type: "text",
  };
  libraryButton.rawProps = {
    iconName: "yt-sys-icons:library_add",
    data: libraryButtonData,
  };
  document
    .querySelector("ytmusic-app-layout>ytmusic-player-bar")
    ?.querySelector("ytmusic-like-button-renderer")
    ?.insertAdjacentElement("afterend", libraryButton);

  const playlistButton = document.createElement("yt-button-shape") as any;
  playlistButton.classList.add("ytmd-player-bar-control");
  playlistButton.classList.add("playlist-button");
  const playlistButtonData = {
    focused: false,
    iconPosition: "icon-only",
    onTap: function () {
      dispatchClosePopups(["ytmusic-menu-popup-renderer"], playlistButton);
      void dispatchServiceRequest(
        {
          addToPlaylistEndpoint: {
            videoId: currentVideoId,
          },
        },
        { target: playlistButton },
      ).then((res) => {
        if (!res.ok) return;
        const renderer = res.data?.data?.contents?.[0]?.addToPlaylistRenderer;
        if (!renderer) return;
        dispatchOpenPopup(
          { addToPlaylistRenderer: renderer },
          "DIALOG",
          { dispatchTarget: playlistButton, anchorElement: playlistButton },
        );
        dispatchClosePopups(["ytmusic-menu-popup-renderer"], playlistButton);
      });
    },
    style: "mono",
    toggled: false,
    type: "text",
  };
  playlistButton.rawProps = {
    iconName: "yt-sys-icons:playlist_add",
    data: playlistButtonData,
  };
  libraryButton.insertAdjacentElement("afterend", playlistButton);

  const onVideoDataChange = (event: { playertype?: number; type?: string }) => {
    if (
      event?.playertype === 1 &&
      (event.type === "dataloaded" || event.type === "dataupdated")
    ) {
      currentVideoId =
        playerApi.getPlayerResponse?.()?.videoDetails?.videoId ?? "";
    }
  };
  playerApi.addEventListener("onVideoDataChange", onVideoDataChange);

  const rightControls = document
    ?.querySelector("ytmusic-app-layout>ytmusic-player-bar")
    ?.querySelector(".right-controls-buttons");
  const sleepTimerButton = document.createElement("yt-icon-button");

  const sleepTimerIcon = document.createElement("yt-icon") as any;
  sleepTimerIcon.set("icon", "TIMER");
  sleepTimerButton.appendChild(sleepTimerIcon);

  sleepTimerButton.setAttribute("title", "Sleep timer off");
  sleepTimerButton.classList.add("ytmusic-player-bar");
  sleepTimerButton.classList.add("ytmd-player-bar-control");
  sleepTimerButton.classList.add("sleep-timer-button");
  sleepTimerButton.onclick = () => {
    dispatchOpenPopup(
      {
        menuPopupRenderer: {
          accessibilityData: { label: "Action menu" },
          items: [
            buildSleepTimerMenuItem(5, "5 minutes"),
            buildSleepTimerMenuItem(10, "10 minutes"),
            buildSleepTimerMenuItem(15, "15 minutes"),
            buildSleepTimerMenuItem(30, "30 minutes"),
            buildSleepTimerMenuItem(45, "45 minutes"),
            buildSleepTimerMenuItem(60, "1 hour"),
            sleepTimerTimeout !== null
              ? buildSleepTimerMenuItem(0, "Clear sleep timer", "DELETE")
              : {},
          ],
        },
      },
      "DROPDOWN",
      { dispatchTarget: sleepTimerButton, anchorElement: sleepTimerButton },
    );
  };
  rightControls
    ?.querySelector(".shuffle")
    ?.insertAdjacentElement("afterend", sleepTimerButton);

  const humanizeTime = (time: number) => {
    if (time === 1) return `${time} minute`;
    if (time > 1 && time < 60) return `${time} minutes`;
    if (time >= 60 && time < 120) return `${time / 60} hour`;
    if (time >= 120) return `${time / 60} hours`;
    return `${time} minutes`;
  };

  const onYtAction = (e: any) => {
    if (e?.detail?.actionName !== "yt-service-request") return;
    const sleepEndpoint = e.detail.args?.[1]?.ytmdSleepTimerServiceEndpoint;
    if (!sleepEndpoint) return;

    if (sleepTimerTimeout !== null) {
      clearTimeout(sleepTimerTimeout);
      sleepTimerTimeout = null;
      if (sleepTimerButton.classList.contains("active")) {
        sleepTimerButton.classList.remove("active");
        sleepTimerButton.setAttribute("title", "Sleep timer off");
      }
    }

    const ytApp = document.querySelector("ytmusic-app");
    if (sleepEndpoint.time > 0) {
      if (!sleepTimerButton.classList.contains("active")) {
        sleepTimerButton.classList.add("active");
        sleepTimerButton.setAttribute(
          "title",
          `Sleep timer ${humanizeTime(sleepEndpoint.time)}`,
        );
      }

      dispatchOpenPopup(
        {
          notificationActionRenderer: {
            responseText: {
              runs: [
                {
                  text: `Sleep timer set to ${humanizeTime(sleepEndpoint.time)}`,
                },
              ],
            },
          },
        },
        "TOAST",
        {
          dispatchTarget: document.body,
          anchorElement: ytApp,
          uniqueId: crypto.randomUUID(),
        },
      );

      sleepTimerTimeout = setTimeout(
        () => {
          sleepTimerTimeout = null;
          sleepTimerButton.classList.remove("active");
          sleepTimerButton.setAttribute("title", "Sleep timer off");

          if (
            (
              document.querySelector(
                "ytmusic-app-layout>ytmusic-player-bar",
              ) as any
            )?.playing
          ) {
            playerApi.pauseVideo();

            dispatchOpenPopup(
              {
                dismissableDialogRenderer: {
                  title: { runs: [{ text: "Music paused" }] },
                  dialogMessages: [
                    {
                      runs: [
                        {
                          text: "Sleep timer expired and your music has been paused",
                        },
                      ],
                    },
                  ],
                },
              },
              "DIALOG",
              {
                dispatchTarget: document.body,
                anchorElement: document.querySelector("ytmusic-app"),
              },
            );
          }
        },
        sleepEndpoint.time * 1000 * 60,
      );
    } else {
      dispatchOpenPopup(
        {
          notificationActionRenderer: {
            responseText: {
              runs: [{ text: "Sleep timer cleared" }],
            },
          },
        },
        "TOAST",
        {
          dispatchTarget: document.body,
          anchorElement: ytApp,
          uniqueId: crypto.randomUUID(),
        },
      );
    }
  };
  window.addEventListener("yt-action", onYtAction);

  let lastMenu: any = undefined;
  let cachedFoundLibrary = false;
  let cachedIconType: string | null = null;
  let lastAppliedToggled: boolean | null = null;
  let lastAppliedIconName: string | null = null;
  let lastPlaylistHidden: boolean | null = null;
  let lastLibraryHidden: boolean | null = null;

  function setHiddenState(
    el: Element,
    hidden: boolean,
    prev: boolean | null,
  ): boolean {
    if (prev === hidden) return prev;
    if (hidden) {
      if (!el.classList.contains("hidden")) el.classList.add("hidden");
    } else {
      if (el.classList.contains("hidden")) el.classList.remove("hidden");
    }
    return hidden;
  }

  const unsubscribeStore = ytmStore.subscribe(() => {
    const state = ytmStore.getState();

    const currentMenu =
      (
        document.querySelector("ytmusic-app-layout>ytmusic-player-bar") as any
      )?.getMenuRenderer?.() ?? null;

    if (!currentMenu) {
      lastMenu = null;
      cachedFoundLibrary = false;
      cachedIconType = null;
      lastLibraryHidden = setHiddenState(libraryButton, true, lastLibraryHidden);
      lastPlaylistHidden = setHiddenState(
        playlistButton,
        true,
        lastPlaylistHidden,
      );
      return;
    }

    lastPlaylistHidden = setHiddenState(
      playlistButton,
      false,
      lastPlaylistHidden,
    );

    if (currentMenu !== lastMenu) {
      lastMenu = currentMenu;
      cachedFoundLibrary = false;
      cachedIconType = null;
      libraryFeedbackDefaultToken = "";
      libraryFeedbackToggledToken = "";

      const items = Array.isArray(currentMenu.items) ? currentMenu.items : [];
      for (let i = 0; i < items.length; i++) {
        const toggleItem = items[i]?.toggleMenuServiceItemRenderer;
        const iconType = toggleItem?.defaultIcon?.iconType;
        if (iconType === "LIBRARY_SAVED" || iconType === "LIBRARY_ADD") {
          cachedFoundLibrary = true;
          cachedIconType = iconType;
          libraryFeedbackDefaultToken =
            toggleItem?.defaultServiceEndpoint?.feedbackEndpoint
              ?.feedbackToken ?? "";
          libraryFeedbackToggledToken =
            toggleItem?.toggledServiceEndpoint?.feedbackEndpoint
              ?.feedbackToken ?? "";
          break;
        }
      }
    }

    if (!cachedFoundLibrary) {
      lastLibraryHidden = setHiddenState(libraryButton, true, lastLibraryHidden);
      return;
    }

    lastLibraryHidden = setHiddenState(libraryButton, false, lastLibraryHidden);

    const rawToggleState =
      state?.toggleStates?.feedbackToggleStates?.[libraryFeedbackDefaultToken];
    const nextToggled =
      rawToggleState !== undefined && rawToggleState !== null
        ? Boolean(rawToggleState)
        : false;

    if (lastAppliedToggled !== nextToggled) {
      lastAppliedToggled = nextToggled;
      libraryButtonData.toggled = nextToggled;
      libraryButton.setters?.data?.(libraryButtonData);
    }

    const nextIconName =
      cachedIconType === "LIBRARY_SAVED"
        ? nextToggled
          ? "yt-sys-icons:library_add"
          : "yt-sys-icons:library_saved"
        : nextToggled
          ? "yt-sys-icons:library_saved"
          : "yt-sys-icons:library_add";

    if (lastAppliedIconName !== nextIconName) {
      lastAppliedIconName = nextIconName;
      libraryButton.setters?.iconName?.(nextIconName);
    }
  });

  return {
    cleanup: () => {
      if (typeof unsubscribeStore === "function") {
        unsubscribeStore();
      }
      playerApi.removeEventListener?.("onVideoDataChange", onVideoDataChange);
      window.removeEventListener?.("yt-action", onYtAction);
      if (sleepTimerTimeout !== null) {
        clearTimeout(sleepTimerTimeout);
        sleepTimerTimeout = null;
      }
      libraryButton.remove?.();
      playlistButton.remove?.();
      sleepTimerButton.remove?.();
    },
  };
}

export function addTimedLyrics(): { cleanup: () => void } {
  const ytmStore = ytmhook.ytmStateStore.store;
  const playerApi = ytmhook.ytmPlayerController.playerApi;

  let currentLyricBrowseId = "";
  let currentTimedLyrics: { timedLyrics: any; source: any } | null = null;
  let autoScrolling = false;
  let autoScrollPaused = false;
  let autoScrollRafId: number | null = null;
  let viewingLyricsTab = false;
  let ytmLyricTabContents: any[] | null = null;
  let disposed = false;

  const timedLyricsContainer = document.createElement("div");
  timedLyricsContainer.classList.add("ytmd-lyrics");
  const timedLyricsSource = document.createElement("p");
  timedLyricsSource.classList.add("ytmd-lyrics-source");
  const timedLyricsYTMDNote = document.createElement("p");
  timedLyricsYTMDNote.classList.add("ytmd-lyrics-ytmdnote");
  timedLyricsYTMDNote.innerText = "Timed lyrics system provided by YTMDesktop";

  const returnToLiveContainer = document.createElement("div");
  returnToLiveContainer.classList.add("ytmd-lyrics-return-live-container");
  const returnToLive = document.createElement("yt-button-renderer") as any;
  returnToLive.classList.add("ytmd-lyrics-return-live");
  returnToLive.data = {
    text: {
      runs: [{ text: "Sync to video time" }],
    },
    style: "STYLE_OVERLAY",
  };

  function enableAutoScroll() {
    autoScrollPaused = false;
    returnToLive.hidden = true;
  }

  function disableAutoScroll() {
    autoScrollPaused = true;
    returnToLive.hidden = false;
  }

  returnToLive.onClick = () => {
    enableAutoScroll();
    autoScrolling = true;
    timedLyricsContainer.querySelector(".active")?.scrollIntoView({
      behavior: "instant",
      block: "center",
      inline: "center",
    });
  };
  returnToLiveContainer.appendChild(returnToLive);

  const tabRenderer = document.querySelector("#player-page #tab-renderer");
  function onUserScroll() {
    if (!viewingLyricsTab) return;
    if (autoScrolling) {
      autoScrolling = false;
    }
    disableAutoScroll();
  }
  tabRenderer?.addEventListener("wheel", onUserScroll, { passive: true });
  tabRenderer?.addEventListener("touchstart", onUserScroll, { passive: true });

  async function getTimedLyrics(browseId: string) {
    try {
      // Anonymous request to fetch synchronized lyrics; may break if YTM changes its Android client schema
      const browseRes = await fetch("/youtubei/v1/browse", {
        method: "POST",
        body: JSON.stringify({
          browseId,
          context: {
            client: {
              clientName: "ANDROID_MUSIC",
              clientVersion: "7.12.5",
            },
          },
        }),
      });
      if (!browseRes.ok || disposed || currentLyricBrowseId !== browseId) {
        return;
      }
      const json = await browseRes.json();
      if (disposed || currentLyricBrowseId !== browseId) return;

      const lyricsData =
        json?.contents?.elementRenderer?.newElement?.type?.componentType?.model
          ?.timedLyricsModel?.lyricsData;

      if (lyricsData?.timedLyricsData) {
        const timedLyrics = lyricsData.timedLyricsData;
        const source = lyricsData.sourceMessage ?? "";

        timedLyricsSource.innerText = source;

        const lyricElements: Element[] = [];
        for (const lyric of timedLyrics) {
          const lyricElement = document.createElement("p");
          lyricElement.innerText = lyric.lyricLine;
          lyricElement.classList.add("ytmd-lyric-line");
          lyricElement.setAttribute(
            "data-start-ms",
            lyric.cueRange.startTimeMilliseconds,
          );
          lyricElement.setAttribute(
            "data-end-ms",
            lyric.cueRange.endTimeMilliseconds,
          );
          lyricElement.onclick = () => {
            enableAutoScroll();
            playerApi.seekTo(
              parseInt(lyric.cueRange.startTimeMilliseconds) / 1000,
            );
          };
          lyricElements.push(lyricElement);
        }
        timedLyricsContainer.replaceChildren(...lyricElements);

        currentTimedLyrics = {
          timedLyrics,
          source,
        };
      } else {
        currentTimedLyrics = null;
      }
    } catch {
      /* empty */
    }
  }

  const pendingWaits = new WeakMap<
    object,
    Map<string, { promise: Promise<Element | null>; abort: () => void }>
  >();
  const activeWaitAborts = new Set<() => void>();

  function waitForElement(
    root: ParentNode | null,
    selector: string,
    timeoutMs: number = WAIT_FOR_ELEMENT_TIMEOUT_MS,
  ): Promise<Element | null> {
    if (disposed || !root) return Promise.resolve(null);

    const existing = root.querySelector(selector);
    if (existing) return Promise.resolve(existing);

    let rootMap = pendingWaits.get(root);
    if (!rootMap) {
      rootMap = new Map();
      pendingWaits.set(root, rootMap);
    }
    const inFlight = rootMap.get(selector);
    if (inFlight) return inFlight.promise;

    let settled = false;
    let observer: MutationObserver | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let resolveWait!: (el: Element | null) => void;

    const finish = (el: Element | null) => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      observer?.disconnect();
      observer = null;
      rootMap?.delete(selector);
      activeWaitAborts.delete(abort);
      resolveWait(el);
    };

    const abort = () => finish(null);

    const promise = new Promise<Element | null>((resolve) => {
      resolveWait = resolve;

      if (typeof MutationObserver === "undefined") {
        finish(null);
        return;
      }

      observer = new MutationObserver(() => {
        const match = root.querySelector(selector);
        if (match) {
          finish(match);
        }
      });

      observer.observe(root, {
        childList: true,
        subtree: true,
      });

      timeoutId = setTimeout(() => finish(null), timeoutMs);
    });

    if (!settled) {
      rootMap.set(selector, { promise, abort });
      activeWaitAborts.add(abort);
    }
    return promise;
  }

  async function updateLyricsTab() {
    if (!currentTimedLyrics) return;
    const currentTabRenderer = document.querySelector(
      "#player-page #tab-renderer",
    );
    const contents = (await waitForElement(
      currentTabRenderer,
      ".ytmusic-tab-renderer[page-type='MUSIC_PAGE_TYPE_TRACK_LYRICS'] > #contents",
    )) as any;
    if (!contents || disposed) return;
    if (!ytmLyricTabContents) {
      ytmLyricTabContents = Array.from(contents.children);
    }
    contents.replaceChildren(
      timedLyricsContainer,
      timedLyricsSource,
      timedLyricsYTMDNote,
      returnToLiveContainer,
    );
  }

  function easeOutQuad(x: number): number {
    return 1 - (1 - x) * (1 - x);
  }

  function smoothScrollToCenter(
    container: Element,
    element: Element,
    duration = 250,
    easing = easeOutQuad,
  ) {
    const containerRect = container.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();

    const targetScrollTop =
      container.scrollTop +
      (elementRect.top - containerRect.top) -
      (container.clientHeight / 2 - elementRect.height / 2);

    const start = container.scrollTop;
    const change = targetScrollTop - start;
    const startTime = performance.now();

    return new Promise<void>((resolve, reject) => {
      let lastKnownRafId: number;
      function animate(now: number) {
        if (!autoScrolling || lastKnownRafId !== autoScrollRafId || disposed) {
          reject();
          return;
        }

        const t = Math.min(1, (now - startTime) / duration);
        container.scrollTop = start + change * easing(t);

        if (t < 1) {
          autoScrollRafId = lastKnownRafId = requestAnimationFrame(animate);
        } else {
          resolve();
        }
      }
      autoScrollRafId = lastKnownRafId = requestAnimationFrame(animate);
    });
  }

  async function updateLyricLines(progress: number) {
    if (!viewingLyricsTab || !currentTimedLyrics) return;
    const msProgress = progress * 1000;
    for (const lyric of timedLyricsContainer.children) {
      const lyricStart = parseInt(lyric.getAttribute("data-start-ms")!);
      const lyricEnd = parseInt(lyric.getAttribute("data-end-ms")!);

      if (msProgress >= lyricStart && msProgress < lyricEnd) {
        if (!lyric.classList.contains("active")) {
          lyric.classList.add("active");
          if (!autoScrollPaused && viewingLyricsTab && tabRenderer) {
            autoScrolling = true;
            try {
              await smoothScrollToCenter(tabRenderer, lyric, 500);
            } catch {}
            autoScrolling = false;
          }
        }
      } else if (lyric.classList.contains("active")) {
        lyric.classList.remove("active");
      }
    }
  }

  const unsubscribeStore = ytmStore.subscribe(async () => {
    const state = ytmStore.getState();
    const tabs = state?.playerPage?.playerPageTabs;
    if (!Array.isArray(tabs)) return;

    let lyricsTab = -1;
    for (let i = 0; i < tabs.length; i++) {
      const browseId = tabs[i]?.tabRenderer?.endpoint?.browseEndpoint?.browseId;
      if (typeof browseId === "string" && browseId.startsWith("MPLY")) {
        lyricsTab = i;
        break;
      }
    }

    if (lyricsTab < 0) {
      viewingLyricsTab = false;
      ytmLyricTabContents = null;
      return;
    }

    const lyricBrowseId =
      tabs[lyricsTab]?.tabRenderer?.endpoint?.browseEndpoint?.browseId ?? "";
    if (!lyricBrowseId) {
      viewingLyricsTab = false;
      ytmLyricTabContents = null;
      return;
    }

    if (currentLyricBrowseId !== lyricBrowseId) {
      currentLyricBrowseId = lyricBrowseId;
      enableAutoScroll();
      await getTimedLyrics(lyricBrowseId);
    }

    if (disposed) return;

    if (state.playerPage.playerPageTabSelectedIndex === lyricsTab) {
      viewingLyricsTab = true;
      if (
        state.player?.playerResponse?.videoDetails?.musicVideoType !==
        "MUSIC_VIDEO_TYPE_OMV"
      ) {
        await updateLyricsTab();
        if (disposed) return;
        enableAutoScroll();
        autoScrolling = true;
        timedLyricsContainer.querySelector(".active")?.scrollIntoView({
          behavior: "instant",
          block: "center",
          inline: "center",
        });
      } else if (currentTimedLyrics) {
        const contents = (await waitForElement(
          tabRenderer,
          ".ytmusic-tab-renderer[page-type='MUSIC_PAGE_TYPE_TRACK_LYRICS'] > #contents",
        )) as any;
        if (contents && ytmLyricTabContents && !disposed) {
          contents.replaceChildren(...ytmLyricTabContents);
        }
      }
    } else {
      viewingLyricsTab = false;
      ytmLyricTabContents = null;
    }
  });

  const onVideoProgress = (progress: number) => {
    void updateLyricLines(progress);
  };
  playerApi.addEventListener("onVideoProgress", onVideoProgress);

  return {
    cleanup: () => {
      disposed = true;
      autoScrolling = false;
      if (autoScrollRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(autoScrollRafId);
        autoScrollRafId = null;
      }
      for (const abort of Array.from(activeWaitAborts)) {
        abort();
      }
      activeWaitAborts.clear();
      if (typeof unsubscribeStore === "function") {
        unsubscribeStore();
      }
      playerApi.removeEventListener?.("onVideoProgress", onVideoProgress);
      tabRenderer?.removeEventListener?.("wheel", onUserScroll);
      tabRenderer?.removeEventListener?.("touchstart", onUserScroll);
    },
  };
}
