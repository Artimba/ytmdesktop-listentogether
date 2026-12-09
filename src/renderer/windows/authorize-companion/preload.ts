// See the Electron documentation for details on how to use preload scripts:
// https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts

import { contextBridge, ipcRenderer } from "electron";
import { WindowsEventArguments } from "~shared/types";

const requestId = process.argv[process.argv.length - 1];

let initDataPromise: Promise<{ appName: string; code: string }> | null = null;
function getInitData(): Promise<{ appName: string; code: string }> {
  if (!initDataPromise) {
    initDataPromise = ipcRenderer.invoke(`companionAuthorization:init:${requestId}`);
  }
  return initDataPromise;
}

contextBridge.exposeInMainWorld("ytmd", {
  sendResult: (result: boolean) => ipcRenderer.send(`companionAuthorization:result:${requestId}`, result),
  getAppName: async () => (await getInitData()).appName,
  getCode: async () => (await getInitData()).code,
  minimizeWindow: () => ipcRenderer.send(`companionWindow:minimize:${requestId}`),
  maximizeWindow: () => ipcRenderer.send(`companionWindow:maximize:${requestId}`),
  restoreWindow: () => ipcRenderer.send(`companionWindow:restore:${requestId}`),
  closeWindow: () => ipcRenderer.send(`companionWindow:close:${requestId}`),
  handleWindowEvents: (callback: (event: Electron.IpcRendererEvent, args: WindowsEventArguments) => void) =>
    ipcRenderer.on(`companionWindow:stateChanged:${requestId}`, callback)
});
