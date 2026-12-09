export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{2,128}$/;
export const THUMBNAIL_URL_RE =
  /^https:\/\/(i\d*\.ytimg\.com|lh\d+\.googleusercontent\.com|yt\d+\.(ggpht|googleusercontent)\.com)\//;
export const RESOLVE_TIMEOUT_MS = 8000;

export interface ServiceRequestTimers {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface DispatchServiceRequestOptions {
  target?: { dispatchEvent?: (event: Event) => boolean } | null;
  doc?: { querySelector?: (selector: string) => any } | null;
  timeoutMs?: number;
  timers?: ServiceRequestTimers;
  awaitResponse?: boolean;
  wrapDispatch?: (fn: () => void) => void;
}

export type DispatchServiceRequestResult<T = any> =
  | { ok: true; data: T }
  | {
      ok: false;
      error:
        | "YTM_APP_NOT_FOUND"
        | "MISSING_AJAX_PROMISE"
        | "RESOLVE_TIMEOUT"
        | "REQUEST_FAILED";
      cause?: unknown;
    };

export interface DispatchOpenPopupOptions {
  dispatchTarget?: { dispatchEvent?: (event: Event) => boolean } | null;
  anchorElement?: unknown;
  doc?: { querySelector?: (selector: string) => any } | null;
  uniqueId?: string;
}

/**
 * Returns the default YouTube `hqdefault.jpg` thumbnail URL for a video ID.
 */
export function defaultThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

/**
 * Normalizes and validates a thumbnail URL against known YouTube CDN origins.
 */
export function sanitizeThumbnailUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  let trimmed = url.trim();
  if (trimmed.startsWith("//")) {
    trimmed = `https:${trimmed}`;
  }
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  if (!THUMBNAIL_URL_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Selects the highest-resolution valid thumbnail URL from a YTM thumbnail container.
 */
export function pickBestThumbnailUrl(thumbnailObj: unknown): string | null {
  if (!thumbnailObj || typeof thumbnailObj !== "object") return null;
  const thumbnails = (
    thumbnailObj as {
      thumbnails?: Array<{ url?: unknown; width?: unknown; height?: unknown }>;
    }
  ).thumbnails;
  if (!Array.isArray(thumbnails)) return null;

  let bestUrl: string | null = null;
  let bestScore = -1;
  for (const thumb of thumbnails) {
    const candidate = sanitizeThumbnailUrl(thumb?.url);
    if (!candidate) continue;
    const width = typeof thumb.width === "number" ? thumb.width : 0;
    const height = typeof thumb.height === "number" ? thumb.height : 0;
    const score = width * height;
    if (score >= bestScore) {
      bestScore = score;
      bestUrl = candidate;
    }
  }
  return bestUrl;
}

/**
 * Unwraps nested YTM queue item wrappers into the underlying `playlistPanelVideoRenderer`.
 */
export function unwrapPlaylistPanelVideoRenderer(
  item: unknown,
): Record<string, unknown> | null {
  if (!item || typeof item !== "object") return null;
  const obj = item as Record<string, unknown>;

  if (obj.content && typeof obj.content === "object") {
    return unwrapPlaylistPanelVideoRenderer(obj.content);
  }

  if (
    obj.playlistPanelVideoWrapperRenderer &&
    typeof obj.playlistPanelVideoWrapperRenderer === "object"
  ) {
    const wrapper = obj.playlistPanelVideoWrapperRenderer as {
      primaryRenderer?: unknown;
    };
    if (wrapper.primaryRenderer) {
      return unwrapPlaylistPanelVideoRenderer(wrapper.primaryRenderer);
    }
  }

  if (
    obj.playlistPanelVideoRenderer &&
    typeof obj.playlistPanelVideoRenderer === "object"
  ) {
    return obj.playlistPanelVideoRenderer as Record<string, unknown>;
  }

  if (typeof obj.videoId === "string") {
    return obj;
  }

  return null;
}

/**
 * Dispatches a `yt-service-request` action on `ytmusic-app` (or a specified target)
 * and awaits its `ajaxPromise` with a bounded timeout when `awaitResponse !== false`.
 */
export async function dispatchServiceRequest<T = any>(
  endpoint: Record<string, unknown>,
  options?: DispatchServiceRequestOptions,
): Promise<DispatchServiceRequestResult<T>> {
  const docRef =
    options?.doc ?? (typeof document !== "undefined" ? document : null);
  const target =
    options?.target !== undefined
      ? options.target
      : (docRef?.querySelector?.("ytmusic-app") as
          | { dispatchEvent?: (event: Event) => boolean }
          | null
          | undefined);

  if (
    !target ||
    typeof target.dispatchEvent !== "function" ||
    typeof CustomEvent === "undefined"
  ) {
    return { ok: false, error: "YTM_APP_NOT_FOUND" };
  }

  const returnValue: Array<{ ajaxPromise?: Promise<T> }> = [];
  const doDispatch = () => {
    target.dispatchEvent!(
      new CustomEvent("yt-action", {
        bubbles: true,
        cancelable: false,
        composed: true,
        detail: {
          actionName: "yt-service-request",
          args: [target, endpoint],
          optionalAction: false,
          returnValue,
        },
      }),
    );
  };

  if (options?.wrapDispatch) {
    options.wrapDispatch(doDispatch);
  } else {
    doDispatch();
  }

  if (options?.awaitResponse === false) {
    return { ok: true, data: undefined as T };
  }

  const ajaxPromise = returnValue[0]?.ajaxPromise;
  if (!ajaxPromise || typeof ajaxPromise.then !== "function") {
    return { ok: false, error: "MISSING_AJAX_PROMISE" };
  }

  const timers = options?.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const timeoutMs = options?.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  try {
    const response = await Promise.race([
      ajaxPromise,
      new Promise<never>((_, reject) => {
        timeoutId = timers.setTimeout(
          () => reject(new Error("RESOLVE_TIMEOUT")),
          timeoutMs,
        );
      }),
    ]);
    return { ok: true, data: response };
  } catch (err) {
    if (err instanceof Error && err.message === "RESOLVE_TIMEOUT") {
      return { ok: false, error: "RESOLVE_TIMEOUT", cause: err };
    }
    return { ok: false, error: "REQUEST_FAILED", cause: err };
  } finally {
    if (timeoutId !== null) {
      timers.clearTimeout(timeoutId);
      timeoutId = null;
    }
  }
}

/**
 * Dispatches a `yt-open-popup-action` event for dialogs, dropdowns, and toasts.
 */
export function dispatchOpenPopup(
  popup: Record<string, unknown>,
  popupType: "DIALOG" | "DROPDOWN" | "TOAST",
  options?: DispatchOpenPopupOptions,
): boolean {
  const docRef =
    options?.doc ?? (typeof document !== "undefined" ? document : null);
  const ytApp = docRef?.querySelector?.("ytmusic-app") as
    | { dispatchEvent?: (event: Event) => boolean }
    | null
    | undefined;
  const dispatchTarget =
    options?.dispatchTarget !== undefined ? options.dispatchTarget : ytApp;
  const anchorElement =
    options?.anchorElement !== undefined ? options.anchorElement : dispatchTarget;

  if (
    !dispatchTarget ||
    typeof dispatchTarget.dispatchEvent !== "function" ||
    typeof CustomEvent === "undefined"
  ) {
    return false;
  }

  const openPopupAction: Record<string, unknown> = {
    popup,
    popupType,
  };
  if (options?.uniqueId !== undefined) {
    openPopupAction.uniqueId = options.uniqueId;
  }

  return dispatchTarget.dispatchEvent(
    new CustomEvent("yt-action", {
      bubbles: true,
      cancelable: false,
      composed: true,
      detail: {
        actionName: "yt-open-popup-action",
        args: [{ openPopupAction }, anchorElement],
        optionalAction: false,
        returnValue: [],
      },
    }),
  );
}

/**
 * Dispatches a `yt-close-popups-action` event on `target` (or `ytmusic-app`).
 */
export function dispatchClosePopups(
  popups: string[] = ["ytmusic-menu-popup-renderer"],
  target?: { dispatchEvent?: (event: Event) => boolean } | null,
): boolean {
  const dispatchTarget =
    target !== undefined
      ? target
      : typeof document !== "undefined"
        ? (document.querySelector("ytmusic-app") as {
            dispatchEvent?: (event: Event) => boolean;
          } | null)
        : null;

  if (
    !dispatchTarget ||
    typeof dispatchTarget.dispatchEvent !== "function" ||
    typeof CustomEvent === "undefined"
  ) {
    return false;
  }

  return dispatchTarget.dispatchEvent(
    new CustomEvent("yt-action", {
      bubbles: true,
      cancelable: false,
      composed: true,
      detail: {
        actionName: "yt-close-popups-action",
        args: [popups],
        optionalAction: false,
        returnValue: [],
      },
    }),
  );
}

/**
 * Reads the current track's like status from `ytmStore` state, checking
 * per-video overrides first and falling back to the player overlay renderer.
 */
export function getYtmLikeStatus(
  state: any,
  videoId?: string | null,
): string | null {
  try {
    if (videoId && state?.likeStatus?.videos?.[videoId]) {
      return state.likeStatus.videos[videoId];
    }

    const overlayRenderer =
      state?.playerPage?.playerOverlay?.playerOverlayRenderer;
    if (!overlayRenderer) {
      return "INDIFFERENT";
    }

    if (overlayRenderer.actions) {
      return (
        overlayRenderer.actions[0]?.likeButtonRenderer?.likeStatus ??
        "INDIFFERENT"
      );
    }

    if (overlayRenderer.videoActionBar) {
      const viewModel =
        overlayRenderer.videoActionBar.videoActionBarViewModel?.buttons?.[0]
          ?.buttonViewModel?.segmentedLikeDislikeButtonViewModel;
      return (
        viewModel?.likeButtonViewModel?.likeButtonViewModel?.likeStatusEntity
          ?.likeStatus ?? "INDIFFERENT"
      );
    }

    return "INDIFFERENT";
  } catch (err) {
    console.error("[ytmd-err(getYtmLikeStatus)]", err);
    return null;
  }
}

/**
 * Resolves the Innertube endpoint needed to toggle `LIKE` or `DISLIKE` for the current track.
 */
export function resolveLikeToggleEndpoint(
  state: any,
  videoId: string | undefined | null,
  targetStatus: "LIKE" | "DISLIKE",
): Record<string, unknown> | null {
  const overlayRenderer =
    state?.playerPage?.playerOverlay?.playerOverlayRenderer;
  if (!overlayRenderer) return null;

  let serviceEndpoint: Record<string, unknown> | null = null;
  let toggledServiceEndpoint: Record<string, unknown> | null = null;

  if (overlayRenderer.actions) {
    const likeRenderer = overlayRenderer.actions[0]?.likeButtonRenderer;
    const endpoints = likeRenderer?.serviceEndpoints;
    if (Array.isArray(endpoints)) {
      for (const endpoint of endpoints) {
        if (endpoint?.likeEndpoint?.status === targetStatus) {
          serviceEndpoint = endpoint;
        } else if (endpoint?.likeEndpoint?.status === "INDIFFERENT") {
          toggledServiceEndpoint = endpoint;
        }
      }
    }
  } else if (overlayRenderer.videoActionBar) {
    const segmented =
      overlayRenderer.videoActionBar.videoActionBarViewModel?.buttons?.[0]
        ?.buttonViewModel?.segmentedLikeDislikeButtonViewModel;
    const toggleButtonViewModel =
      targetStatus === "LIKE"
        ? segmented?.likeButtonViewModel?.likeButtonViewModel
            ?.toggleButtonViewModel?.toggleButtonViewModel
        : segmented?.dislikeButtonViewModel?.dislikeButtonViewModel
            ?.toggleButtonViewModel?.toggleButtonViewModel;
    serviceEndpoint =
      toggleButtonViewModel?.defaultButtonViewModel?.buttonViewModel?.onTap
        ?.innertubeCommand ?? null;
    toggledServiceEndpoint =
      toggleButtonViewModel?.toggledButtonViewModel?.buttonViewModel?.onTap
        ?.innertubeCommand ?? null;
  }

  const currentStatus = getYtmLikeStatus(state, videoId) ?? "INDIFFERENT";
  return currentStatus === targetStatus
    ? toggledServiceEndpoint
    : serviceEndpoint;
}
