import type { QueueTrackMeta } from "~shared/listentogether/protocol";
import {
  PLAYLIST_ID_RE,
  RESOLVE_TIMEOUT_MS,
  VIDEO_ID_RE,
  dispatchServiceRequest,
} from "../ytm-actions";
import {
  DISALLOWED_MUSIC_VIDEO_TYPES,
  extractAutoplayCandidatesFromNext,
  extractQueueCandidateFromResponse,
  extractTracksFromBrowse,
  extractTracksFromVisibleDom,
  readPlaylistTitleFromBrowse,
  readPlaylistTitleFromNext,
} from "./extractors";
import {
  getErrorMessage,
  type AdObserverTimers,
  type ListenTogetherResult,
  type SetupLogger,
} from "./types";

export interface InnertubeClientDeps {
  win: { ytcfg?: any; location?: { href?: string } };
  doc: {
    querySelector: Document["querySelector"];
    querySelectorAll: Document["querySelectorAll"];
    cookie?: string;
  };
  fetchImpl: typeof fetch;
  timers: AdObserverTimers;
  logger: SetupLogger;
  playerApi: {
    getPlayerResponse?: () => any;
  };
  withInternalServiceRequestBypass: (fn: () => void) => void;
}

export interface InnertubeClient {
  resolveVideoMeta(
    videoId: string,
  ): Promise<ListenTogetherResult<{ meta: QueueTrackMeta }>>;
  fetchAutoplayCandidates(
    videoId: string,
    limit?: number,
  ): Promise<ListenTogetherResult<{ candidates: QueueTrackMeta[] }>>;
  resolvePlaylistTracks(
    playlistId: string,
    limit?: number,
  ): Promise<ListenTogetherResult<{ tracks: QueueTrackMeta[]; title: string }>>;
}

/**
 * Creates the Innertube metadata, autoplay, and playlist resolution client for YTMView.
 */
