import { app, net, session } from "electron";
import type ListenTogetherService from "../services/listentogether";
import type { ServiceHost } from "../services/servicehost";
import type { AppView } from "../services/windowmanager/appview";
import type { AppWindow } from "../services/windowmanager/appwindow";
import type YTMViewManager from "../services/ytmviewmanager";

const E2E_TRANSPARENT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const E2E_MOCK_YTM_HTML =
  "<!doctype html><html><head><title>YouTube Music (E2E Mock)</title></head><body><ytmusic-app></ytmusic-app></body></html>";

function installE2ENetworkMock(ses: Electron.Session): void {
  ses.protocol.handle("https", (request) => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === "music.youtube.com" ||
      host === "www.youtube.com" ||
      host === "youtube.com" ||
      host === "m.youtube.com"
    ) {
      if (
        parsed.pathname.startsWith("/youtubei/") ||
        parsed.pathname.startsWith("/api/")
      ) {
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(E2E_MOCK_YTM_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (
      host === "youtubei.googleapis.com" ||
      host.endsWith(".googleapis.com")
    ) {
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (
      host === "i.ytimg.com" ||
      host.endsWith(".ytimg.com") ||
      host === "lh3.googleusercontent.com" ||
      host.endsWith(".ggpht.com")
    ) {
      return new Response(E2E_TRANSPARENT_PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (
      host.endsWith(".googlevideo.com") ||
      host === "accounts.google.com" ||
      host === "consent.youtube.com" ||
      host.endsWith(".doubleclick.net") ||
      host.endsWith(".googlesyndication.com") ||
      host.endsWith(".google-analytics.com")
    ) {
      return new Response(null, { status: 204 });
    }
    return net.fetch(request, { bypassCustomProtocolHandlers: true });
  });
}

/** Installs offline HTTPS protocol mocks for Playwright E2E runs (`YTMD_E2E_MODE=1`). */
export function setupE2ENetworkMocks(): void {
  if (process.env.YTMD_E2E_MODE !== "1") return;
  installE2ENetworkMock(session.defaultSession);
  installE2ENetworkMock(
    session.fromPartition(
      app.isPackaged ? "persist:ytmview" : "persist:ytmview-dev",
    ),
  );
}

/** Exposes deterministic main-process E2E inspection handles when `YTMD_E2E_MODE=1`. */
export function exposeE2EContext(ctx: {
  serviceHost: ServiceHost;
  listenTogetherService: ListenTogetherService;
  mainWindow: AppWindow<"Browser">;
  listenTogetherView: AppView;
  ytmViewManager: YTMViewManager;
}): void {
  if (process.env.YTMD_E2E_MODE !== "1") return;
  (globalThis as Record<string, unknown>).__ytmdE2E = ctx;
}
