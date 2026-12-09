import path from "node:path";
import { app, screen, shell } from "electron";
import { LISTEN_TOGETHER_IPC } from "~shared/listentogether/ipc";
import { VideoType } from "~shared/playerstatestore/types";
import type ConfigStore from "../services/configstore";
import type ListenTogetherService from "../services/listentogether";
import PlayerStateStore from "../services/playerstatestore";
import ProtectedAPIManager from "../services/protectedapimanager";
import type { ServiceHost } from "../services/servicehost";
import type StateManager from "../services/statemanager";
import type AppWindowManager from "../services/windowmanager";
import { AppView } from "../services/windowmanager/appview";
import type { AppWindow } from "../services/windowmanager/appwindow";
import type YTMViewManager from "../services/ytmviewmanager";
import { getIconPath } from "../util";

declare const ALL_WINDOWS_VITE_DEV_SERVER_URL: string | undefined;

export function resolveAppWindowUrl(route: string, devHtmlPath: string): string {
  if (
    !app.isPackaged &&
    process.env.YTMD_E2E_MODE !== "1" &&
    typeof ALL_WINDOWS_VITE_DEV_SERVER_URL === "string" &&
    ALL_WINDOWS_VITE_DEV_SERVER_URL.length > 0
  ) {
    return `${ALL_WINDOWS_VITE_DEV_SERVER_URL}${devHtmlPath}`;
  }
  return `ytmd-app://${route}`;
}

/**
 * Synchronizes `ConfigStore` authorized renderer sender IDs and YTMView sender ID,
 * ensuring `ytmView` is never included in `authorizedSenderIds`.
 */
export function syncConfigAuthorizedSenders(deps: {
  configStore: ConfigStore;
  windowManager: AppWindowManager;
  ytmViewManager: YTMViewManager;
  mainView?: AppView;
  listenTogetherView?: AppView;
}): void {
  const {
    configStore,
    windowManager,
    ytmViewManager,
    mainView,
    listenTogetherView,
  } = deps;
  const ytmViewId = ytmViewManager.getView()?.webContents?.id ?? null;
  configStore.setYtmViewSenderId(ytmViewId);

  const candidateIds: Array<number | undefined> = [];
  for (const win of windowManager.getWindows()) {
    try {
      candidateIds.push(win.webContents?.id);
    } catch {
      // BaseWindow has no webContents
    }
  }
  candidateIds.push(mainView?.webContents?.id);
  candidateIds.push(listenTogetherView?._getElectronView()?.webContents.id);

  const authorizedIds = Array.from(
    new Set(
      candidateIds.filter(
        (id): id is number =>
          typeof id === "number" &&
          Number.isInteger(id) &&
          id > 0 &&
          id !== ytmViewId,
      ),
    ),
  );
  configStore.setAuthorizedSenderIds(authorizedIds);
}

export function createUpdaterWindow(
  windowManager: AppWindowManager,
  configStore: ConfigStore,
  onSendersChanged?: () => void,
): AppWindow<"Browser"> {
  const updaterWindow = windowManager.createWindow("Browser", {
    name: "Updater",
    autoRecreate: false,
    waitForViews: true,
    url: resolveAppWindowUrl("updater", "/windows/updater/index.html"),
    electronOptions: {
      width: 256,
      height: 320,
      minWidth: 256,
      minHeight: 320,
      resizable: false,
      frame: false,
      show: false,
      icon: getIconPath("ytmd.png"),
      titleBarStyle: "hidden",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        preload: path.join(__dirname, `../preload/windows/updater/preload.cjs`),
        devTools: !app.isPackaged
          ? true
          : configStore.get("developer.enableDevTools"),
      },
    },
  });
  if (onSendersChanged) {
    updaterWindow.once("closed", onSendersChanged);
    onSendersChanged();
  }
  return updaterWindow;
}

export function createMainView(
  configStore: ConfigStore,
  ytmViewManager: YTMViewManager,
): AppView {
  const mainView = new AppView({
    name: "Main",
    url: resolveAppWindowUrl("main", "/windows/main/index.html"),
    autoRecreate: true,
    viewState: {
      autoResize: {
        width: true,
        height: true,
        offsetHeight: {
          anchor: "Bottom",
          pixels: 36,
        },
      },
    },
    electronOptions: {
      webPreferences: {
        transparent: true,
        sandbox: true,
        contextIsolation: true,
        preload: path.join(__dirname, `../preload/windows/main/preload.cjs`),
        devTools: !app.isPackaged
          ? true
          : configStore.get("developer.enableDevTools"),
      },
    },
  });
  mainView.ipcOn("ytmView:reload", () => {
    const ytmView = ytmViewManager.getView();
    if (ytmView) {
      ytmView.webContents?.reload();
    }
  });
  return mainView;
}

