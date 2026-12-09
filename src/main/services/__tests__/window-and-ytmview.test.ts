import EventEmitter from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockBrowserWindows,
  mockBaseWindows,
  mockApp,
  mockSession,
  mockShell,
  mockDialog,
  mockMenu,
  mockAppViews,
} = vi.hoisted(() => {
  const { EventEmitter: EE } = require("node:events");
  const browserWins: any[] = [];
  const baseWins: any[] = [];
  const views: any[] = [];

  class FakeWebContents extends EE {
    public id = 101;
    public send = vi.fn();
    public executeJavaScript = vi.fn(async () => {});
    public setZoomFactor = vi.fn();
    public getZoomFactor = vi.fn(() => 1);
    public setWindowOpenHandler = vi.fn();
    public isDestroyed = vi.fn(() => false);
    public ipc = Object.assign(new EE(), {
      handle: vi.fn(),
      removeHandler: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    });
  }

  class FakeAppView extends EE {
    public view = {
      webContents: new FakeWebContents(),
      setBounds: vi.fn(),
    };
    public get webContents() {
      return this.view.webContents;
    }
    public isDestroyed = false;
    public ready = vi.fn(async () => {});
    public destroy = vi.fn();
    public setBounds = vi.fn();
    public getBounds = vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 }));
    public ipcSend = vi.fn();
    public ipcHandle = vi.fn();
    public ipcOn = vi.fn();
    constructor(public name: string, public opts: any) {
      super();
      views.push(this);
    }
  }

  let permCheckHandler: any = null;
  let permReqHandler: any = null;
  const fakeSession = {
    fromPartition: vi.fn(() => ({
      setPermissionCheckHandler: vi.fn((fn: any) => {
        permCheckHandler = fn;
      }),
      setPermissionRequestHandler: vi.fn((fn: any) => {
        permReqHandler = fn;
      }),
      webRequest: { onBeforeSendHeaders: vi.fn() },
    })),
    getPermCheckHandler: () => permCheckHandler,
    getPermReqHandler: () => permReqHandler,
  };

  return {
    mockBrowserWindows: browserWins,
    mockBaseWindows: baseWins,
    mockAppViews: views,
    FakeAppView,
    mockApp: {
      isPackaged: false,
      getPath: vi.fn(() => "/tmp/ytmd"),
      getAppPath: vi.fn(() => "/app"),
      getVersion: vi.fn(() => "2.1.0"),
      isReady: vi.fn(() => true),
      whenReady: vi.fn(async () => {}),
    },
    mockSession: fakeSession,
    mockShell: { openExternal: vi.fn() },
    mockDialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
    mockMenu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  };
});