export function createInnertubeClient(
  deps: InnertubeClientDeps,
): InnertubeClient {
  const { win, doc, fetchImpl, timers, logger, playerApi } = deps;

  function getInnertubeConfig(): {
    context: unknown;
    apiKey: string | null;
  } | null {
    const ytcfg = win.ytcfg;
    const context = ytcfg?.get?.("INNERTUBE_CONTEXT");
    if (!context) return null;
    const apiKey = ytcfg?.get?.("INNERTUBE_API_KEY");
    return {
      context,
      apiKey: typeof apiKey === "string" && apiKey ? apiKey : null,
    };
  }

  async function buildInnertubeHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    try {
      const rawCookie =
        typeof (doc as { cookie?: string }).cookie === "string"
          ? (doc as { cookie: string }).cookie
          : "";
      const match =
        /(?:^|;\s*)(?:__Secure-3PAPISID|SAPISID)=([^;]+)/.exec(rawCookie);
      const sapisid = match?.[1]?.trim();
      if (sapisid && globalThis.crypto?.subtle) {
        const ts = Math.floor(Date.now() / 1000);
        const origin = "https://music.youtube.com";
        const data = new TextEncoder().encode(`${ts} ${sapisid} ${origin}`);
        const hashBuf = await globalThis.crypto.subtle.digest("SHA-1", data);
        const hashHex = Array.from(new Uint8Array(hashBuf))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        headers["Authorization"] = `SAPISIDHASH ${ts}_${hashHex}`;
        headers["X-Origin"] = origin;
        headers["X-Goog-AuthUser"] = "0";
      }
    } catch {
      // Ignore cookie/crypto errors and fall back to unauthenticated headers
    }
    return headers;
  }

  async function resolveVideoMeta(
    videoId: string,
  ): Promise<ListenTogetherResult<{ meta: QueueTrackMeta }>> {
    try {
      if (!VIDEO_ID_RE.test(videoId)) {
        logger.warn?.(
          "[ListenTogether][YTMView] resolveVideoMeta failed: invalid videoId",
        );
        return { ok: false, error: "INVALID_VIDEO_ID" };
      }

      const cfg = getInnertubeConfig();
      if (cfg) {
        const controller = new AbortController();
        const timeout = timers.setTimeout(
          () => controller.abort(),
          RESOLVE_TIMEOUT_MS,
        );
        try {
          const url = `/youtubei/v1/music/get_queue?prettyPrint=false${
            cfg.apiKey ? `&key=${encodeURIComponent(cfg.apiKey)}` : ""
          }`;
          const res = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            signal: controller.signal,
            body: JSON.stringify({
              context: cfg.context,
              videoIds: [videoId],
            }),
          });
          if (!res.ok) {
            logger.warn?.(
              "[ListenTogether][YTMView] resolveVideoMeta HTTP error",
              { videoId, status: res.status },
            );
            return { ok: false, error: `HTTP_${res.status}` };
          }
          const data = await res.json();
          const meta = extractQueueCandidateFromResponse(data);
          if (!meta) {
            logger.warn?.(
              "[ListenTogether][YTMView] resolveVideoMeta rejected unavailable/live track",
              { videoId },
            );
            return { ok: false, error: "UNAVAILABLE_OR_LIVE" };
          }
          return { ok: true, meta };
        } finally {
          timers.clearTimeout(timeout);
        }
      }

      const serviceRes = await dispatchServiceRequest(
        {
          queueAddEndpoint: {
            queueTarget: {
              videoId,
            },
          },
        },
        {
          doc,
          timers,
          timeoutMs: RESOLVE_TIMEOUT_MS,
          wrapDispatch: deps.withInternalServiceRequestBypass,
        },
      );
      if (!serviceRes.ok) {
        if (serviceRes.error === "YTM_APP_NOT_FOUND") {
          logger.warn?.(
            "[ListenTogether][YTMView] resolveVideoMeta failed: ytmusic-app not found",
            { videoId },
          );
          return { ok: false, error: "YTM_APP_NOT_FOUND" };
        }
        if (serviceRes.error === "MISSING_AJAX_PROMISE") {
          logger.warn?.(
            "[ListenTogether][YTMView] resolveVideoMeta failed: missing ajaxPromise",
            { videoId },
          );
          return { ok: false, error: "MISSING_AJAX_PROMISE" };
        }
        const message =
          serviceRes.error === "RESOLVE_TIMEOUT"
            ? "RESOLVE_TIMEOUT"
            : getErrorMessage(serviceRes.cause);
        logger.warn?.("[ListenTogether][YTMView] resolveVideoMeta failed", {
          videoId,
          error: message,
        });
        return { ok: false, error: message };
      }

      const meta = extractQueueCandidateFromResponse(serviceRes.data?.data);
      if (!meta) {
        logger.warn?.(
          "[ListenTogether][YTMView] resolveVideoMeta rejected unavailable/live track",
          { videoId },
        );
        return { ok: false, error: "UNAVAILABLE_OR_LIVE" };
      }
      return { ok: true, meta };
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.("[ListenTogether][YTMView] resolveVideoMeta failed", {
        videoId,
        error: message,
      });
      return { ok: false, error: message };
    }
  }

  async function fetchAutoplayCandidates(
    videoId: string,
    limit: number = 5,
  ): Promise<ListenTogetherResult<{ candidates: QueueTrackMeta[] }>> {
    try {
      if (!VIDEO_ID_RE.test(videoId)) {
        logger.warn?.(
          "[ListenTogether][YTMView] fetchAutoplayCandidates failed: invalid videoId",
        );
        return { ok: false, error: "INVALID_VIDEO_ID" };
      }

      const currentResponse = playerApi.getPlayerResponse?.();
      if (currentResponse?.videoDetails?.videoId === videoId) {
        const musicVideoType = currentResponse.videoDetails.musicVideoType;
        if (
          typeof musicVideoType === "string" &&
          DISALLOWED_MUSIC_VIDEO_TYPES.has(musicVideoType)
        ) {
          logger.debug?.(
            "[ListenTogether][YTMView] Skipping autoplay candidates for disallowed musicVideoType",
            { videoId, musicVideoType },
          );
          return { ok: true, candidates: [] };
        }
      }

      const cfg = getInnertubeConfig();
      if (!cfg) {
        logger.warn?.(
          "[ListenTogether][YTMView] fetchAutoplayCandidates failed: missing INNERTUBE_CONTEXT",
          { videoId },
        );
        return { ok: false, error: "MISSING_INNERTUBE_CONFIG" };
      }

      const clampedLimit = Math.max(
        1,
        Math.min(5, Number.isFinite(limit) ? Math.floor(limit) : 5),
      );
      const controller = new AbortController();
      const timeout = timers.setTimeout(
        () => controller.abort(),
        RESOLVE_TIMEOUT_MS,
      );

      try {
        const url = `/youtubei/v1/next?prettyPrint=false${
          cfg.apiKey ? `&key=${encodeURIComponent(cfg.apiKey)}` : ""
        }`;
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          signal: controller.signal,
          body: JSON.stringify({
            context: cfg.context,
            playlistId: `RDAMVM${videoId}`,
            isAudioOnly: true,
          }),
        });
        if (!res.ok) {
          logger.warn?.(
            "[ListenTogether][YTMView] fetchAutoplayCandidates HTTP error",
            { videoId, status: res.status },
          );
          return { ok: false, error: `HTTP_${res.status}` };
        }
        const data = await res.json();
        const candidates = extractAutoplayCandidatesFromNext(
          data,
          clampedLimit,
        );
        return { ok: true, candidates };
      } finally {
        timers.clearTimeout(timeout);
      }
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.(
        "[ListenTogether][YTMView] fetchAutoplayCandidates failed",
        { videoId, error: message },
      );
      return { ok: false, error: message };
    }
  }

  async function resolvePlaylistTracks(
    playlistId: string,
    limit: number = 25,
  ): Promise<
    ListenTogetherResult<{ tracks: QueueTrackMeta[]; title: string }>
  > {
    try {
      const cleanId = typeof playlistId === "string" ? playlistId.trim() : "";
      if (!PLAYLIST_ID_RE.test(cleanId)) {
        logger.warn?.(
          "[ListenTogether][YTMView] resolvePlaylistTracks failed: invalid playlistId",
        );
        return { ok: false, error: "INVALID_PLAYLIST_ID" };
      }

      const cfg = getInnertubeConfig();
      if (!cfg) {
        logger.warn?.(
          "[ListenTogether][YTMView] resolvePlaylistTracks failed: missing INNERTUBE_CONTEXT",
          { playlistId: cleanId },
        );
        return { ok: false, error: "MISSING_INNERTUBE_CONFIG" };
      }

      const clampedLimit = Math.max(
        1,
        Math.min(25, Number.isFinite(limit) ? Math.floor(limit) : 25),
      );
      const controller = new AbortController();
      const timeout = timers.setTimeout(
        () => controller.abort(),
        RESOLVE_TIMEOUT_MS,
      );

      try {
        const authHeaders = await buildInnertubeHeaders();
        const isLikedMusic = cleanId === "LM" || cleanId === "VLLM";
        if (!isLikedMusic) {
          const url = `/youtubei/v1/next?prettyPrint=false${
            cfg.apiKey ? `&key=${encodeURIComponent(cfg.apiKey)}` : ""
          }`;
          const res = await fetchImpl(url, {
            method: "POST",
            headers: authHeaders,
            credentials: "same-origin",
            signal: controller.signal,
            body: JSON.stringify({
              context: cfg.context,
              playlistId: cleanId,
              isAudioOnly: true,
            }),
          });
          if (res.ok) {
            const data = await res.json();
            const tracks = extractAutoplayCandidatesFromNext(data, clampedLimit);
            if (tracks.length > 0) {
              const title = readPlaylistTitleFromNext(data, cleanId);
              return { ok: true, tracks, title };
            }
          } else {
            logger.warn?.(
              "[ListenTogether][YTMView] resolvePlaylistTracks /next HTTP error; trying browse fallback",
              { playlistId: cleanId, status: res.status },
            );
          }
        }

        const browseId = isLikedMusic
          ? "FEmusic_liked_videos"
          : cleanId.startsWith("VL")
            ? cleanId
            : `VL${cleanId}`;

        // Try YTM's authenticated internal yt-service-request first, required for private playlists like Liked Music
        const serviceRes = await dispatchServiceRequest(
          { browseEndpoint: { browseId } },
          { doc, timers, timeoutMs: RESOLVE_TIMEOUT_MS },
        );
        if (serviceRes.ok) {
          const payload = serviceRes.data?.data ?? serviceRes.data;
          const tracks = extractTracksFromBrowse(payload, clampedLimit);
          if (tracks.length > 0) {
            const title = isLikedMusic
              ? "Liked Music"
              : readPlaylistTitleFromBrowse(payload, cleanId);
            return { ok: true, tracks, title };
          }
        } else {
          logger.debug?.(
            "[ListenTogether][YTMView] yt-service-request browse fallback failed; trying fetch",
            {
              playlistId: cleanId,
              error:
                serviceRes.cause !== undefined
                  ? getErrorMessage(serviceRes.cause)
                  : serviceRes.error,
            },
          );
        }

        const browseUrl = `/youtubei/v1/browse?prettyPrint=false${
          cfg.apiKey ? `&key=${encodeURIComponent(cfg.apiKey)}` : ""
        }`;
        const browseRes = await fetchImpl(browseUrl, {
          method: "POST",
          headers: authHeaders,
          credentials: "same-origin",
          signal: controller.signal,
          body: JSON.stringify({
            context: cfg.context,
            browseId,
          }),
        });
        if (!browseRes.ok) {
          logger.warn?.(
            "[ListenTogether][YTMView] resolvePlaylistTracks /browse HTTP error",
            { playlistId: cleanId, browseId, status: browseRes.status },
          );
          if (isLikedMusic) {
            const domTracks = extractTracksFromVisibleDom(
              doc,
              win.location?.href,
              clampedLimit,
            );
            if (domTracks.length > 0) {
              return { ok: true, tracks: domTracks, title: "Liked Music" };
            }
          }
          return { ok: false, error: `HTTP_${browseRes.status}` };
        }
        const browseData = await browseRes.json();
        const tracks = extractTracksFromBrowse(browseData, clampedLimit);
        const title = isLikedMusic
          ? "Liked Music"
          : readPlaylistTitleFromBrowse(browseData, cleanId);
        return { ok: true, tracks, title };
      } finally {
        timers.clearTimeout(timeout);
      }
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn?.(
        "[ListenTogether][YTMView] resolvePlaylistTracks failed",
        { playlistId, error: message },
      );
      return { ok: false, error: message };
    }
  }

  return {
    resolveVideoMeta,
    fetchAutoplayCandidates,
    resolvePlaylistTracks,
  };
}
