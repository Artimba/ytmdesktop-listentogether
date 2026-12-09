import type { QueueTrackMeta } from "~shared/listentogether/protocol";
import { getYTMTextRun } from "../../utils";
import {
  PLAYLIST_ID_RE,
  VIDEO_ID_RE,
  defaultThumbnailUrl,
  pickBestThumbnailUrl,
  sanitizeThumbnailUrl,
  unwrapPlaylistPanelVideoRenderer,
} from "../ytm-actions";
import type { QuickAddTarget } from "./types";

export const UNAVAILABLE_PLAYABILITY_STATUSES = new Set([
  "UNPLAYABLE",
  "LOGIN_REQUIRED",
  "ERROR",
  "CONTENT_CHECK_REQUIRED",
  "AGE_VERIFICATION_REQUIRED",
]);

export const DISALLOWED_MUSIC_VIDEO_TYPES = new Set([
  "MUSIC_VIDEO_TYPE_PODCAST_EPISODE",
  "MUSIC_VIDEO_TYPE_PRIVATELY_OWNED_TRACK",
]);

/**
 * Parses YouTube Music duration strings (`M:SS` or `H:MM:SS`) into positive integer seconds.
 */
export function parseDurationTextToSec(text: string): number | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const parts = trimmed.split(":");
  if (parts.length < 2 || parts.length > 3) return null;

  const nums: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!/^\d+$/.test(part)) return null;
    const val = Number(part);
    if (!Number.isSafeInteger(val) || val < 0) return null;
    if (i > 0 && val >= 60) return null;
    nums.push(val);
  }

  const totalSec =
    nums.length === 2
      ? nums[0] * 60 + nums[1]
      : nums[0] * 3600 + nums[1] * 60 + nums[2];

  if (!Number.isSafeInteger(totalSec) || totalSec <= 0) {
    return null;
  }

  return totalSec;
}

function readTextField(field: unknown): string {
  if (!field || typeof field !== "object") return "";
  const obj = field as {
    simpleText?: unknown;
    runs?: Array<{ text?: string }>;
  };
  if (typeof obj.simpleText === "string") {
    return obj.simpleText;
  }
  if (Array.isArray(obj.runs)) {
    return getYTMTextRun(
      obj.runs.filter(
        (run): run is { text: string } =>
          Boolean(run) && typeof run.text === "string",
      ),
    );
  }
  return "";
}

function readAuthorText(renderer: Record<string, unknown>): string {
  const shortText = readTextField(renderer.shortBylineText).trim();
  if (shortText) {
    return shortText.slice(0, 120);
  }

  const longByline = renderer.longBylineText as
    | { runs?: Array<{ text?: string }>; simpleText?: string }
    | undefined;
  if (longByline && Array.isArray(longByline.runs)) {
    const authorRuns: { text: string }[] = [];
    for (const run of longByline.runs) {
      if (!run || typeof run.text !== "string") continue;
      if (run.text.includes("•")) break;
      authorRuns.push({ text: run.text });
    }
    const joined = getYTMTextRun(authorRuns).trim();
    if (joined) {
      return joined.slice(0, 120);
    }
  }

  const shortFallback = readTextField(renderer.subtitle).trim();
  if (shortFallback) {
    return shortFallback.slice(0, 120);
  }

  if (typeof renderer.author === "string" && renderer.author.trim()) {
    return renderer.author.trim().slice(0, 120);
  }

  const videoDetails = renderer.videoDetails as
    | { author?: unknown }
    | undefined;
  if (typeof videoDetails?.author === "string" && videoDetails.author.trim()) {
    return videoDetails.author.trim().slice(0, 120);
  }

  return readTextField(renderer.longBylineText).trim().slice(0, 120);
}

function hasLiveBadge(renderer: Record<string, unknown>): boolean {
  const badges = renderer.badges;
  if (!Array.isArray(badges)) return false;
  for (const badge of badges) {
    if (!badge || typeof badge !== "object") continue;
    const b = badge as Record<string, unknown>;
    if (b.liveBadgeRenderer) return true;
    const inlineBadge = b.musicInlineBadgeRenderer as
      | { icon?: { iconType?: string } }
      | undefined;
    if (inlineBadge?.icon?.iconType === "LIVE") return true;
  }
  return false;
}

function readMusicVideoType(renderer: Record<string, unknown>): string | null {
  const nav = renderer.navigationEndpoint as
    | {
        watchEndpoint?: {
          watchEndpointMusicSupportedConfigs?: {
            watchEndpointMusicConfig?: { musicVideoType?: unknown };
          };
        };
      }
    | undefined;
  const type =
    nav?.watchEndpoint?.watchEndpointMusicSupportedConfigs
      ?.watchEndpointMusicConfig?.musicVideoType;
  return typeof type === "string" ? type : null;
}

