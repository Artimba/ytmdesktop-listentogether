import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("ytmview setup/remote.ts", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("executes all RemoteControl commands and handles getPlaylists", async () => {
    const dispatchedStore: any[] = [];
    const docEvents: any[] = [];
    const appEvents: any[] = [];

    let playerStateNum = 1;
    let muted = false;
    let volume = 40;
    const playerApi = {
      getPlayerState: vi.fn(() => playerStateNum),
      playVideo: vi.fn(),
      pauseVideo: vi.fn(),
      nextVideo: vi.fn(),
      previousVideo: vi.fn(),
      getVolume: vi.fn(() => volume),
      setVolume: vi.fn((v: number) => {
        volume = v;
      }),
      isMuted: vi.fn(() => muted),
      mute: vi.fn(() => {
        muted = true;
      }),
      unMute: vi.fn(() => {
        muted = false;
      }),
      seekTo: vi.fn(),
      getPlayerResponse: vi.fn(() => ({
        videoDetails: { videoId: "vid-1" },
      })),
    };

    const ytmStore = {
      dispatch: vi.fn((a: any) => dispatchedStore.push(a)),
      getState: vi.fn(() => ({
        playerPage: {
          playerOverlay: {
            playerOverlayRenderer: {
              actions: [
                {
                  likeButtonRenderer: {
                    likeStatus: "INDIFFERENT",
                    serviceEndpoints: [
                      { likeEndpoint: { status: "LIKE" } },
                      { likeEndpoint: { status: "DISLIKE" } },
                      { likeEndpoint: { status: "INDIFFERENT" } },
                    ],
                  },
                },
              ],
            },
          },
        },
        likeStatus: { videos: {} },
        queue: {
          repeatMode: "NONE",
          shuffleEnabled: false,
          nextQueueItemId: 5,
          items: [
            {
              playlistPanelVideoRenderer: {
                navigationEndpoint: { watchEndpoint: { videoId: "q-0" } },
              },
            },
          ],
          automixItems: [
            {
              playlistPanelVideoWrapperRenderer: {
                primaryRenderer: {
                  playlistPanelVideoRenderer: {
                    navigationEndpoint: { watchEndpoint: { videoId: "am-0" } },
                  },
                },
              },
            },
          ],
        },
      })),
    };

    const shuffleFn = vi.fn();
    vi.doMock("../ytmhook", () => ({
      default: {
        ytmStateStore: { store: ytmStore },
        ytmPlayerController: {
          playerApi,
          queue: { shuffle: shuffleFn },
        },
      },
    }));

    const executeListeners: Array<(ev: any) => void> = [];
    let getPlaylistsHandler: (() => Promise<any>) | null = null;
    vi.doMock("../protectedapimanager", () => ({
      default: {
        createOrGetAPI: vi.fn(() => ({
          addEventListener: vi.fn((name: string, cb: (ev: any) => void) => {
            if (name === "execute") executeListeners.push(cb);
          }),
          handleMessage: vi.fn((name: string, cb: () => Promise<any>) => {
            if (name === "getPlaylists") getPlaylistsHandler = cb;
          }),
        })),
      },
    }));

    const fakeAppEl = {
      dispatchEvent: vi.fn((ev: any) => {
        appEvents.push(ev);
        const rv = ev.detail?.returnValue;
        const actionArgs = ev.detail?.args?.[1];
        if (rv && actionArgs?.queueAddEndpoint) {
          rv.push({
            ajaxPromise: Promise.resolve({
              data: { queueDatas: [{ content: { id: "added-1" } }] },
            }),
          });
        } else if (rv && actionArgs?.addToPlaylistEndpoint) {
          rv.push({
            ajaxPromise: Promise.resolve({
              data: {
                contents: [
                  {
                    addToPlaylistRenderer: {
                      playlists: [
                        {
                          playlistAddToOptionRenderer: {
                            playlistId: "PL-1",
                            title: { runs: [{ text: "My Mix" }] },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
          });
        }
      }),
    };

    vi.stubGlobal("document", {
      querySelector: vi.fn(() => fakeAppEl),
      dispatchEvent: vi.fn((ev: any) => docEvents.push(ev)),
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

    const { default: initRemote } = await import("../setup/remote");
    initRemote();

    const exec = (...args: unknown[]) => {
      for (const fn of executeListeners) {
        fn({ detail: { args: [...args] } });
      }
    };

    exec("playPause");
    expect(playerApi.pauseVideo).toHaveBeenCalledTimes(1);
    playerStateNum = 2;
    exec("playPause");
    expect(playerApi.playVideo).toHaveBeenCalledTimes(1);
    exec("play");
    exec("pause");
    exec("next");
    exec("previous");
    exec("toggleLike");
    exec("toggleDislike");
    exec("volumeUp");
    exec("volumeDown");
    exec("setVolume", 75);
    expect(volume).toBe(75);
    exec("mute");
    expect(muted).toBe(true);
    exec("unmute");
    expect(muted).toBe(false);
    exec("toggleMute");
    expect(muted).toBe(true);
    exec("repeatMode", "ONE");
    exec("cycleRepeatMode");
    exec("seekTo", 42);
    exec("shuffle");
    expect(shuffleFn).toHaveBeenCalled();
    exec("playQueueIndex", 0);
    exec("playQueueIndex", 1);
    exec("navigate", { watchEndpoint: { videoId: "nav-1" } });
    exec("queueAdd", { videoId: "v-1", index: 0 });
    exec("queueRemove", 0);
    exec("queueMove", { fromIndex: 0, toIndex: 1 });

    await new Promise((r) => setTimeout(r, 10));
    expect(docEvents.length).toBeGreaterThanOrEqual(3);
    expect(dispatchedStore.some((a) => a.type === "ADD_ITEMS")).toBe(true);
    expect(dispatchedStore.some((a) => a.type === "REMOVE_ITEM")).toBe(true);
    expect(dispatchedStore.some((a) => a.type === "MOVE_ITEM")).toBe(true);

    const playlistsResult = await getPlaylistsHandler!();
    expect(playlistsResult).toEqual([[{ id: "PL-1", title: "My Mix" }]]);
  });

  it("clamps volumeUp/volumeDown to [0, 100] and validates setVolume bounds", async () => {
    const dispatchedStore: any[] = [];
    let volume = 95;
    const playerApi = {
      getVolume: vi.fn(() => volume),
      setVolume: vi.fn((v: number) => {
        volume = v;
      }),
    };
    const ytmStore = {
      dispatch: vi.fn((a: any) => dispatchedStore.push(a)),
      getState: vi.fn(() => ({})),
    };

    vi.doMock("../ytmhook", () => ({
      default: {
        ytmStateStore: { store: ytmStore },
        ytmPlayerController: { playerApi, queue: { shuffle: vi.fn() } },
      },
    }));

    const executeListeners: Array<(ev: any) => void> = [];
    vi.doMock("../protectedapimanager", () => ({
      default: {
        createOrGetAPI: vi.fn(() => ({
          addEventListener: vi.fn((name: string, cb: (ev: any) => void) => {
            if (name === "execute") executeListeners.push(cb);
          }),
          handleMessage: vi.fn(),
        })),
      },
    }));

    const { default: initRemote } = await import("../setup/remote");
    initRemote();

    const exec = (...args: unknown[]) => {
      for (const fn of executeListeners) {
        fn({ detail: { args: [...args] } });
      }
    };

    // volumeUp at 95 clamps to 100 (not 105)
    exec("volumeUp");
    expect(playerApi.setVolume).toHaveBeenLastCalledWith(100);
    expect(dispatchedStore.at(-1)).toEqual({ type: "SET_VOLUME", payload: 100 });

    // volumeUp at 100 stays 100
    exec("volumeUp");
    expect(playerApi.setVolume).toHaveBeenLastCalledWith(100);

    // volumeDown at 5 clamps to 0 (not -5)
    volume = 5;
    exec("volumeDown");
    expect(playerApi.setVolume).toHaveBeenLastCalledWith(0);
    expect(dispatchedStore.at(-1)).toEqual({ type: "SET_VOLUME", payload: 0 });

    // volumeDown at 0 stays 0
    exec("volumeDown");
    expect(playerApi.setVolume).toHaveBeenLastCalledWith(0);

    // setVolume rejects out-of-range and NaN values
    const callsBeforeInvalid = playerApi.setVolume.mock.calls.length;
    exec("setVolume", -1);
    exec("setVolume", 101);
    exec("setVolume", "not-a-number");
    expect(playerApi.setVolume).toHaveBeenCalledTimes(callsBeforeInvalid);

    // setVolume accepts exact 0 and 100 boundaries
    exec("setVolume", 0);
    expect(playerApi.setVolume).toHaveBeenLastCalledWith(0);
    exec("setVolume", 100);
    expect(playerApi.setVolume).toHaveBeenLastCalledWith(100);
  });

  it("dispatches unified toggleLike and toggleDislike endpoints across both legacy and videoActionBar layouts", async () => {
    const appEvents: any[] = [];
    let currentState: any = {};

    const playerApi = {
      getPlayerResponse: vi.fn(() => ({
        videoDetails: { videoId: "vid-1" },
      })),
    };
    const ytmStore = {
      dispatch: vi.fn(),
      getState: vi.fn(() => currentState),
    };

    vi.doMock("../ytmhook", () => ({
      default: {
        ytmStateStore: { store: ytmStore },
        ytmPlayerController: { playerApi, queue: { shuffle: vi.fn() } },
      },
    }));

    const executeListeners: Array<(ev: any) => void> = [];
    vi.doMock("../protectedapimanager", () => ({
      default: {
        createOrGetAPI: vi.fn(() => ({
          addEventListener: vi.fn((name: string, cb: (ev: any) => void) => {
            if (name === "execute") executeListeners.push(cb);
          }),
          handleMessage: vi.fn(),
        })),
      },
    }));

    const fakeAppEl = {
      dispatchEvent: vi.fn((ev: any) => {
        appEvents.push(ev);
        return true;
      }),
    };
    vi.stubGlobal("document", {
      querySelector: vi.fn(() => fakeAppEl),
      dispatchEvent: vi.fn(),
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

    const { default: initRemote } = await import("../setup/remote");
    initRemote();

    const exec = (...args: unknown[]) => {
      for (const fn of executeListeners) {
        fn({ detail: { args: [...args] } });
      }
    };

    // 1. Legacy actions[0].likeButtonRenderer layout
    currentState = {
      likeStatus: { videos: {} },
      playerPage: {
        playerOverlay: {
          playerOverlayRenderer: {
            actions: [
              {
                likeButtonRenderer: {
                  likeStatus: "INDIFFERENT",
                  serviceEndpoints: [
                    { likeEndpoint: { status: "LIKE", target: "legacy" } },
                    { likeEndpoint: { status: "DISLIKE", target: "legacy" } },
                    { likeEndpoint: { status: "INDIFFERENT", target: "legacy" } },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    exec("toggleLike");
    expect(appEvents.at(-1).detail.args[1]).toEqual({
      likeEndpoint: { status: "LIKE", target: "legacy" },
    });

    // When already LIKE (via per-video override), toggleLike untoggles to INDIFFERENT while toggleDislike sends DISLIKE
    currentState.likeStatus.videos["vid-1"] = "LIKE";
    exec("toggleLike");
    expect(appEvents.at(-1).detail.args[1]).toEqual({
      likeEndpoint: { status: "INDIFFERENT", target: "legacy" },
    });
    exec("toggleDislike");
    expect(appEvents.at(-1).detail.args[1]).toEqual({
      likeEndpoint: { status: "DISLIKE", target: "legacy" },
    });

    // 2. Modern videoActionBar segmentedLikeDislikeButtonViewModel layout
    currentState = {
      likeStatus: { videos: {} },
      playerPage: {
        playerOverlay: {
          playerOverlayRenderer: {
            videoActionBar: {
              videoActionBarViewModel: {
                buttons: [
                  {
                    buttonViewModel: {
                      segmentedLikeDislikeButtonViewModel: {
                        likeButtonViewModel: {
                          likeButtonViewModel: {
                            likeStatusEntity: { likeStatus: "INDIFFERENT" },
                            toggleButtonViewModel: {
                              toggleButtonViewModel: {
                                defaultButtonViewModel: {
                                  buttonViewModel: {
                                    onTap: {
                                      innertubeCommand: {
                                        likeEndpoint: { status: "LIKE", target: "vab" },
                                      },
                                    },
                                  },
                                },
                                toggledButtonViewModel: {
                                  buttonViewModel: {
                                    onTap: {
                                      innertubeCommand: {
                                        likeEndpoint: { status: "INDIFFERENT", target: "vab-unlike" },
                                      },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                        dislikeButtonViewModel: {
                          dislikeButtonViewModel: {
                            toggleButtonViewModel: {
                              toggleButtonViewModel: {
                                defaultButtonViewModel: {
                                  buttonViewModel: {
                                    onTap: {
                                      innertubeCommand: {
                                        likeEndpoint: { status: "DISLIKE", target: "vab" },
                                      },
                                    },
                                  },
                                },
                                toggledButtonViewModel: {
                                  buttonViewModel: {
                                    onTap: {
                                      innertubeCommand: {
                                        likeEndpoint: { status: "INDIFFERENT", target: "vab-undislike" },
                                      },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    };

    exec("toggleLike");
    expect(appEvents.at(-1).detail.args[1]).toEqual({
      likeEndpoint: { status: "LIKE", target: "vab" },
    });

    currentState.playerPage.playerOverlay.playerOverlayRenderer.videoActionBar
      .videoActionBarViewModel.buttons[0].buttonViewModel
      .segmentedLikeDislikeButtonViewModel.likeButtonViewModel
      .likeButtonViewModel.likeStatusEntity.likeStatus = "DISLIKE";
    exec("toggleDislike");
    expect(appEvents.at(-1).detail.args[1]).toEqual({
      likeEndpoint: { status: "INDIFFERENT", target: "vab-undislike" },
    });
    exec("toggleLike");
    expect(appEvents.at(-1).detail.args[1]).toEqual({
      likeEndpoint: { status: "LIKE", target: "vab" },
    });
  });
});
