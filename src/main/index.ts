import fs from "node:fs";
import path from "node:path";
import {
  app,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  MenuItemConstructorOptions,
  powerMonitor,
  Tray,
} from "electron";
import log from "electron-log";
import { redactInviteUrl, redactLogUrl } from "~shared/listentogether/logger";
import { MemoryStoreSchema } from "~shared/store/schema";
import {
  YTMViewSetupCompletionFlags,
  YTMViewSetupCompletionFlagsNames,
  YTMViewStatus,
} from "~shared/types";
import CompanionServer from "./integrations/companion-server";
import CustomCSS from "./integrations/custom-css";
import DiscordPresence from "./integrations/discord-presence";
import EnhancedMediaService from "./integrations/enhanced-media-service";
import LastFM from "./integrations/last-fm";
import NowPlayingNotifications from "./integrations/notifications";
import VolumeRatio from "./integrations/volume-ratio";
import AutoUpdater from "./services/autoupdater";
import ConfigStore from "./services/configstore";
import IntegrationManager, {
  IntegrationManagerHook,
} from "./services/integrationmanager";
import ListenTogetherService from "./services/listentogether";
import {
  applyListenTogetherLayout,
  computeListenTogetherLayout,
} from "./services/listentogether/layout";
import MemoryStore from "./services/memorystore";
import PlayerStateStore from "./services/playerstatestore";
import ProtectedAPIManager from "./services/protectedapimanager";
import ProtocolManager, {
  extractYtmdProtocolUrl,
  isListenInviteProtocolUrl,
  MAX_YTMD_PROTOCOL_URL_LENGTH,
} from "./services/protocolmanager";
import { ServiceCollection } from "./services/servicecollection";
import { ServiceHost } from "./services/servicehost";
import ShortcutManager from "./services/shortcutmanager";
import StateManager from "./services/statemanager";
import TaskbarManager from "./services/taskbarmanager";
import WatchDog from "./services/watchdog";
import AppWindowManager from "./services/windowmanager";
import { AppView } from "./services/windowmanager/appview";
import YTMViewManager from "./services/ytmviewmanager";
import { exposeE2EContext, setupE2ENetworkMocks } from "./startup/e2e-mock";
import { handleSquirrelStartup } from "./startup/squirrel-firewall";
import { appendDisableFeatureSwitch, v1ConfigMigration } from "./util";
import { setupSafeStorageIpc } from "./windows/safe-storage-ipc";
import { createAppTray } from "./windows/tray";
import {
  createListenTogetherView,
  createMainView,
  createMainWindow,
  createUpdaterWindow,
  openOrFocusMiniplayerWindow,
  openOrFocusSettingsWindow,
  syncConfigAuthorizedSenders,
} from "./windows/window-factories";

// Squirrel shortcut creation/removal
// This is part of application installation/uninstallation process; close the app immediately.
handleSquirrelStartup();

// Chromium's Wayland Ozone backend is incompatible with Vulkan; disable Vulkan
// when running on a Wayland session so GPU initialization stays clean.
if (
  process.platform === "linux" &&
  (Boolean(process.env.WAYLAND_DISPLAY) ||
    process.env.XDG_SESSION_TYPE === "wayland" ||
    app.commandLine.getSwitchValue("ozone-platform") === "wayland")
) {
  appendDisableFeatureSwitch("Vulkan");
}

const serviceCollection = new ServiceCollection();
serviceCollection.addServices([
  WatchDog,
  ConfigStore,
  AppWindowManager,
  MemoryStore<MemoryStoreSchema>,
  AutoUpdater,
  StateManager,
  ProtectedAPIManager,
  PlayerStateStore,
  YTMViewManager,
  ListenTogetherService,
  ShortcutManager,
  TaskbarManager,
  ProtocolManager,
  // This will always go last as it depends on every service since it's an optional system and integrations can perform work with any service
  IntegrationManager,
]);
const serviceHost = new ServiceHost(serviceCollection);

const pendingEarlyProtocolUrls: string[] = [];

if (process.env.YTMD_TEST_USER_DATA_DIR) {
  app.setPath("userData", process.env.YTMD_TEST_USER_DATA_DIR);
}

