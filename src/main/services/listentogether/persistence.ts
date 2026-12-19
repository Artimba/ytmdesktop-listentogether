import crypto from "node:crypto";
import path from "node:path";
import { app } from "electron";
import type {
  FavoriteRoomEntry,
  FriendEntry,
  ListenTogetherActionResult,
} from "~shared/listentogether/ipc";
import { redactInviteUrl, redactLogUrl, type ListenTogetherLogger } from "~shared/listentogether/logger";
import { isAllowedSignalingUrl, type QueueTrack } from "~shared/listentogether/protocol";
import type ConfigStore from "../configstore";
import { generateEd25519Keypair, type Ed25519Keypair } from "./crypto";
import { extractRelayHost } from "./session-role";
import {
  extractRegionIdFromTcAddress,
  isUnpinnedTcAddress,
} from "./transport";

export interface ListenTogetherPersistenceDeps {
  configStore: ConfigStore;
  logger: ListenTogetherLogger;
  nowMs: () => number;
  wallNowMs: () => number;
}

/**
 * Manages persisted Listen Together configuration, identity keypairs,
 * favorites/recents, persistent queues, and the friends list.
 */
export class ListenTogetherPersistence {
  private readonly configStore: ConfigStore;
  private readonly logger: ListenTogetherLogger;
  private readonly nowMs: () => number;
  private readonly wallNowMs: () => number;

  public clientSlug = "";
  public displayName = "";
  public persistentRoomEnabled = true;
  public persistentRoomName = "";
  public favoriteRooms: FavoriteRoomEntry[] = [];
  public recentRooms: FavoriteRoomEntry[] = [];
  public friends: FriendEntry[] = [];
  public pendingFriendRemovals: string[] = [];
  public signalingUrl: string | null = null;
  public trustedSignalingHosts: string[] = [];
  public lanDiscoveryEnabled = false;
  public tailcatDerpMapUrl: string | null = null;

  constructor(deps: ListenTogetherPersistenceDeps) {
    this.configStore = deps.configStore;
    this.logger = deps.logger;
    this.nowMs = deps.nowMs;
    this.wallNowMs = deps.wallNowMs;
  }

