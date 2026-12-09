import path from "node:path";
import { app, Menu, nativeTheme, Tray } from "electron";
import log from "electron-log";
import { TrayIconStyle } from "~shared/store/schema";
import type ConfigStore from "../services/configstore";
import ProtectedAPIManager from "../services/protectedapimanager";
import type { ServiceHost } from "../services/servicehost";
import type AppWindowManager from "../services/windowmanager";
import type { AppWindow } from "../services/windowmanager/appwindow";

function trayIconFileName(style: TrayIconStyle): string {
  if (process.platform === "win32") return "tray.ico";
  if (process.platform === "darwin") return "trayTemplate.png";

  let color: "white" | "black";
  if (style === TrayIconStyle.White) {
    color = "white";
  } else if (style === TrayIconStyle.Black) {
    color = "black";
  } else {
    color = nativeTheme.shouldUseDarkColors ? "white" : "black";
  }
  return `ytmd_${color}.png`;
}

/**
 * Creates the system tray icon, context menu, and native theme listener.
 */
export function createAppTray(deps: {
  configStore: ConfigStore;
  mainWindow: AppWindow<"Browser">;
  windowManager: AppWindowManager;
  serviceHost: ServiceHost;
}): { tray: Tray; trayContextMenu: Menu } {
  const { configStore, mainWindow, windowManager, serviceHost } = deps;

  function getTrayIconPath(): string {
    const style = configStore.get("appearance").trayIconStyle;
    const iconsDir = app.isPackaged
      ? process.resourcesPath
      : path.join(app.getAppPath(), "src/assets/icons");
    return path.join(iconsDir, trayIconFileName(style));
  }

  const tray = new Tray(getTrayIconPath());
  const setTrayIcon = () => {
    tray.setImage(getTrayIconPath());
  };

  const trayContextMenu = Menu.buildFromTemplate([
    {
      label: "YTMDesktop",
      type: "normal",
      enabled: false,
    },
    {
      type: "separator",
    },
    {
      label: "Show/Hide Window",
      type: "normal",
      click: () => {
        if (windowManager.hasWindow("Miniplayer")) {
          windowManager.getWindow("Miniplayer").closeWindow();
          // Closing the miniplayer automatically shows and focuses the mainWindow so we don't need to continue
          return;
        }

        if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow.showAndFocus();
        }
      },
    },
    {
      label: "Play/Pause",
      type: "normal",
      click: async () => {
        const remoteControlApi = serviceHost
          .getService(ProtectedAPIManager)
          .createOrGetAPI("RemoteControl");
        remoteControlApi.postMessage("execute", "playPause");
      },
    },
    {
      label: "Previous",
      type: "normal",
      click: async () => {
        const remoteControlApi = serviceHost
          .getService(ProtectedAPIManager)
          .createOrGetAPI("RemoteControl");
        remoteControlApi.postMessage("execute", "previous");
      },
    },
    {
      label: "Next",
      type: "normal",
      click: async () => {
        const remoteControlApi = serviceHost
          .getService(ProtectedAPIManager)
          .createOrGetAPI("RemoteControl");
        remoteControlApi.postMessage("execute", "next");
      },
    },
    {
      type: "separator",
    },
    {
      label: "Quit",
      type: "normal",
      click: () => {
        app.quit();
      },
    },
  ]);

  tray.setToolTip("YTMDesktop");
  tray.setContextMenu(trayContextMenu);
  tray.on("click", () => {
    mainWindow.showAndFocus();
  });

  nativeTheme.on("updated", setTrayIcon);

  log.info("Created tray icon");
  return { tray, trayContextMenu };
}