function extractRendererMeta(
  renderer: Record<string, unknown>,
  options: { requireMusicAudioOrVideo?: boolean } = {},
): QueueTrackMeta | null {
  if (
    renderer.isLive === true ||
    renderer.unplayableText ||
    hasLiveBadge(renderer)
  ) {
    return null;
  }

  const videoId =
    typeof renderer.videoId === "string" ? renderer.videoId.trim() : "";
  if (!VIDEO_ID_RE.test(videoId)) {
    return null;
  }

  if (options.requireMusicAudioOrVideo) {
    const musicVideoType = readMusicVideoType(renderer);
    if (musicVideoType && DISALLOWED_MUSIC_VIDEO_TYPES.has(musicVideoType)) {
      return null;
    }
  }

  const title = readTextField(renderer.title).trim().slice(0, 200);
  if (!title) {
    return null;
  }

  const lengthText = readTextField(renderer.lengthText);
  let durationSec = parseDurationTextToSec(lengthText);
  if (durationSec === null && renderer.lengthSeconds !== undefined) {
    const parsedSeconds = Number(renderer.lengthSeconds);
    if (Number.isInteger(parsedSeconds) && parsedSeconds >= 1) {
      durationSec = parsedSeconds;
    }
  }
  if (durationSec === null || durationSec < 1) {
    return null;
  }

  const author = readAuthorText(renderer);
  const thumbnailUrl =
    pickBestThumbnailUrl(renderer.thumbnail) ?? defaultThumbnailUrl(videoId);

  return {
    videoId,
    title,
    author,
    durationSec,
    thumbnailUrl,
  };
}

/**
 * Extracts a sanitized `QueueTrackMeta` candidate from a `/youtubei/v1/music/get_queue`
 * or `queueAddEndpoint` response payload, unwrapping wrappers and rejecting live/unplayable tracks.
 */
export function extractQueueCandidateFromResponse(
  data: unknown,
): QueueTrackMeta | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;

  const playabilityStatus = (
    obj.playabilityStatus as { status?: unknown } | undefined
  )?.status;
  if (
    typeof playabilityStatus === "string" &&
    UNAVAILABLE_PLAYABILITY_STATUSES.has(playabilityStatus)
  ) {
    return null;
  }

  if (Array.isArray(obj.queueDatas)) {
    for (const queueItem of obj.queueDatas) {
      const renderer = unwrapPlaylistPanelVideoRenderer(queueItem);
      if (!renderer) continue;
      const meta = extractRendererMeta(renderer);
      if (meta) return meta;
    }
    return null;
  }

  const renderer = unwrapPlaylistPanelVideoRenderer(obj);
  if (!renderer) return null;
  return extractRendererMeta(renderer);
}

/**
 * Extracts sanitized autoplay `QueueTrackMeta` candidates from a `/youtubei/v1/next` response.
 */
export function extractAutoplayCandidatesFromNext(
  data: unknown,
  limit: number,
): QueueTrackMeta[] {
  if (!data || typeof data !== "object") return [];
  const maxItems = Number.isFinite(limit) ? Math.floor(limit) : 0;
  if (maxItems <= 0) return [];

  const obj = data as any;
  const rawContents: unknown[] | undefined =
    obj?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
      ?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents ??
    obj?.continuationContents?.playlistPanelContinuation?.contents ??
    obj?.playlistPanelRenderer?.contents ??
    (Array.isArray(obj?.contents) ? obj.contents : undefined);

  if (!Array.isArray(rawContents)) return [];

  const candidates: QueueTrackMeta[] = [];
  const seenIds = new Set<string>();

  for (const item of rawContents) {
    if (candidates.length >= maxItems) break;
    const renderer = unwrapPlaylistPanelVideoRenderer(item);
    if (!renderer) continue;
    const meta = extractRendererMeta(renderer, {
      requireMusicAudioOrVideo: true,
    });
    if (!meta || seenIds.has(meta.videoId)) continue;
    seenIds.add(meta.videoId);
    candidates.push(meta);
  }

  return candidates;
}

/**
 * Extracts a Listen Together track or playlist target from a YouTube Music navigation endpoint.
 */
