import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { noopLogger, type ListenTogetherLogger } from "./logger";

export const VideoIdSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{11}$" });

export const ThumbnailUrlSchema = Type.Union([
  Type.Null(),
  Type.String({
    maxLength: 512,
    pattern:
      "^https://(i\\d*\\.ytimg\\.com|lh\\d+\\.googleusercontent\\.com|yt\\d+\\.(ggpht|googleusercontent)\\.com)/",
  }),
]);

export const DisplayNameSchema = Type.String({ minLength: 1, maxLength: 32 });

export const RoleSchema = Type.Union([
  Type.Literal("admin"),
  Type.Literal("dj"),
  Type.Literal("listener"),
]);
export type Role = Static<typeof RoleSchema>;

export const QueueModeSchema = Type.Union([
  Type.Literal("fair-rr"),
  Type.Literal("fifo"),
]);
export type QueueMode = Static<typeof QueueModeSchema>;

export const AdSyncModeSchema = Type.Union([
  Type.Literal("pause-for-all"),
  Type.Literal("stay-live"),
]);
export type AdSyncMode = Static<typeof AdSyncModeSchema>;

export const AutoplayModeSchema = Type.Union([
  Type.Literal("shared"),
  Type.Literal("history"),
  Type.Literal("off"),
]);
export type AutoplayMode = Static<typeof AutoplayModeSchema>;

export const RateLimitPresetSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("strict"),
]);
export type RateLimitPreset = Static<typeof RateLimitPresetSchema>;

export const VoteSkipModeSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("majority"),
  Type.Literal("two-thirds"),
  Type.Literal("unanimous"),
]);
export type VoteSkipMode = Static<typeof VoteSkipModeSchema>;

/** Computes the required number of skip votes for a given vote mode and member count. */
export function computeSkipVotesRequired(
  mode: VoteSkipMode,
  memberCount: number,
): number {
  const count = Math.max(1, Math.trunc(memberCount));
  switch (mode) {
    case "off":
      return 0;
    case "majority":
      return Math.floor(count / 2) + 1;
    case "two-thirds":
      return Math.ceil((count * 2) / 3);
    case "unanimous":
      return count;
  }
}

export const QueueTrackMetaSchema = Type.Object({
  videoId: VideoIdSchema,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  author: Type.String({ maxLength: 120 }),
  durationSec: Type.Integer({ minimum: 1 }),
  thumbnailUrl: ThumbnailUrlSchema,
});
export type QueueTrackMeta = Static<typeof QueueTrackMetaSchema>;

export const QueueTrackSchema = Type.Object({
  entryId: Type.String({ minLength: 1, maxLength: 128 }),
  videoId: VideoIdSchema,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  author: Type.String({ maxLength: 120 }),
  durationSec: Type.Integer({ minimum: 1 }),
  thumbnailUrl: ThumbnailUrlSchema,
  addedBy: Type.String({ minLength: 1, maxLength: 128 }),
  addedByName: DisplayNameSchema,
  addedAtMs: Type.Number({ minimum: 0 }),
  source: Type.Union([Type.Literal("dj"), Type.Literal("autoplay")]),
  pinned: Type.Boolean(),
});
export type QueueTrack = Static<typeof QueueTrackSchema>;

export const DesiredPlaybackStateSchema = Type.Union([
  Type.Literal("IDLE"),
  Type.Literal("LOADING_BARRIER"),
  Type.Literal("PLAYING"),
  Type.Literal("PAUSED_BY_USER"),
]);
export type DesiredPlaybackState = Static<typeof DesiredPlaybackStateSchema>;

export const WaitingOnAdSchema = Type.Object({
  peerId: Type.String({ minLength: 1, maxLength: 128 }),
  displayName: DisplayNameSchema,
});

export const PlaybackAnchorSchema = Type.Object({
  seq: Type.Integer({ minimum: 0 }),
  videoId: Type.Union([VideoIdSchema, Type.Literal("")]),
  durationSec: Type.Integer({ minimum: 0 }),
  desiredState: DesiredPlaybackStateSchema,
  pausedForAd: Type.Boolean(),
  waitingOnAds: Type.Array(WaitingOnAdSchema, { maxItems: 16 }),
  anchorPosSec: Type.Number({ minimum: 0 }),
  anchorHostTimeMs: Type.Number({ minimum: 0 }),
});
export type PlaybackAnchor = Static<typeof PlaybackAnchorSchema>;

