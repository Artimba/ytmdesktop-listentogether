import { Value } from "@sinclair/typebox/value";
import {
  noopLogger,
  redactInviteUrl,
  type ListenTogetherLogger,
} from "./logger";
import {
  isAllowedSignalingUrl,
  isValidDirectEndpoint,
  parseStrictIpv4Octets,
} from "./network-validation";
import {
  collectValidationErrors,
  InviteEnvelopeSchema,
  type InviteEnvelope,
} from "./schemas";

export const INVITE_URL_PREFIX = "ytmd://listen/v1/";
export const INVITE_URL_COMPACT_PREFIX = "ytmd://l/";
const INVITE_V2_VERSION = 0x02;
const LOWERCASE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CROCKFORD_PASSCODE_RE =
  /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;

function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeBase64UrlBytes(b64u: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(b64u) || b64u.length % 4 === 1) {
    return null;
  }
  const padded = b64u
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(b64u.length / 4) * 4, "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeBase64UrlUtf8(b64u: string): string | null {
  const bytes = decodeBase64UrlBytes(b64u);
  if (!bytes) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Normalizes and validates an 8-character Crockford Base32 room passcode. */
export function normalizePasscode(
  raw: string,
  logger: ListenTogetherLogger = noopLogger,
): string | null {
  const normalized = raw.replace(/[\s-]+/g, "").toUpperCase();
  if (!CROCKFORD_PASSCODE_RE.test(normalized)) {
    logger.debug?.("Rejected invalid passcode format", {
      length: raw.length,
    });
    return null;
  }
  return normalized;
}

function pushVarint(out: number[], value: number): void {
  let n = Math.floor(value);
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n & 0x7f);
}

function readVarint(
  bytes: Uint8Array,
  state: { offset: number },
): number | null {
  let result = 0;
  let multiplier = 1;
  for (let i = 0; i < 8; i++) {
    if (state.offset >= bytes.length) return null;
    const byte = bytes[state.offset++];
    result += (byte & 0x7f) * multiplier;
    if (!Number.isSafeInteger(result)) return null;
    if ((byte & 0x80) === 0) {
      return result;
    }
    multiplier *= 128;
  }
  return null;
}

function pushLengthPrefixedBytes(out: number[], data: Uint8Array): void {
  pushVarint(out, data.length);
  for (let i = 0; i < data.length; i++) {
    out.push(data[i]);
  }
}

function readLengthPrefixedBytes(
  bytes: Uint8Array,
  state: { offset: number },
  maxLen = 2048,
): Uint8Array | null {
  const len = readVarint(bytes, state);
  if (len === null || len < 0 || len > maxLen) return null;
  if (state.offset + len > bytes.length) return null;
  const slice = bytes.subarray(state.offset, state.offset + len);
  state.offset += len;
  return slice;
}

function tryDecodeCanonicalBase64Url(value: string): Uint8Array | null {
  const bytes = decodeBase64UrlBytes(value);
  if (!bytes) return null;
  return encodeBase64UrlBytes(bytes) === value ? bytes : null;
}