const MAX_LOG_FILE_BYTES = 512 * 1024;

function pruneLogArtifacts(logFilePath: string | undefined, maxBytes: number) {
  if (!logFilePath) return;
  try {
    const dir = path.dirname(logFilePath);
    const base = path.basename(logFilePath);
    for (const entry of fs.readdirSync(dir)) {
      if (entry === base) continue;
      if (entry.endsWith(".old.log") || entry.startsWith(`${base}.`)) {
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    }
    if (
      fs.existsSync(logFilePath) &&
      fs.statSync(logFilePath).size > maxBytes
    ) {
      fs.truncateSync(logFilePath, 0);
    }
  } catch {
    // Ignore log pruning errors on startup
  }
}

const swallowBrokenPipe = (err: NodeJS.ErrnoException) => {
  if (err?.code === "EPIPE") return;
};
process.stdout?.on?.("error", swallowBrokenPipe);
process.stderr?.on?.("error", swallowBrokenPipe);

const configuredFileLevel = process.env.YTMD_LOG_LEVEL as
  | log.LevelOption
  | undefined;
log.transports.file.level = configuredFileLevel || "info";
log.transports.file.maxSize = MAX_LOG_FILE_BYTES;
log.transports.console.level = app.isPackaged
  ? false
  : configuredFileLevel || "info";
log.transports.file.format = "[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}";
pruneLogArtifacts(log.transports.file.getFile()?.path, MAX_LOG_FILE_BYTES);

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.exit(0);
} else {
  app.on("second-instance", (_, commandLine) => {
    // If the service host isn't initialized the app is still starting up
    if (!serviceHost.initialized) return;

    log.debug("Second instance");

    const windowManager = serviceHost.getService(AppWindowManager);
    if (windowManager.hasWindow("Miniplayer")) {
      log.debug("Closing miniplayer");
      // Main window will automatically show upon closure of the miniplayer
      windowManager.getWindow("Miniplayer").closeWindow();
    } else if (windowManager.hasWindow("Main")) {
      windowManager.getWindow("Main").showAndFocus();
    }

    const protocolUrl = extractYtmdProtocolUrl(commandLine);
    if (protocolUrl) {
      log.info("Second instance handling ytmd:// protocol URL", {
        url: redactInviteUrl(redactLogUrl(protocolUrl)),
      });
      void serviceHost
        .getService(ProtocolManager)
        .handleYTMDProtocol(protocolUrl);
    }
  });
}

log.info("Application launched", {
  version: app.getVersion(),
  isPackaged: app.isPackaged,
  platform: process.platform,
  arch: process.arch,
  electron: process.versions.electron,
  node: process.versions.node,
  logFile: log.transports.file.getFile()?.path ?? null,
});

// Application prerequisites before fully starting
app.enableSandbox();

// appMenu allows for some basic windows management, editMenu allow for copy and paste shortcuts on MacOS
const template: MenuItemConstructorOptions[] = [
  { role: "appMenu", label: "YTMDesktop" },
  { role: "editMenu" },
];
const builtMenu =
  process.platform === "darwin" ? Menu.buildFromTemplate(template) : null; // null for performance https://www.electronjs.org/docs/latest/tutorial/performance#8-call-menusetapplicationmenunull-when-you-do-not-need-a-default-menu
Menu.setApplicationMenu(builtMenu);

// At this stage the next lifecycle is PreInitialized
serviceHost.runNextLifecycle();
const integrationManager = serviceHost.getService(IntegrationManager);
integrationManager.on("enable-error", (integration, error) => {
  const dialogMessage =
    `The '${integration.name}' integration failed to be enabled and will be unavailable.\n\n` +
    `${error.stack}`;
  void dialog.showMessageBox({
    title: "Integration Error",
    message: "An integration could not be enabled",
    detail: dialogMessage,
    type: "warning",
    buttons: ["Okay"],
  });
});
integrationManager.createIntegrations([
  CompanionServer,
  DiscordPresence,
  LastFM,
  NowPlayingNotifications,
  VolumeRatio,
  CustomCSS,
  EnhancedMediaService,
]);
integrationManager.runHook(IntegrationManagerHook.AppBeforeReady);

