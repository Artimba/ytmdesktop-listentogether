import {
  noopLogger,
  redactLogUrl,
  type ListenTogetherLogger,
} from "./logger";

export type Ipv4Octets = [number, number, number, number];

/** Parses a dotted-quad IPv4 string strictly without leading zeroes. */
export function parseStrictIpv4Octets(host: string): Ipv4Octets | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const raw = match[i];
    if (raw.length > 1 && raw.startsWith("0")) return null;
    const val = Number(raw);
    if (!Number.isInteger(val) || val < 0 || val > 255) return null;
    octets.push(val);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

/** Returns true for IPv4 ranges that are always blocked (unspecified, loopback, link-local, multicast/reserved). */
export function isAlwaysBlockedIpv4([o0, o1]: Ipv4Octets): boolean {
  if (o0 === 0) return true; // 0.0.0.0/8 unspecified
  if (o0 === 127) return true; // 127.0.0.0/8 loopback
  if (o0 === 169 && o1 === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (o0 >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

/** Returns true for RFC1918 private or CGNAT/Tailscale (`100.64.0.0/10`) IPv4 ranges. */
export function isPrivateOrCgnatIpv4([o0, o1]: Ipv4Octets): boolean {
  if (o0 === 10) return true; // 10.0.0.0/8
  if (o0 === 172 && o1 >= 16 && o1 <= 31) return true; // 172.16.0.0/12
  if (o0 === 192 && o1 === 168) return true; // 192.168.0.0/16
  if (o0 === 100 && o1 >= 64 && o1 <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  return false;
}

/** Parses an IPv6 literal (without brackets or zone index) into 8 16-bit words. */
export function parseIpv6Words(host: string): number[] | null {
  if (!host || host.includes("%") || /\s/.test(host)) return null;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string, isTail: boolean): number[] | null => {
    if (segment === "") return [];
    const tokens = segment.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes(".")) {
        if (!isTail || i !== tokens.length - 1) return null;
        const ipv4 = parseStrictIpv4Octets(token);
        if (!ipv4) return null;
        words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        words.push(parseInt(token, 16));
      }
    }
    return words;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSegment(doubleColonParts[0], true);
    return words && words.length === 8 ? words : null;
  }

  const head = parseSegment(doubleColonParts[0], false);
  const tail = parseSegment(doubleColonParts[1], true);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array.from<number>({ length: missing }).fill(0), ...tail];
}

/** Extracts an embedded IPv4 address from IPv4-mapped, NAT64, or 6to4 IPv6 words. */
export function extractEmbeddedIpv4FromIpv6(
  words: number[],
): Ipv4Octets | null {
  const words0to3Zero =
    words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0;
  if (
    words0to3Zero &&
    words[4] === 0 &&
    (words[5] === 0xffff ||
      (words[5] === 0 && (words[6] !== 0 || words[7] > 1)))
  ) {
    return [
      (words[6] >> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >> 8) & 0xff,
      words[7] & 0xff,
    ];
  }
  if (words0to3Zero && words[4] === 0xffff && words[5] === 0) {
    return [
      (words[6] >> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >> 8) & 0xff,
      words[7] & 0xff,
    ];
  }
  if (
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0
  ) {
    return [
      (words[6] >> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >> 8) & 0xff,
      words[7] & 0xff,
    ];
  }
  if (words[0] === 0x2002) {
    return [
      (words[1] >> 8) & 0xff,
      words[1] & 0xff,
      (words[2] >> 8) & 0xff,
      words[2] & 0xff,
    ];
  }
  return null;
}

