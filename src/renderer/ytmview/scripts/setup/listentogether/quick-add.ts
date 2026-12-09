import { VIDEO_ID_RE } from "../ytm-actions";
import { extractQuickAddTargetFromRenderer } from "./extractors";
import {
  getErrorMessage,
  type AdObserverTimers,
  type LockState,
  type SetupLogger,
} from "./types";

const LT_BTN_ATTR = "data-lt-add-btn";
const LT_STYLE_ID = "lt-ytm-queue-btn-styles";
const PLUS_PATH_D = "M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z";
const CHECK_PATH_D = "M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z";

export interface QuickAddManagerDeps {
  doc: {
    querySelector: Document["querySelector"];
    querySelectorAll: Document["querySelectorAll"];
    createElement?: Document["createElement"];
    createElementNS?: Document["createElementNS"];
    head?: { appendChild?: (node: any) => any };
    body?: any;
    documentElement?: {
      setAttribute?: (k: string, v: string) => void;
      removeAttribute?: (k: string) => void;
    };
  };
  win: {
    addEventListener: Window["addEventListener"];
    removeEventListener?: Window["removeEventListener"];
    location?: { href?: string };
  };
  timers: AdObserverTimers;
  logger: SetupLogger;
  listenTogetherApi: {
    postMessage: (name: string, ...args: unknown[]) => void;
  };
  playerApi: {
    getPlayerResponse?: () => any;
  };
  getLockState: () => LockState;
}

export interface QuickAddManager {
  syncQueueButtons(): void;
  removeInjectedQueueButtons(): void;
  cleanup(): void;
}

function isOwnQuickAddNode(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as {
    hasAttribute?: (attr: string) => boolean;
    getAttribute?: (attr: string) => string | null;
    closest?: (sel: string) => unknown;
  };
  if (el.hasAttribute?.(LT_BTN_ATTR)) return true;
  const attr = el.getAttribute?.(LT_BTN_ATTR);
  if (attr !== null && attr !== undefined) return true;
  if (el.closest?.(`[${LT_BTN_ATTR}]`)) return true;
  return false;
}