export const DefaultJoinRoleSchema = Type.Union([
  Type.Literal("dj"),
  Type.Literal("listener"),
]);

export const RoomSettingsSchema = Type.Object({
  roomName: Type.Optional(Type.String({ maxLength: 64 })),
  adSyncMode: AdSyncModeSchema,
  queueMode: QueueModeSchema,
  defaultJoinRole: DefaultJoinRoleSchema,
  rateLimitPreset: RateLimitPresetSchema,
  autoplayMode: AutoplayModeSchema,
  voteSkipMode: VoteSkipModeSchema,
});
export type RoomSettings = Static<typeof RoomSettingsSchema>;

export const DEFAULT_ROOM_SETTINGS: RoomSettings = {
  adSyncMode: "pause-for-all",
  queueMode: "fair-rr",
  defaultJoinRole: "dj",
  rateLimitPreset: "off",
  autoplayMode: "shared",
  voteSkipMode: "majority",
};

export const MemberStatusSchema = Type.Union([
  Type.Literal("synced"),
  Type.Literal("buffering"),
  Type.Literal("in-ad"),
  Type.Literal("unavailable"),
  Type.Literal("catching-up"),
]);
export type MemberStatus = Static<typeof MemberStatusSchema>;

export const MemberTransportSchema = Type.Union([
  Type.Literal("direct"),
  Type.Literal("tailcat"),
  Type.Literal("relay"),
]);

export const RoomMemberSchema = Type.Object({
  peerId: Type.String({ minLength: 1, maxLength: 128 }),
  clientSlug: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  displayName: DisplayNameSchema,
  role: RoleSchema,
  status: MemberStatusSchema,
  transport: MemberTransportSchema,
  listeningMode: Type.Optional(
    Type.Union([Type.Literal("room"), Type.Literal("local")]),
  ),
});
export type RoomMember = Static<typeof RoomMemberSchema>;

export const ActionRejectedReasonSchema = Type.Union([
  Type.Literal("RATE_LIMITED"),
  Type.Literal("MAX_QUEUE_REACHED"),
  Type.Literal("NOT_DJ"),
  Type.Literal("INVALID_TRACK"),
]);
export type ActionRejectedReason = Static<typeof ActionRejectedReasonSchema>;