export function createMainWindow(
  windowManager: AppWindowManager,
  configStore: ConfigStore,
  mainView: AppView,
): AppWindow<"Browser"> {
  const scaleFactor = screen.getPrimaryDisplay().scaleFactor;
  const windowBounds = configStore.get("state.windowBounds");

  return windowManager.createWindow("Browser", {
    name: "Main",
    autoRecreate: false,
    waitForViews: true,
    windowState: {
      maximized: configStore.get("state.windowMaximized"),
    },
    views: [mainView],
    url: resolveAppWindowUrl("titlebar", "/windows/titlebar/index.html"),
    electronOptions: {
      width: windowBounds?.width ?? 1280 / scaleFactor,
      height: windowBounds?.height ?? 720 / scaleFactor,
      x: windowBounds?.x,
      y: windowBounds?.y,
      minWidth: 156,
      minHeight: 180,
      frame: false,
      show: false,
      icon: getIconPath("ytmd.png"),
      titleBarStyle: "hidden",
      titleBarOverlay: {
        color: "#000000",
        symbolColor: "#BBBBBB",
        height: 36,
      },
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        preload: path.join(
          __dirname,
          `../preload/windows/titlebar/preload.cjs`,
        ),
        devTools: !app.isPackaged
          ? true
          : configStore.get("developer.enableDevTools"),
        additionalArguments: ["is-main-window"],
      },
    },
  });
}

export function createListenTogetherView(configStore: ConfigStore): AppView {
  const listenTogetherView = new AppView({
    name: "ListenTogether",
    url: resolveAppWindowUrl(
      "listen-together",
      "/windows/listen-together/index.html",
    ),
    autoRecreate: true,
    openDevTools: false,
    viewState: {
      autoResize: {
        width: false,
        height: true,
        fixedWidth: {
          pixels: 340,
          anchor: "Right",
        },
        offsetHeight: {
          anchor: "Bottom",
          pixels: 36,
        },
      },
    },
    electronOptions: {
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        preload: path.join(
          __dirname,
          `../preload/windows/listen-together/preload.cjs`,
        ),
        devTools: !app.isPackaged
          ? true
          : configStore.get("developer.enableDevTools"),
      },
    },
  });
  void listenTogetherView.hide();
  return listenTogetherView;
}

export function openOrFocusSettingsWindow(deps: {
  windowManager: AppWindowManager;
  configStore: ConfigStore;
  mainWindow: AppWindow<"Browser">;
  onSendersChanged: () => void;
}): void {
  const { windowManager, configStore, mainWindow, onSendersChanged } = deps;
  if (windowManager.hasWindow("Settings")) {
    windowManager.getWindow("Settings").showAndFocus();
    return;
  }

  const mainWindowBounds = mainWindow._getElectronWindow().getBounds();
  const settingsWindow = windowManager.createWindow("Browser", {
    name: "Settings",
    autoRecreate: false,
    waitForViews: true,
    url: resolveAppWindowUrl("settings", "/windows/settings/index.html"),
    electronOptions: {
      width: 800,
      height: 600,
      x: Math.round(mainWindowBounds.x + (mainWindowBounds.width / 2 - 400)),
      y: Math.round(mainWindowBounds.y + (mainWindowBounds.height / 2 - 300)),
      minimizable: false,
      maximizable: false,
      resizable: false,
      frame: false,
      show: false,
      icon: getIconPath("ytmd.png"),
      parent: mainWindow._getElectronWindow(),
      modal: process.platform !== "darwin",
      titleBarStyle: "hidden",
      titleBarOverlay: {
        color: "#000000",
        symbolColor: "#BBBBBB",
        height: 36,
      },
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        preload: path.join(
          __dirname,
          `../preload/windows/settings/preload.cjs`,
        ),
        devTools: !app.isPackaged
          ? true
          : configStore.get("developer.enableDevTools"),
      },
    },
  });
  settingsWindow.setWindowOpenHandler((details) => {
    if (
      details.url === "https://github.com/ytmdesktop/ytmdesktop" ||
      details.url === "https://ytmdesktop.github.io/"
    ) {
      void shell.openExternal(details.url);
    }
    return { action: "deny" };
  });
  settingsWindow.once("closed", onSendersChanged);
  onSendersChanged();
}