  public loadConfigState(): void {
    const cfg = this.configStore.get("listenTogether") as
      | Record<string, unknown>
      | undefined;

    const rawSlug =
      cfg?.clientSlug ??
      this.configStore.get("listenTogether.clientSlug");
    if (
      typeof rawSlug === "string" &&
      /^[a-z0-9_-]{6,64}$/i.test(rawSlug.trim())
    ) {
      this.clientSlug = rawSlug.trim();
    } else if (!this.clientSlug) {
      this.clientSlug = `usr_${crypto.randomBytes(6).toString("hex")}`;
      this.configStore.set("listenTogether.clientSlug", this.clientSlug);
    }

    this.displayName =
      typeof cfg?.displayName === "string" ? cfg.displayName : "";

    const rawPersistentEnabled =
      cfg?.persistentRoomEnabled ??
      this.configStore.get("listenTogether.persistentRoomEnabled");
    this.persistentRoomEnabled =
      typeof rawPersistentEnabled === "boolean" ? rawPersistentEnabled : true;

    const rawPersistentName =
      cfg?.persistentRoomName ??
      this.configStore.get("listenTogether.persistentRoomName");
    this.persistentRoomName =
      typeof rawPersistentName === "string"
        ? rawPersistentName.trim().slice(0, 48)
        : "";

    const rawFavorites =
      cfg?.favoriteRooms ??
      this.configStore.get("listenTogether.favoriteRooms");
    this.favoriteRooms = Array.isArray(rawFavorites)
      ? rawFavorites.filter(
          (r): r is FavoriteRoomEntry =>
            Boolean(
              r &&
                typeof r.id === "string" &&
                typeof r.hostPubKeyB64 === "string",
            ),
        )
      : [];

    const rawRecents =
      cfg?.recentRooms ??
      this.configStore.get("listenTogether.recentRooms");
    this.recentRooms = Array.isArray(rawRecents)
      ? rawRecents
          .filter(
            (r): r is FavoriteRoomEntry =>
              Boolean(
                r &&
                  typeof r.id === "string" &&
                  typeof r.hostPubKeyB64 === "string",
              ),
          )
          .slice(0, 5)
      : [];

    const rawPendingRemovals =
      cfg?.pendingFriendRemovals ??
      this.configStore.get("listenTogether.pendingFriendRemovals");
    this.pendingFriendRemovals = Array.isArray(rawPendingRemovals)
      ? rawPendingRemovals.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [];

    const prevFriendsByKey = new Map(
      this.friends.map((f) => [f.pubKeyB64, f]),
    );
    const rawFriends =
      cfg?.friends ?? this.configStore.get("listenTogether.friends");
    this.friends = Array.isArray(rawFriends)
      ? rawFriends
          .filter(
            (f): f is FriendEntry =>
              Boolean(
                f &&
                  typeof f.pubKeyB64 === "string" &&
                  typeof f.displayName === "string",
              ),
          )
          .map((f) => {
            const prev = prevFriendsByKey.get(f.pubKeyB64);
            return {
              ...f,
              status: prev?.status ?? "unknown",
              roomId: prev?.roomId ?? null,
              roomName: prev?.roomName ?? null,
              memberCount: prev?.memberCount,
              trackTitle: prev?.trackTitle ?? null,
              positionSec: prev?.positionSec,
              durationSec: prev?.durationSec,
            };
          })
      : [];

    this.signalingUrl =
      typeof cfg?.signalingUrl === "string" && cfg.signalingUrl.trim()
        ? cfg.signalingUrl
        : null;
    this.trustedSignalingHosts = Array.isArray(cfg?.trustedSignalingHosts)
      ? (cfg.trustedSignalingHosts as string[])
      : [];

    const rawLan =
      cfg?.lanDiscoveryEnabled ??
      this.configStore.get("listenTogether.lanDiscoveryEnabled");
    this.lanDiscoveryEnabled = Boolean(rawLan);

    this.tailcatDerpMapUrl =
      typeof cfg?.tailcatDerpMapUrl === "string" && cfg.tailcatDerpMapUrl.trim()
        ? cfg.tailcatDerpMapUrl
        : null;
  }

  public getPersistentTailcatStateDir(): string | null {
    try {
      const userData = app?.getPath?.("userData");
      if (typeof userData === "string" && userData.trim()) {
        return path.join(userData, "listentogether-tailcat-state");
      }
    } catch {
      // Ignore in test environments without Electron app.getPath
    }
    return null;
  }

  public resolveRoomIdentity(): {
    hostKeypair: Ed25519Keypair;
    roomId: string;
  } {
    if (this.persistentRoomEnabled) {
      const savedKey = this.configStore.get(
        "listenTogether.persistentHostKeypair",
      ) as { publicKeyB64?: string; privateKeyPem?: string } | undefined;
      const savedRoomId = this.configStore.get(
        "listenTogether.persistentRoomId",
      ) as string | undefined;
      if (
        savedKey?.publicKeyB64 &&
        savedKey?.privateKeyPem &&
        typeof savedRoomId === "string" &&
        savedRoomId.trim()
      ) {
        try {
          const privateKey = crypto.createPrivateKey(savedKey.privateKeyPem);
          return {
            hostKeypair: {
              publicKeyB64: savedKey.publicKeyB64,
              privateKey,
            },
            roomId: savedRoomId,
          };
        } catch {
          // Fall through to generate fresh persistent identity
        }
      }
      const generated = generateEd25519Keypair();
      const newRoomId = crypto.randomUUID();
      const privateKeyPem = generated.privateKey.export({
        type: "pkcs8",
        format: "pem",
      });
      this.configStore.set("listenTogether.persistentHostKeypair", {
        publicKeyB64: generated.publicKeyB64,
        privateKeyPem: String(privateKeyPem),
      });
      this.configStore.set("listenTogether.persistentRoomId", newRoomId);
      return { hostKeypair: generated, roomId: newRoomId };
    }
    return {
      hostKeypair: generateEd25519Keypair(),
      roomId: crypto.randomUUID(),
    };
  }