export const AppMessageSchema = Type.Union([
  Type.Object({
    type: Type.Literal("PING"),
    pingId: Type.String({ minLength: 1, maxLength: 64 }),
    t0: Type.Number({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("PONG"),
    pingId: Type.String({ minLength: 1, maxLength: 64 }),
    t0: Type.Number({ minimum: 0 }),
    t1: Type.Number({ minimum: 0 }),
    t2: Type.Number({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("ROOM_SNAPSHOT"),
    epoch: Type.Integer({ minimum: 0 }),
    roomId: Type.String({ minLength: 1, maxLength: 64 }),
    settings: RoomSettingsSchema,
    members: Type.Array(RoomMemberSchema, { maxItems: 16 }),
    currentTrack: Type.Union([QueueTrackSchema, Type.Null()]),
    anchor: PlaybackAnchorSchema,
    queue: Type.Array(QueueTrackSchema, { maxItems: 500 }),
    autoplayNext: Type.Union([QueueTrackSchema, Type.Null()]),
    history: Type.Optional(Type.Array(QueueTrackSchema, { maxItems: 50 })),
    skipVotes: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
        maxItems: 16,
      }),
    ),
    inviteUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  }),
  Type.Object({
    type: Type.Literal("SYNC_ANCHOR"),
    epoch: Type.Integer({ minimum: 0 }),
    anchor: PlaybackAnchorSchema,
  }),
  Type.Object({
    type: Type.Literal("QUEUE_UPDATED"),
    epoch: Type.Integer({ minimum: 0 }),
    currentTrack: Type.Union([QueueTrackSchema, Type.Null()]),
    queue: Type.Array(QueueTrackSchema, { maxItems: 500 }),
    autoplayNext: Type.Union([QueueTrackSchema, Type.Null()]),
    history: Type.Optional(Type.Array(QueueTrackSchema, { maxItems: 50 })),
    skipVotes: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
        maxItems: 16,
      }),
    ),
    inviteUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  }),
  Type.Object({
    type: Type.Literal("MEMBERS_UPDATED"),
    epoch: Type.Integer({ minimum: 0 }),
    members: Type.Array(RoomMemberSchema, { maxItems: 16 }),
  }),
  Type.Object({
    type: Type.Literal("SETTINGS_UPDATED"),
    epoch: Type.Integer({ minimum: 0 }),
    settings: RoomSettingsSchema,
  }),
  Type.Object({
    type: Type.Literal("ROOM_ENDED"),
    reason: Type.Union([
      Type.Literal("host-left"),
      Type.Literal("kicked"),
      Type.Literal("timeout"),
    ]),
    queueSnapshot: Type.Array(QueueTrackSchema, { maxItems: 500 }),
  }),
  Type.Object({
    type: Type.Literal("TRACK_READY"),
    seq: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("TRACK_ENDED"),
    seq: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("TRACK_UNAVAILABLE"),
    seq: Type.Integer({ minimum: 0 }),
    errorCode: Type.Union([
      Type.Integer(),
      Type.String({ minLength: 1, maxLength: 64 }),
    ]),
  }),
  Type.Object({
    type: Type.Literal("AD_STARTED"),
    seq: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("AD_ENDED"),
    seq: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("QUEUE_ADD"),
    videoId: VideoIdSchema,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    author: Type.String({ maxLength: 120 }),
    durationSec: Type.Integer({ minimum: 1 }),
    thumbnailUrl: ThumbnailUrlSchema,
  }),
  Type.Object({
    type: Type.Literal("QUEUE_REMOVE"),
    entryId: Type.String({ minLength: 1, maxLength: 128 }),
  }),
  Type.Object({
    type: Type.Literal("QUEUE_PIN_NEXT"),
    entryId: Type.String({ minLength: 1, maxLength: 128 }),
  }),
  Type.Object({
    type: Type.Literal("QUEUE_UNPIN"),
    entryId: Type.String({ minLength: 1, maxLength: 128 }),
  }),
  Type.Object({
    type: Type.Literal("QUEUE_REORDER"),
    entryId: Type.String({ minLength: 1, maxLength: 128 }),
    targetIndex: Type.Integer({ minimum: 0, maximum: 500 }),
  }),
  Type.Object({
    type: Type.Literal("QUEUE_SHUFFLE"),
    scope: Type.Union([Type.Literal("all"), Type.Literal("own")]),
  }),
  Type.Object({
    type: Type.Literal("QUEUE_CLEAR"),
  }),
  Type.Object({
    type: Type.Literal("QUEUE_CLEAR_PEER"),
    targetPeerId: Type.String({ minLength: 1, maxLength: 128 }),
  }),
  Type.Object({
    type: Type.Literal("HOST_JUMP_TRACK"),
    target: Type.Union([Type.Literal("queue"), Type.Literal("history")]),
    entryId: Type.String({ minLength: 1, maxLength: 128 }),
  }),
  Type.Object({
    type: Type.Literal("VOTE_SKIP"),
    seq: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("SET_LISTENING_MODE"),
    listeningMode: Type.Union([Type.Literal("room"), Type.Literal("local")]),
  }),
  Type.Object({
    type: Type.Literal("AUTOPLAY_CANDIDATES"),
    seedVideoId: VideoIdSchema,
    candidates: Type.Array(QueueTrackMetaSchema, { maxItems: 5 }),
  }),
  Type.Object({
    type: Type.Literal("HOST_TRANSPORT"),
    action: Type.Union([
      Type.Literal("play"),
      Type.Literal("pause"),
      Type.Literal("skip"),
      Type.Literal("seek"),
    ]),
    seekPosSec: Type.Optional(Type.Number({ minimum: 0 })),
  }),
  Type.Object({
    type: Type.Literal("HOST_FORCE_RESUME_FROM_AD"),
    seq: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("HOST_MODERATION"),
    targetPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    action: Type.Union([
      Type.Literal("make-dj"),
      Type.Literal("make-listener"),
      Type.Literal("demote-clear"),
      Type.Literal("kick"),
    ]),
  }),
  Type.Object({
    type: Type.Literal("HOST_UPDATE_SETTINGS"),
    settings: Type.Partial(RoomSettingsSchema),
  }),
  Type.Object({
    type: Type.Literal("ACTION_REJECTED"),
    reason: ActionRejectedReasonSchema,
    retryAfterMs: Type.Optional(Type.Number({ minimum: 0 })),
  }),
  Type.Object({
    type: Type.Literal("HOST_MIGRATION_PREPARE"),
    targetPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    ownerPubKey: Type.String({ minLength: 1, maxLength: 128 }),
    reason: Type.Union([
      Type.Literal("promoted"),
      Type.Literal("host-left"),
      Type.Literal("host-reclaimed"),
    ]),
    settings: RoomSettingsSchema,
    queueSnapshot: Type.Array(QueueTrackSchema, { maxItems: 500 }),
    initialPositionSec: Type.Optional(Type.Number({ minimum: 0 })),
    history: Type.Optional(Type.Array(QueueTrackSchema, { maxItems: 50 })),
  }),
  Type.Object({
    type: Type.Literal("HOST_MIGRATION_READY"),
    newHostPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    newInviteUrl: Type.String({ minLength: 1, maxLength: 4096 }),
  }),
  Type.Object({
    type: Type.Literal("HOST_MIGRATED"),
    newHostPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    newInviteUrl: Type.String({ minLength: 1, maxLength: 4096 }),
    reason: Type.Union([
      Type.Literal("promoted"),
      Type.Literal("host-left"),
      Type.Literal("host-reclaimed"),
    ]),
  }),
  Type.Object({
    type: Type.Literal("FRIEND_REQUEST"),
    targetPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    fromPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    fromDisplayName: DisplayNameSchema,
    fromTcAddress: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    fromTcPort: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
  }),
  Type.Object({
    type: Type.Literal("FRIEND_ACCEPT"),
    targetPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    fromPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    fromDisplayName: DisplayNameSchema,
    fromTcAddress: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    fromTcPort: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
  }),
  Type.Object({
    type: Type.Literal("FRIEND_REMOVE"),
    targetPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    fromPeerId: Type.String({ minLength: 1, maxLength: 128 }),
  }),
  Type.Object({
    type: Type.Literal("FRIEND_REFERRAL"),
    inviteUrl: Type.String({ minLength: 1, maxLength: 4096 }),
  }),
  Type.Object({
    type: Type.Literal("FRIEND_ANNOUNCE"),
    fromPeerId: Type.String({ minLength: 1, maxLength: 128 }),
    fromDisplayName: DisplayNameSchema,
    fromTcAddress: Type.String({ minLength: 1, maxLength: 512 }),
    fromTcPort: Type.Integer({ minimum: 1, maximum: 65535 }),
  }),
]);
export type AppMessage = Static<typeof AppMessageSchema>;

