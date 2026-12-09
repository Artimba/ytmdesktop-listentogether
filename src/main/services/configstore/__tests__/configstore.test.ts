import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

let mockUserDataDir = "";
let mockAppVersion = "2.2.0";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => mockUserDataDir),
    getVersion: vi.fn(() => mockAppVersion),
    disableHardwareAcceleration: vi.fn(),
    setLoginItemSettings: vi.fn(),
    commandLine: {
      appendSwitch: vi.fn(),
    },
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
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

import { ipcMain } from "electron";
import ConfigStore from "../index";
import AppWindowManager from "../../windowmanager";
import { ServiceHost } from "../../servicehost";

describe("ConfigStore defaults and >=2.2.0 migration", () => {
  const tempDirs: string[] = [];

  function createTempUserDataDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytmd-configstore-"));
    tempDirs.push(dir);
    mockUserDataDir = dir;
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    mockAppVersion = "2.2.0";
  });

  it("initializes listenTogether defaults on a fresh store", () => {
    createTempUserDataDir();
    const store = new ConfigStore();
    store.onPreInitialized();

    expect(store.get("listenTogether")).toEqual({
      clientSlug: "",
      displayName: "",
      signalingUrl: null,
      trustedSignalingHosts: [],
      tailcatDerpMapUrl: null,
      lanDiscoveryEnabled: false,
      persistentRoomEnabled: true,
      persistentRoomName: "",
      persistentHostKeypair: null,
      persistentRoomId: null,
      persistentQueue: {},
      favoriteRooms: [],
      recentRooms: [],
      friends: [],
      pendingFriendRemovals: [],
    });
    expect(store.get("listenTogether.displayName")).toBe("");
    expect(store.get("listenTogether.signalingUrl")).toBeNull();
    expect(store.get("listenTogether.trustedSignalingHosts")).toEqual([]);
    expect(store.get("listenTogether.tailcatDerpMapUrl")).toBeNull();
  });

  it("migrates pre-2.2.0 configs to populate listenTogether keys without overwriting existing values", () => {
    const dir = createTempUserDataDir();
    mockAppVersion = "2.2.0";

    const legacyConfig = {
      __internal__: {
        migrations: {
          version: "2.1.0",
        },
      },
      metadata: {
        version: 1,
        appVersion: "2.1.0",
      },
      general: {
        disableHardwareAcceleration: false,
        hideToTrayOnClose: false,
        showNotificationOnSongChange: false,
        startOnBoot: false,
        startMinimized: false,
      },
      listenTogether: {
        displayName: "ExistingDJ",
      },
    };
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify(legacyConfig, null, 2),
      "utf8",
    );

    const store = new ConfigStore();
    store.onPreInitialized();

    expect(store.get("listenTogether.displayName")).toBe("ExistingDJ");
    expect(store.get("listenTogether.signalingUrl")).toBeNull();
    expect(store.get("listenTogether.trustedSignalingHosts")).toEqual([]);
  });

  it("populates all listenTogether keys when migrating from 2.1.0 with no listenTogether section", () => {
    const dir = createTempUserDataDir();
    mockAppVersion = "2.2.0";

    const legacyConfig = {
      __internal__: {
        migrations: {
          version: "2.1.0",
        },
      },
      metadata: {
        version: 1,
        appVersion: "2.1.0",
      },
    };
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify(legacyConfig, null, 2),
      "utf8",
    );

    const store = new ConfigStore();
    store.onPreInitialized();

    expect(store.get("listenTogether")).toEqual({
      clientSlug: "",
      displayName: "",
      signalingUrl: null,
      trustedSignalingHosts: [],
      tailcatDerpMapUrl: null,
      lanDiscoveryEnabled: false,
      persistentRoomEnabled: true,
      persistentRoomName: "",
      persistentHostKeypair: null,
      persistentRoomId: null,
      persistentQueue: {},
      favoriteRooms: [],
      recentRooms: [],
      friends: [],
      pendingFriendRemovals: [],
    });
  });

  it("migrates legacy array persistentQueue to {} and blocks YTMView, prototype-pollution, and keypair IPC exploits", () => {
    const dir = createTempUserDataDir();
    mockAppVersion = "2.2.0";

    const legacyConfig = {
      __internal__: { migrations: { version: "2.1.0" } },
      metadata: { version: 1, appVersion: "2.1.0" },
      listenTogether: {
        persistentQueue: ["stale-item"],
      },
    };
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify(legacyConfig, null, 2),
      "utf8",
    );

    const ipcHandleMap = new Map<string, (event: any, ...args: any[]) => any>();
    const ipcOnMap = new Map<string, (event: any, ...args: any[]) => void>();
    vi.mocked(ipcMain.handle).mockImplementation(((ch: string, fn: any) => {
      ipcHandleMap.set(ch, fn);
    }) as any);
    vi.mocked(ipcMain.on).mockImplementation(((ch: string, fn: any) => {
      ipcOnMap.set(ch, fn);
    }) as any);

    const ipcBroadcastCalls: Array<{ ch: string; args: any[] }> = [];
    const mockWindowManager = {
      getWindows: () => [
        {
          ipcBroadcast: (ch: string, ...args: any[]) => {
            ipcBroadcastCalls.push({ ch, args });
          },
        },
      ],
    };

    const store = new ConfigStore();
    store[ServiceHost.INJECT]({
      getService: (svc: any) => (svc === AppWindowManager ? mockWindowManager : null),
    } as unknown as ServiceHost);
    store.onPreInitialized();
    expect(store.get("listenTogether.persistentQueue")).toEqual({});

    store.set("listenTogether.persistentHostKeypair", {
      publicKeyB64: "pub-secret",
      privateKeyPem: "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
    });
    store.setAuthorizedSenderIds([100]);
    store.setYtmViewSenderId(200);
    store.onInitialized();

    const getHandler = ipcHandleMap.get("configStore:get");
    const setHandler = ipcOnMap.get("configStore:set");
    expect(getHandler).toBeTypeOf("function");
    expect(setHandler).toBeTypeOf("function");

    const ytmFrame = { url: "https://music.youtube.com/" };
    const ytmEvent = {
      sender: { id: 200, mainFrame: ytmFrame },
      senderFrame: ytmFrame,
    };
    const appFrame = { url: "ytmd-app://settings/index.html" };
    const authorizedEvent = {
      sender: { id: 100, mainFrame: appFrame },
      senderFrame: appFrame,
    };

    // 1. YTMView requesting persistentHostKeypair or non-readonly roots -> blocked
    expect(() =>
      getHandler!(ytmEvent, "listenTogether.persistentHostKeypair"),
    ).toThrow(/persistentHostKeypair is denied/i);
    expect(() =>
      getHandler!(ytmEvent, "listenTogether.persistentHostKeypair.privateKeyPem"),
    ).toThrow(/persistentHostKeypair is denied/i);
    expect(() => getHandler!(ytmEvent, "listenTogether")).toThrow(
      /denied from YTMView/i,
    );
    expect(() =>
      getHandler!(ytmEvent, "integrations.companionServerAuthTokens"),
    ).toThrow(/denied from YTMView/i);

    // YTMView can read allowed readonly roots
    expect(getHandler!(ytmEvent, "playback.continueWhereYouLeftOff")).toBe(true);

    // 2. YTMView calling configStore:set -> blocked
    setHandler!(ytmEvent, "playback.continueWhereYouLeftOff", false);
    expect(store.get("playback.continueWhereYouLeftOff")).toBe(true);
    setHandler!(ytmEvent, "integrations.companionServerEnabled", true);
    expect(store.get("integrations.companionServerEnabled")).toBe(false);
    setHandler!(ytmEvent, "listenTogether.persistentHostKeypair", null);
    expect(store.get("listenTogether.persistentHostKeypair")).not.toBeNull();

    // 3. Prototype pollution keys -> blocked on get & set
    for (const badKey of [
      "__proto__.polluted",
      "constructor.prototype.polluted",
      "listenTogether.__proto__.x",
      "prototype.polluted",
      "",
      "a..b",
    ]) {
      expect(() => getHandler!(authorizedEvent, badKey)).toThrow(
        /Invalid config store key/i,
      );
      setHandler!(authorizedEvent, badKey, "pwned");
      expect(({} as any).polluted).toBeUndefined();
    }

    // 4. Authorized sender cannot read or overwrite persistentHostKeypair
    expect(() =>
      getHandler!(authorizedEvent, "listenTogether.persistentHostKeypair"),
    ).toThrow(/persistentHostKeypair is denied/i);
    const sanitizedLt = getHandler!(authorizedEvent, "listenTogether");
    expect(sanitizedLt.persistentHostKeypair).toBeNull();
    setHandler!(authorizedEvent, "listenTogether.persistentHostKeypair", null);
    expect(store.get("listenTogether.persistentHostKeypair")?.privateKeyPem).toContain(
      "SECRET",
    );

    // 5. Foreign/subframe and untrusted origin rejected
    const foreignFrameEvent = {
      sender: { id: 100, mainFrame: appFrame },
      senderFrame: { url: "https://music.youtube.com/" },
    };
    expect(() =>
      getHandler!(foreignFrameEvent, "appearance.zoom"),
    ).toThrow(/non-main frame/i);

    const evilFrame = { url: "https://evil.example/phish" };
    const evilOriginEvent = {
      sender: { id: 100, mainFrame: evilFrame },
      senderFrame: evilFrame,
    };
    expect(() =>
      getHandler!(evilOriginEvent, "appearance.zoom"),
    ).toThrow(/untrusted origin/i);
    setHandler!(evilOriginEvent, "appearance.zoom", 200);
    expect(store.get("appearance.zoom")).toBe(100);

    // 6. Unauthorized sender rejected
    const unauthFrame = { url: "ytmd-app://main/index.html" };
    expect(() =>
      getHandler!(
        { sender: { id: 999, mainFrame: unauthFrame }, senderFrame: unauthFrame },
        "appearance.zoom",
      ),
    ).toThrow(/Unauthorized/i);

    // 7. Broadcast sanitization strips persistentHostKeypair
    store.set("appearance.zoom", 110);
    expect(ipcBroadcastCalls.length).toBeGreaterThan(0);
    const lastBroadcast = ipcBroadcastCalls[ipcBroadcastCalls.length - 1]!;
    expect(lastBroadcast.args[0].listenTogether.persistentHostKeypair).toBeNull();
  });
});
