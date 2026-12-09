import Conf from "conf";
import { app, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import log from "electron-log";
import { StoreSchema, TrayIconStyle } from "~shared/store/schema";
import { DependencyConstructor } from "~shared/types";
import Service from "../service";
import AppWindowManager from "../windowmanager";

const FORBIDDEN_KEY_SEGMENTS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const YTMVIEW_READONLY_ROOTS = new Set(["state", "playback", "appearance"]);

function isValidStoreKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0) return false;
  const segments = key.split(".");
  return !segments.some(
    (segment) => segment.length === 0 || FORBIDDEN_KEY_SEGMENTS.has(segment),
  );
}

function isPersistentKeypairKey(key: string): boolean {
  return (
    key === "listenTogether.persistentHostKeypair" ||
    key.startsWith("listenTogether.persistentHostKeypair.")
  );
}

export default class ConfigStore extends Service {
  public static override readonly dependencies: DependencyConstructor<Service>[] =
    [AppWindowManager];

  private conf!: Conf<StoreSchema>;
  private authorizedSenderIds = new Set<number>();
  private ytmViewSenderId: number | null = null;

  private _initialized = false;
  public get initialized() {
    return this._initialized;
  }

  public setAuthorizedSenderIds(ids: number[]): void {
    this.authorizedSenderIds = new Set(ids);
  }

  public setYtmViewSenderId(id: number | null): void {
    this.ytmViewSenderId = id;
  }

  public override onPreInitialized() {
    this.conf = new Conf<StoreSchema>({
      configName: "config",
      cwd: app.getPath("userData"),
      projectVersion: app.getVersion(),
      watch: true,
      defaults: {
        metadata: {
          version: 1,
          appVersion: app.getVersion(),
        },
        general: {
          disableHardwareAcceleration: false,
          hideToTrayOnClose: false,
          showNotificationOnSongChange: false,
          startOnBoot: false,
          startMinimized: false,
        },
        appearance: {
          alwaysShowVolumeSlider: false,
          customCSSEnabled: false,
          customCSSPath: null,
          zoom: 100,
          trayIconStyle: TrayIconStyle.Auto,
        },
        playback: {
          continueWhereYouLeftOff: true,
          continueWhereYouLeftOffPaused: true,
          enableSpeakerFill: false,
          progressInTaskbar: false,
          ratioVolume: false,
        },
        integrations: {
          companionServerEnabled: false,
          companionServerAuthTokens: null,
          companionServerCORSWildcardEnabled: true,
          discordPresenceEnabled: false,
          lastFMEnabled: false,
          enhancedMediaServiceEnabled: true,
        },
        shortcuts: {
          playPause: "",
          next: "",
          previous: "",
          thumbsUp: "",
          thumbsDown: "",
          volumeUp: "",
          volumeDown: "",
          volumeMute: "",
          toggleShuffle: "",
          toggleRepeat: "",
        },
        state: {
          lastUrl: "https://music.youtube.com/",
          lastPlaylistId: "",
          lastVideoId: "",
          windowBounds: null,
          windowMaximized: false,
          miniplayerWindowBounds: null,
        },
        lastfm: {
          sessionKey: null,
          scrobblePercent: 50,
        },
        developer: {
          enableDevTools: false,
        },
        listenTogether: {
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
        },
      },
      beforeEachMigration: (store, context) => {
        log.info(
          `Performing store migration from ${context.fromVersion} to ${context.toVersion}`,
        );
      },
      migrations: {
        ">=2.0.0": (store) => {
          // @ts-expect-error Removed property which will error in TypeScript
          store.delete("integrations.companionServerAuthWindowEnabled");
          // @ts-expect-error Removed property which will error in TypeScript
          store.delete("state.companionServerAuthWindowEnableTime");
          if (!store.has("appearance.zoom")) {
            store.set("appearance.zoom", 100);
          }
        },
        ">=2.0.1": (store) => {
          if (!store.has("lastfm.scrobblePercent")) {
            store.set("lastfm.scrobblePercent", 50);
          }
        },
        ">=2.0.7": (store) => {
          if (!store.has("appearance.trayIconStyle")) {
            store.set("appearance.trayIconStyle", 0);
          }
        },
        ">=2.1.0": (store) => {
          if (!store.has("shortcuts.volumeMute")) {
            store.set("shortcuts.volumeMute", "");
          }

          if (!store.has("shortcuts.toggleShuffle")) {
            store.set("shortcuts.toggleShuffle", "");
          }

          if (!store.has("shortcuts.toggleRepeat")) {
            store.set("shortcuts.toggleRepeat", "");
          }

          if (!store.has("integrations.enhancedMediaServiceEnabled")) {
            store.set("integrations.enhancedMediaServiceEnabled", true);
          }

          if (!store.has("state.miniplayerWindowBounds")) {
            store.set("state.miniplayerWindowBounds", null);
          }

          if (!store.has("metadata.appVersion")) {
            store.set("metadata.appVersion", "2.0.10");
          }

          // @ts-expect-error Removed store key
          if (store.has("lastfm.api_key")) {
            // @ts-expect-error Removed store key
            store.delete("lastfm.api_key");
          }

          // @ts-expect-error Removed store key
          if (store.has("lastfm.secret")) {
            // @ts-expect-error Removed store key
            store.delete("lastfm.secret");
          }

          // @ts-expect-error Removed store key
          if (store.has("lastfm.token")) {
            // @ts-expect-error Removed store key
            store.delete("lastfm.token");
          }
        },
        ">=2.2.0": (store) => {
          if (!store.has("listenTogether.displayName")) {
            store.set("listenTogether.displayName", "");
          }
          if (!store.has("listenTogether.signalingUrl")) {
            store.set("listenTogether.signalingUrl", null);
          }
          if (!store.has("listenTogether.trustedSignalingHosts")) {
            store.set("listenTogether.trustedSignalingHosts", []);
          }
          if (!store.has("listenTogether.tailcatDerpMapUrl")) {
            store.set("listenTogether.tailcatDerpMapUrl", null);
          }
          if (Array.isArray(store.get("listenTogether.persistentQueue"))) {
            store.set("listenTogether.persistentQueue", {});
          }
        },
      },
    });

    if (Array.isArray(this.conf.get("listenTogether.persistentQueue"))) {
      this.conf.set("listenTogether.persistentQueue", {});
    }

    if (this.conf.get("general.disableHardwareAcceleration")) {
      app.disableHardwareAcceleration();
      log.info("Hardware acceleration disabled");
    }
    if (this.conf.get("playback.enableSpeakerFill")) {
      app.commandLine.appendSwitch("try-supported-channel-layouts");
      log.info("Speaker fill enabled");
    }
  }