vi.mock("electron", () => ({
  app: mockApp,
  BaseWindow: class extends EventEmitter {
    constructor(_opts: any) {
      super();
      Object.assign(this, {
        contentView: { addChildView: vi.fn(), removeChildView: vi.fn(), children: [] },
        show: vi.fn(),
        hide: vi.fn(),
        focus: vi.fn(),
        minimize: vi.fn(),
        maximize: vi.fn(),
        unmaximize: vi.fn(),
        isMaximized: vi.fn(() => false),
        isMinimized: vi.fn(() => false),
        isFullScreen: vi.fn(() => false),
        isAlwaysOnTop: vi.fn(() => false),
        isVisible: vi.fn(() => true),
        isDestroyed: vi.fn(() => false),
        close: vi.fn(),
        destroy: vi.fn(),
        getBounds: vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 })),
        setBounds: vi.fn(),
        getContentBounds: vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 })),
        getSize: vi.fn(() => [800, 600]),
        getContentSize: vi.fn(() => [800, 600]),
        setThumbarButtons: vi.fn(),
        setProgressBar: vi.fn(),
        setTitle: vi.fn(),
        setMenu: vi.fn(),
        removeMenu: vi.fn(),
      });
      mockBaseWindows.push(this);
    }
  },
  WebContentsView: class extends EventEmitter {
    constructor(_opts: any) {
      super();
      const wc = Object.assign(new (require("node:events").EventEmitter)(), {
        send: vi.fn(),
        loadURL: vi.fn(),
        loadFile: vi.fn(),
        openDevTools: vi.fn(),
        ipc: { once: vi.fn() },
      });
      Object.assign(this, {
        webContents: wc,
        getBounds: vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 })),
        setBounds: vi.fn(),
        setVisible: vi.fn(),
      });
    }
  },
  BrowserWindow: class extends EventEmitter {
    constructor(opts: any) {
      super();
      const wc = Object.assign(new (require("node:events").EventEmitter)(), {
        id: 101,
        send: vi.fn(),
        openDevTools: vi.fn(),
        executeJavaScript: vi.fn(async () => {}),
        setZoomFactor: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
        setWindowOpenHandler: vi.fn(),
        isDestroyed: vi.fn(() => false),
        ipc: Object.assign(new (require("node:events").EventEmitter)(), {
          handle: vi.fn(),
          removeHandler: vi.fn(),
          on: vi.fn(),
          removeListener: vi.fn(),
        }),
      });
      Object.assign(this, {
        webContents: wc,
        contentView: { addChildView: vi.fn(), removeChildView: vi.fn(), children: [] },
        loadURL: vi.fn(),
        loadFile: vi.fn(),
        show: vi.fn(),
        hide: vi.fn(),
        focus: vi.fn(),
        minimize: vi.fn(),
        maximize: vi.fn(),
        unmaximize: vi.fn(),
        isMaximized: vi.fn(() => false),
        isMinimized: vi.fn(() => false),
        isFullScreen: vi.fn(() => false),
        isAlwaysOnTop: vi.fn(() => false),
        isVisible: vi.fn(() => true),
        isDestroyed: vi.fn(() => false),
        close: vi.fn(),
        destroy: vi.fn(),
        getBounds: vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 })),
        setBounds: vi.fn(),
        getSize: vi.fn(() => [800, 600]),
        getContentSize: vi.fn(() => [800, 600]),
        setThumbarButtons: vi.fn(),
        setProgressBar: vi.fn(),
        setTitle: vi.fn(),
        setMenu: vi.fn(),
        removeMenu: vi.fn(),
        opts,
      });
      mockBrowserWindows.push(this);
    }
  },
  session: mockSession,
  shell: mockShell,
  dialog: mockDialog,
  Menu: mockMenu,
}));