  public saveDisplayName(name: string): void {
    this.displayName = name;
    this.configStore.set("listenTogether.displayName", name);
  }

  public savePersistentRoom(enabled: boolean, roomName?: string): void {
    this.persistentRoomEnabled = Boolean(enabled);
    this.configStore.set(
      "listenTogether.persistentRoomEnabled",
      this.persistentRoomEnabled,
    );
    if (typeof roomName === "string") {
      this.savePersistentRoomName(roomName);
    }
  }

  public savePersistentRoomName(roomName: string): void {
    this.persistentRoomName = roomName.trim().slice(0, 48);
    this.configStore.set(
      "listenTogether.persistentRoomName",
      this.persistentRoomName,
    );
  }

  public saveFavoriteRooms(): void {
    this.configStore.set("listenTogether.favoriteRooms", this.favoriteRooms);
  }

  public removeFavoriteRoom(id: string): void {
    this.favoriteRooms = this.favoriteRooms.filter((r) => r.id !== id);
    this.saveFavoriteRooms();
  }

  public toggleFavoriteAutoJoin(id: string, autoJoin: boolean): void {
    this.favoriteRooms = this.favoriteRooms.map((r) =>
      r.id === id ? { ...r, autoJoin: Boolean(autoJoin) } : r,
    );
    this.saveFavoriteRooms();
  }

  public isRoomFavorited(roomKey: string | null): boolean {
    if (!roomKey) return false;
    return this.favoriteRooms.some((r) => r.id === roomKey);
  }

  public toggleFavoriteRoom(entry: Omit<FavoriteRoomEntry, "lastJoinedAtMs">): void {
    const existing = this.favoriteRooms.find((r) => r.id === entry.id);
    if (existing) {
      this.favoriteRooms = this.favoriteRooms.filter((r) => r.id !== entry.id);
      this.saveFavoriteRooms();
      return;
    }
    const next: FavoriteRoomEntry = {
      ...entry,
      label: entry.label.slice(0, 64),
      lastJoinedAtMs: this.wallNowMs(),
    };
    this.favoriteRooms = [next, ...this.favoriteRooms].slice(0, 12);
    this.saveFavoriteRooms();
  }

  public findSavedRoom(id: string): FavoriteRoomEntry | undefined {
    return (
      this.favoriteRooms.find((r) => r.id === id) ??
      this.recentRooms.find((r) => r.id === id)
    );
  }

  public loadPersistentQueue(roomId: string): QueueTrack[] {
    const raw = this.configStore.get("listenTogether.persistentQueue") as
      | Record<string, unknown>
      | unknown[]
      | undefined;
    if (!raw || Array.isArray(raw) || typeof raw !== "object") return [];
    const roomTracks = raw[roomId];
    if (!Array.isArray(roomTracks)) return [];
    return roomTracks.filter(
      (t): t is QueueTrack =>
        Boolean(
          t && typeof t.entryId === "string" && typeof t.videoId === "string",
        ),
    );
  }

  public savePersistentQueue(roomId: string, snapshot: QueueTrack[]): void {
    if (!this.persistentRoomEnabled) return;
    const raw = this.configStore.get("listenTogether.persistentQueue");
    const existing: Record<string, QueueTrack[]> =
      raw && !Array.isArray(raw) && typeof raw === "object"
        ? { ...(raw as Record<string, QueueTrack[]>) }
        : {};
    existing[roomId] = snapshot.slice(0, 50);
    this.configStore.set("listenTogether.persistentQueue", existing);
  }