export function openOrFocusMiniplayerWindow(deps: {
  windowManager: AppWindowManager;
  configStore: ConfigStore;
  mainWindow: AppWindow<"Browser">;
  stateManager: StateManager;
  playerStateStore: PlayerStateStore;
  serviceHost: ServiceHost;
  listenTogetherService: ListenTogetherService;
  onSendersChanged: () => void;
}): void {
  const {
    windowManager,
    configStore,
    mainWindow,
    stateManager,
    playerStateStore,
    serviceHost,
    listenTogetherService,
    onSendersChanged,
  } = deps;

  if (windowManager.hasWindow("Miniplayer")) {
    windowManager.getWindow("Miniplayer").showAndFocus();
    return;
  }

  const scaleFactor = screen.getPrimaryDisplay().scaleFactor;
  const windowBounds = configStore.get("state.miniplayerWindowBounds");
  const mainWindowBounds = mainWindow._getElectronWindow().getBounds();

  const miniplayerWindow = windowManager.createWindow("Browser", {
    name: "Miniplayer",
    autoRecreate: false,
    waitForViews: true,
    url: resolveAppWindowUrl("miniplayer", "/windows/miniplayer/index.html"),
    electronOptions: {
      width: windowBounds?.width ?? 600 / scaleFactor,
      height: windowBounds?.height ?? 400 / scaleFactor,
      minWidth: 240,
      minHeight: 240,
      x:
        windowBounds?.x ??
        Math.round(mainWindowBounds.x + (mainWindowBounds.width / 2 - 400)),
      y:
        windowBounds?.y ??
        Math.round(mainWindowBounds.y + (mainWindowBounds.height / 2 - 300)),
      minimizable: false,
      maximizable: false,
      frame: false,
      show: false,
      icon: getIconPath("ytmd.png"),
      titleBarStyle: "hidden",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        preload: path.join(
          __dirname,
          `../preload/windows/miniplayer/preload.cjs`,
        ),
        devTools: !app.isPackaged
          ? true
          : configStore.get("developer.enableDevTools"),
      },
    },
  });

  // On mac and windows `pop-up-menu` will keep the miniplayer above the dock or taskbar
  miniplayerWindow._getElectronWindow().setAlwaysOnTop(true, "pop-up-menu");
  miniplayerWindow.on("electronwindow-will-resize", () => {
    const playerState = playerStateStore.getState();
    if (playerState.videoDetails?.videoType === VideoType.MusicVideo) {
      miniplayerWindow.setAspectRatio(16 / 9);
    } else if (playerState.videoDetails?.videoType === VideoType.MusicAudio) {
      miniplayerWindow.setAspectRatio(1);
    }
  });
  miniplayerWindow.on("electronwindow-resize", () => {
    stateManager.updateState({
      miniplayerWindowBounds: miniplayerWindow._getElectronWindow().getBounds(),
    });
  });
  miniplayerWindow.on("electronwindow-move", () => {
    stateManager.updateState({
      miniplayerWindowBounds: miniplayerWindow._getElectronWindow().getBounds(),
    });
  });

  miniplayerWindow.once("electronwindow-close", () => {
    stateManager.updateState({
      miniplayerWindowBounds: miniplayerWindow._getElectronWindow().getBounds(),
    });
    mainWindow.showAndFocus();
  });
  miniplayerWindow.once("closed", onSendersChanged);

  miniplayerWindow.ipcOn(
    "remoteControl:execute",
    (_event, command: string, ...args: unknown[]) => {
      const remoteControlApi = serviceHost
        .getService(ProtectedAPIManager)
        .createOrGetAPI("RemoteControl");
      remoteControlApi.postMessage("execute", command, ...args);
    },
  );

  miniplayerWindow.ipcHandle("playerStateStore:getState", () => {
    return serviceHost.getService(PlayerStateStore).getState();
  });

  miniplayerWindow.ipcHandle(LISTEN_TOGETHER_IPC.getState, () => {
    return listenTogetherService.getUIState();
  });

  onSendersChanged();
  mainWindow.hide();
}