vi.mock("electron-log", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { AppWindow } from "../windowmanager/appwindow";
import { AppView } from "../windowmanager/appview";
import AppWindowManager from "../windowmanager";
import YTMViewManager from "../ytmviewmanager";
import ConfigStore from "../configstore";
import StateManager from "../statemanager";
import MemoryStore from "../memorystore";
import { ServiceHost } from "../servicehost";

describe("AppWindow & YTMViewManager", () => {
  beforeEach(() => {
    mockBrowserWindows.length = 0;
    mockBaseWindows.length = 0;
    mockAppViews.length = 0;
    vi.clearAllMocks();
  });

  it("AppWindow validates options, manages views, window state, IPC, and closure", () => {
    const fakeManager = {
      destroyWindow: vi.fn(),
    } as unknown as AppWindowManager;

    expect(
      () =>
        new AppWindow("Browser", fakeManager, {
          name: "bad",
          autoRecreate: false,
          electronOptions: {},
          waitForViews: false,
          url: "https://a.com",
          file: "/a.html",
        }),
    ).toThrow(/Only one of 'url' or 'file'/i);

    const win = new AppWindow("Browser", fakeManager, {
      name: "Settings",
      autoRecreate: false,
      electronOptions: {},
      waitForViews: false,
      windowState: { maximized: true },
      url: "https://settings.local",
    });

    const bw = mockBrowserWindows[0];
    expect(bw.loadURL).toHaveBeenCalledWith("https://settings.local");
    expect(win.webContents).toBe(bw.webContents);

    // Emit ready-to-show -> shows and maximizes window
    bw.emit("ready-to-show");
    expect(bw.maximize).toHaveBeenCalled();

    // Window events proxy through
    const resized = vi.fn();
    const moved = vi.fn();
    const maxed = vi.fn();
    const unmaxed = vi.fn();
    win.on("electronwindow-resize", resized);
    win.on("electronwindow-move", moved);
    win.on("electronwindow-maximize", maxed);
    win.on("electronwindow-unmaximize", unmaxed);

    bw.emit("resize");
    bw.emit("move");
    bw.emit("maximize");
    bw.emit("unmaximize");
    expect(resized).toHaveBeenCalledTimes(1);
    expect(moved).toHaveBeenCalledTimes(1);
    expect(maxed).toHaveBeenCalledTimes(1);
    expect(unmaxed).toHaveBeenCalledTimes(1);

    // State/IPC helpers
    win.ipcBroadcast("test:ev", 1, 2);
    expect(bw.webContents.send).toHaveBeenCalledWith("test:ev", 1, 2);

    win.setThumbarButtons([]);
    win.setProgressBar(0.5);
    expect(bw.setProgressBar).toHaveBeenCalledWith(0.5, undefined);

    win.destroyWindow();
    expect(bw.destroy).toHaveBeenCalled();
    expect(() => win.closeWindow()).toThrow(/destroyed/i);
  });

  it("AppWindow Base throws on webContents access and supports forceWindowClosure", () => {
    const fakeManager = {
      destroyWindow: vi.fn(),
    } as unknown as AppWindowManager;

    const baseWin = new AppWindow("Base", fakeManager, {
      name: "Main",
      autoRecreate: true,
      electronOptions: {},
      waitForViews: true,
    });
    expect(() => baseWin.webContents).toThrow(/does not contain a webContents/i);

    const bw = mockBaseWindows[0];
    baseWin.forceWindowClosure();
    const ev = { preventDefault: vi.fn() };
    bw.emit("close", ev);
    expect(ev.preventDefault).not.toHaveBeenCalled();
  });

  it("YTMViewManager initializes, registers permission handlers, and updates zoom", () => {
    let appearanceCb: ((n: any) => void) | null = null;
    const configStore = {
      get: vi.fn((k: string) => {
        if (k === "appearance.zoom") return 100;
        if (k === "playback.continueWhereYouLeftOff") return false;
        return null;
      }),
      onDidChange: vi.fn((_k: string, cb: any) => {
        appearanceCb = cb;
      }),
    };
    const stateManager = { updateState: vi.fn() };
    const memoryStore = { get: vi.fn(() => false), set: vi.fn() };
    const windowManager = { hasWindow: vi.fn(() => false) };

    const mgr = new YTMViewManager();
    mgr[ServiceHost.INJECT]({
      getService: (svc: any) => {
        if (svc === ConfigStore) return configStore;
        if (svc === StateManager) return stateManager;
        if (svc === MemoryStore) return memoryStore;
        if (svc === AppWindowManager) return windowManager;
        return null;
      },
    } as unknown as ServiceHost);

    mgr.onPreInitialized();
    mgr.onInitialized();
    expect(mgr.isInitialized()).toBe(true);
    expect(() => mgr.onInitialized()).toThrow(/already initialized/i);
    mgr.onPostInitialized();
    mgr.onTerminated();

    // Verify permission handlers deny non-matching webContents and non-fullscreen
    const permCheck = mockSession.getPermCheckHandler();
    const permReq = mockSession.getPermReqHandler();
    expect(permCheck({}, "notifications")).toBe(false);
    const reqCb = vi.fn();
    permReq({}, "notifications", reqCb);
    expect(reqCb).toHaveBeenCalledWith(false);

    // Zoom callback safely handles null view
    appearanceCb!({ zoom: 120 });
    expect(mgr.getView()).toBeUndefined();
    expect(AppView).toBeDefined();
  });

  it("AppWindow and AppView ready() use event promises without leaks, preserve progressBar === 0, and guard detachView", async () => {
    const fakeManager = {
      destroyWindow: vi.fn(),
    } as unknown as AppWindowManager;

    // AppWindow.ready() resolves on ready-to-show and cleans up listeners
    const win = new AppWindow("Browser", fakeManager, {
      name: "ReadyWin",
      autoRecreate: true,
      electronOptions: {},
      waitForViews: true,
      url: "https://ready.local",
    });
    const bw1 = mockBrowserWindows[0];
    const readyPromise = win.ready();
    expect(win.listenerCount("ready")).toBe(1);
    expect(win.listenerCount("closed")).toBe(1);
    bw1.emit("ready-to-show");
    await expect(readyPromise).resolves.toBeUndefined();
    expect(win.listenerCount("ready")).toBe(0);
    expect(win.listenerCount("closed")).toBe(0);
    // Calling ready() when already ready returns immediately without adding listeners
    await expect(win.ready()).resolves.toBeUndefined();
    expect(win.listenerCount("ready")).toBe(0);

    // progressBar === 0 is preserved across window recreation
    win.setProgressBar(0);
    expect(bw1.setProgressBar).toHaveBeenCalledWith(0, undefined);
    bw1.emit("closed"); // unexpected close with autoRecreate: true
    const bw2 = mockBrowserWindows[1];
    expect(bw2).toBeDefined();
    expect(bw2.setProgressBar).toHaveBeenCalledWith(0, undefined);

    // ready() rejects when closed before becoming ready, and rejects immediately if destroyed
    const win2 = new AppWindow("Browser", fakeManager, {
      name: "FailWin",
      autoRecreate: false,
      electronOptions: {},
      waitForViews: true,
      url: "https://fail.local",
    });
    const failReady = win2.ready();
    win2.destroyWindow();
    await expect(failReady).rejects.toThrow(/closed before becoming ready/i);
    expect(win2.listenerCount("ready")).toBe(0);
    expect(win2.listenerCount("closed")).toBe(0);
    await expect(win2.ready()).rejects.toThrow(/destroyed before becoming ready/i);

    // AppView.ready() resolves on dom-ready, rejects on closed, and cleans up listeners
    const viewA = new AppView({
      name: "main-view",
      autoRecreate: false,
      viewState: {},
      electronOptions: {},
      url: "https://music.youtube.com",
    });
    const viewReady = viewA.ready();
    expect(viewA.listenerCount("ready")).toBe(1);
    expect(viewA.listenerCount("closed")).toBe(1);
    viewA.webContents!.emit("dom-ready");
    await expect(viewReady).resolves.toBeUndefined();
    expect(viewA.listenerCount("ready")).toBe(0);
    expect(viewA.listenerCount("closed")).toBe(0);
    await expect(viewA.ready()).resolves.toBeUndefined();

    // AppWindow.detachView ignores unattached or mismatched view instances with same name
    const baseWin = new AppWindow("Base", fakeManager, {
      name: "HostBase",
      autoRecreate: false,
      electronOptions: {},
      waitForViews: false,
    });
    const fakeSameNameView = new AppView({
      name: "main-view",
      autoRecreate: false,
      viewState: {},
      electronOptions: {},
    });
    const detachSpy = vi.spyOn(fakeSameNameView, "_detachFromWindow");
    baseWin.attachView(viewA);
    baseWin.detachView(fakeSameNameView);
    expect(detachSpy).not.toHaveBeenCalled();
    expect(viewA.getParentWindow()).toBe(baseWin);
    baseWin.detachView(viewA);
    expect(viewA.getParentWindow()).toBeNull();

    // AppView closed before ready rejects and subsequent ready() throws destroyed
    const viewB = new AppView({
      name: "closing-view",
      autoRecreate: false,
      viewState: {},
      electronOptions: {},
    });
    const viewBReady = viewB.ready();
    viewB.webContents!.emit("render-process-gone");
    await expect(viewBReady).rejects.toThrow(/closed before becoming ready/i);
    expect(viewB.listenerCount("ready")).toBe(0);
    expect(viewB.listenerCount("closed")).toBe(0);
    await expect(viewB.ready()).rejects.toThrow(/destroyed before becoming ready/i);
  });
});