let _tray: Tray;
let _trayContextMenu: Menu;

app.on("ready", async () => {
  log.info("Application ready");

  // At this stage the next lifecycle is Initialized
  serviceHost.runNextLifecycle();

  const configStore = serviceHost.getService(ConfigStore);
  const memoryStore = serviceHost.getService(MemoryStore<MemoryStoreSchema>);
  const autoUpdater = serviceHost.getService(AutoUpdater);
  const windowManager = serviceHost.getService(AppWindowManager);
  const ytmViewManager = serviceHost.getService(YTMViewManager);
  const stateManager = serviceHost.getService(StateManager);
  const playerStateStore = serviceHost.getService(PlayerStateStore);
  const protectedApiManager = serviceHost.getService(ProtectedAPIManager);
  const listenTogetherService = serviceHost.getService(ListenTogetherService);

  let mainViewRef: AppView | undefined;
  let listenTogetherViewRef: AppView | undefined;
  const syncConfigSenders = () => {
    syncConfigAuthorizedSenders({
      configStore,
      windowManager,
      ytmViewManager,
      mainView: mainViewRef,
      listenTogetherView: listenTogetherViewRef,
    });
  };

  //#region Updater Check
  const updaterWindow = createUpdaterWindow(
    windowManager,
    configStore,
    syncConfigSenders,
  );
  const autoUpdaterCallbacks = {
    checking: () => updaterWindow.webContents?.send("autoUpdater:checking"),
    available: () => updaterWindow.webContents?.send("autoUpdater:available"),
    notAvailable: () =>
      updaterWindow.webContents?.send("autoUpdater:not-available"),
    downloaded: () => updaterWindow.webContents?.send("autoUpdater:downloaded"),
    error: () => updaterWindow.webContents?.send("autoUpdater:error"),
  };
  autoUpdater.once("checking", autoUpdaterCallbacks.checking);
  autoUpdater.once("available", autoUpdaterCallbacks.available);
  autoUpdater.once("not-available", autoUpdaterCallbacks.notAvailable);
  autoUpdater.once("downloaded", autoUpdaterCallbacks.downloaded);
  autoUpdater.once("error", autoUpdaterCallbacks.error);
  if (process.env.YTMD_E2E_MODE !== "1") {
    if (
      !autoUpdater.isDisabled() &&
      (await autoUpdater.checkForUpdates(true))
    ) {
      autoUpdater.quitAndInstall();
      return;
    } else if (!app.isPackaged) {
      // Better visual feedback for the updater window when in development mode
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
    }
  }
  autoUpdater.off("checking", autoUpdaterCallbacks.checking);
  autoUpdater.off("available", autoUpdaterCallbacks.available);
  autoUpdater.off("not-available", autoUpdaterCallbacks.notAvailable);
  autoUpdater.off("downloaded", autoUpdaterCallbacks.downloaded);
  autoUpdater.off("error", autoUpdaterCallbacks.error);
  //#endregion

  // At this stage the next lifecycle is PostInitialized
  serviceHost.runNextLifecycle();

  void v1ConfigMigration(configStore);

  await setupSafeStorageIpc({
    memoryStore,
    windowManager,
    ytmViewManager,
  });

  //#region App IPC
  ipcMain.handle("app:getVersion", () => {
    return app.getVersion();
  });

  ipcMain.on("app:relaunch", () => {
    app.relaunch();
    app.quit();
  });
  //#endregion

  //#region Main Window
  const mainView = createMainView(configStore, ytmViewManager);
  mainViewRef = mainView;

  const mainWindow = createMainWindow(windowManager, configStore, mainView);
  const listenTogetherView = createListenTogetherView(configStore);
  listenTogetherViewRef = listenTogetherView;
  syncConfigSenders();

  let inHtmlFullscreen = false;
  const getListenTogetherLayout = () => {
    const windowWidth = mainWindow
      ._getElectronWindow()
      .getContentBounds().width;
    const panelOpen = listenTogetherService.getUIState().panelOpen;
    return computeListenTogetherLayout(
      windowWidth,
      panelOpen,
      inHtmlFullscreen,
    );
  };
  const syncListenTogetherLayout = () => {
    applyListenTogetherLayout(
      getListenTogetherLayout(),
      listenTogetherView,
      ytmViewManager.getView(),
    );
  };

  mainWindow.on("electronwindow-resize", () => {
    stateManager.updateState({
      windowBounds: mainWindow._getElectronWindow().getBounds(),
    });
    syncListenTogetherLayout();
  });
  mainWindow.on("electronwindow-move", () => {
    stateManager.updateState({
      windowBounds: mainWindow._getElectronWindow().getBounds(),
    });
  });
  mainWindow.on("electronwindow-maximize", () => {
    stateManager.updateState({
      windowMaximized: true,
    });
    syncListenTogetherLayout();
  });
  mainWindow.on("electronwindow-unmaximize", () => {
    stateManager.updateState({
      windowMaximized: false,
    });
    syncListenTogetherLayout();
  });
  mainWindow.on("recreated", syncConfigSenders);
  mainWindow.once("closed", syncConfigSenders);

  const syncListenTogetherAuthorizedSenders = () => {
    const senderIds = [
      mainWindow.webContents?.id,
      listenTogetherView._getElectronView()?.webContents.id,
    ].filter((id): id is number => typeof id === "number");
    listenTogetherService.setAuthorizedSenderIds(senderIds);
    syncConfigSenders();
  };
  listenTogetherView.on("recreated", () => {
    syncListenTogetherAuthorizedSenders();
    syncListenTogetherLayout();
  });
  listenTogetherService.on("panel-toggled", () => {
    syncListenTogetherLayout();
  });

  mainWindow.ipcOn("ytmView:switchFocus", (_event, context?: string) => {
    const layout = getListenTogetherLayout();
    if (
      layout.focusTarget === "listenTogether" ||
      (context === "listenTogether" && layout.listenTogetherVisible)
    ) {
      listenTogetherView.webContents?.focus();
    } else {
      ytmViewManager.getView()?.webContents?.focus();
    }
  });

  let allowHostQuitClose = false;
  let hostQuitConfirmPending = false;
  // This event is not called if the app is quitting
  // Do not put critical clean up code here
  mainWindow.on("electronwindow-close", (event) => {
    stateManager.updateState({
      windowBounds: mainWindow._getElectronWindow().getBounds(),
    });
    stateManager.updateState({
      windowMaximized: mainWindow._getElectronWindow().isMaximized(),
    });

    if (configStore.get("general.hideToTrayOnClose")) {
      event.preventDefault();
      mainWindow.hide();
      return;
    }

    if (allowHostQuitClose) {
      return;
    }

    const quitGuard = listenTogetherService.getHostQuitGuardInfo();
    if (quitGuard.shouldConfirm) {
      event.preventDefault();
      if (hostQuitConfirmPending) {
        return;
      }
      hostQuitConfirmPending = true;
      log.info("Listen Together Host quit guard triggered", {
        guestCount: quitGuard.guestCount,
      });
      const friendLabel = quitGuard.guestCount === 1 ? "friend" : "friends";
      void dialog
        .showMessageBox(mainWindow._getElectronWindow(), {
          type: "question",
          title: "Listen Together",
          message: `End Listen Together room for ${quitGuard.guestCount} ${friendLabel} and quit?`,
          buttons: ["Cancel", "End Room & Quit"],
          defaultId: 0,
          cancelId: 0,
        })
        .then(async (result) => {
          hostQuitConfirmPending = false;
          if (result.response === 1) {
            log.info(
              "Host confirmed ending Listen Together room and quitting",
              {
                guestCount: quitGuard.guestCount,
              },
            );
            allowHostQuitClose = true;
            await listenTogetherService.leaveRoom();
            mainWindow.closeWindow();
          } else {
            log.info(
              "Host cancelled quit confirmation; keeping Listen Together room open",
              { guestCount: quitGuard.guestCount },
            );
          }
        })
        .catch((err) => {
          hostQuitConfirmPending = false;
          log.warn("Listen Together Host quit confirmation dialog failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  });

  mainWindow.ipcOn("window:openSettings", () => {
    openOrFocusSettingsWindow({
      windowManager,
      configStore,
      mainWindow,
      onSendersChanged: syncConfigSenders,
    });
  });

  mainWindow.ipcOn("window:openMiniplayer", () => {
    openOrFocusMiniplayerWindow({
      windowManager,
      configStore,
      mainWindow,
      stateManager,
      playerStateStore,
      serviceHost,
      listenTogetherService,
      onSendersChanged: syncConfigSenders,
    });
  });

  mainWindow.ipcOn("ytmView:navigateDefault", () => {
    const ytmView = ytmViewManager.getView();
    if (ytmView) void ytmView.webContents?.loadURL("https://music.youtube.com/");
  });
  //#endregion

  // Late updater window closure to prevent Electron from emitting window-all-closed before creating the main window
  updaterWindow.destroyWindow();

  const trayHandles = createAppTray({
    configStore,
    mainWindow,
    windowManager,
    serviceHost,
  });
  _tray = trayHandles.tray;
  _trayContextMenu = trayHandles.trayContextMenu;

  // Wait for the main window to be ready
  await mainWindow.ready();

  // Attach events for the ytmviewmanager
  ytmViewManager.on("status-changed", async () => {
    mainView.webContents?.send("ytmView:statusChanged", ytmViewManager.status);
    if (ytmViewManager.status === YTMViewStatus.Ready) {
      await mainView.hide(true);
      if (ytmViewManager.hasError()) {
        const hookError = ytmViewManager.getError();
        const setupFlags = ytmViewManager.getSetupFlags();
        const setupFlagNames = YTMViewSetupCompletionFlagsNames.filter(
          (key) => key !== "LocationNotApplicable",
        );
        const setFlags = setupFlagNames.filter(
          (key) => (setupFlags & YTMViewSetupCompletionFlags[key]) !== 0,
        );
        const unsetFlags = setupFlagNames.filter(
          (key) => (setupFlags & YTMViewSetupCompletionFlags[key]) === 0,
        );

        const dialogMessage =
          `Features from YTMDesktop may not be present or function correctly\n\nThis usually means there's a bug and a bug report should be filed on the GitHub\n\nHook log:\n${setFlags.map((flag) => `    ${flag}... OK\n`).join("")}${unsetFlags.map((flag) => `    ${flag}... FAIL\n`).join("")}\n` +
          `${hookError?.stack}`;
        void dialog
          .showMessageBox({
            title: "Hook Error",
            message: "YTMDesktop could not hook YouTube Music",
            detail: dialogMessage,
            type: "warning",
            buttons: ["Copy to Clipboard and I understand", "I understand"],
          })
          .then((result) => {
            if (result.response === 0) {
              clipboard.writeText(`${dialogMessage}`);
            }
          });
      }
    } else {
      await mainView.show(true);
    }
  });

  function syncAllowedBinderWebContentsId(reason: "created" | "recreated") {
    const webContentsId = ytmViewManager.getView()?.webContents?.id ?? null;
    if (webContentsId === null) {
      log.warn(
        `protectedapi: ytmView ${reason} without a webContents ID; binder remains restricted`,
      );
    }
    protectedApiManager.setAllowedBinderWebContentsId(webContentsId);
  }

  const boundFullscreenViews = new WeakSet<AppView>();
  const bindYtmViewFullscreenListeners = (view: AppView | undefined) => {
    if (!view || boundFullscreenViews.has(view)) return;
    boundFullscreenViews.add(view);
    view.on("webcontents-enter-html-full-screen", () => {
      inHtmlFullscreen = true;
      syncListenTogetherLayout();
    });
    view.on("webcontents-leave-html-full-screen", () => {
      inHtmlFullscreen = false;
      syncListenTogetherLayout();
    });
  };

  ytmViewManager.on("view-recreated", async () => {
    syncAllowedBinderWebContentsId("recreated");
    syncConfigSenders();
    inHtmlFullscreen = false;
    bindYtmViewFullscreenListeners(ytmViewManager.getView());
    syncListenTogetherLayout();
    await mainView.show(true);
  });
  ytmViewManager.on("unresponsive", async () => {
    await mainView.show(true);
  });
  ytmViewManager.on("responsive", async () => {
    await mainView.hide(true);
  });
  ytmViewManager.on("load-errored", () => {
    mainView.webContents?.send("ytmView:loadError", ytmViewManager.loadError);
  });

  const coldStartArgUrl = extractYtmdProtocolUrl(process.argv);
  const coldStartUrls = [
    ...pendingEarlyProtocolUrls.splice(0),
    ...(coldStartArgUrl ? [coldStartArgUrl] : []),
  ];
  if (coldStartUrls.some((url) => isListenInviteProtocolUrl(url))) {
    memoryStore.set("listenTogetherPendingColdStart", true);
    log.info(
      "Cold-start Listen Together invite detected; setting listenTogetherPendingColdStart",
      { count: coldStartUrls.length },
    );
  }

  setupE2ENetworkMocks();

  // Initially create the YTM view and attach it
  ytmViewManager.createView();
  const ytmView = ytmViewManager.getView();
  syncAllowedBinderWebContentsId("created");
  if (ytmView) mainWindow.attachView(ytmView, 0);
  bindYtmViewFullscreenListeners(ytmView);

  mainWindow.attachView(listenTogetherView);
  syncListenTogetherAuthorizedSenders();
  syncListenTogetherLayout();

  exposeE2EContext({
    serviceHost,
    listenTogetherService,
    mainWindow,
    listenTogetherView,
    ytmViewManager,
  });

  if (coldStartUrls.length > 0) {
    log.info("Dispatching cold-start ytmd:// protocol URLs", {
      urls: coldStartUrls.map((u) => redactInviteUrl(redactLogUrl(u))),
    });
    const protocolManager = serviceHost.getService(ProtocolManager);
    for (const url of coldStartUrls) {
      void protocolManager.handleYTMDProtocol(url);
    }
  }

  // Hide the main view if it was recreated and the YTMView is in a ready state
  mainView.on("recreated", async () => {
    syncConfigSenders();
    await ytmViewManager.ready();
    await mainView.hide(true);
  });

  integrationManager.runHook(IntegrationManagerHook.AppReady);

  // Record current app version without fetching upstream changelog
  if (configStore.get("metadata.appVersion") !== app.getVersion()) {
    configStore.set("metadata.appVersion", app.getVersion());
  }
});

app.on("open-url", (event, url) => {
  if (
    typeof url !== "string" ||
    url.length === 0 ||
    url.length > MAX_YTMD_PROTOCOL_URL_LENGTH ||
    !url.toLowerCase().startsWith("ytmd://")
  ) {
    return;
  }

  event.preventDefault();
  const safeUrl = redactInviteUrl(redactLogUrl(url));
  if (serviceHost.initialized && ytmViewManagerReadyForProtocol()) {
    log.info("Handling open-url ytmd:// protocol link", { url: safeUrl });
    void serviceHost.getService(ProtocolManager).handleYTMDProtocol(url);
  } else {
    log.info("Queued early open-url ytmd:// protocol link before startup", {
      url: safeUrl,
    });
    pendingEarlyProtocolUrls.push(url);
  }
});

function ytmViewManagerReadyForProtocol(): boolean {
  try {
    return serviceHost.getService(YTMViewManager).getView() !== undefined;
  } catch {
    return false;
  }
}

// @ts-expect-error powerMonitor doesn't have the correct type here
powerMonitor.on("shutdown", (event: Electron.Event) => {
  event.preventDefault();
  const stateManager = serviceHost.getService(StateManager);
  stateManager.forceWrite();
  app.quit();
});
app.on("before-quit", () => {
  log.debug("Application going to quit");

  if (serviceHost.initialized) {
    try {
      serviceHost.getService(ListenTogetherService).cancelFriendProbesForQuit();
    } catch {
      // Ignore if ListenTogetherService is unavailable during shutdown
    }
  }

  const windowManager = serviceHost.getService(AppWindowManager);
  windowManager.forceWindowClosures();
});
app.on("quit", () => {
  log.debug("Application quit");

  // At this stage the next lifecycle is Terminated
  serviceHost.runNextLifecycle();
});
