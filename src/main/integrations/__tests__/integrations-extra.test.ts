import EventEmitter from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PlayerSignal,
  RepeatMode,
  VideoState,
} from "~shared/playerstatestore/types";

const {
  mockSafeStorage,
  mockIpcOn,
  mockIpcOff,
  mockShell,
  discordInstances,
  xosmsInstances,
  thumbnailFactoryRef,
} = vi.hoisted(() => ({
  mockSafeStorage: {
    encryptStringAsync: vi.fn(async (s: string) => Buffer.from(s, "utf8")),
    decryptStringAsync: vi.fn(async (b: Buffer) => ({
      result: b.toString("utf8"),
    })),
  },
  mockIpcOn: new Map<string, Set<(...args: any[]) => any>>(),
  mockIpcOff: vi.fn((ch: string, cb: (...args: any[]) => any) => {
    mockIpcOn.get(ch)?.delete(cb);
  }),
  mockShell: { openExternal: vi.fn() },
  discordInstances: [] as any[],
  xosmsInstances: [] as any[],
  thumbnailFactoryRef: {
    impl: async (_kind: string, uri: string) => ({ kind: "uri", uri }),
  },
}));

vi.mock("electron", () => ({
  app: {
    getVersion: vi.fn(() => "2.1.0"),
    commandLine: {
      getSwitchValue: vi.fn(() => ""),
      appendSwitch: vi.fn(),
    },
  },
  safeStorage: mockSafeStorage,
  ipcMain: {
    on: vi.fn((ch: string, cb: (...args: any[]) => any) => {
      let set = mockIpcOn.get(ch);
      if (!set) {
        set = new Set();
        mockIpcOn.set(ch, set);
      }
      set.add(cb);
    }),
    off: mockIpcOff,
  },
  shell: mockShell,
}));

vi.mock("xosms", () => ({
  MediaPlayer: class MockMediaPlayer {
    public title = "";
    public artist: string[] = [];
    public trackId = "";
    public playbackStatus = "stopped";
    public thumbnail: unknown = null;
    public albumTitle = "";
    public volume = 0;
    public shuffle = false;
    public loop = "none";
    public nextButtonEnabled = false;
    public pauseButtonEnabled = false;
    public playButtonEnabled = false;
    public previousButtonEnabled = false;
    public seekEnabled = false;
    public activate = vi.fn();
    public deactivate = vi.fn();
    public update = vi.fn();
    public setTimeline = vi.fn();
    public setButtonPressedCallback = vi.fn();
    public setPositionChangedCallback = vi.fn();
    public setPositionSeekedCallback = vi.fn();
    public setLoopChangedCallback = vi.fn();
    public setShuffleChangedCallback = vi.fn();
    public setVolumeChangedCallback = vi.fn();
    constructor(public id: string, public displayName: string) {
      xosmsInstances.push(this);
    }
  },
  MediaPlayerThumbnail: {
    create: vi.fn((kind: string, uri: string) =>
      thumbnailFactoryRef.impl(kind, uri),
    ),
  },
}));

vi.mock("electron-log", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../discord-presence/minimal-discord-client", () => {
  const { EventEmitter: EE } = require("node:events");
  return {
    default: class MockDiscordClient extends EE {
      public connect = vi.fn(async () => {});
      public setActivity = vi.fn();
      public clearActivity = vi.fn();
      public destroy = vi.fn();
      constructor(public clientId: string) {
        super();
        discordInstances.push(this);
      }
    },
  };
});

// Provide globals expected by LastFM integration
(globalThis as any).LASTFM_API_KEY = "test-api-key";
(globalThis as any).LASTFM_API_SECRET = "test-api-secret";

import {
  createAuthTokenAsync,
  getIsTemporaryAuthCodeValidAndRemove,
  getTemporaryAuthCode,
  isAuthValidAsync,
  isAuthValidMiddlewareAsync,
} from "../companion-server/api-shared/auth";
import {
  AuthorizationDeniedError,
  InvalidPositionError,
  InvalidVolumeError,
  UnauthenticatedError,
  isDefinedAPIError,
  YouTubeMusicUnavailableError,
} from "../companion-server/api-shared/errors";
import DiscordPresence from "../discord-presence";
import IPCClient, {
  OPCode,
} from "../discord-presence/minimal-discord-client/ipc";
import EnhancedMediaService from "../enhanced-media-service";
import LastFM from "../last-fm";
import ConfigStore from "../../services/configstore";
import MemoryStore from "../../services/memorystore";
import PlayerStateStore from "../../services/playerstatestore";
import ProtectedAPIManager from "../../services/protectedapimanager";
import IntegrationManager from "../../services/integrationmanager";
import { ServiceHost } from "../../services/servicehost";

