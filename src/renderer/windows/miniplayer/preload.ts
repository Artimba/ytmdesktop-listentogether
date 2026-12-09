// See the Electron documentation for details on how to use preload scripts:
// https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts

import { contextBridge, ipcRenderer } from "electron";
import { WindowsEventArguments } from "~shared/types";
import { createListenTogetherBridge } from "../../preload/listen-together";

contextBridge.exposeInMainWorld("ytmd", {
  minimizeWindow: () => ipcRenderer.send("windowControls:minimize"),
  maximizeWindow: () => ipcRenderer.send("windowControls:maximize"),
  restoreWindow: () => ipcRenderer.send("windowControls:restore"),
  closeWindow: () => ipcRenderer.send("windowControls:close"),
  setAlwaysOnTopWindow: (alwaysOnTop: boolean) =>
    ipcRenderer.send("windowControls:setAlwaysOnTop", alwaysOnTop),
  handleWindowEvents: (callback: (args: WindowsEventArguments) => void) =>
    ipcRenderer.on(
      "windowControls:stateChanged",
      (event: Electron.IpcRendererEvent, args: WindowsEventArguments) => {
        callback(args);
      },
    ),
  requestWindowState: () => ipcRenderer.send("windowControls:requestState"),

  playerStore: {
    getState: async () => {
      return await ipcRenderer.invoke("playerStateStore:getState");
    },
    handleStateChanged: (callback: (state: unknown) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: unknown,
      ) => {
        callback(state);
      };
      ipcRenderer.on("playerStateStore:stateChanged", listener);
      return () => {
        ipcRenderer.off("playerStateStore:stateChanged", listener);
      };
    },
    handleProgressChanged: (
      callback: (payload: {
        videoProgress: number;
        progressCapturedAtMs: number;
        videoId: string | null;
      }) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: {
          videoProgress: number;
          progressCapturedAtMs: number;
          videoId: string | null;
        },
      ) => {
        callback(payload);
      };
      ipcRenderer.on("playerStateStore:progressChanged", listener);
      return () => {
        ipcRenderer.off("playerStateStore:progressChanged", listener);
      };
    },
  },
  executeCommandInYTMView: (command: string, ...args: unknown[]) => {
    ipcRenderer.send("remoteControl:execute", command, ...args);
  },

  listenTogether: createListenTogetherBridge(),

  isWayland: () => {
    // Vite overwrites "process.env" calls
    const runtimeProcess = process;
    return (
      runtimeProcess.platform === "linux" &&
      (!!runtimeProcess.env.WAYLAND_DISPLAY ||
        runtimeProcess.env.XDG_SESSION_TYPE === "wayland")
    );
  },
});