  public recordRecentRoom(
    entry: Omit<FavoriteRoomEntry, "signalingUrl" | "autoJoin" | "lastJoinedAtMs">,
  ): void {
    const full: FavoriteRoomEntry = {
      ...entry,
      label: entry.label.slice(0, 64),
      signalingUrl: this.signalingUrl,
      autoJoin: false,
      lastJoinedAtMs: this.wallNowMs(),
    };
    this.recentRooms = [
      full,
      ...this.recentRooms.filter((r) => r.id !== entry.id),
    ].slice(0, 5);
    this.configStore.set("listenTogether.recentRooms", this.recentRooms);
  }

  public saveFriends(): void {
    this.configStore.set(
      "listenTogether.friends",
      this.friends.map((f) => ({
        pubKeyB64: f.pubKeyB64,
        displayName: f.displayName,
        tcAddress: f.tcAddress,
        tcPort: f.tcPort,
        addedAtMs: f.addedAtMs,
      })),
    );
  }

  public savePendingFriendRemovals(): void {
    this.configStore.set(
      "listenTogether.pendingFriendRemovals",
      this.pendingFriendRemovals,
    );
  }

  public clearPendingFriendRemoval(pubKeyB64: string): void {
    if (!this.pendingFriendRemovals.includes(pubKeyB64)) return;
    this.pendingFriendRemovals = this.pendingFriendRemovals.filter(
      (id) => id !== pubKeyB64,
    );
    this.savePendingFriendRemovals();
  }

  public addPendingFriendRemoval(pubKeyB64: string): void {
    if (this.pendingFriendRemovals.includes(pubKeyB64)) return;
    this.pendingFriendRemovals = [...this.pendingFriendRemovals, pubKeyB64];
    this.savePendingFriendRemovals();
  }

  public consumePendingFriendRemovals(sentIds: ReadonlySet<string>): void {
    this.pendingFriendRemovals = this.pendingFriendRemovals.filter(
      (id) => !sentIds.has(id),
    );
    this.savePendingFriendRemovals();
  }

  public upsertFriend(entry: {
    pubKeyB64: string;
    displayName: string;
    tcAddress?: string | null;
    tcPort?: number | null;
  }): void {
    const existing = this.friends.find((f) => f.pubKeyB64 === entry.pubKeyB64);
    const incomingTc = entry.tcAddress ?? null;
    const preserveExistingTc = Boolean(
      incomingTc &&
        existing?.tcAddress &&
        isUnpinnedTcAddress(incomingTc) &&
        extractRegionIdFromTcAddress(existing.tcAddress) !== null,
    );
    const updated: FriendEntry = {
      pubKeyB64: entry.pubKeyB64,
      displayName: entry.displayName.trim().slice(0, 32) || "Friend",
      tcAddress: preserveExistingTc
        ? existing!.tcAddress
        : (entry.tcAddress ?? existing?.tcAddress ?? null),
      tcPort: preserveExistingTc
        ? existing!.tcPort
        : (entry.tcPort ?? existing?.tcPort ?? null),
      addedAtMs: existing?.addedAtMs ?? this.nowMs(),
      status: existing?.status ?? "unknown",
      roomId: existing?.roomId ?? null,
      roomName: existing?.roomName ?? null,
      memberCount: existing?.memberCount,
      trackTitle: existing?.trackTitle ?? null,
      positionSec: existing?.positionSec,
      durationSec: existing?.durationSec,
    };
    this.friends = [
      updated,
      ...this.friends.filter((f) => f.pubKeyB64 !== entry.pubKeyB64),
    ];
    this.clearPendingFriendRemoval(entry.pubKeyB64);
    this.saveFriends();
  }

