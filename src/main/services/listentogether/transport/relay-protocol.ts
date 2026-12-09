import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { RawData } from "ws";
import {
  noopLogger,
  type ListenTogetherLogger,
} from "~shared/listentogether/logger";
import { rawDataToBuffer } from "./ws-connection";

export const RelayHostCreateSchema = Type.Object({
  type: Type.Literal("HOST_CREATE"),
  lookupId: Type.String({ minLength: 1, maxLength: 128 }),
  hostPubKey: Type.String({ minLength: 1, maxLength: 1024 }),
  sig: Type.String({ minLength: 1, maxLength: 1024 }),
});
export type RelayHostCreate = Static<typeof RelayHostCreateSchema>;

export const RelayHostResumeSchema = Type.Object({
  type: Type.Literal("HOST_RESUME"),
  lookupId: Type.String({ minLength: 1, maxLength: 128 }),
  hostPubKey: Type.String({ minLength: 1, maxLength: 1024 }),
  challengeSig: Type.String({ minLength: 1, maxLength: 1024 }),
});
export type RelayHostResume = Static<typeof RelayHostResumeSchema>;

export const RelayHostChallengeSchema = Type.Object({
  type: Type.Literal("HOST_CHALLENGE"),
  challenge: Type.String({ minLength: 1, maxLength: 256 }),
});
export type RelayHostChallenge = Static<typeof RelayHostChallengeSchema>;

export const RelayGuestJoinSchema = Type.Object({
  type: Type.Literal("GUEST_JOIN"),
  lookupId: Type.String({ minLength: 1, maxLength: 128 }),
  relayPeerId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
});
export type RelayGuestJoin = Static<typeof RelayGuestJoinSchema>;

export const RelayPeerAdmittedSchema = Type.Object({
  type: Type.Literal("RELAY_PEER_ADMITTED"),
  relayPeerId: Type.String({ minLength: 1, maxLength: 128 }),
});
export type RelayPeerAdmitted = Static<typeof RelayPeerAdmittedSchema>;

export const RelayDropPeerSchema = Type.Object({
  type: Type.Literal("RELAY_DROP_PEER"),
  relayPeerId: Type.String({ minLength: 1, maxLength: 128 }),
  reason: Type.Optional(Type.String({ maxLength: 128 })),
});
export type RelayDropPeer = Static<typeof RelayDropPeerSchema>;

export const RelayFrameSchema = Type.Object({
  type: Type.Literal("RELAY_FRAME"),
  targetPeerId: Type.String({ minLength: 1, maxLength: 128 }),
  payloadB64: Type.String({ minLength: 1, maxLength: 262144 }),
  fromPeerId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
});
export type RelayFrame = Static<typeof RelayFrameSchema>;

export const RelayErrorSchema = Type.Object({
  type: Type.Literal("RELAY_ERROR"),
  code: Type.String({ minLength: 1, maxLength: 64 }),
  message: Type.String({ maxLength: 256 }),
});
export type RelayError = Static<typeof RelayErrorSchema>;

export const RelayControlMessageSchema = Type.Union([
  RelayHostCreateSchema,
  RelayHostResumeSchema,
  RelayHostChallengeSchema,
  RelayGuestJoinSchema,
  RelayPeerAdmittedSchema,
  RelayDropPeerSchema,
  RelayFrameSchema,
  RelayErrorSchema,
]);
export type RelayControlMessage = Static<typeof RelayControlMessageSchema>;

/** Validates a parsed JSON object against `RelayControlMessageSchema`. */
export function decodeRelayControlMessage(
  raw: unknown,
  logger: ListenTogetherLogger = noopLogger,
): RelayControlMessage | null {
  if (!Value.Check(RelayControlMessageSchema, raw)) {
    logger.warn?.("Rejected invalid RelayControlMessage", {
      rawType:
        typeof raw === "object" &&
        raw !== null &&
        "type" in raw &&
        typeof (raw as { type?: unknown }).type === "string"
          ? (raw as { type: string }).type
          : undefined,
    });
    return null;
  }
  return raw;
}

/** Parses and validates a raw WebSocket frame as a `RelayControlMessage`. */
export function parseRelayControlMessage(
  raw: RawData,
  logger: ListenTogetherLogger = noopLogger,
  invalidJsonMessage = "Received invalid JSON relay frame",
): RelayControlMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawDataToBuffer(raw).toString("utf8"));
  } catch {
    logger.warn?.(invalidJsonMessage);
    return null;
  }
  return decodeRelayControlMessage(parsed, logger);
}