export function extractQuickAddTargetFromEndpoint(
  endpoint: unknown,
  preferPlaylist = false,
): QuickAddTarget | null {
  if (!endpoint || typeof endpoint !== "object") return null;
  const ep = endpoint as {
    watchEndpoint?: { videoId?: unknown; playlistId?: unknown };
    watchPlaylistEndpoint?: { playlistId?: unknown };
  };

  const wpPlaylist = ep.watchPlaylistEndpoint?.playlistId;
  const watchPlaylist = ep.watchEndpoint?.playlistId;
  const playlistId =
    typeof wpPlaylist === "string" && PLAYLIST_ID_RE.test(wpPlaylist.trim())
      ? wpPlaylist.trim()
      : typeof watchPlaylist === "string" &&
          PLAYLIST_ID_RE.test(watchPlaylist.trim())
        ? watchPlaylist.trim()
        : null;

  if (preferPlaylist && playlistId) {
    return { kind: "playlist", playlistId };
  }

  if (
    typeof ep.watchEndpoint?.videoId === "string" &&
    VIDEO_ID_RE.test(ep.watchEndpoint.videoId)
  ) {
    return { kind: "track", videoId: ep.watchEndpoint.videoId };
  }

  if (playlistId) {
    return { kind: "playlist", playlistId };
  }

  return null;
}

/**
 * Extracts a track or playlist target from a YTM card, list row, or playlist header element.
 */
export function extractQuickAddTargetFromRenderer(
  el: unknown,
  locationHref?: string,
): QuickAddTarget | null {
  if (!el || typeof el !== "object") return null;
  const node = el as {
    tagName?: string;
    data?: Record<string, any>;
    __data?: { data?: Record<string, any> };
    querySelector?: (selector: string) => {
      playNavigationEndpoint?: unknown;
      data?: { playNavigationEndpoint?: unknown };
    } | null;
    querySelectorAll?: (selector: string) => Iterable<{
      getAttribute?: (name: string) => string | null;
      href?: string;
    }>;
  };
  const tagName = String(node.tagName ?? "").toUpperCase();

  if (
    tagName === "YTMUSIC-RESPONSIVE-HEADER-RENDERER" ||
    tagName === "YTMUSIC-DETAIL-HEADER-RENDERER" ||
    tagName === "YTMUSIC-EDITABLE-PLAYLIST-DETAIL-HEADER-RENDERER"
  ) {
    const rawLoc =
      locationHref ??
      (typeof window !== "undefined" ? window.location?.href : undefined);
    if (rawLoc) {
      try {
        const parsed = new URL(rawLoc, "https://music.youtube.com");
        if (parsed.pathname.startsWith("/playlist")) {
          const listId = parsed.searchParams.get("list")?.trim() ?? "";
          if (PLAYLIST_ID_RE.test(listId)) {
            return { kind: "playlist", playlistId: listId };
          }
        }
      } catch {
        // Ignore malformed URL
      }
    }
    const headerData = node.data ?? node.__data?.data;
    if (Array.isArray(headerData?.buttons)) {
      for (const btn of headerData.buttons) {
        const playEp =
          btn?.musicPlayButtonRenderer?.playNavigationEndpoint ??
          btn?.buttonRenderer?.navigationEndpoint;
        const target = extractQuickAddTargetFromEndpoint(playEp, true);
        if (target?.kind === "playlist") return target;
      }
    }
    const playBtn = node.querySelector?.("ytmusic-play-button-renderer");
    if (playBtn) {
      const playTarget = extractQuickAddTargetFromEndpoint(
        playBtn.playNavigationEndpoint ??
          playBtn.data?.playNavigationEndpoint,
        true,
      );
      if (playTarget?.kind === "playlist") return playTarget;
    }
  }

  const data = node.data ?? node.__data?.data;
  if (data && typeof data === "object") {
    const playlistItemVideoId = data.playlistItemData?.videoId;
    if (
      typeof playlistItemVideoId === "string" &&
      VIDEO_ID_RE.test(playlistItemVideoId)
    ) {
      return { kind: "track", videoId: playlistItemVideoId };
    }

    const navEndpoint =
      data.navigationEndpoint ?? data.title?.runs?.[0]?.navigationEndpoint;
    const isBrowseContainer = Boolean(navEndpoint?.browseEndpoint);
    const overlayEndpoint =
      data.overlay?.musicItemThumbnailOverlayRenderer?.content
        ?.musicPlayButtonRenderer?.playNavigationEndpoint ??
      data.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content
        ?.musicPlayButtonRenderer?.playNavigationEndpoint;
    const overlayTarget = extractQuickAddTargetFromEndpoint(
      overlayEndpoint,
      isBrowseContainer,
    );
    const navTarget = extractQuickAddTargetFromEndpoint(
      navEndpoint,
      isBrowseContainer,
    );

    if (isBrowseContainer && overlayTarget?.kind === "playlist") {
      return overlayTarget;
    }
    if (navTarget?.kind === "track") {
      return navTarget;
    }
    if (overlayTarget) {
      return overlayTarget;
    }
    if (navTarget) {
      return navTarget;
    }

    if (Array.isArray(data.flexColumns)) {
      for (const col of data.flexColumns) {
        const runs =
          col?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
        if (!Array.isArray(runs)) continue;
        for (const run of runs) {
          const runTarget = extractQuickAddTargetFromEndpoint(
            run?.navigationEndpoint,
          );
          if (runTarget?.kind === "track") {
            return runTarget;
          }
        }
      }
    }

    const menuItems = data.menu?.menuRenderer?.items;
    if (Array.isArray(menuItems)) {
      for (const item of menuItems) {
        const menuNav =
          item?.menuNavigationItemRenderer?.navigationEndpoint ??
          item?.menuServiceItemRenderer?.serviceEndpoint;
        const menuTarget = extractQuickAddTargetFromEndpoint(menuNav);
        if (menuTarget) {
          return menuTarget;
        }
        const queuePlaylistId =
          item?.menuServiceItemRenderer?.serviceEndpoint?.queueAddEndpoint
            ?.queueTarget?.playlistId;
        if (
          typeof queuePlaylistId === "string" &&
          PLAYLIST_ID_RE.test(queuePlaylistId.trim())
        ) {
          return { kind: "playlist", playlistId: queuePlaylistId.trim() };
        }
        const queueVideoId =
          item?.menuServiceItemRenderer?.serviceEndpoint?.queueAddEndpoint
            ?.queueTarget?.videoId;
        if (
          typeof queueVideoId === "string" &&
          VIDEO_ID_RE.test(queueVideoId.trim())
        ) {
          return { kind: "track", videoId: queueVideoId.trim() };
        }
      }
    }
  }

  const playButton = node.querySelector?.("ytmusic-play-button-renderer");
  if (playButton) {
    const playTarget = extractQuickAddTargetFromEndpoint(
      playButton.playNavigationEndpoint ??
        playButton.data?.playNavigationEndpoint,
    );
    if (playTarget) {
      return playTarget;
    }
  }

  if (typeof node.querySelectorAll === "function") {
    const links = node.querySelectorAll("a[href]");
    let fallbackPlaylist: QuickAddTarget | null = null;
    for (const anchor of links) {
      const href = anchor.getAttribute?.("href") ?? anchor.href ?? "";
      if (!href) continue;
      try {
        const parsed = new URL(href, "https://music.youtube.com");
        if (parsed.pathname === "/watch") {
          const v = parsed.searchParams.get("v")?.trim() ?? "";
          if (VIDEO_ID_RE.test(v)) {
            return { kind: "track", videoId: v };
          }
        }
        if (parsed.pathname === "/playlist" && !fallbackPlaylist) {
          const listId = parsed.searchParams.get("list")?.trim() ?? "";
          if (PLAYLIST_ID_RE.test(listId)) {
            fallbackPlaylist = { kind: "playlist", playlistId: listId };
          }
        }
      } catch {
        // Ignore unparseable anchor href
      }
    }
    if (fallbackPlaylist) {
      return fallbackPlaylist;
    }
  }

  return null;
}