function packInviteEnvelopeV2(envelope: InviteEnvelope): Uint8Array {
  const encoder = new TextEncoder();
  const body: number[] = [];
  let flags = 0;

  // r
  if (LOWERCASE_UUID_RE.test(envelope.r)) {
    flags |= 1 << 0;
    const hex = envelope.r.replace(/-/g, "");
    for (let i = 0; i < 32; i += 2) {
      body.push(parseInt(hex.slice(i, i + 2), 16));
    }
  } else {
    pushLengthPrefixedBytes(body, encoder.encode(envelope.r));
  }

  // k
  const kRaw = tryDecodeCanonicalBase64Url(envelope.k);
  if (kRaw) {
    flags |= 1 << 1;
    pushLengthPrefixedBytes(body, kRaw);
  } else {
    pushLengthPrefixedBytes(body, encoder.encode(envelope.k));
  }

  // t
  const tRaw = tryDecodeCanonicalBase64Url(envelope.t);
  if (tRaw) {
    flags |= 1 << 2;
    pushLengthPrefixedBytes(body, tRaw);
  } else {
    pushLengthPrefixedBytes(body, encoder.encode(envelope.t));
  }

  // te
  pushVarint(body, envelope.te);

  // s
  const sRaw = tryDecodeCanonicalBase64Url(envelope.s);
  if (sRaw) {
    flags |= 1 << 3;
    pushLengthPrefixedBytes(body, sRaw);
  } else {
    pushLengthPrefixedBytes(body, encoder.encode(envelope.s));
  }

  // ep
  if (envelope.ep !== undefined) {
    flags |= 1 << 4;
    body.push(envelope.ep.length & 0xff);
    for (const ep of envelope.ep) {
      const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d{1,5})$/.exec(ep);
      const ipv4 = m ? parseStrictIpv4Octets(m[1]) : null;
      const port = m ? Number(m[2]) : 0;
      if (ipv4 && port >= 1 && port <= 65535) {
        body.push(
          0x04,
          ipv4[0],
          ipv4[1],
          ipv4[2],
          ipv4[3],
          port >> 8,
          port & 0xff,
        );
      } else {
        body.push(0x00);
        pushLengthPrefixedBytes(body, encoder.encode(ep));
      }
    }
  }

  // tc
  if (envelope.tc !== undefined) {
    flags |= 1 << 5;
    const stripped = envelope.tc.slice(2);
    const tcRaw = tryDecodeCanonicalBase64Url(stripped);
    if (tcRaw) {
      flags |= 1 << 6;
      pushLengthPrefixedBytes(body, tcRaw);
    } else {
      pushLengthPrefixedBytes(body, encoder.encode(envelope.tc));
    }
  }

  // tcp
  if (envelope.tcp !== undefined) {
    flags |= 1 << 7;
    body.push((envelope.tcp >> 8) & 0xff, envelope.tcp & 0xff);
  }

  // sig
  if (envelope.sig !== undefined) {
    flags |= 1 << 8;
    pushLengthPrefixedBytes(body, encoder.encode(envelope.sig));
  }

  // exp
  if (envelope.exp !== undefined) {
    flags |= 1 << 9;
    pushVarint(body, envelope.exp);
  }

  const out = new Uint8Array(3 + body.length);
  out[0] = INVITE_V2_VERSION;
  out[1] = (flags >> 8) & 0xff;
  out[2] = flags & 0xff;
  out.set(body, 3);
  return out;
}

