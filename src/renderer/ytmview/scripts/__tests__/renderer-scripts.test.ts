import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProtectedAPIOpCode } from "~shared/types";

describe("renderer ytmview & store-ipc scripts", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ProtectedAPIManager initializes port, creates APIs, dispatches messages and invokes", async () => {
    const postedToWindow: any[] = [];
    const port1Messages: any[] = [];
    let apiPort1: any = null;

    class FakePort {
      public onmessage: ((ev: any) => void) | null = null;
      public postMessage = vi.fn((data: any) => {
        port1Messages.push(data);
      });
    }
    class FakeChannel {
      public port1 = new FakePort();
      public port2 = {};
      constructor() {
        if (!apiPort1) {
          // first channel is main channel
        } else {
          apiPort1 = this.port1;
        }
      }
    }
    let channelCount = 0;
    vi.stubGlobal(
      "MessageChannel",
      class {
        public port1 = new FakePort();
        public port2 = {};
        constructor() {
          channelCount++;
          if (channelCount === 2) {
            apiPort1 = this.port1;
          }
        }
      },
    );
    vi.stubGlobal("window", {
      postMessage: vi.fn((...args: any[]) => postedToWindow.push(args)),
    });
    if (typeof CustomEvent === "undefined") {
      vi.stubGlobal(
        "CustomEvent",
        class FakeCustomEvent extends Event {
          public detail: any;
          constructor(type: string, init?: { detail?: any }) {
            super(type);
            this.detail = init?.detail;
          }
        },
      );
    }

    const { default: pam } = await import("../protectedapimanager");
    pam.init();
    expect(postedToWindow[0][0]).toBe("ytmd-protected-api-port");

    const api = pam.createOrGetAPI("TestAPI");
    expect(pam.createOrGetAPI("TestAPI")).toBe(api);
    api.postMessage("ping", 123);
    expect(port1Messages).toContainEqual({
      op: ProtectedAPIOpCode.Message,
      name: "ping",
      args: [123],
    });

    const received: unknown[] = [];
    api.addEventListener("hello", (ev: any) => {
      received.push(ev.detail.args[0]);
    });
    await apiPort1.onmessage({
      data: { op: ProtectedAPIOpCode.Message, name: "hello", args: ["world"] },
    });
    expect(received).toEqual(["world"]);

    api.handleMessage("add", async (ev: any) => [
      ev.detail.args[0] + ev.detail.args[1],
    ]);
    await apiPort1.onmessage({
      data: { op: ProtectedAPIOpCode.Invoke, id: 7, name: "add", args: [2, 3] },
    });
    expect(port1Messages).toContainEqual({
      op: ProtectedAPIOpCode.InvokeResponse,
      id: 7,
      name: "add",
      args: [5],
    });

    // Keep FakeChannel referenced cleanly
    expect(FakeChannel).toBeDefined();
  });

  it("YTMHook captures PLAYER_CONTROLLER_TOKEN and STATE_STORE_TOKEN via Map.prototype.set", async () => {
    const origMapSet = Map.prototype.set;
    try {
      const { default: hook } = await import("../ytmhook");
      hook.init();

      class FakePlayerController {
        public ok = true;
      }
      const m = new Map<any, any>();
      const ctrlEntry = { useClass: FakePlayerController };
      m.set({ name: "PLAYER_CONTROLLER_TOKEN" }, ctrlEntry);
      const ctrlInstance = new ctrlEntry.useClass();
      expect(hook.ytmPlayerController).toBe(ctrlInstance);

      const stateEntry = { useFactory: () => ({ storeId: 1 }) };
      m.set({ name: "STATE_STORE_TOKEN" }, stateEntry);
      const storeInstance = stateEntry.useFactory();
      expect(hook.ytmStateStore).toBe(storeInstance);

      await expect(hook.ready()).resolves.toBeUndefined();
    } finally {
      Object.defineProperty(Map.prototype, "set", {
        value: origMapSet,
        writable: true,
        configurable: true,
      });
    }
  });
});

