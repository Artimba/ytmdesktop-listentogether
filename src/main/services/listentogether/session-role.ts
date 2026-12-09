import type {
  FriendRequestUI,
  ListenTogetherActionResult,
  ListenTogetherActiveRoomUIState,
  ListenTogetherSyncStatus,
} from "~shared/listentogether/ipc";
import type {
  AppMessage,
  PlaybackAnchor,
  QueueTrack,
  QueueTrackMeta,
  Role,
  RoomMember,
} from "~shared/listentogether/protocol";

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export type FriendAppMessage =
  | Extract<AppMessage, { type: "FRIEND_REQUEST" }>
  | Extract<AppMessage, { type: "FRIEND_ACCEPT" }>
  | Extract<AppMessage, { type: "FRIEND_REMOVE" }>;

export type ActionRejectedReason =
  | "RATE_LIMITED"
  | "MAX_QUEUE_REACHED"
  | "NOT_DJ"
  | "INVALID_TRACK";

export type RoomStatusMeta = {
  roomId: string;
  roomName: string;
  displayName?: string;
  memberCount: number;
  trackTitle: string;
  positionSec: number;
  durationSec: number;
};

export type ActiveRoomUIBase = {
  isFavorite: boolean;
  persistentRoomEnabled: boolean;
  lanDiscoveryEnabled: boolean;
  degradedSync: boolean;
  audioBlocked: boolean;
  minorityUnavailable: boolean;
  clickedCandidate: QueueTrackMeta | null;
  noticeBanner: string | null;
  rateLimitUntilMs: number | null;
  rateLimitReason: string | null;
  listeningMode: "room" | "local";
  remotePositionCapturedAtMs: number;
  localTrack: QueueTrackMeta | null;
  localPlaylist: {
    playlistId: string;
    title: string;
    trackCount?: number;
  } | null;
  pendingFriendRequests: FriendRequestUI[];
  sentFriendRequestPeerIds: string[];
  friendPubKeys: string[];
};

/**
 * Role-specific session contract implemented by Host and Guest controllers
 * to eliminate dual-mode branching and manual teardown in ListenTogetherService.
 */
export interface RoomSessionRole {
  readonly mode: "host" | "guest";
  getSelfPeerId(): string;
  getLocalMember(): RoomMember | null;
  getLocalRole(): Role;
  getRoomId(): string | null;
  getCurrentTrack(): QueueTrack | null;
  getCurrentAnchor(): PlaybackAnchor | null;
  getActiveRoomKey(): string | null;
  getMembers(): RoomMember[];
  getTailcatEndpoint(): { address: string | null; port: number | null };
  isPeerReachable(pubKeyB64: string): boolean;
  computeSyncStatus(
    degradedSync: boolean,
    localInAd: boolean,
  ): ListenTogetherSyncStatus;
  getStatusMeta(displayName: string): RoomStatusMeta | null;
  enqueueTrackMeta(meta: QueueTrackMeta): ListenTogetherActionResult;
  removeTrack(entryId: string): void;
  unpinTrack(entryId: string): void;
  shuffleQueue(scope: "all" | "own"): void;
  voteSkip(): void;
  syncSelfListeningMode(mode: "room" | "local"): void;
  onLocalTrackReady(seq: number): void;
  onLocalTrackEnded(seq: number): void;
  onLocalTrackUnavailable(seq: number, reason: string | number): void;
  onLocalAdStarted(seq: number): void;
  onLocalAdEnded(seq: number): Promise<void>;
  onLocalAdPostRollEnded(
    seq: number,
    appliedPendingLoad: boolean,
  ): Promise<void>;
  sendFriendAppMessage(targetPeerId: string, msg: FriendAppMessage): void;
  buildActiveRoomUIState(
    sharedBase: ActiveRoomUIBase,
  ): ListenTogetherActiveRoomUIState | null;
  teardown(options: { sendRoomEnded: boolean }): Promise<void>;
}

/** Normalizes a user display name to at most 32 chars with a safe fallback. */
export function sanitizeDisplayName(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim().slice(0, 32);
  return trimmed.length > 0 ? trimmed : "Friend";
}

/** Extracts the lowercase `host[:port]` from a signaling relay URL. */
export function extractRelayHost(
  sigUrl: string | undefined | null,
): string | null {
  if (!sigUrl) return null;
  try {
    return new URL(sigUrl).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Extracts a valid 11-char YouTube video ID from a raw ID or supported URL. */
export function extractVideoIdFromInput(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  if (VIDEO_ID_RE.test(trimmed)) return trimmed;

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "ytmd:" && host === "play") {
      const seg = parsed.pathname.split("/").filter(Boolean)[0];
      return seg && VIDEO_ID_RE.test(seg) ? seg : null;
    }
    if (host === "youtu.be") {
      const seg = parsed.pathname.split("/").filter(Boolean)[0];
      return seg && VIDEO_ID_RE.test(seg) ? seg : null;
    }
    if (
      host === "music.youtube.com" ||
      host === "www.youtube.com" ||
      host === "youtube.com" ||
      host === "m.youtube.com"
    ) {
      const v = parsed.searchParams.get("v");
      if (v && VIDEO_ID_RE.test(v)) return v;
    }
  } catch {
    return null;
  }
  return null;
}

/** Maps a protocol action rejection reason into user-facing feedback text. */
export function mapActionRejectedMessage(
  reason: ActionRejectedReason,
  rateLimitPreset: "off" | "strict",
  retryAfterMs?: number,
): { reasonText: string; remainingSec: number; notice: string } {
  if (reason === "RATE_LIMITED") {
    const sec = Math.max(1, Math.ceil((retryAfterMs ?? 30_000) / 1000));
    return {
      reasonText: `Wait ${sec}s`,
      remainingSec: sec,
      notice: `Wait ${sec}s before adding another song`,
    };
  }
  if (reason === "MAX_QUEUE_REACHED") {
    const text =
      rateLimitPreset === "strict"
        ? "Limit reached (3/3)"
        : "Queue limit reached";
    return {
      reasonText: text,
      remainingSec: 0,
      notice: text,
    };
  }
  if (reason === "NOT_DJ") {
    return {
      reasonText: "Listeners can't add songs",
      remainingSec: 0,
      notice: "Only Host and DJs can add songs",
    };
  }
  return {
    reasonText: "Track unavailable",
    remainingSec: 0,
    notice: "This track isn't available or is a live stream",
  };
}

/** Clamps a projected remote playback position into `[0, durationSec]`. */
export function clampRemotePos(rawPos: number, durationSec: number): number {
  return durationSec > 0
    ? Math.max(0, Math.min(durationSec, rawPos))
    : Math.max(0, rawPos);
}