/** Returns true for IPv6 ranges that are always blocked (unspecified, loopback, link-local, multicast, or blocked embedded IPv4). */
export function isAlwaysBlockedIpv6(words: number[]): boolean {
  const allZero = words.every((w) => w === 0);
  if (allZero) return true; // ::
  const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
  if (isLoopback) return true; // ::1
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((words[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast

  const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(words);
  if (embeddedIpv4 && isAlwaysBlockedIpv4(embeddedIpv4)) return true;

  return false;
}

/** Returns true for ULA (`fc00::/7`) or private/CGNAT embedded-IPv4 IPv6 addresses. */
export function isPrivateIpv6(words: number[]): boolean {
  if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(words);
  if (embeddedIpv4 && isPrivateOrCgnatIpv4(embeddedIpv4)) return true;
  return false;
}

function parseStrictPort(portStr: string): number | null {
  if (!/^\d{1,5}$/.test(portStr) || portStr.startsWith("0")) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return port;
}

function isAllowedIpv6Literal(
  ipv6: string,
  allowPrivateLiteral: boolean,
  safeUrl: string,
  logger: ListenTogetherLogger,
): boolean {
  const words = parseIpv6Words(ipv6);
  if (!words) {
    logger.warn?.("Rejected signaling URL", {
      reason: "INVALID_IPV6",
      url: safeUrl,
    });
    return false;
  }
  if (isAlwaysBlockedIpv6(words)) {
    logger.warn?.("Rejected signaling URL", {
      reason: "SSRF_BLOCKED_IP",
      url: safeUrl,
    });
    return false;
  }
  if (!allowPrivateLiteral && isPrivateIpv6(words)) {
    logger.warn?.("Rejected signaling URL", {
      reason: "SSRF_PRIVATE_IP_DISALLOWED",
      url: safeUrl,
    });
    return false;
  }
  return true;
}

/**
 * Validates direct P2P endpoints strictly as `IPv4:port` or `[IPv6]:port` with ports 1024..65535,
 * rejecting loopback, unspecified, link-local/metadata, and multicast addresses.
 */
export function isValidDirectEndpoint(
  ep: string,
  logger: ListenTogetherLogger = noopLogger,
): boolean {
  if (!ep || ep.length > 64) {
    logger.warn?.("Rejected direct endpoint", {
      reason: "INVALID_LENGTH",
      length: ep ? ep.length : 0,
    });
    return false;
  }

  if (ep.startsWith("[")) {
    const closeIdx = ep.indexOf("]:");
    if (closeIdx <= 1) {
      logger.warn?.("Rejected direct endpoint", {
        reason: "MALFORMED_IPV6_ENDPOINT",
        endpoint: ep,
      });
      return false;
    }
    const host = ep.slice(1, closeIdx);
    const portStr = ep.slice(closeIdx + 2);
    if (parseStrictPort(portStr) === null) {
      logger.warn?.("Rejected direct endpoint", {
        reason: "INVALID_PORT",
        endpoint: ep,
      });
      return false;
    }
    const words = parseIpv6Words(host);
    if (!words) {
      logger.warn?.("Rejected direct endpoint", {
        reason: "INVALID_IPV6",
        endpoint: ep,
      });
      return false;
    }
    if (isAlwaysBlockedIpv6(words)) {
      logger.warn?.("Rejected direct endpoint", {
        reason: "SSRF_BLOCKED_IPV6",
        endpoint: ep,
      });
      return false;
    }
    return true;
  }

  const colonIdx = ep.lastIndexOf(":");
  if (colonIdx <= 0) {
    logger.warn?.("Rejected direct endpoint", {
      reason: "MALFORMED_IPV4_ENDPOINT",
      endpoint: ep,
    });
    return false;
  }
  const host = ep.slice(0, colonIdx);
  const portStr = ep.slice(colonIdx + 1);
  if (parseStrictPort(portStr) === null) {
    logger.warn?.("Rejected direct endpoint", {
      reason: "INVALID_PORT",
      endpoint: ep,
    });
    return false;
  }
  const octets = parseStrictIpv4Octets(host);
  if (!octets) {
    logger.warn?.("Rejected direct endpoint", {
      reason: "INVALID_IPV4",
      endpoint: ep,
    });
    return false;
  }
  if (isAlwaysBlockedIpv4(octets)) {
    logger.warn?.("Rejected direct endpoint", {
      reason: "SSRF_BLOCKED_IPV4",
      endpoint: ep,
    });
    return false;
  }
  return true;
}

/**
 * Validates signaling server URLs against SSRF constraints (`wss:`/`https:` only, no credentials,
 * never loopback/link-local/metadata; private/Tailscale literals require `allowPrivateLiteral = true`).
 */
export function isAllowedSignalingUrl(
  url: string,
  allowPrivateLiteral = false,
  logger: ListenTogetherLogger = noopLogger,
): boolean {
  const safeUrl = redactLogUrl(url).slice(0, 256);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    logger.warn?.("Rejected signaling URL", {
      reason: "INVALID_URL",
      url: safeUrl,
    });
    return false;
  }

  if (parsed.protocol !== "wss:" && parsed.protocol !== "https:") {
    logger.warn?.("Rejected signaling URL", {
      reason: "DISALLOWED_PROTOCOL",
      protocol: parsed.protocol,
      url: safeUrl,
    });
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    logger.warn?.("Rejected signaling URL", {
      reason: "CREDENTIALS_NOT_ALLOWED",
      url: safeUrl,
    });
    return false;
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!rawHost) {
    logger.warn?.("Rejected signaling URL", {
      reason: "EMPTY_HOST",
      url: safeUrl,
    });
    return false;
  }

  if (
    rawHost === "localhost" ||
    rawHost.endsWith(".localhost") ||
    rawHost === "metadata.google.internal"
  ) {
    logger.warn?.("Rejected signaling URL", {
      reason: "SSRF_BLOCKED_HOST",
      host: rawHost,
      url: safeUrl,
    });
    return false;
  }

  if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
    return isAllowedIpv6Literal(
      rawHost.slice(1, -1),
      allowPrivateLiteral,
      safeUrl,
      logger,
    );
  }

  const ipv4 = parseStrictIpv4Octets(rawHost);
  if (ipv4) {
    if (isAlwaysBlockedIpv4(ipv4)) {
      logger.warn?.("Rejected signaling URL", {
        reason: "SSRF_BLOCKED_IP",
        url: safeUrl,
      });
      return false;
    }
    if (!allowPrivateLiteral && isPrivateOrCgnatIpv4(ipv4)) {
      logger.warn?.("Rejected signaling URL", {
        reason: "SSRF_PRIVATE_IP_DISALLOWED",
        url: safeUrl,
      });
      return false;
    }
    return true;
  }

  if (rawHost.includes(":")) {
    return isAllowedIpv6Literal(rawHost, allowPrivateLiteral, safeUrl, logger);
  }

  return true;
}