describe("setup/extras.ts rigor & leak checks", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeFakeDomNode(tag = "div") {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, ((e?: any) => void)[]>();
    const el: any = {
      tag,
      style: "",
      innerText: "",
      hidden: false,
      scrollTop: 0,
      clientHeight: 200,
      children: [] as any[],
      rawProps: null,
      setters: {
        data: vi.fn(),
        iconName: vi.fn(),
      },
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        contains: (c: string) => classes.has(c),
      },
      setAttribute: vi.fn((k: string, v: string) => attrs.set(k, v)),
      getAttribute: vi.fn((k: string) => attrs.get(k) ?? null),
      addEventListener: vi.fn((ev: string, fn: (e?: any) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      }),
      removeEventListener: vi.fn((ev: string, fn: (e?: any) => void) => {
        const list = listeners.get(ev) ?? [];
        listeners.set(
          ev,
          list.filter((cb) => cb !== fn),
        );
      }),
      dispatchEvent: vi.fn(),
      insertAdjacentElement: vi.fn(),
      appendChild: vi.fn((child: any) => {
        el.children.push(child);
        return child;
      }),
      replaceChildren: vi.fn((...children: any[]) => {
        el.children = [...children];
      }),
      getBoundingClientRect: vi.fn(() => ({
        top: 0,
        left: 0,
        width: 100,
        height: 20,
      })),
      scrollIntoView: vi.fn(),
      set: vi.fn(),
      remove: vi.fn(),
      querySelector: vi.fn((sel: string) => {
        if (sel === ".active") {
          return el.children.find((c: any) => c.classList?.contains("active")) ?? null;
        }
        return null;
      }),
      querySelectorAll: vi.fn(() => []),
    };
    return el;
  }

  it("addTimedLyrics handles lyricsTab === -1 safely, deduplicates/times out waitForElement with zero observer leaks, early-returns updateLyricLines when hidden, and cleans up", async () => {
    vi.useFakeTimers();

    const storeSubscribers = new Set<() => void>();
    const playerListeners = new Map<string, Set<(...a: any[]) => void>>();

    let currentState: any = {
      playerPage: {
        playerPageTabs: [
          { tabRenderer: { endpoint: { browseEndpoint: { browseId: "FEmusic_up_next" } } } },
          { tabRenderer: { endpoint: { browseEndpoint: { browseId: "FEmusic_related" } } } },
        ],
        playerPageTabSelectedIndex: 0,
      },
      player: {
        playerResponse: { videoDetails: { musicVideoType: "MUSIC_VIDEO_TYPE_ATV" } },
      },
    };

    const ytmStore = {
      dispatch: vi.fn(),
      getState: vi.fn(() => currentState),
      subscribe: vi.fn((fn: () => void) => {
        storeSubscribers.add(fn);
        return () => storeSubscribers.delete(fn);
      }),
    };

    const playerApi = {
      getPlayerResponse: vi.fn(() => ({ videoDetails: { videoId: "vid-1" } })),
      seekTo: vi.fn(),
      addEventListener: vi.fn((ev: string, fn: (...a: any[]) => void) => {
        const set = playerListeners.get(ev) ?? new Set();
        set.add(fn);
        playerListeners.set(ev, set);
      }),
      removeEventListener: vi.fn((ev: string, fn: (...a: any[]) => void) => {
        playerListeners.get(ev)?.delete(fn);
      }),
    };

    vi.doMock("../ytmhook", () => ({
      default: {
        ytmStateStore: { store: ytmStore },
        ytmPlayerController: { playerApi },
      },
    }));

    const tabRenderer = makeFakeDomNode("div");
    let lyricsContentsEl: any = null;
    tabRenderer.querySelector = vi.fn((sel: string) => {
      if (
        sel ===
        ".ytmusic-tab-renderer[page-type='MUSIC_PAGE_TYPE_TRACK_LYRICS'] > #contents"
      ) {
        return lyricsContentsEl;
      }
      return null;
    });

    vi.stubGlobal("document", {
      createElement: vi.fn((tag: string) => makeFakeDomNode(tag)),
      querySelector: vi.fn((sel: string) =>
        sel === "#player-page #tab-renderer" ? tabRenderer : null,
      ),
    });

    const activeObservers = new Set<any>();
    let totalObserversCreated = 0;
    let maxConcurrentObservers = 0;
    const observerBox: { current: (() => void) | null } = { current: null };

    vi.stubGlobal(
      "MutationObserver",
      class FakeMutationObserver {
        private cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
          observerBox.current = cb;
        }
        observe = vi.fn(() => {
          totalObserversCreated++;
          activeObservers.add(this);
          if (activeObservers.size > maxConcurrentObservers) {
            maxConcurrentObservers = activeObservers.size;
          }
        });
        disconnect = vi.fn(() => {
          activeObservers.delete(this);
        });
      },
    );

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        contents: {
          elementRenderer: {
            newElement: {
              type: {
                componentType: {
                  model: {
                    timedLyricsModel: {
                      lyricsData: {
                        sourceMessage: "Source: LyricFind",
                        timedLyricsData: [
                          {
                            lyricLine: "Line one",
                            cueRange: {
                              startTimeMilliseconds: "1000",
                              endTimeMilliseconds: "4000",
                            },
                          },
                          {
                            lyricLine: "Line two",
                            cueRange: {
                              startTimeMilliseconds: "4000",
                              endTimeMilliseconds: "8000",
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const rafSpy = vi.fn(() => 1);
    const cafSpy = vi.fn();
    vi.stubGlobal("requestAnimationFrame", rafSpy);
    vi.stubGlobal("cancelAnimationFrame", cafSpy);

    const { addTimedLyrics } = await import("../setup/extras");
    const handle = addTimedLyrics();

    const dispatchStoreSync = async (count: number) => {
      for (let i = 0; i < count; i++) {
        for (const sub of storeSubscribers) {
          void sub();
        }
      }
      // Flush microtasks so async fetch/json in getTimedLyrics settles into waitForElement
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };

    // 1. lyricsTab === -1 across dispatches (and missing playerPageTabs) never throws
    await expect(dispatchStoreSync(5)).resolves.toBeUndefined();
    currentState.playerPage.playerPageTabs = null;
    await expect(dispatchStoreSync(2)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. When lyrics tab exists and is selected, but #contents is missing:
    // 20 Redux dispatches deduplicate waitForElement to a single active MutationObserver
    currentState.playerPage.playerPageTabs = [
      { tabRenderer: { endpoint: { browseEndpoint: { browseId: "FEmusic_up_next" } } } },
      { tabRenderer: { endpoint: { browseEndpoint: { browseId: "MPLYt_abc123" } } } },
    ];
    currentState.playerPage.playerPageTabSelectedIndex = 1;

    await dispatchStoreSync(20);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(totalObserversCreated).toBe(1);
    expect(maxConcurrentObservers).toBe(1);
    expect(activeObservers.size).toBe(1);

    // Timeout cleans up the pending MutationObserver cleanly (zero observer leaks)
    await vi.advanceTimersByTimeAsync(10_000);
    expect(activeObservers.size).toBe(0);

    // 3. When #contents appears on mutation, timed lyrics mount and updateLyricLines tracks active line
    const originalChild = makeFakeDomNode("ytmusic-description-shelf-renderer");
    const mockContents = makeFakeDomNode("div");
    mockContents.children = [originalChild];

    // Trigger waitForElement when element is initially absent, then becomes present
    lyricsContentsEl = null;
    await dispatchStoreSync(1);
    expect(activeObservers.size).toBe(1);
    lyricsContentsEl = mockContents;
    observerBox.current?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(activeObservers.size).toBe(0);
    expect(mockContents.replaceChildren).toHaveBeenCalled();
    const timedLyricsContainer = mockContents.replaceChildren.mock.calls.at(-1)?.[0];
    expect(timedLyricsContainer.children).toHaveLength(2);

    // Progress while viewing lyrics tab activates Line 1
    for (const fn of playerListeners.get("onVideoProgress") ?? []) fn(2);
    await Promise.resolve();
    expect(timedLyricsContainer.children[0].classList.contains("active")).toBe(true);
    expect(timedLyricsContainer.children[1].classList.contains("active")).toBe(false);

    // 4. Switch to a track without lyrics (lyricsTab === -1) -> updateLyricLines early-returns when hidden
    currentState.playerPage.playerPageTabs = [
      { tabRenderer: { endpoint: { browseEndpoint: { browseId: "FEmusic_up_next" } } } },
    ];
    await dispatchStoreSync(1);

    const rafCallsBeforeHidden = rafSpy.mock.calls.length;
    for (const fn of playerListeners.get("onVideoProgress") ?? []) fn(6);
    await Promise.resolve();
    // Line 1 & Line 2 remain untouched because updateLyricLines returned early
    expect(timedLyricsContainer.children[0].classList.contains("active")).toBe(true);
    expect(timedLyricsContainer.children[1].classList.contains("active")).toBe(false);
    expect(rafSpy).toHaveBeenCalledTimes(rafCallsBeforeHidden);

    // 5. cleanup() aborts any pending waitForElement observer and unregisters all listeners
    lyricsContentsEl = null;
    currentState.playerPage.playerPageTabs = [
      { tabRenderer: { endpoint: { browseEndpoint: { browseId: "MPLYt_xyz" } } } },
    ];
    currentState.playerPage.playerPageTabSelectedIndex = 0;
    await dispatchStoreSync(1);
    expect(activeObservers.size).toBe(1);

    handle.cleanup();
    expect(activeObservers.size).toBe(0);
    expect(storeSubscribers.size).toBe(0);
    expect(playerApi.removeEventListener).toHaveBeenCalledWith(
      "onVideoProgress",
      expect.any(Function),
    );
    expect(tabRenderer.removeEventListener).toHaveBeenCalledWith(
      "wheel",
      expect.any(Function),
    );
    expect(tabRenderer.removeEventListener).toHaveBeenCalledWith(
      "touchstart",
      expect.any(Function),
    );
  });

  it("createAdditionalPlayerBarControls memoizes menu queries and cleans up listeners, sleep timer, and DOM controls on cleanup()", async () => {
    vi.useFakeTimers();

    const storeSubscribers = new Set<() => void>();
    const playerListeners = new Map<string, Set<(...a: any[]) => void>>();
    const windowListeners = new Map<string, Set<(e: any) => void>>();

    let currentState: any = {
      castStatus: { castAvailable: true },
      toggleStates: {
        feedbackToggleStates: {
          "tok-default": false,
        },
      },
    };

    const ytmStore = {
      dispatch: vi.fn(),
      getState: vi.fn(() => currentState),
      subscribe: vi.fn((fn: () => void) => {
        storeSubscribers.add(fn);
        return () => storeSubscribers.delete(fn);
      }),
    };

    const playerApi = {
      getPlayerResponse: vi.fn(() => ({ videoDetails: { videoId: "vid-1" } })),
      pauseVideo: vi.fn(),
      addEventListener: vi.fn((ev: string, fn: (...a: any[]) => void) => {
        const set = playerListeners.get(ev) ?? new Set();
        set.add(fn);
        playerListeners.set(ev, set);
      }),
      removeEventListener: vi.fn((ev: string, fn: (...a: any[]) => void) => {
        playerListeners.get(ev)?.delete(fn);
      }),
    };

    vi.doMock("../ytmhook", () => ({
      default: {
        ytmStateStore: { store: ytmStore },
        ytmPlayerController: { playerApi },
      },
    }));

    const menuItemScanSpy = vi.fn(() => ({
      defaultIcon: { iconType: "LIBRARY_ADD" },
      defaultServiceEndpoint: {
        feedbackEndpoint: { feedbackToken: "tok-default" },
      },
      toggledServiceEndpoint: {
        feedbackEndpoint: { feedbackToken: "tok-toggled" },
      },
    }));
    const menuEntry: any = {};
    Object.defineProperty(menuEntry, "toggleMenuServiceItemRenderer", {
      get: menuItemScanSpy,
      configurable: true,
    });
    let activeMenu: any = { items: [menuEntry] };

    const likeRenderer = makeFakeDomNode("ytmusic-like-button-renderer");
    const shuffleBtn = makeFakeDomNode("button");
    const rightControls = makeFakeDomNode("div");
    rightControls.querySelector = vi.fn((sel: string) =>
      sel === ".shuffle" ? shuffleBtn : null,
    );
    const playerBar = makeFakeDomNode("ytmusic-player-bar");
    playerBar.playing = true;
    playerBar.getMenuRenderer = vi.fn(() => activeMenu);
    playerBar.querySelector = vi.fn((sel: string) => {
      if (sel === "ytmusic-like-button-renderer") return likeRenderer;
      if (sel === ".right-controls-buttons") return rightControls;
      return null;
    });
    const ytApp = makeFakeDomNode("ytmusic-app");
    const bodyEl = makeFakeDomNode("body");

    vi.stubGlobal("window", {
      addEventListener: vi.fn((ev: string, fn: (e: any) => void) => {
        const set = windowListeners.get(ev) ?? new Set();
        set.add(fn);
        windowListeners.set(ev, set);
      }),
      removeEventListener: vi.fn((ev: string, fn: (e: any) => void) => {
        windowListeners.get(ev)?.delete(fn);
      }),
    });
    vi.stubGlobal("document", {
      createElement: vi.fn((tag: string) => makeFakeDomNode(tag)),
      querySelector: vi.fn((sel: string) => {
        if (sel === "ytmusic-app-layout>ytmusic-player-bar") return playerBar;
        if (sel === "ytmusic-app") return ytApp;
        return null;
      }),
      body: bodyEl,
    });
    if (typeof CustomEvent === "undefined") {
      vi.stubGlobal(
        "CustomEvent",
        class FakeCustomEvent extends Event {
          public detail: any;
          constructor(type: string, init?: { detail?: any }) {
            super(type);
            this.detail = init?.detail;
          }
        },
      );
    }

    const { createAdditionalPlayerBarControls, hideChromecastButton } =
      await import("../setup/extras");

    const castHandle = hideChromecastButton();
    expect(storeSubscribers.size).toBe(1);
    castHandle.cleanup();
    expect(storeSubscribers.size).toBe(0);

    const controlsHandle = createAdditionalPlayerBarControls();
    const libBtn = likeRenderer.insertAdjacentElement.mock.calls[0][1];
    const plBtn = libBtn.insertAdjacentElement.mock.calls[0][1];
    const sleepBtn = shuffleBtn.insertAdjacentElement.mock.calls[0][1];

    // Dispatch 5 store notifications with the exact same menu reference -> items scanned only ONCE
    for (let i = 0; i < 5; i++) {
      for (const sub of storeSubscribers) sub();
    }
    expect(menuItemScanSpy).toHaveBeenCalledTimes(1);
    expect(libBtn.setters.data).toHaveBeenCalledTimes(1);
    expect(libBtn.setters.iconName).toHaveBeenCalledTimes(1);

    // Changing toggle state updates setters without re-scanning menu items
    currentState.toggleStates.feedbackToggleStates["tok-default"] = true;
    for (const sub of storeSubscribers) sub();
    expect(menuItemScanSpy).toHaveBeenCalledTimes(1);
    expect(libBtn.setters.data).toHaveBeenCalledTimes(2);
    expect(libBtn.setters.iconName).toHaveBeenLastCalledWith(
      "yt-sys-icons:library_saved",
    );

    // New menu object reference invalidates memoized menu and re-scans items once
    const nextMenu: any = {};
    const nextItemsSpy = vi.fn(() => []);
    Object.defineProperty(nextMenu, "items", {
      get: nextItemsSpy,
      configurable: true,
    });
    activeMenu = nextMenu;
    for (const sub of storeSubscribers) sub();
    for (const sub of storeSubscribers) sub();
    expect(nextItemsSpy).toHaveBeenCalledTimes(2); // Array.isArray(currentMenu.items) + currentMenu.items on first miss, 0 on second dispatch
    expect(libBtn.classList.contains("hidden")).toBe(true);

    // Arm a 5-minute sleep timer, then call cleanup() -> timer must be cleared so pauseVideo never runs
    for (const fn of windowListeners.get("yt-action") ?? []) {
      fn({
        detail: {
          actionName: "yt-service-request",
          args: [null, { ytmdSleepTimerServiceEndpoint: { time: 5 } }],
        },
      });
    }

    controlsHandle.cleanup();

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
    expect(playerApi.pauseVideo).not.toHaveBeenCalled();
    expect(storeSubscribers.size).toBe(0);
    expect(playerApi.removeEventListener).toHaveBeenCalledWith(
      "onVideoDataChange",
      expect.any(Function),
    );
    expect(window.removeEventListener).toHaveBeenCalledWith(
      "yt-action",
      expect.any(Function),
    );
    expect(libBtn.remove).toHaveBeenCalledTimes(1);
    expect(plBtn.remove).toHaveBeenCalledTimes(1);
    expect(sleepBtn.remove).toHaveBeenCalledTimes(1);
  });
});