export const InviteEnvelopeSchema = Type.Object({
  r: Type.String({ minLength: 1, maxLength: 64 }),
  k: Type.String({ minLength: 1, maxLength: 128 }),
  t: Type.String({ minLength: 1, maxLength: 128 }),
  ep: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 6 }),
  ),
  tc: Type.Optional(
    Type.String({
      minLength: 16,
      maxLength: 512,
      pattern: "^tc[A-Za-z0-9_-]+$",
    }),
  ),
  tcp: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
  sig: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  exp: Type.Optional(Type.Integer({ minimum: 0 })),
  te: Type.Integer({ minimum: 0, maximum: 4294967295 }),
  s: Type.String({ minLength: 1, maxLength: 256 }),
});
export type InviteEnvelope = Static<typeof InviteEnvelopeSchema>;

/** Collects up to `limit` TypeBox schema validation errors for logging. */
export function collectValidationErrors(
  schema: TSchema,
  value: unknown,
  limit = 5,
): { path: string; message: string }[] {
  const errors: { path: string; message: string }[] = [];
  for (const err of Value.Errors(schema, value)) {
    errors.push({ path: err.path, message: err.message });
    if (errors.length >= limit) break;
  }
  return errors;
}

/** Validates and decodes an untrusted `AppMessage` payload. */
export function decodeAppMessage(
  raw: unknown,
  logger: ListenTogetherLogger = noopLogger,
): AppMessage | null {
  if (!Value.Check(AppMessageSchema, raw)) {
    const rawType =
      typeof raw === "object" &&
      raw !== null &&
      "type" in raw &&
      typeof (raw as { type?: unknown }).type === "string"
        ? (raw as { type: string }).type.slice(0, 64)
        : undefined;
    logger.warn?.("Rejected invalid AppMessage", {
      rawKind: raw === null ? "null" : typeof raw,
      messageType: rawType,
      errors: collectValidationErrors(AppMessageSchema, raw),
    });
    return null;
  }
  return raw;
}