function unpackInviteEnvelopeV2(bytes: Uint8Array): InviteEnvelope | null {
  if (bytes.length < 3 || bytes[0] !== INVITE_V2_VERSION) {
    return null;
  }
  const flags = (bytes[1] << 8) | bytes[2];
  if ((flags & ~0x03ff) !== 0) {
    return null;
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const state = { offset: 3 };

  try {
    let r: string;
    if (flags & (1 << 0)) {
      if (state.offset + 16 > bytes.length) return null;
      const hex: string[] = [];
      for (let i = 0; i < 16; i++) {
        hex.push(bytes[state.offset++].toString(16).padStart(2, "0"));
      }
      const joined = hex.join("");
      r = `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20, 32)}`;
    } else {
      const rBytes = readLengthPrefixedBytes(bytes, state, 128);
      if (!rBytes) return null;
      r = decoder.decode(rBytes);
    }

    const kBytes = readLengthPrefixedBytes(bytes, state, 256);
    if (!kBytes) return null;
    const k =
      flags & (1 << 1)
        ? encodeBase64UrlBytes(kBytes)
        : decoder.decode(kBytes);

    const tBytes = readLengthPrefixedBytes(bytes, state, 256);
    if (!tBytes) return null;
    const t =
      flags & (1 << 2)
        ? encodeBase64UrlBytes(tBytes)
        : decoder.decode(tBytes);

    const te = readVarint(bytes, state);
    if (te === null) return null;

    const sBytes = readLengthPrefixedBytes(bytes, state, 512);
    if (!sBytes) return null;
    const s =
      flags & (1 << 3)
        ? encodeBase64UrlBytes(sBytes)
        : decoder.decode(sBytes);

    const envelope: InviteEnvelope = { r, k, t, te, s };

    if (flags & (1 << 4)) {
      if (state.offset >= bytes.length) return null;
      const count = bytes[state.offset++];
      if (count > 6) return null;
      const ep: string[] = [];
      for (let i = 0; i < count; i++) {
        if (state.offset >= bytes.length) return null;
        const kind = bytes[state.offset++];
        if (kind === 0x04) {
          if (state.offset + 6 > bytes.length) return null;
          const o0 = bytes[state.offset++];
          const o1 = bytes[state.offset++];
          const o2 = bytes[state.offset++];
          const o3 = bytes[state.offset++];
          const port = (bytes[state.offset++] << 8) | bytes[state.offset++];
          ep.push(`${o0}.${o1}.${o2}.${o3}:${port}`);
        } else if (kind === 0x00) {
          const epBytes = readLengthPrefixedBytes(bytes, state, 128);
          if (!epBytes) return null;
          ep.push(decoder.decode(epBytes));
        } else {
          return null;
        }
      }
      envelope.ep = ep;
    }

    if (flags & (1 << 5)) {
      const tcBytes = readLengthPrefixedBytes(bytes, state, 512);
      if (!tcBytes) return null;
      envelope.tc =
        flags & (1 << 6)
          ? `tc${encodeBase64UrlBytes(tcBytes)}`
          : decoder.decode(tcBytes);
    } else if (flags & (1 << 6)) {
      return null;
    }

    if (flags & (1 << 7)) {
      if (state.offset + 2 > bytes.length) return null;
      envelope.tcp = (bytes[state.offset++] << 8) | bytes[state.offset++];
    }

    if (flags & (1 << 8)) {
      const sigBytes = readLengthPrefixedBytes(bytes, state, 512);
      if (!sigBytes) return null;
      envelope.sig = decoder.decode(sigBytes);
    }

    if (flags & (1 << 9)) {
      const exp = readVarint(bytes, state);
      if (exp === null) return null;
      envelope.exp = exp;
    }

    if (state.offset !== bytes.length) {
      return null;
    }

    return envelope;
  } catch {
    return null;
  }
}

function validateInviteEndpointsAndSignaling(
  envelope: Pick<InviteEnvelope, "r" | "ep" | "sig">,
  logger: ListenTogetherLogger,
  safeUrl?: string,
): string | null {
  if (envelope.ep) {
    if (envelope.ep.length > 6) {
      if (safeUrl !== undefined) {
        logger.warn?.("Rejected invite URL", {
          reason: "TOO_MANY_DIRECT_ENDPOINTS",
          roomId: envelope.r,
          count: envelope.ep.length,
          url: safeUrl,
        });
      } else {
        logger.warn?.("Rejected invite envelope: too many direct endpoints", {
          roomId: envelope.r,
          count: envelope.ep.length,
        });
      }
      return "Invalid direct endpoint in invite envelope";
    }
    if (envelope.ep.some((ep) => !isValidDirectEndpoint(ep, logger))) {
      if (safeUrl !== undefined) {
        logger.warn?.("Rejected invite URL", {
          reason: "INVALID_DIRECT_ENDPOINT",
          roomId: envelope.r,
          url: safeUrl,
        });
      }
      return "Invalid direct endpoint in invite envelope";
    }
  }
  if (
    envelope.sig !== undefined &&
    !isAllowedSignalingUrl(envelope.sig, true, logger)
  ) {
    if (safeUrl !== undefined) {
      logger.warn?.("Rejected invite URL", {
        reason: "INVALID_SIGNALING_URL",
        roomId: envelope.r,
        url: safeUrl,
      });
    }
    return "Invalid signaling URL in invite envelope";
  }
  return null;
}

/** Encodes a validated `InviteEnvelope` into a compact `ytmd://l/...` URL. */
export function encodeInviteUrl(
  envelope: InviteEnvelope,
  logger: ListenTogetherLogger = noopLogger,
): string {
  if (!Value.Check(InviteEnvelopeSchema, envelope)) {
    logger.warn?.("Rejected invalid invite envelope during encode", {
      errors: collectValidationErrors(InviteEnvelopeSchema, envelope),
    });
    throw new Error("Invalid invite envelope");
  }
  const validationError = validateInviteEndpointsAndSignaling(envelope, logger);
  if (validationError) {
    throw new Error(validationError);
  }
  return (
    INVITE_URL_COMPACT_PREFIX +
    encodeBase64UrlBytes(packInviteEnvelopeV2(envelope))
  );
}

/** Parses and validates a `ytmd://l/...` or legacy `ytmd://listen/v1/...` invite URL. */
export function parseInviteUrl(
  rawUrl: string,
  logger: ListenTogetherLogger = noopLogger,
): InviteEnvelope | null {
  const safeUrl =
    typeof rawUrl === "string" ? redactInviteUrl(rawUrl).slice(0, 256) : "";
  if (typeof rawUrl !== "string") {
    logger.warn?.("Rejected invite URL", {
      reason: "INVALID_PREFIX",
      url: safeUrl,
    });
    return null;
  }

  let parsed: unknown;
  if (rawUrl.startsWith(INVITE_URL_COMPACT_PREFIX)) {
    const encoded = rawUrl.slice(INVITE_URL_COMPACT_PREFIX.length);
    if (!encoded || encoded.length > 4096) {
      logger.warn?.("Rejected invite URL", {
        reason: "INVALID_LENGTH",
        length: encoded.length,
        url: safeUrl,
      });
      return null;
    }
    const rawBytes = decodeBase64UrlBytes(encoded);
    if (rawBytes === null) {
      logger.warn?.("Rejected invite URL", {
        reason: "INVALID_BASE64URL",
        url: safeUrl,
      });
      return null;
    }
    parsed = unpackInviteEnvelopeV2(rawBytes);
    if (parsed === null) {
      logger.warn?.("Rejected invite URL", {
        reason: "INVALID_COMPACT_PAYLOAD",
        url: safeUrl,
      });
      return null;
    }
  } else if (rawUrl.startsWith(INVITE_URL_PREFIX)) {
    const encoded = rawUrl.slice(INVITE_URL_PREFIX.length);
    if (!encoded || encoded.length > 4096) {
      logger.warn?.("Rejected invite URL", {
        reason: "INVALID_LENGTH",
        length: encoded.length,
        url: safeUrl,
      });
      return null;
    }
    const json = decodeBase64UrlUtf8(encoded);
    if (json === null) {
      logger.warn?.("Rejected invite URL", {
        reason: "INVALID_BASE64URL",
        url: safeUrl,
      });
      return null;
    }
    try {
      parsed = JSON.parse(json);
    } catch {
      logger.warn?.("Rejected invite URL", {
        reason: "INVALID_JSON",
        url: safeUrl,
      });
      return null;
    }
  } else {
    logger.warn?.("Rejected invite URL", {
      reason: "INVALID_PREFIX",
      url: safeUrl,
    });
    return null;
  }
  if (!Value.Check(InviteEnvelopeSchema, parsed)) {
    logger.warn?.("Rejected invite URL", {
      reason: "SCHEMA_VALIDATION_FAILED",
      url: safeUrl,
      errors: collectValidationErrors(InviteEnvelopeSchema, parsed),
    });
    return null;
  }
  if (validateInviteEndpointsAndSignaling(parsed, logger, safeUrl)) {
    return null;
  }
  return parsed;
}