function hasRelevantAddedNodes(records: MutationRecord[]): boolean {
  for (const record of records) {
    const addedNodes = record.addedNodes;
    if (!addedNodes || addedNodes.length === 0) continue;
    for (let i = 0; i < addedNodes.length; i++) {
      const node = addedNodes[i] as { nodeType?: number } | null;
      if (!node) continue;
      if (node.nodeType !== undefined && node.nodeType !== 1) continue;
      if (!isOwnQuickAddNode(node)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Injects and maintains Trusted-Types-safe Listen Together quick-add buttons across YTM surfaces.
 */
export function createQuickAddManager(
  deps: QuickAddManagerDeps,
): QuickAddManager {
  const { doc, win, timers, logger, listenTogetherApi, playerApi, getLockState } =
    deps;

  let domObserver: MutationObserver | null = null;
  let domSyncTimer: ReturnType<typeof setTimeout> | null = null;
  const activeResetTimers = new Set<ReturnType<typeof setTimeout>>();

  function clearElementChildren(el: any): void {
    if (typeof el.replaceChildren === "function") {
      el.replaceChildren();
      return;
    }
    while (el.firstChild && typeof el.removeChild === "function") {
      el.removeChild(el.firstChild);
    }
  }

  function createIconNode(added: boolean): any {
    if (typeof doc.createElementNS === "function") {
      const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("width", "16");
      svg.setAttribute("height", "16");
      svg.setAttribute("fill", "currentColor");
      svg.setAttribute("aria-hidden", "true");
      const iconPath = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      iconPath.setAttribute("d", added ? CHECK_PATH_D : PLUS_PATH_D);
      svg.appendChild(iconPath);
      return svg;
    }
    if (typeof doc.createElement === "function") {
      const glyph = doc.createElement("span");
      glyph.textContent = added ? "✓" : "+";
      return glyph;
    }
    return null;
  }

  function renderQuickAddButtonContent(
    btn: HTMLButtonElement,
    added: boolean,
    labelText?: string,
  ): void {
    clearElementChildren(btn);
    const icon = createIconNode(added);
    if (icon) {
      btn.appendChild(icon);
    }
    if (labelText && typeof doc.createElement === "function") {
      const labelSpan = doc.createElement("span");
      labelSpan.textContent = added ? "Added" : labelText;
      btn.appendChild(labelSpan);
    }
  }

  function ensureQuickAddStyles(): void {
    if (typeof doc.createElement !== "function" || !doc.head?.appendChild) {
      return;
    }
    if (doc.querySelector(`#${LT_STYLE_ID}`)) {
      return;
    }
    const styleEl = doc.createElement("style");
    styleEl.id = LT_STYLE_ID;
    styleEl.textContent = `
      button[${LT_BTN_ATTR}] {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        border: 1px solid rgba(255, 255, 255, 0.22);
        background: rgba(18, 18, 18, 0.86);
        color: #f1f1f1;
        cursor: pointer;
        padding: 0;
        transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.12s ease;
        flex-shrink: 0;
        font-family: "Roboto", "YouTube Sans", sans-serif;
        font-size: 12px;
        font-weight: 500;
      }
      button[${LT_BTN_ATTR}]:hover {
        background: rgba(244, 67, 54, 0.92);
        border-color: #f44336;
        color: #ffffff;
        transform: scale(1.04);
      }
      button[${LT_BTN_ATTR}].is-added {
        background: rgba(76, 175, 80, 0.92);
        border-color: #4caf50;
        color: #ffffff;
      }
      button[${LT_BTN_ATTR}="player-bar"] {
        width: 36px;
        height: 36px;
        border: none;
        background: transparent;
        color: var(--yt-spec-text-primary, #ffffff);
        border-radius: 50%;
        margin: 0 2px;
      }
      button[${LT_BTN_ATTR}="player-bar"]:hover {
        background: rgba(255, 255, 255, 0.1);
        border-color: transparent;
        color: #ffffff;
        transform: none;
      }
      button[${LT_BTN_ATTR}="player-bar"].is-added {
        background: rgba(76, 175, 80, 0.16);
        border-color: transparent;
        color: #4caf50;
      }
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar,
      html[data-ytmd-lt-mode="room"] #player-bar-background {
        background: linear-gradient(180deg, #102617 0%, #0b1910 100%) !important;
        box-shadow: inset 0 1px 0 rgba(76, 175, 80, 0.25) !important;
      }
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .right-controls,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .right-controls-buttons,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .right-controls-buttons::before,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .middle-controls-buttons,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .expand-button {
        background: transparent !important;
        background-color: transparent !important;
      }
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar ytmusic-player-expanding-menu {
        background: linear-gradient(180deg, #102617 0%, #0b1910 100%) !important;
        border-radius: 9999px;
      }
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar #play-pause-button,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .previous-button,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .next-button {
        color: #66bb6a !important;
      }
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .left-controls tp-yt-paper-icon-button,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .right-controls-buttons tp-yt-paper-icon-button,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar .time-info {
        color: #a5d6a7 !important;
      }
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar #progress-bar {
        --paper-slider-active-color: #4caf50 !important;
        --paper-slider-knob-color: #4caf50 !important;
      }
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar #progress-bar #primaryProgress,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar #progress-bar #sliderKnobInner,
      html[data-ytmd-lt-mode="room"] ytmusic-player-bar #progress-bar .slider-knob-inner {
        background-color: #4caf50 !important;
        border-color: #4caf50 !important;
      }
      button[${LT_BTN_ATTR}="row"] {
        position: relative;
        z-index: 10;
        width: 30px;
        height: 30px;
        border-radius: 50%;
        margin: 0 4px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.12s ease, background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.12s ease;
      }
      ytmusic-responsive-list-item-renderer:hover button[${LT_BTN_ATTR}="row"],
      ytmusic-responsive-list-item-renderer:focus-within button[${LT_BTN_ATTR}="row"],
      ytmusic-responsive-list-item-renderer button[${LT_BTN_ATTR}="row"].is-added,
      ytmusic-player-queue-item:hover button[${LT_BTN_ATTR}="row"],
      ytmusic-player-queue-item:focus-within button[${LT_BTN_ATTR}="row"],
      ytmusic-player-queue-item button[${LT_BTN_ATTR}="row"].is-added {
        opacity: 1;
        pointer-events: auto;
      }
      button[${LT_BTN_ATTR}="card"] {
        position: absolute;
        top: 8px;
        left: 8px;
        z-index: 6;
        width: 30px;
        height: 30px;
        border-radius: 50%;
        backdrop-filter: blur(4px);
      }
      button[${LT_BTN_ATTR}="playlist-header"] {
        position: relative;
        z-index: 2;
        flex-shrink: 0;
        height: 34px;
        padding: 0 14px;
        margin: 0 8px;
        border-radius: 17px;
      }
      button[${LT_BTN_ATTR}="sidebar"] {
        position: absolute;
        right: 44px;
        top: 50%;
        transform: translateY(-50%);
        z-index: 5;
        width: 26px;
        height: 26px;
        border-radius: 50%;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.12s ease, background-color 0.15s ease;
      }
      ytmusic-guide-entry-renderer:hover button[${LT_BTN_ATTR}="sidebar"],
      ytmusic-guide-entry-renderer:focus-within button[${LT_BTN_ATTR}="sidebar"],
      ytmusic-guide-entry-renderer button[${LT_BTN_ATTR}="sidebar"].is-added {
        opacity: 1;
        pointer-events: auto;
      }
      button[${LT_BTN_ATTR}="sidebar"]:hover {
        transform: translateY(-50%) scale(1.04);
      }
    `;
    doc.head.appendChild(styleEl);
  }

  function createQuickAddButton(
    variant: "player-bar" | "card" | "row" | "playlist-header" | "sidebar",
    title: string,
    onActivate: () => void,
    labelText?: string,
  ): HTMLButtonElement | null {
    if (typeof doc.createElement !== "function") return null;
    const btn = doc.createElement("button") as HTMLButtonElement;
    btn.type = "button";
    btn.setAttribute(LT_BTN_ATTR, variant);
    btn.setAttribute("title", title);
    btn.setAttribute("aria-label", title);
    renderQuickAddButtonContent(btn, false, labelText);

    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    const isolatePointer = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      if ("stopImmediatePropagation" in event) {
        (
          event as Event & { stopImmediatePropagation?: () => void }
        ).stopImmediatePropagation?.();
      }
    };
    btn.addEventListener("pointerdown", isolatePointer);
    btn.addEventListener("mousedown", isolatePointer);
    btn.addEventListener("click", (event: Event) => {
      isolatePointer(event);
      onActivate();
      btn.classList?.add("is-added");
      renderQuickAddButtonContent(btn, true, labelText);
      if (resetTimer !== null) {
        timers.clearTimeout(resetTimer);
        activeResetTimers.delete(resetTimer);
      }
      resetTimer = timers.setTimeout(() => {
        if (resetTimer !== null) {
          activeResetTimers.delete(resetTimer);
          resetTimer = null;
        }
        btn.classList?.remove("is-added");
        renderQuickAddButtonContent(btn, false, labelText);
      }, 1500);
      activeResetTimers.add(resetTimer);
    });
    return btn;
  }

  function removeInjectedQueueButtons(): void {
    if (domSyncTimer !== null) {
      timers.clearTimeout(domSyncTimer);
      domSyncTimer = null;
    }
    for (const timerId of activeResetTimers) {
      timers.clearTimeout(timerId);
    }
    activeResetTimers.clear();
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    doc.querySelectorAll?.(`[${LT_BTN_ATTR}]`)?.forEach((el) => {
      (el as { remove?: () => void }).remove?.();
    });
    if (!getLockState().locked) {
      const styleEl = doc.querySelector?.(`#${LT_STYLE_ID}`) as
        | { remove?: () => void }
        | null;
      styleEl?.remove?.();
      doc.documentElement?.removeAttribute?.("data-ytmd-lt-mode");
    }
  }

  function syncPlayerBarQueueButton(): void {
    const playerBar =
      doc.querySelector?.("ytmusic-app-layout>ytmusic-player-bar") ??
      doc.querySelector?.("ytmusic-player-bar");
    if (!playerBar) return;
    if (playerBar.querySelector?.(`[${LT_BTN_ATTR}="player-bar"]`)) return;

    const mount =
      playerBar.querySelector?.(".middle-controls-buttons") ??
      playerBar.querySelector?.(".right-controls-buttons") ??
      playerBar;
    const btn = createQuickAddButton(
      "player-bar",
      "Add current song to Room Queue",
      () => {
        const videoId =
          playerApi.getPlayerResponse?.()?.videoDetails?.videoId ?? "";
        if (typeof videoId === "string" && VIDEO_ID_RE.test(videoId)) {
          listenTogetherApi.postMessage("quickAddTrack", { videoId });
        }
      },
    );
    if (!btn) return;
    const menuEl = mount.querySelector?.("ytmusic-menu-renderer, .menu-button");
    if (menuEl && typeof mount.insertBefore === "function") {
      mount.insertBefore(btn, menuEl);
    } else {
      mount.appendChild?.(btn);
    }
  }

  function syncRendererButtons(
    selector: string,
    variant: "card" | "row" | "playlist-header" | "sidebar",
    resolveMount: (host: Element) => Element | null,
    insertBeforeMenu: boolean,
    labelText?: string,
  ): void {
    const nodes = doc.querySelectorAll?.(selector);
    if (!nodes) return;
    const locationHref = win.location?.href;
    nodes.forEach((node) => {
      if (node.querySelector?.(`[${LT_BTN_ATTR}="${variant}"]`)) return;
      const target = extractQuickAddTargetFromRenderer(node, locationHref);
      if (!target) return;

      const mount = resolveMount(node);
      if (!mount) return;
      const btn = createQuickAddButton(
        variant,
        target.kind === "playlist"
          ? "Add playlist to Room Queue"
          : "Add song to Room Queue",
        () => {
          const latestTarget =
            extractQuickAddTargetFromRenderer(node, win.location?.href) ??
            target;
          if (latestTarget.kind === "playlist") {
            listenTogetherApi.postMessage("quickAddPlaylist", {
              playlistId: latestTarget.playlistId,
            });
          } else {
            listenTogetherApi.postMessage("quickAddTrack", {
              videoId: latestTarget.videoId,
            });
          }
        },
        labelText,
      );
      if (!btn) return;
      if (insertBeforeMenu) {
        const menuEl = mount.querySelector?.("ytmusic-menu-renderer");
        if (menuEl && typeof mount.insertBefore === "function") {
          mount.insertBefore(btn, menuEl);
          return;
        }
      }
      mount.appendChild?.(btn);
    });
  }

  function syncQueueButtons(): void {
    const lockState = getLockState();
    if (!lockState.locked) {
      removeInjectedQueueButtons();
      return;
    }
    if (typeof doc.createElement !== "function") {
      return;
    }
    const runSafely = (surface: string, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        logger.warn?.(
          `[ListenTogether][YTMView] Failed injecting queue button for ${surface}`,
          { error: getErrorMessage(err) },
        );
      }
    };
    runSafely("styles", ensureQuickAddStyles);
    if (!lockState.canAddSongs) {
      removeInjectedQueueButtons();
      return;
    }
    runSafely("player-bar", syncPlayerBarQueueButton);
    runSafely("cards", () =>
      syncRendererButtons(
        "ytmusic-two-row-item-renderer, ytmusic-card-shelf-renderer",
        "card",
        (el) =>
          el.querySelector?.(
            ".image-wrapper, .thumbnail-container, ytmusic-thumbnail-renderer",
          ) ?? el,
        false,
      ),
    );
    runSafely("rows", () =>
      syncRendererButtons(
        "ytmusic-responsive-list-item-renderer, ytmusic-player-queue-item",
        "row",
        (el) => el,
        true,
      ),
    );
    runSafely("playlist-header", () =>
      syncRendererButtons(
        "ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer, ytmusic-editable-playlist-detail-header-renderer",
        "playlist-header",
        (el) =>
          el.querySelector?.(
            ".actions-container, #top-level-buttons, .top-level-buttons",
          ) ?? el,
        true,
        "Add to Room",
      ),
    );
    runSafely("sidebar", () =>
      syncRendererButtons(
        "ytmusic-guide-entry-renderer",
        "sidebar",
        (el) => el.querySelector?.("tp-yt-paper-item, #entry") ?? el,
        false,
      ),
    );

    if (!domObserver && typeof MutationObserver !== "undefined" && doc.body) {
      domObserver = new MutationObserver((records) => {
        const current = getLockState();
        if (!current.locked || !current.canAddSongs) return;
        if (!hasRelevantAddedNodes(records)) return;
        if (domSyncTimer !== null) return;
        domSyncTimer = timers.setTimeout(() => {
          domSyncTimer = null;
          syncQueueButtons();
        }, 150);
      });
      domObserver.observe(doc.body, { childList: true, subtree: true });
    }
  }

  const onYtNavigateFinish = () => {
    const lockState = getLockState();
    if (lockState.locked && lockState.canAddSongs) {
      syncQueueButtons();
    }
  };
  win.addEventListener("yt-navigate-finish", onYtNavigateFinish);

  return {
    syncQueueButtons,
    removeInjectedQueueButtons,
    cleanup: () => {
      win.removeEventListener?.("yt-navigate-finish", onYtNavigateFinish);
      removeInjectedQueueButtons();
    },
  };
}