export function findQueueAddEndpoint(detail: any): {
  videoId?: unknown;
  playlistId?: unknown;
} | null {
  if (!detail || typeof detail !== "object") return null;
  const args = detail.args;
  if (!Array.isArray(args)) return null;
  for (const arg of args) {
    if (
      arg &&
      typeof arg === "object" &&
      "queueAddEndpoint" in arg &&
      arg.queueAddEndpoint &&
      typeof arg.queueAddEndpoint === "object"
    ) {
      const queueTarget = (
        arg.queueAddEndpoint as {
          queueTarget?: { videoId?: unknown; playlistId?: unknown };
        }
      ).queueTarget;
      return queueTarget ?? {};
    }
  }
  return null;
}

export function readPlaylistTitleFromNext(
  data: unknown,
  fallbackPlaylistId: string,
): string {
  const obj = data as any;
  const queueHeader =
    obj?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
      ?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.musicQueueRenderer?.header?.musicQueueHeaderRenderer;
  const subtitle = readTextField(queueHeader?.subtitle).trim();
  if (subtitle) return subtitle.slice(0, 120);
  const title = readTextField(queueHeader?.title).trim();
  if (title) return title.slice(0, 120);
  return `Playlist (${fallbackPlaylistId.slice(0, 12)})`;
}