describe("companion auth & errors, DiscordPresence, and LastFM", () => {
  beforeEach(() => {
    discordInstances.length = 0;
    xosmsInstances.length = 0;
    thumbnailFactoryRef.impl = async (_kind: string, uri: string) => ({
      kind: "uri",
      uri,
    });
    mockIpcOn.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("companion-server auth issues temp codes, creates/validates tokens, and enforces middleware", async () => {
    vi.useFakeTimers();
    const codePromise = getTemporaryAuthCode("app-1", "1.0.0", "Remote");
    await vi.advanceTimersByTimeAsync(250);
    const code = await codePromise;
    expect(code).toMatch(/^\d{4}$/);

    // Wrong appId fails, right appId succeeds once then removes
    expect(getIsTemporaryAuthCodeValidAndRemove("wrong", code!)).toBe(false);
    expect(getIsTemporaryAuthCodeValidAndRemove("app-1", code!)).toEqual({
      appId: "app-1",
      appVersion: "1.0.0",
      appName: "Remote",
    });
    expect(getIsTemporaryAuthCodeValidAndRemove("app-1", code!)).toBe(false);

    let storedHex = "";
    const configStore = {
      get: vi.fn(() => storedHex),
      set: vi.fn((_k: string, val: string) => {
        storedHex = val;
      }),
    } as unknown as ConfigStore;

    const token = await createAuthTokenAsync(
      configStore,
      "app-1",
      "1.0.0",
      "Remote",
    );
    expect(token.length).toBeGreaterThan(100);

    // Replacing existing appId token keeps single entry
    const token2 = await createAuthTokenAsync(
      configStore,
      "app-1",
      "1.0.1",
      "Remote",
    );
    expect(await isAuthValidAsync(configStore, token)).toEqual([false, null]);
    const [valid, tokenId] = await isAuthValidAsync(configStore, token2);
    expect(valid).toBe(true);
    expect(typeof tokenId).toBe("string");
    expect(await isAuthValidAsync(configStore, "")).toEqual([false, null]);

    // Middleware tests: missing Authorization rejects with UnauthenticatedError without executing route/reply
    const reply = { code: vi.fn(), send: vi.fn() } as any;
    const reqMissing = { headers: {} } as any;
    await expect(
      isAuthValidMiddlewareAsync(configStore, reqMissing, reply),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(reply.code).not.toHaveBeenCalled();
    expect(reply.send).not.toHaveBeenCalled();
    expect(reqMissing.authId).toBeUndefined();

    const reqOk = { headers: { authorization: token2 } } as any;
    await isAuthValidMiddlewareAsync(configStore, reqOk, reply);
    expect(reqOk.authId).toBe(tokenId);

    await expect(
      isAuthValidMiddlewareAsync(
        configStore,
        { headers: { authorization: "bad-token" } } as any,
        reply,
      ),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it("isDefinedAPIError distinguishes defined API errors from generic errors", () => {
    expect(isDefinedAPIError(new InvalidVolumeError(200))).toBe(true);
    expect(isDefinedAPIError(new InvalidPositionError(-1))).toBe(true);
    expect(isDefinedAPIError(new AuthorizationDeniedError())).toBe(true);
    expect(isDefinedAPIError(new YouTubeMusicUnavailableError())).toBe(true);
    expect(isDefinedAPIError({ code: "OTHER" } as any)).toBe(false);
  });

  it("DiscordPresence updates activity, clears on pause timeout, and retries on close", async () => {
    vi.useFakeTimers();
    const playerEmitter = new EventEmitter();
    const memoryStore = { set: vi.fn(), get: vi.fn() };
    const dp = new DiscordPresence();
    dp[ServiceHost.INJECT]({
      getService: (svc: any) =>
        svc === PlayerStateStore ? playerEmitter : memoryStore,
    } as unknown as ServiceHost);

    dp[IntegrationManager.SETUP]();
    await dp[IntegrationManager.ENABLE]();
    const client = discordInstances[0];
    expect(client).toBeDefined();

    client.emit("connect");
    expect(memoryStore.set).toHaveBeenCalledWith(
      "discordPresenceConnectionFailed",
      false,
    );

    // Emit playing track -> debounced 1s setActivity
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      videoProgress: 10,
      hasFullMetadata: true,
      videoDetails: {
        id: "vid1",
        title: "A",
        author: "B",
        album: "Al",
        durationSeconds: 180,
        channelId: "ch1",
        albumId: "alb1",
        thumbnails: [{ url: "https://i.ytimg.com/1.jpg", width: 200, height: 200 }],
      },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.setActivity).toHaveBeenCalledTimes(1);

    // Paused -> clears activity after 30s
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Paused,
      videoProgress: 12,
      hasFullMetadata: true,
      videoDetails: {
        id: "vid1",
        title: "A",
        author: "B",
        durationSeconds: 180,
        channelId: "ch1",
        thumbnails: [{ url: "https://i.ytimg.com/1.jpg", width: 200, height: 200 }],
      },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.clearActivity).toHaveBeenCalled();

    // Close triggers retry after 5s
    client.emit("close");
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.connect).toHaveBeenCalledTimes(2);

    await dp[IntegrationManager.DISABLE]();
    expect(client.destroy).toHaveBeenCalled();
  });

  it("LastFM authenticates, updates now playing, and scrobbles after threshold", async () => {
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("auth.getToken")) {
        return { json: async () => ({ token: "tok-1" }) };
      }
      if (bodyStr.includes("auth.getSession")) {
        return { json: async () => ({ session: { key: "sess-key-1" } }) };
      }
      return { json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchSpy);

    const playerEmitter = new EventEmitter();
    const mem = new Map<string, any>([["safeStorageAvailable", true]]);
    const memoryStore = {
      get: vi.fn((k: string) => mem.get(k)),
      set: vi.fn((k: string, v: any) => mem.set(k, v)),
    };
    const configStore = {
      get: vi.fn((k: string) =>
        k === "lastfm"
          ? { sessionKey: null, token: null, scrobblePercent: 50 }
          : 50,
      ),
      set: vi.fn(),
    };

    const lfm = new LastFM();
    lfm[ServiceHost.INJECT]({
      getService: (svc: any) => {
        if (svc === MemoryStore) return memoryStore;
        if (svc === ConfigStore) return configStore;
        if (svc === PlayerStateStore) return playerEmitter;
        return null;
      },
    } as unknown as ServiceHost);

    lfm[IntegrationManager.SETUP]();
    await lfm[IntegrationManager.ENABLE]();
    expect(mem.get("lastFMAuthenticationStep")).toBe(0);

    // First authenticate call -> getToken & openExternal
    const authListeners = Array.from(mockIpcOn.get("lastfm:authenticate") ?? []);
    expect(authListeners).toHaveLength(1);
    await authListeners[0]?.();
    expect(mem.get("lastFMAuthenticationStep")).toBe(1);
    expect(mockShell.openExternal).toHaveBeenCalled();

    // Second authenticate call -> getSession & save
    await authListeners[0]?.();
    expect(mem.get("lastFMAuthenticationStep")).toBe(2);
    expect(configStore.set).toHaveBeenCalled();

    // Now playing + scrobble accumulation
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const trackState = {
      trackState: VideoState.Playing,
      hasFullMetadata: true,
      videoDetails: {
        id: "track-1",
        title: "Track One",
        author: "Artist One",
        album: "Album",
        durationSeconds: 40, // 50% = 20s
      },
    };
    playerEmitter.emit("state-changed", trackState);
    await vi.advanceTimersByTimeAsync(10);
    expect(
      fetchSpy.mock.calls.some((c) =>
        String(c[1]?.body ?? "").includes("track.updateNowPlaying"),
      ),
    ).toBe(true);

    for (let s = 1; s <= 21; s++) {
      vi.setSystemTime(10_000 + s * 1000);
      playerEmitter.emit("state-changed", trackState);
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(
      fetchSpy.mock.calls.some((c) =>
        String(c[1]?.body ?? "").includes("track.scrobble"),
      ),
    ).toBe(true);

    await lfm[IntegrationManager.DISABLE]();
    expect(mockIpcOff).toHaveBeenCalledWith(
      "lastfm:authenticate",
      authListeners[0],
    );
    expect(mockIpcOn.get("lastfm:authenticate")?.size ?? 0).toBe(0);
    vi.unstubAllGlobals();
  });

  it("DiscordPresence recovers from !videoDetails debounce, respects pauseTimeout || guard, and handles progress-changed", async () => {
    vi.useFakeTimers();
    const playerEmitter = new EventEmitter();
    const memoryStore = { set: vi.fn(), get: vi.fn() };
    const dp = new DiscordPresence();
    dp[ServiceHost.INJECT]({
      getService: (svc: any) =>
        svc === PlayerStateStore ? playerEmitter : memoryStore,
    } as unknown as ServiceHost);

    dp[IntegrationManager.SETUP]();
    await dp[IntegrationManager.ENABLE]();
    const client = discordInstances[0];
    client.emit("connect");

    const track = {
      id: "vid1",
      title: "Track One",
      author: "Artist One",
      album: "Album",
      durationSeconds: 180,
      channelId: "ch1",
      albumId: "alb1",
      thumbnails: [{ url: "https://i.ytimg.com/1.jpg", width: 200, height: 200 }],
    };

    // 1) Schedule updateActivity, then clear videoDetails before 1s fires -> timer clears activity and resets debounce handle
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      videoProgress: 5,
      hasFullMetadata: true,
      videoDetails: track,
    });
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Unknown,
      videoProgress: 0,
      hasFullMetadata: false,
      videoDetails: null,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.setActivity).not.toHaveBeenCalled();
    expect(client.clearActivity).toHaveBeenCalled();

    // Subsequent valid state-changed recovers cleanly (debounce timer was NOT wedged)
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      videoProgress: 10,
      hasFullMetadata: true,
      videoDetails: track,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.setActivity).toHaveBeenCalledTimes(1);

    // 2) progress-changed ignores mismatched videoId and fires on seek/jump > 1s
    playerEmitter.emit("progress-changed", {
      videoProgress: 25,
      progressCapturedAtMs: 1000,
      videoId: "other-video",
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.setActivity).toHaveBeenCalledTimes(1);

    playerEmitter.emit("progress-changed", {
      videoProgress: 25,
      progressCapturedAtMs: 2000,
      videoId: "vid1",
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.setActivity).toHaveBeenCalledTimes(2);

    // 3) pauseTimeout is cancelled by Playing, and guarded by (!discordClient || !ready) when disconnected
    client.clearActivity.mockClear();
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Paused,
      videoProgress: 25,
      hasFullMetadata: true,
      videoDetails: track,
    });
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      videoProgress: 26,
      hasFullMetadata: true,
      videoDetails: track,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.clearActivity).not.toHaveBeenCalled();

    // Now pause, flush 1s debounce, then close connection (!ready) before 30s -> pauseTimeout || guard prevents clearActivity
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Paused,
      videoProgress: 30,
      hasFullMetadata: true,
      videoDetails: track,
    });
    await vi.advanceTimersByTimeAsync(1000);
    client.clearActivity.mockClear();
    client.emit("close");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.clearActivity).not.toHaveBeenCalled();

    await dp[IntegrationManager.DISABLE]();
  });

  it("Discord IPCClient and DiscordClient handle chunked IPC framing and 2-arg PING/PONG events", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ytmd-dipc-audit-"));
    const origXdg = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = tmpDir;
    const sockPath = path.join(tmpDir, "discord-ipc-0");

    const receivedFrames: Array<{ op: number; data: any }> = [];
    const encodeFrame = (op: number, obj: unknown) => {
      const payload = Buffer.from(JSON.stringify(obj), "utf8");
      const hdr = Buffer.alloc(8);
      hdr.writeInt32LE(op, 0);
      hdr.writeInt32LE(payload.length, 4);
      return Buffer.concat([hdr, payload]);
    };

    const server = net.createServer((socket) => {
      socket.on("data", (buf) => {
        if (!Buffer.isBuffer(buf)) return;
        let offset = 0;
        while (offset + 8 <= buf.length) {
          const op = buf.readInt32LE(offset);
          const len = buf.readInt32LE(offset + 4);
          const json = JSON.parse(
            buf.subarray(offset + 8, offset + 8 + len).toString("utf8"),
          );
          receivedFrames.push({ op, data: json });
          offset += 8 + len;

          if (op === OPCode.HANDSHAKE) {
            // Send a PING frame split across 3 chunks to test partial-header & partial-payload reassembly
            const pingFrame = encodeFrame(OPCode.PING, { nonce: "chunk-ping-1" });
            socket.write(pingFrame.subarray(0, 3));
            setTimeout(() => {
              socket.write(pingFrame.subarray(3, 12));
              setTimeout(() => {
                socket.write(pingFrame.subarray(12));
              }, 5);
            }, 5);
          }
        }
      });
    });

    try {
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      const { default: RealDiscordClient } = await vi.importActual<
        typeof import("../discord-presence/minimal-discord-client")
      >("../discord-presence/minimal-discord-client");

      const client = new RealDiscordClient("audit-client-id");
      await client.connect();
      await new Promise((r) => setTimeout(r, 60));

      expect(receivedFrames[0]).toEqual({
        op: OPCode.HANDSHAKE,
        data: { v: 1, client_id: "audit-client-id" },
      });
      // Must echo exact PING JSON payload back with OPCode.PONG
      expect(receivedFrames).toContainEqual({
        op: OPCode.PONG,
        data: { nonce: "chunk-ping-1" },
      });

      client.close();
      client.destroy();

      // Standalone IPCClient also handles coalesced multi-frame chunks & emits 2-arg (op, json)
      const ipc = new IPCClient();
      const events: Array<{ op: number; json: unknown }> = [];
      ipc.on("data", (op: number, json: unknown) => {
        events.push({ op, json });
      });
      const fakeSocket = (ipc as any).socket as EventEmitter;
      const coalesced = Buffer.concat([
        encodeFrame(OPCode.PING, { seq: 1 }),
        encodeFrame(OPCode.FRAME, { cmd: "DISPATCH", evt: "READY" }),
      ]);
      fakeSocket.emit("data", coalesced.subarray(0, 10));
      fakeSocket.emit("data", coalesced.subarray(10));
      expect(events).toEqual([
        { op: OPCode.PING, json: { seq: 1 } },
        { op: OPCode.FRAME, json: { cmd: "DISPATCH", evt: "READY" } },
      ]);
      ipc.destroy();
    } finally {
      server.close();
      if (origXdg === undefined) {
        delete process.env.XDG_RUNTIME_DIR;
      } else {
        process.env.XDG_RUNTIME_DIR = origXdg;
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("LastFM sync maybeUpdateScrobble skips <30s/incomplete tracks, caps threshold at 240s, prevents listener leaks, and resets on NewPlayback", async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => ({
      status: 200,
      text: async () => JSON.stringify({}),
    }));
    vi.stubGlobal("fetch", fetchSpy);

    const playerEmitter = new EventEmitter();
    const mem = new Map<string, any>([["safeStorageAvailable", true]]);
    const memoryStore = {
      get: vi.fn((k: string) => mem.get(k)),
      set: vi.fn((k: string, v: any) => mem.set(k, v)),
    };
    const encodedSessionHex = Buffer.from("sess-key-1", "utf8").toString("hex");
    const configStore = {
      get: vi.fn((k: string) =>
        k === "lastfm"
          ? { sessionKey: encodedSessionHex, token: null, scrobblePercent: 80 }
          : 80,
      ),
      set: vi.fn(),
    };

    const lfm = new LastFM();
    lfm[ServiceHost.INJECT]({
      getService: (svc: any) => {
        if (svc === MemoryStore) return memoryStore;
        if (svc === ConfigStore) return configStore;
        if (svc === PlayerStateStore) return playerEmitter;
        return null;
      },
    } as unknown as ServiceHost);

    lfm[IntegrationManager.SETUP]();
    await lfm[IntegrationManager.ENABLE]();
    await lfm[IntegrationManager.DISABLE]();
    await lfm[IntegrationManager.ENABLE]();
    expect(mockIpcOn.get("lastfm:authenticate")?.size).toBe(1);

    vi.useFakeTimers();
    vi.setSystemTime(50_000);

    // 1) Incomplete metadata -> maybeUpdateScrobble skips initialization so track is never scrobbled
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      hasFullMetadata: false,
      videoDetails: {
        id: "short-vid",
        title: "No Meta",
        author: "Artist",
        album: null,
        durationSeconds: 120,
      },
    });
    for (let s = 1; s <= 120; s++) {
      vi.setSystemTime(50_000 + s * 1000);
      playerEmitter.emit("progress-changed", {
        videoProgress: s,
        progressCapturedAtMs: 50_000 + s * 1000,
        videoId: "short-vid",
      });
    }
    await vi.advanceTimersByTimeAsync(5);
    expect(
      fetchSpy.mock.calls.some((c) =>
        String(c[1]?.body ?? "").includes("track.scrobble"),
      ),
    ).toBe(false);

    // 2) Duration < 30s -> maybeUpdateScrobble skips initialization so track is never scrobbled
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      hasFullMetadata: true,
      videoDetails: {
        id: "too-short",
        title: "Jingle",
        author: "Artist",
        album: null,
        durationSeconds: 29,
      },
    });
    for (let s = 1; s <= 35; s++) {
      vi.setSystemTime(180_000 + s * 1000);
      playerEmitter.emit("progress-changed", {
        videoProgress: s,
        progressCapturedAtMs: 180_000 + s * 1000,
        videoId: "too-short",
      });
    }
    await vi.advanceTimersByTimeAsync(5);
    expect(
      fetchSpy.mock.calls.some((c) =>
        String(c[1]?.body ?? "").includes("track.scrobble"),
      ),
    ).toBe(false);

    // 3) 600s track at 80% -> capped at 240s max; progress-changed accumulates and scrobbles at 240s
    vi.setSystemTime(250_000);
    fetchSpy.mockClear();
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      hasFullMetadata: true,
      videoDetails: {
        id: "long-track",
        title: "Long Song",
        author: "Artist",
        album: "Album",
        durationSeconds: 600,
      },
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(
      fetchSpy.mock.calls.some((c) =>
        String(c[1]?.body ?? "").includes("track.updateNowPlaying"),
      ),
    ).toBe(true);

    const baseTime = 260_000;
    for (let s = 1; s <= 238; s++) {
      vi.setSystemTime(baseTime + s * 1000);
      playerEmitter.emit("progress-changed", {
        videoProgress: s,
        progressCapturedAtMs: baseTime + s * 1000,
        videoId: "long-track",
      });
    }
    await vi.advanceTimersByTimeAsync(5);
    expect(
      fetchSpy.mock.calls.some((c) =>
        String(c[1]?.body ?? "").includes("track.scrobble"),
      ),
    ).toBe(false);

    vi.setSystemTime(baseTime + 239 * 1000);
    playerEmitter.emit("progress-changed", {
      videoProgress: 239,
      progressCapturedAtMs: baseTime + 239 * 1000,
      videoId: "long-track",
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(
      fetchSpy.mock.calls.filter((c) =>
        String(c[1]?.body ?? "").includes("track.scrobble"),
      ),
    ).toHaveLength(1);

    // 4) PlayerSignal.NewPlayback resets currentVideoId so replaying same track triggers updateNowPlaying again
    playerEmitter.emit("player-signal", PlayerSignal.NewPlayback);
    playerEmitter.emit("state-changed", {
      trackState: VideoState.Playing,
      hasFullMetadata: true,
      videoDetails: {
        id: "long-track",
        title: "Long Song",
        author: "Artist",
        album: "Album",
        durationSeconds: 600,
      },
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(
      fetchSpy.mock.calls.filter((c) =>
        String(c[1]?.body ?? "").includes("track.updateNowPlaying"),
      ),
    ).toHaveLength(2);

    await lfm[IntegrationManager.DISABLE]();
    expect(mockIpcOn.get("lastfm:authenticate")?.size ?? 0).toBe(0);
    vi.unstubAllGlobals();
  });

  it("EnhancedMediaService resets snapshot on disable/re-enable and honors async cancellation tokens", async () => {
    const playerEmitter = new EventEmitter();
    const configStore = { get: vi.fn(() => true) };
    const protectedApi = { createOrGetAPI: vi.fn(() => ({ postMessage: vi.fn() })) };

    const ems = new EnhancedMediaService();
    ems[ServiceHost.INJECT]({
      getService: (svc: any) => {
        if (svc === PlayerStateStore) return playerEmitter;
        if (svc === ConfigStore) return configStore;
        if (svc === ProtectedAPIManager) return protectedApi;
        return null;
      },
    } as unknown as ServiceHost);

    ems[IntegrationManager.SETUP]();

    // 1) Lifecycle cancellation: disable immediately while async import("xosms") is pending -> must not create or activate MediaPlayer
    const enablePromise = ems[IntegrationManager.ENABLE]();
    await ems[IntegrationManager.DISABLE]();
    await enablePromise;
    expect(xosmsInstances).toHaveLength(0);

    // 2) Enable normally, emit track A with pending thumbnail, then supersede with track B before thumbnail A resolves
    let resolveThumbA!: (v: { kind: string; uri: string }) => void;
    let resolveThumbB!: (v: { kind: string; uri: string }) => void;
    let thumbCall = 0;
    thumbnailFactoryRef.impl = () => {
      thumbCall++;
      if (thumbCall === 1) {
        return new Promise((r) => {
          resolveThumbA = r;
        });
      }
      return new Promise((r) => {
        resolveThumbB = r;
      });
    };

    await ems[IntegrationManager.ENABLE]();
    const mp = xosmsInstances[0];
    expect(mp).toBeDefined();
    expect(mp.activate).toHaveBeenCalledTimes(1);

    const makeState = (id: string, title: string, thumbUrl: string) => ({
      trackState: VideoState.Playing,
      hasFullMetadata: true,
      videoProgress: 12,
      volume: 80,
      queue: { shuffleEnabled: false, repeatMode: RepeatMode.None },
      videoDetails: {
        id,
        title,
        author: "Artist",
        album: "Album",
        durationSeconds: 200,
        thumbnails: [{ url: thumbUrl, width: 320, height: 180 }],
      },
    });

    playerEmitter.emit(
      "state-changed",
      makeState("vA", "Song A", "https://img/a.jpg"),
    );
    await vi.waitFor(() => {
      expect(typeof resolveThumbA).toBe("function");
    });
    playerEmitter.emit(
      "state-changed",
      makeState("vB", "Song B", "https://img/b.jpg"),
    );
    await vi.waitFor(() => {
      expect(typeof resolveThumbB).toBe("function");
    });

    // Resolving stale thumbnail A must NOT overwrite thumbnail or call update
    const updatesBefore = mp.update.mock.calls.length;
    resolveThumbA({ kind: "uri", uri: "stale-a" });
    await Promise.resolve();
    expect(mp.thumbnail).toBeNull();
    expect(mp.update.mock.calls.length).toBe(updatesBefore);

    // Resolving current thumbnail B applies thumbnail and calls update
    resolveThumbB({ kind: "uri", uri: "fresh-b" });
    await Promise.resolve();
    expect(mp.thumbnail).toEqual({ kind: "uri", uri: "fresh-b" });
    expect(mp.update.mock.calls.length).toBe(updatesBefore + 1);

    // 3) Disable -> resetSnapshot clears cached fields; re-enable + emitting identical Song B re-applies everything
    thumbnailFactoryRef.impl = async (_k: string, uri: string) => ({
      kind: "uri",
      uri,
    });
    await ems[IntegrationManager.DISABLE]();
    expect(mp.deactivate).toHaveBeenCalledTimes(1);

    await ems[IntegrationManager.ENABLE]();
    mp.title = "";
    mp.artist = [];
    mp.update.mockClear();
    playerEmitter.emit(
      "state-changed",
      makeState("vB", "Song B", "https://img/b.jpg"),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(mp.title).toBe("Song B");
    expect(mp.artist).toEqual(["Artist"]);
    expect(mp.update).toHaveBeenCalled();

    await ems[IntegrationManager.DISABLE]();
  });
});