  public override onInitialized() {
    if (this._initialized)
      throw new Error("ConfigStore is already initialized!");
    this._initialized = true;

    const windowManager = this.getDependency(AppWindowManager);
    this.conf.onDidAnyChange((newState, oldState) => {
      const sanitizedNewState = this.sanitizeBroadcastState(newState);
      const sanitizedOldState = oldState
        ? this.sanitizeBroadcastState(oldState)
        : undefined;
      for (const window of windowManager.getWindows()) {
        window.ipcBroadcast(
          "configStore:stateChanged",
          sanitizedNewState,
          sanitizedOldState,
        );
      }

      this.reconcileConfig(newState, oldState);
    });

    ipcMain.handle("configStore:get", (event, key) => {
      if (!isValidStoreKey(key)) {
        log.warn(`configStore: rejected invalid get key`);
        throw new Error("Invalid config store key");
      }
      if (!this.isValidMainFrame(event)) {
        log.warn(`configStore: rejected get '${key}' from non-main frame`);
        throw new Error("Rejected configStore:get from non-main frame");
      }
      if (this.isUntrustedWebOrigin(event)) {
        log.warn(`configStore: rejected get '${key}' from untrusted origin`);
        throw new Error("Rejected configStore:get from untrusted origin");
      }
      if (isPersistentKeypairKey(key)) {
        log.warn(`configStore: blocked renderer read of '${key}'`);
        throw new Error("Access to persistentHostKeypair is denied");
      }

      if (this.isYtmViewSender(event)) {
        const rootKey = key.split(".")[0];
        if (!YTMVIEW_READONLY_ROOTS.has(rootKey)) {
          log.warn(`configStore: blocked YTMView read of '${key}'`);
          throw new Error(`Access to config key '${key}' is denied from YTMView`);
        }
        return this.get(key as keyof StoreSchema);
      }

      const senderId = event.sender?.id;
      if (typeof senderId !== "number" || !this.authorizedSenderIds.has(senderId)) {
        log.warn(
          `configStore: rejected get '${key}' from unauthorized sender ${senderId ?? "unknown"}`,
        );
        throw new Error("Unauthorized configStore:get sender");
      }

      const value = this.get(key as keyof StoreSchema);
      if (key === "listenTogether" && value && typeof value === "object") {
        return {
          ...(value as StoreSchema["listenTogether"]),
          persistentHostKeypair: null,
        };
      }
      return value;
    });

    ipcMain.on("configStore:set", (event, key, value) => {
      if (!isValidStoreKey(key)) {
        log.warn("configStore: rejected invalid set key");
        return;
      }
      if (!this.isValidMainFrame(event)) {
        log.warn(`configStore: rejected set '${key}' from non-main frame`);
        return;
      }
      if (this.isUntrustedWebOrigin(event)) {
        log.warn(`configStore: rejected set '${key}' from untrusted origin`);
        return;
      }
      if (this.isYtmViewSender(event)) {
        log.warn(`configStore: blocked write to '${key}' from YTMView`);
        return;
      }
      if (
        isPersistentKeypairKey(key) ||
        (key === "listenTogether" &&
          value &&
          typeof value === "object" &&
          "persistentHostKeypair" in (value as Record<string, unknown>))
      ) {
        log.warn(`configStore: blocked renderer write to '${key}'`);
        return;
      }

      const senderId = event.sender?.id;
      if (typeof senderId !== "number" || !this.authorizedSenderIds.has(senderId)) {
        log.warn(
          `configStore: rejected set '${key}' from unauthorized sender ${senderId ?? "unknown"}`,
        );
        return;
      }

      this.set(key as keyof StoreSchema, value);
    });

    log.info("ConfigStore initialized");
  }