export function readPlaylistTitleFromBrowse(
  data: unknown,
  fallbackPlaylistId: string,
): string {
  const obj = data as any;
  const header =
    obj?.header?.musicDetailHeaderRenderer ??
    obj?.header?.musicEditablePlaylistDetailHeaderRenderer?.header
      ?.musicDetailHeaderRenderer ??
    obj?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
      ?.content?.sectionListRenderer?.contents?.[0]
      ?.musicResponsiveHeaderRenderer;
  const title = readTextField(header?.title).trim();
  if (title) return title.slice(0, 120);
  return `Playlist (${fallbackPlaylistId.slice(0, 12)})`;
}

function extractListItemColumns(
  item: Record<string, any> | undefined,
  fallbackTitle: string,
): { title: string; author: string; durationSec: number } {
  const title =
    readTextField(
      item?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text,
    ).trim() || fallbackTitle;
  const author = readTextField(
    item?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text,
  )
    .split("•")[0]
    .trim();
  const durationText = readTextField(
    item?.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text,
  ).trim();
  return {
    title: title.slice(0, 200),
    author: author.slice(0, 120),
    durationSec: parseDurationTextToSec(durationText) ?? 180,
  };
}

export function extractTracksFromVisibleDom(
  doc: { querySelectorAll?: Document["querySelectorAll"] },
  locationHref: string | undefined,
  limit: number,
): QueueTrackMeta[] {
  const results: QueueTrackMeta[] = [];
  const seen = new Set<string>();
  const rows = doc.querySelectorAll?.("ytmusic-responsive-list-item-renderer");
  if (!rows) return results;
  rows.forEach((row) => {
    if (results.length >= limit) return;
    const target = extractQuickAddTargetFromRenderer(row, locationHref);
    if (!target || target.kind !== "track" || seen.has(target.videoId)) {
      return;
    }
    seen.add(target.videoId);
    const data = (row as { data?: Record<string, any> }).data;
    const { title, author, durationSec } = extractListItemColumns(
      data,
      target.videoId,
    );
    results.push({
      videoId: target.videoId,
      title,
      author,
      durationSec,
      thumbnailUrl: null,
    });
  });
  return results;
}

export function extractTracksFromBrowse(
  data: unknown,
  limit: number,
): QueueTrackMeta[] {
  const results: QueueTrackMeta[] = [];
  const seen = new Set<string>();
  const stack: unknown[] = [data];
  while (stack.length > 0 && results.length < limit) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        stack.push(node[i]);
      }
      continue;
    }
    const rec = node as Record<string, any>;
    const item = rec.musicResponsiveListItemRenderer;
    if (item && typeof item === "object") {
      const videoId =
        item.playlistItemData?.videoId ??
        item.overlay?.musicItemThumbnailOverlayRenderer?.content
          ?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint
          ?.videoId ??
        item.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text
          ?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId;
      if (
        typeof videoId === "string" &&
        VIDEO_ID_RE.test(videoId) &&
        !seen.has(videoId)
      ) {
        seen.add(videoId);
        const { title, author, durationSec } = extractListItemColumns(
          item,
          videoId,
        );
        const thumbs =
          item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails;
        const thumbUrl = Array.isArray(thumbs)
          ? thumbs[thumbs.length - 1]?.url
          : undefined;
        results.push({
          videoId,
          title,
          author,
          durationSec,
          thumbnailUrl: sanitizeThumbnailUrl(thumbUrl),
        });
        if (results.length >= limit) break;
      }
      continue;
    }
    for (const value of Object.values(rec)) {
      if (value && typeof value === "object") {
        stack.push(value);
      }
    }
  }
  return results;
}

export function extractLocalMetaFromPlayerResponse(
  response: any,
): QueueTrackMeta | null {
  const details = response?.videoDetails;
  const videoId =
    typeof details?.videoId === "string" ? details.videoId.trim() : "";
  if (!VIDEO_ID_RE.test(videoId)) return null;
  const title =
    typeof details?.title === "string" && details.title.trim()
      ? details.title.trim().slice(0, 200)
      : `Track (${videoId})`;
  const author =
    typeof details?.author === "string"
      ? details.author.trim().slice(0, 120)
      : "";
  const parsedDur = Number(details?.lengthSeconds);
  const durationSec =
    Number.isFinite(parsedDur) && parsedDur >= 1 ? Math.round(parsedDur) : 180;
  const thumbnailUrl =
    pickBestThumbnailUrl(details?.thumbnail) ?? defaultThumbnailUrl(videoId);
  return {
    videoId,
    title,
    author,
    durationSec,
    thumbnailUrl,
  };
}