  public removeFriend(pubKeyB64: string): boolean {
    const existed = this.friends.some((f) => f.pubKeyB64 === pubKeyB64);
    this.friends = this.friends.filter((f) => f.pubKeyB64 !== pubKeyB64);
    if (existed) {
      this.saveFriends();
    }
    return existed;
  }

  public syncFriendsDisplayNamesFromMembers(
    members: ReadonlyArray<{ peerId: string; displayName: string }>,
  ): void {
    if (this.friends.length === 0 || members.length === 0) return;
    const byPeerId = new Map<string, string>();
    for (const m of members) {
      const clean = m.displayName.trim().slice(0, 32);
      if (clean) byPeerId.set(m.peerId, clean);
    }
    let changed = false;
    this.friends = this.friends.map((f) => {
      const nextName = byPeerId.get(f.pubKeyB64);
      if (nextName && nextName !== f.displayName) {
        changed = true;
        return { ...f, displayName: nextName };
      }
      return f;
    });
    if (changed) {
      this.saveFriends();
    }
  }

  public saveSignalingUrl(url: string | null): void {
    this.signalingUrl = url;
    this.configStore.set("listenTogether.signalingUrl", url);
  }

  public trustSignalingHost(host: string): void {
    const lower = host.toLowerCase();
    if (!this.trustedSignalingHosts.includes(lower)) {
      const updated = [...this.trustedSignalingHosts, lower];
      this.trustedSignalingHosts = updated;
      this.configStore.set("listenTogether.trustedSignalingHosts", updated);
    }
  }

  public updateSignalingUrl(rawUrl: string | null): ListenTogetherActionResult {
    if (rawUrl === null || rawUrl.trim() === "") {
      this.saveSignalingUrl(null);
      this.logger.info?.("Cleared Listen Together signaling URL");
      return { ok: true };
    }
    const trimmed = rawUrl.trim();
    if (!isAllowedSignalingUrl(trimmed, true, this.logger)) {
      this.logger.warn?.("Rejected invalid Listen Together signaling URL", {
        url: redactInviteUrl(redactLogUrl(trimmed)),
      });
      return {
        ok: false,
        error: "Enter a valid https:// or wss:// relay server URL.",
      };
    }
    this.saveSignalingUrl(trimmed);
    const host = extractRelayHost(trimmed);
    if (host) {
      this.trustSignalingHost(host);
    }
    this.logger.info?.("Updated Listen Together signaling URL", {
      url: redactLogUrl(trimmed),
    });
    return { ok: true };
  }

  public saveLanDiscoveryEnabled(enabled: boolean): void {
    this.lanDiscoveryEnabled = Boolean(enabled);
    this.configStore.set(
      "listenTogether.lanDiscoveryEnabled",
      this.lanDiscoveryEnabled,
    );
  }

  public saveTailcatDerpMapUrl(url: string | null): void {
    this.tailcatDerpMapUrl = url;
    this.configStore.set("listenTogether.tailcatDerpMapUrl", url);
  }

  public updateTailcatDerpMapUrl(
    rawUrl: string | null,
  ): ListenTogetherActionResult {
    if (rawUrl === null || rawUrl.trim() === "") {
      this.saveTailcatDerpMapUrl(null);
      this.logger.info?.("Cleared Listen Together Tailcat DERP map URL");
      return { ok: true };
    }
    const trimmed = rawUrl.trim();
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") {
        throw new Error("DERP map URL must use https://");
      }
    } catch {
      this.logger.warn?.(
        "Rejected invalid Listen Together Tailcat DERP map URL",
        {
          url: redactLogUrl(trimmed),
        },
      );
      return {
        ok: false,
        error: "Enter a valid https:// DERP map JSON URL.",
      };
    }
    this.saveTailcatDerpMapUrl(trimmed);
    this.logger.info?.("Updated Listen Together Tailcat DERP map URL", {
      url: redactLogUrl(trimmed),
    });
    return { ok: true };
  }
}
