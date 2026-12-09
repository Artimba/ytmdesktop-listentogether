import EventEmitter from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepeatMode, VideoState } from "~shared/playerstatestore/types";

const {
  mockMdnsInstance,
  mockMediaPlayerInstances,
  mockSafeStorage,
  mockFetch,
  mockUserDataDirRef,
} = vi.hoisted(() => {
  const { EventEmitter: EE } = require("node:events");
  const mdnsInst = Object.assign(new EE(), {
    respond: vi.fn(),
    destroy: vi.fn(),
  });
  const mpInstances: any[] = [];
  return {
    mockMdnsInstance: mdnsInst,
    mockMediaPlayerInstances: mpInstances,
    mockSafeStorage: {
      encryptStringAsync: vi.fn(async (s: string) => Buffer.from(s, "utf8")),
      decryptStringAsync: vi.fn(async (b: Buffer) => ({
        result: b.toString("utf8"),
      })),
    },
    mockFetch: vi.fn(async () => ({
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    })),
    mockUserDataDirRef: { dir: "" },
  };
});

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => mockUserDataDirRef.dir || os.tmpdir()),
  },
  BrowserWindow: class MockBrowserWindow {},
  safeStorage: mockSafeStorage,
  ipcMain: {
    once: vi.fn(),
    removeListener: vi.fn(),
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

vi.mock("multicast-dns", () => ({
  default: vi.fn(() => mockMdnsInstance),
}));

vi.mock("xosms", () => ({
  MediaPlayerThumbnail: {
    create: vi.fn(async () => ({})),
  },
  MediaPlayerPlaybackStatus: {
    Playing: 3,
    Paused: 4,
    Stopped: 2,
  },
  MediaPlayer: class MockMediaPlayer {
    public nextButtonEnabled = false;
    public pauseButtonEnabled = false;
    public playButtonEnabled = false;
    public previousButtonEnabled = false;
    public seekEnabled = false;
    public title = "";
    public artist: string[] = [];
    public trackId = "";
    public playbackStatus = 0;
    public albumTitle = "";
    public shuffleEnabled = false;
    public loopStatus = "none";
    public volume = 0;
    public setThumbnail = vi.fn(async () => {});
    public setTimeline = vi.fn();
    public activate = vi.fn();
    public update = vi.fn();
    public deactivate = vi.fn();
    public onButton?: (btn: string) => void;
    public onPosChanged?: (pos: number) => void;
    public onPosSeeked?: (seek: number) => void;
    public onLoopChanged?: (loop: string) => void;
    public onShuffleChanged?: () => void;
    public onVolumeChanged?: (vol: number) => void;
    constructor(
      public id: string,
      public name: string,
    ) {
      mockMediaPlayerInstances.push(this);
    }
    public setButtonPressedCallback(cb: (btn: string) => void) {
      this.onButton = cb;
    }
    public setPositionChangedCallback(cb: (pos: number) => void) {
      this.onPosChanged = cb;
    }
    public setPositionSeekedCallback(cb: (seek: number) => void) {
      this.onPosSeeked = cb;
    }
    public setLoopChangedCallback(cb: (loop: string) => void) {
      this.onLoopChanged = cb;
    }
    public setShuffleChangedCallback(cb: () => void) {
      this.onShuffleChanged = cb;
    }
    public setVolumeChangedCallback(cb: (vol: number) => void) {
      this.onVolumeChanged = cb;
    }
  },
}));

import CompanionServer, { IpcOpcode } from "../companion-server";
import EnhancedMediaService from "../enhanced-media-service";
import ConfigStore from "../../services/configstore";
import MemoryStore from "../../services/memorystore";
import PlayerStateStore from "../../services/playerstatestore";
import ProtectedAPIManager from "../../services/protectedapimanager";
import IntegrationManager from "../../services/integrationmanager";
import { ServiceHost } from "../../services/servicehost";

describe("CompanionServer & EnhancedMediaService", () => {
  beforeEach(() => {
    mockMediaPlayerInstances.length = 0;
    mockMdnsInstance.removeAllListeners();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("CompanionServer starts Fastify, IPC pipe with strict POSIX permissions & AUTH, and mDNS, and cleans up on disable", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ytmd-cs-"));
    mockUserDataDirRef.dir = path.join(tmpRoot, "userData");
    const origXdg = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = path.join(tmpRoot, "xdg");
    fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });

    const memListeners: Array<(n: any, o: any) => void> = [];
    const memoryStore = {
      get: vi.fn(() => true),
      set: vi.fn(),
      onStateChanged: vi.fn((cb: any) => memListeners.push(cb)),
      removeOnStateChanged: vi.fn(),
    };
    const configStore = {
      get: vi.fn(() => false),
      onDidChange: vi.fn(() => vi.fn()),
    };
    const playerEmitter = new EventEmitter();
    const playerStateStore = Object.assign(playerEmitter, {
      getState: vi.fn(() => ({
        trackState: VideoState.Paused,
        videoProgress: 0,
        volume: 50,
        muted: false,
        adPlaying: false,
        hasFullMetadata: false,
        playlistId: null,
        videoDetails: null,
        queue: null,
      })),
    });

    const cs = new CompanionServer();
    // Use ephemeral loopback port 0 so test never collides with port 9863
    (cs as any).listenIp = "127.0.0.1";
    (cs as any).listenPort = 0;
    cs[ServiceHost.INJECT]({
      getService: (svc: any) => {
        if (svc === ConfigStore) return configStore;
        if (svc === MemoryStore) return memoryStore;
        if (svc === PlayerStateStore) return playerStateStore;
        return null;
      },
    } as unknown as ServiceHost);

    const writeFrame = (op: IpcOpcode, payload?: string): Buffer => {
      if (payload === undefined) {
        const buf = Buffer.alloc(4);
        buf.writeInt32LE(op, 0);
        return buf;
      }
      const pBuf = Buffer.from(payload, "utf8");
      const buf = Buffer.alloc(8 + pBuf.length);
      buf.writeInt32LE(op, 0);
      buf.writeInt32LE(pBuf.length, 4);
      pBuf.copy(buf, 8);
      return buf;
    };

    try {
      cs[IntegrationManager.SETUP]();
      await cs[IntegrationManager.ENABLE]();

      const port = ((cs as any).fastifyServer.server.address() as net.AddressInfo)
        .port;
      const metaRes = await (cs as any).fastifyServer.inject({
        method: "GET",
        url: "/metadata",
      });
      expect(metaRes.statusCode).toBe(200);
      expect(metaRes.json()).toEqual({ apiVersions: ["v1"] });
      expect(port).toBeGreaterThan(0);

      // Missing Authorization header on protected HTTP endpoints returns 401
      for (const req of [
        { method: "GET" as const, url: "/api/v1/state" },
        { method: "GET" as const, url: "/api/v1/playlists" },
        {
          method: "POST" as const,
          url: "/api/v1/command",
          payload: { command: "playPause" },
        },
      ]) {
        const res = await (cs as any).fastifyServer.inject(req);
        expect(res.statusCode).toBe(401);
      }

      // Wait for IPC server to bind
      const pipePath = (cs as any).getIpcPath();
      await vi.waitFor(() => {
        expect((cs as any).ipcServer?.listening).toBe(true);
      });

      const ipcToken = (cs as any).getIpcAuthToken() as string | null;
      expect(ipcToken).toBeTruthy();

      // Verify 0o700 dir and 0o600 socket/token permissions on POSIX
      if (process.platform !== "win32") {
        const ipcDir = (cs as any).getIpcDir();
        const tokenPath = path.join(mockUserDataDirRef.dir, "companion-ipc.token");
        expect(fs.statSync(ipcDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(pipePath).mode & 0o777).toBe(0o600);
        expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
        expect(fs.readFileSync(tokenPath, "utf8")).toBe(ipcToken);
      }

      // Exploit attempt 1: unauthenticated SELECT_VERSION must be rejected and disconnected
      await new Promise<void>((resolve, reject) => {
        const unauthClient = net.connect(pipePath, () => {
          unauthClient.write(writeFrame(IpcOpcode.SELECT_VERSION, "v1"));
        });
        let receivedData = false;
        unauthClient.on("data", () => {
          receivedData = true;
        });
        unauthClient.on("close", () => {
          expect(receivedData).toBe(false);
          resolve();
        });
        unauthClient.on("error", reject);
      });

      // Exploit attempt 2: unauthenticated PING must be rejected and disconnected
      await new Promise<void>((resolve, reject) => {
        const unauthPingClient = net.connect(pipePath, () => {
          unauthPingClient.write(writeFrame(IpcOpcode.PING));
        });
        let receivedData = false;
        unauthPingClient.on("data", () => {
          receivedData = true;
        });
        unauthPingClient.on("close", () => {
          expect(receivedData).toBe(false);
          resolve();
        });
        unauthPingClient.on("error", reject);
      });

      // Exploit attempt 3: wrong AUTH token must be rejected and disconnected
      await new Promise<void>((resolve, reject) => {
        const badAuthClient = net.connect(pipePath, () => {
          badAuthClient.write(writeFrame(IpcOpcode.AUTH, "0".repeat(64)));
        });
        badAuthClient.on("close", () => resolve());
        badAuthClient.on("error", reject);
      });

      // Legitimate IPC client: AUTH with getIpcAuthToken() -> SELECT_VERSION -> state-update -> PING -> PONG
      await new Promise<void>((resolve, reject) => {
        const client = net.connect(pipePath, () => {
          client.write(writeFrame(IpcOpcode.AUTH, ipcToken!));
          client.write(writeFrame(IpcOpcode.SELECT_VERSION, "v1"));
        });
        const pongBytes = Buffer.alloc(4);
        pongBytes.writeInt32LE(IpcOpcode.PONG, 0);
        let gotEvent = false;
        client.on("data", (buf) => {
          if (!Buffer.isBuffer(buf)) return;
          if (!gotEvent && buf.includes(Buffer.from("state-update"))) {
            gotEvent = true;
            client.write(writeFrame(IpcOpcode.PING));
            return;
          }
          if (gotEvent && buf.includes(pongBytes)) {
            client.destroy();
            resolve();
          }
        });
        client.on("error", reject);
      });

      // Emit mDNS queries
      mockMdnsInstance.emit("query", {
        questions: [
          { name: "_services._dns-sd._udp.local", type: "PTR" },
          { name: "_ytmdesktop._tcp.local", type: "PTR" },
          { name: `${os.hostname().split(".")[0]}.local`, type: "A" },
        ],
      });
      expect(mockMdnsInstance.respond).toHaveBeenCalled();

      // Trigger auth window timeout toggle
      memListeners[0]?.(
        { companionServerAuthWindowEnabled: true },
        { companionServerAuthWindowEnabled: false },
      );
      memListeners[0]?.(
        { companionServerAuthWindowEnabled: false },
        { companionServerAuthWindowEnabled: true },
      );

      await cs[IntegrationManager.DISABLE]();
      expect(mockMdnsInstance.destroy).toHaveBeenCalled();
    } finally {
      mockUserDataDirRef.dir = "";
      if (origXdg === undefined) {
        delete process.env.XDG_RUNTIME_DIR;
      } else {
        process.env.XDG_RUNTIME_DIR = origXdg;
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("EnhancedMediaService bridges xosms MediaPlayer callbacks and updates metadata", async () => {
    const postMessage = vi.fn();
    const playerEmitter = new EventEmitter();
    const currentState: any = {
      trackState: VideoState.Playing,
      videoProgress: 25,
      volume: 80,
      muted: false,
      adPlaying: false,
      hasFullMetadata: true,
      videoDetails: {
        id: "vid1",
        title: "Track One",
        author: "Artist One",
        album: "Album One",
        durationSeconds: 180,
        thumbnails: [{ url: "https://i.ytimg.com/1.jpg", width: 320, height: 180 }],
      },
      queue: {
        repeatMode: RepeatMode.All,
        shuffleEnabled: true,
      },
    };
    const playerStateStore = Object.assign(playerEmitter, {
      getState: () => currentState,
    });
    const configStore = { get: vi.fn(() => 0) };
    const protectedApi = { createOrGetAPI: vi.fn(() => ({ postMessage })) };

    const ems = new EnhancedMediaService();
    ems[ServiceHost.INJECT]({
      getService: (svc: any) => {
        if (svc === PlayerStateStore) return playerStateStore;
        if (svc === ConfigStore) return configStore;
        if (svc === ProtectedAPIManager) return protectedApi;
        return null;
      },
    } as unknown as ServiceHost);

    ems[IntegrationManager.SETUP]();
    await ems[IntegrationManager.ENABLE]();
    const mp = mockMediaPlayerInstances[0];
    expect(mp).toBeDefined();

    // Emit full state update
    playerEmitter.emit("state-changed", currentState);
    await new Promise((r) => setTimeout(r, 15));
    expect(mp.title).toBe("Track One");
    expect(mp.artist).toEqual(["Artist One"]);
    expect(mp.update).toHaveBeenCalled();

    // Exercise callbacks
    for (const btn of ["playpause", "play", "pause", "stop", "next", "previous"]) {
      mp.onButton?.(btn);
    }
    mp.onPosChanged?.(40);
    mp.onPosSeeked?.(10);
    mp.onPosSeeked?.(500); // > duration => next
    mp.onLoopChanged?.("none");
    mp.onLoopChanged?.("playlist");
    mp.onLoopChanged?.("track");
    mp.onShuffleChanged?.();
    mp.onVolumeChanged?.(0.5);

    expect(postMessage).toHaveBeenCalledWith("execute", "playPause");
    expect(postMessage).toHaveBeenCalledWith("execute", "seekTo", 40);
    expect(postMessage).toHaveBeenCalledWith("execute", "next");
    expect(postMessage).toHaveBeenCalledWith("execute", "repeatMode", "ONE");
    expect(postMessage).toHaveBeenCalledWith("execute", "shuffle");

    await ems[IntegrationManager.DISABLE]();
    expect(mp.deactivate).toHaveBeenCalled();
  });
});