  public override onPostInitialized() {}

  public override onTerminated() {}

  public get get() {
    return this.conf.get.bind(this.conf);
  }
  public get set() {
    return this.conf.set.bind(this.conf);
  }
  public get onDidChange() {
    return this.conf.onDidChange.bind(this.conf);
  }
  public get onDidAnyChange() {
    return this.conf.onDidAnyChange.bind(this.conf);
  }

  private isValidMainFrame(
    event: IpcMainInvokeEvent | IpcMainEvent,
  ): boolean {
    return event.senderFrame === event.sender?.mainFrame;
  }

  private isYtmViewSender(
    event: IpcMainInvokeEvent | IpcMainEvent,
  ): boolean {
    const senderId = event.sender?.id;
    if (this.ytmViewSenderId !== null && senderId === this.ytmViewSenderId) {
      return true;
    }
    const frameUrl = event.senderFrame?.url;
    if (typeof frameUrl === "string" && frameUrl.length > 0) {
      try {
        return new URL(frameUrl).origin === "https://music.youtube.com";
      } catch {
        return false;
      }
    }
    return false;
  }

  private isUntrustedWebOrigin(
    event: IpcMainInvokeEvent | IpcMainEvent,
  ): boolean {
    const frameUrl = event.senderFrame?.url;
    if (typeof frameUrl !== "string" || frameUrl.length === 0) {
      return false;
    }
    try {
      const parsed = new URL(frameUrl);
      if (parsed.origin === "https://music.youtube.com") return false;
      if (parsed.protocol === "ytmd-app:" || parsed.protocol === "file:") {
        return false;
      }
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      ) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  private sanitizeBroadcastState(
    state: Readonly<StoreSchema>,
  ): Readonly<StoreSchema> {
    if (!state.listenTogether?.persistentHostKeypair) {
      return state;
    }
    return {
      ...state,
      listenTogether: {
        ...state.listenTogether,
        persistentHostKeypair: null,
      },
    };
  }

  // TODO: This should probably be moved somewhere else as this isn't the job of the config store
  private reconcileConfig(
    newState: Readonly<StoreSchema>,
    _oldState?: Readonly<StoreSchema> | undefined,
  ) {
    app.setLoginItemSettings({
      openAtLogin: newState.general.startOnBoot,
    });
  }
}
