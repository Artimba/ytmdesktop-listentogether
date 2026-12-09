import crypto from "node:crypto";
import type {
  FriendRequestUI,
  ListenTogetherActionResult,
} from "~shared/listentogether/ipc";
import type { ListenTogetherLogger } from "~shared/listentogether/logger";
import type { AppMessage } from "~shared/listentogether/protocol";
import {
  createHostHandshake,
  encryptFrame,
  type ClientAuth,
  type ClientHello,
} from "./crypto";
import type { ListenTogetherPersistence } from "./persistence";
import type {
  FriendAppMessage,
  RoomSessionRole,
  RoomStatusMeta,
} from "./session-role";
import {
  DirectWsHost,
  probeTailcatRoomStatus,
  TailcatHostSidecar,
  type DirectWsHostOptions,
  type TailcatHostSidecarOptions,
  type TransportConnection,
} from "./transport";

const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_JSON_BYTES = 16 * 1024;

export interface FriendsReferralDeps {
  persistence: ListenTogetherPersistence;
  logger: ListenTogetherLogger;
  nowMs: () => number;
  isTerminated?: () => boolean;
  isTailcatAvailable: () => boolean;
  getActiveRole: () => RoomSessionRole | null;
  getDirectHostOptions: () => DirectWsHostOptions | undefined;
  getCreateTailcatHost: () =>
    | ((options: TailcatHostSidecarOptions) => Pick<TailcatHostSidecar, "start" | "stop">)
    | undefined;
  emitStateChanged: () => void;
  executeGuestFriendJoin: (params: {
    friendPubKeyB64: string;
    tcAddress: string;
    tcPort: number;
  }) => Promise<ListenTogetherActionResult>;
  sendGuestFriendAnnounce: (msg: {
    fromPeerId: string;
    fromDisplayName: string;
    fromTcAddress: string;
    fromTcPort: number;
  }) => void;
}

/**
 * Manages the Friends graph, Tailcat online presence probing,
 * and Guest referral Tailcat sidecar/listener.
 */
export class FriendsReferralService {
  private readonly deps: FriendsReferralDeps;

  public pendingFriendRequests: FriendRequestUI[] = [];
  public sentFriendRequestPeerIds = new Set<string>();
  private friendProbeInFlight = false;
  private probeAbortController: AbortController | null = null;

  private guestRoomInviteUrl: string | null = null;
  private guestReferralHost: DirectWsHost | null = null;
  private guestReferralSidecar: Pick<TailcatHostSidecar, "start" | "stop"> | null =
    null;
  private guestReferralTcAddress: string | null = null;
  private guestReferralTcPort: number | null = null;

  constructor(deps: FriendsReferralDeps) {
    this.deps = deps;
  }

  public getGuestReferralEndpoint(): {
    address: string | null;
    port: number | null;
  } {
    return {
      address: this.guestReferralTcAddress,
      port: this.guestReferralTcPort,
    };
  }

  public cancelFriendProbes(): void {
    if (this.probeAbortController) {
      this.probeAbortController.abort();
      this.probeAbortController = null;
    }
  }

  public updateReferralStatusMeta(meta: RoomStatusMeta): void {
    this.guestReferralHost?.setStatusMeta(meta);
  }

  public flushPendingFriendRemovals(peerIds: readonly string[]): void {
    const role = this.deps.getActiveRole();
    const { persistence } = this.deps;
    if (!role || persistence.pendingFriendRemovals.length === 0) {
      return;
    }
    const selfPeerId = role.getSelfPeerId();
    const present = new Set(peerIds);
    const toSend = persistence.pendingFriendRemovals.filter((id) =>
      present.has(id),
    );
    if (toSend.length === 0) return;
    for (const targetPeerId of toSend) {
      role.sendFriendAppMessage(targetPeerId, {
        type: "FRIEND_REMOVE",
        targetPeerId,
        fromPeerId: selfPeerId,
      });
    }
    persistence.consumePendingFriendRemovals(new Set(toSend));
  }

  public sendFriendRequest(targetPeerId: string): ListenTogetherActionResult {
    const role = this.deps.getActiveRole();
    if (!role) {
      return { ok: false, error: "Must be in a room to add a friend" };
    }
    const selfPeerId = role.getSelfPeerId();
    if (!targetPeerId || targetPeerId === selfPeerId) {
      return { ok: false, error: "Invalid friend target" };
    }
    const { persistence } = this.deps;
    if (persistence.friends.some((f) => f.pubKeyB64 === targetPeerId)) {
      return { ok: true };
    }
    this.flushPendingFriendRemovals([targetPeerId]);
    this.sentFriendRequestPeerIds.add(targetPeerId);
    const tcEndpoint = role.getTailcatEndpoint();
    role.sendFriendAppMessage(targetPeerId, {
      type: "FRIEND_REQUEST",
      targetPeerId,
      fromPeerId: selfPeerId,
      fromDisplayName: persistence.displayName || "Listener",
      fromTcAddress: tcEndpoint.address ?? undefined,
      fromTcPort: tcEndpoint.port ?? undefined,
    });
    this.deps.emitStateChanged();
    return { ok: true };
  }

  public respondFriendRequest(
    requestId: string,
    accept: boolean,
  ): ListenTogetherActionResult {
    const req = this.pendingFriendRequests.find((r) => r.id === requestId);
    this.pendingFriendRequests = this.pendingFriendRequests.filter(
      (r) => r.id !== requestId,
    );
    if (!req) {
      this.deps.emitStateChanged();
      return { ok: false, error: "Friend request not found" };
    }
    if (accept) {
      const { persistence } = this.deps;
      persistence.upsertFriend({
        pubKeyB64: req.fromPubKeyB64,
        displayName: req.fromDisplayName,
        tcAddress: req.fromTcAddress,
        tcPort: req.fromTcPort,
      });
      this.sentFriendRequestPeerIds.delete(req.fromPubKeyB64);
      const role = this.deps.getActiveRole();
      if (role) {
        const selfPeerId = role.getSelfPeerId();
        const tcEndpoint = role.getTailcatEndpoint();
        role.sendFriendAppMessage(req.fromPubKeyB64, {
          type: "FRIEND_ACCEPT",
          targetPeerId: req.fromPubKeyB64,
          fromPeerId: selfPeerId,
          fromDisplayName: persistence.displayName || "Listener",
          fromTcAddress: tcEndpoint.address ?? undefined,
          fromTcPort: tcEndpoint.port ?? undefined,
        });
      }
    }
    this.deps.emitStateChanged();
    return { ok: true };
  }

  public removeFriend(pubKeyB64: string): ListenTogetherActionResult {
    const { persistence } = this.deps;
    const existed = persistence.removeFriend(pubKeyB64);
    this.sentFriendRequestPeerIds.delete(pubKeyB64);
    if (existed) {
      const role = this.deps.getActiveRole();
      if (role && role.isPeerReachable(pubKeyB64)) {
        role.sendFriendAppMessage(pubKeyB64, {
          type: "FRIEND_REMOVE",
          targetPeerId: pubKeyB64,
          fromPeerId: role.getSelfPeerId(),
        });
        persistence.clearPendingFriendRemoval(pubKeyB64);
      } else {
        persistence.addPendingFriendRemoval(pubKeyB64);
      }
    }
    this.deps.emitStateChanged();
    return { ok: true };
  }

  public handleIncomingFriendMessage(msg: FriendAppMessage): void {
    const role = this.deps.getActiveRole();
    if (!role) return;
    const selfPeerId = role.getSelfPeerId();
    if (msg.targetPeerId !== selfPeerId || msg.fromPeerId === selfPeerId) {
      return;
    }
    const { persistence } = this.deps;
    if (msg.type === "FRIEND_REQUEST") {
      if (persistence.friends.some((f) => f.pubKeyB64 === msg.fromPeerId)) {
        persistence.upsertFriend({
          pubKeyB64: msg.fromPeerId,
          displayName: msg.fromDisplayName,
          tcAddress: msg.fromTcAddress ?? null,
          tcPort: msg.fromTcPort ?? null,
        });
        const tcEndpoint = role.getTailcatEndpoint();
        role.sendFriendAppMessage(msg.fromPeerId, {
          type: "FRIEND_ACCEPT",
          targetPeerId: msg.fromPeerId,
          fromPeerId: selfPeerId,
          fromDisplayName: persistence.displayName || "Listener",
          fromTcAddress: tcEndpoint.address ?? undefined,
          fromTcPort: tcEndpoint.port ?? undefined,
        });
        this.deps.emitStateChanged();
        return;
      }
      this.pendingFriendRequests = [
        {
          id: msg.fromPeerId,
          fromPubKeyB64: msg.fromPeerId,
          fromDisplayName: msg.fromDisplayName,
          fromTcAddress: msg.fromTcAddress ?? null,
          fromTcPort: msg.fromTcPort ?? null,
          receivedAtMs: this.deps.nowMs(),
        },
        ...this.pendingFriendRequests.filter(
          (r) => r.fromPubKeyB64 !== msg.fromPeerId,
        ),
      ];
      this.deps.emitStateChanged();
      return;
    }
    if (msg.type === "FRIEND_ACCEPT") {
      this.sentFriendRequestPeerIds.delete(msg.fromPeerId);
      this.pendingFriendRequests = this.pendingFriendRequests.filter(
        (r) => r.fromPubKeyB64 !== msg.fromPeerId,
      );
      persistence.upsertFriend({
        pubKeyB64: msg.fromPeerId,
        displayName: msg.fromDisplayName,
        tcAddress: msg.fromTcAddress ?? null,
        tcPort: msg.fromTcPort ?? null,
      });
      this.deps.emitStateChanged();
      if (
        role.mode === "guest" &&
        this.guestReferralTcAddress &&
        this.guestReferralTcPort
      ) {
        this.deps.sendGuestFriendAnnounce({
          fromPeerId: selfPeerId,
          fromDisplayName: persistence.displayName || "Listener",
          fromTcAddress: this.guestReferralTcAddress,
          fromTcPort: this.guestReferralTcPort,
        });
      }
      return;
    }
    if (msg.type === "FRIEND_REMOVE") {
      persistence.removeFriend(msg.fromPeerId);
      this.pendingFriendRequests = this.pendingFriendRequests.filter(
        (r) => r.fromPubKeyB64 !== msg.fromPeerId,
      );
      this.deps.emitStateChanged();
    }
  }

  public handleFriendAnnounce(
    msg: Extract<AppMessage, { type: "FRIEND_ANNOUNCE" }>,
  ): void {
    const role = this.deps.getActiveRole();
    if (!role) return;
    const selfPeerId = role.getSelfPeerId();
    if (msg.fromPeerId === selfPeerId) return;
    const { persistence } = this.deps;
    if (!persistence.friends.some((f) => f.pubKeyB64 === msg.fromPeerId)) return;
    persistence.upsertFriend({
      pubKeyB64: msg.fromPeerId,
      displayName: msg.fromDisplayName,
      tcAddress: msg.fromTcAddress,
      tcPort: msg.fromTcPort,
    });
    this.deps.emitStateChanged();
  }

  public async joinFriend(
    pubKeyB64: string,
  ): Promise<ListenTogetherActionResult> {
    const friend = this.deps.persistence.friends.find(
      (f) => f.pubKeyB64 === pubKeyB64,
    );
    if (!friend) {
      return { ok: false, error: "Friend not found" };
    }
    if (!friend.tcAddress || !friend.tcPort) {
      return {
        ok: false,
        error: "No Tailcat address saved for this friend yet.",
      };
    }
    return this.deps.executeGuestFriendJoin({
      friendPubKeyB64: friend.pubKeyB64,
      tcAddress: friend.tcAddress,
      tcPort: friend.tcPort,
    });
  }

  public async refreshFriendsStatus(): Promise<void> {
    const { persistence, logger } = this.deps;
    if (
      this.friendProbeInFlight ||
      persistence.friends.length === 0 ||
      this.deps.isTerminated?.()
    ) {
      return;
    }
    this.friendProbeInFlight = true;
    const controller = new AbortController();
    this.probeAbortController = controller;
    const tailcatOk = this.deps.isTailcatAvailable();
    logger.info?.("Refreshing friends status", {
      friendCount: persistence.friends.length,
      tailcatAvailable: tailcatOk,
    });
    persistence.friends = persistence.friends.map((f) =>
      f.tcAddress && f.tcPort
        ? { ...f, status: "checking" }
        : { ...f, status: "offline" },
    );
    this.deps.emitStateChanged();

    try {
      if (tailcatOk) {
        let anyNameChanged = false;
        await Promise.all(
          persistence.friends.map(async (friend) => {
            if (controller.signal.aborted || this.deps.isTerminated?.()) return;
            if (!friend.tcAddress || !friend.tcPort) {
              logger.info?.("Friend missing Tailcat address/port", {
                displayName: friend.displayName,
                hasTcAddress: Boolean(friend.tcAddress),
                tcPort: friend.tcPort,
              });
              return;
            }
            const res = await probeTailcatRoomStatus({
              tcAddress: friend.tcAddress,
              remotePort: friend.tcPort,
              derpMapUrl: persistence.tailcatDerpMapUrl,
              timeoutMs: 4_500,
              signal: controller.signal,
              logger,
            });
            if (controller.signal.aborted || this.deps.isTerminated?.()) return;
            logger.info?.("Friend probe completed", {
              displayName: friend.displayName,
              online: res.online,
              memberCount: res.memberCount ?? null,
              hasTrack: Boolean(res.trackTitle),
            });
            persistence.friends = persistence.friends.map((f) => {
              if (f.pubKeyB64 !== friend.pubKeyB64) return f;
              const nextDisplayName =
                res.online && res.displayName ? res.displayName : f.displayName;
              if (nextDisplayName !== f.displayName) {
                anyNameChanged = true;
              }
              return {
                ...f,
                displayName: nextDisplayName,
                status: res.online ? "online" : "offline",
                roomId: res.online ? (res.roomId ?? null) : null,
                roomName: res.online ? (res.roomName ?? null) : null,
                memberCount: res.online ? res.memberCount : undefined,
                trackTitle: res.online ? (res.trackTitle ?? null) : null,
                positionSec: res.online ? res.positionSec : undefined,
                durationSec: res.online ? res.durationSec : undefined,
              };
            });
          }),
        );
        if (controller.signal.aborted || this.deps.isTerminated?.()) return;
        if (anyNameChanged) {
          persistence.saveFriends();
        }
      }
      if (controller.signal.aborted || this.deps.isTerminated?.()) return;
      persistence.friends = persistence.friends.map((f) =>
        f.status === "checking" ? { ...f, status: "offline" } : f,
      );
      this.deps.emitStateChanged();
    } finally {
      if (this.probeAbortController === controller) {
        this.probeAbortController = null;
      }
      this.friendProbeInFlight = false;
    }
  }

  public async startGuestReferralListener(params: {
    inviteUrl: string;
    roomId: string | null;
    roomName: string;
    memberCount: number;
  }): Promise<void> {
    const { persistence, logger } = this.deps;
    this.guestRoomInviteUrl = params.inviteUrl;
    if (this.guestReferralHost) {
      this.guestReferralHost.setStatusMeta({
        roomId: params.roomId ?? undefined,
        roomName: params.roomName,
        displayName: persistence.displayName || undefined,
        memberCount: params.memberCount,
      });
      return;
    }
    const createTailcatHost = this.deps.getCreateTailcatHost();
    if (!createTailcatHost && !this.deps.isTailcatAvailable()) {
      return;
    }
    const referralHost = new DirectWsHost({
      logger,
      ...this.deps.getDirectHostOptions(),
    });
    referralHost.setStatusMeta({
      roomId: params.roomId ?? undefined,
      roomName: params.roomName,
      displayName: persistence.displayName || undefined,
      memberCount: params.memberCount,
    });
    referralHost.onConnection((conn) => {
      this.handleGuestReferralConnection(conn);
    });
    let directPort = 0;
    try {
      const started = await referralHost.start({
        lookupId: `ref-${crypto.randomUUID().slice(0, 8)}`,
        label: persistence.displayName || "Listener",
        host: "127.0.0.1",
        announceMdns: false,
      });
      directPort = started.port;
    } catch {
      await referralHost.stop().catch(() => {});
      return;
    }
    if (this.deps.getActiveRole()?.mode !== "guest") {
      await referralHost.stop().catch(() => {});
      return;
    }
    this.guestReferralHost = referralHost;
    try {
      const sidecarOpts: TailcatHostSidecarOptions = { logger };
      const sidecar = createTailcatHost
        ? createTailcatHost(sidecarOpts)
        : new TailcatHostSidecar(sidecarOpts);
      const startedTc = await sidecar.start({
        localPort: directPort,
        derpMapUrl: persistence.tailcatDerpMapUrl,
        stateDir: persistence.getPersistentTailcatStateDir(),
        timeoutMs: 8_000,
      });
      const activeRole = this.deps.getActiveRole();
      if (activeRole?.mode !== "guest") {
        await sidecar.stop().catch(() => {});
        return;
      }
      this.guestReferralSidecar = sidecar;
      this.guestReferralTcAddress = startedTc.tcAddress;
      this.guestReferralTcPort = startedTc.remotePort;
      this.deps.sendGuestFriendAnnounce({
        fromPeerId: activeRole.getSelfPeerId(),
        fromDisplayName: persistence.displayName || "Listener",
        fromTcAddress: startedTc.tcAddress,
        fromTcPort: startedTc.remotePort,
      });
    } catch {
      await this.stopGuestReferralListener();
    }
  }

  public async stopGuestReferralListener(): Promise<void> {
    this.guestRoomInviteUrl = null;
    this.guestReferralTcAddress = null;
    this.guestReferralTcPort = null;
    if (this.guestReferralSidecar) {
      const sidecar = this.guestReferralSidecar;
      this.guestReferralSidecar = null;
      await sidecar.stop().catch(() => {});
    }
    if (this.guestReferralHost) {
      const host = this.guestReferralHost;
      this.guestReferralHost = null;
      await host.stop().catch(() => {});
    }
  }

  private handleGuestReferralConnection(conn: TransportConnection): void {
    const activeRole = this.deps.getActiveRole();
    if (activeRole?.mode !== "guest" || !this.guestRoomInviteUrl) {
      conn.close(1008, "Unavailable");
      return;
    }
    const { persistence, logger } = this.deps;
    const { hostKeypair } = persistence.resolveRoomIdentity();
    const peerRateKey = conn.peerAddress
      ? `direct:${conn.peerAddress}`
      : conn.remoteLabel;
    const handshake = createHostHandshake({
      roomId: activeRole.getRoomId() ?? "referral",
      lookupId: "referral",
      epoch: 0,
      roomSalt: crypto.randomBytes(16),
      hostKeypair,
      isTrustedFriend: (pubKey) =>
        persistence.friends.some((f) => f.pubKeyB64 === pubKey),
      peerRateKey,
      logger,
    });
    let stage: "await_hello" | "await_auth" | "done" = "await_hello";
    const timer = setTimeout(() => {
      if (stage !== "done") conn.close(1008, "Timeout");
    }, HANDSHAKE_TIMEOUT_MS);
    const unsub = conn.onMessage((buf) => {
      if (buf.byteLength > MAX_HANDSHAKE_JSON_BYTES) {
        conn.close(1009, "Frame too large");
        return;
      }
      try {
        const msg = JSON.parse(buf.toString("utf8")) as ClientHello | ClientAuth;
        if (stage === "await_hello") {
          const hello = handshake.receiveClientHello(msg as ClientHello);
          stage = "await_auth";
          conn.send(Buffer.from(JSON.stringify(hello), "utf8"));
          return;
        }
        if (stage === "await_auth") {
          const authRes = handshake.verifyClientAuth(msg as ClientAuth);
          stage = "done";
          clearTimeout(timer);
          unsub();
          conn.send(Buffer.from(JSON.stringify(authRes.serverAuth), "utf8"));
          if (this.guestRoomInviteUrl) {
            const payload = Buffer.from(
              JSON.stringify({
                type: "FRIEND_REFERRAL",
                inviteUrl: this.guestRoomInviteUrl,
              }),
              "utf8",
            );
            conn.send(encryptFrame(authRes.session, payload, logger));
          }
          setTimeout(() => conn.close(1000, "Referred"), 50);
        }
      } catch {
        clearTimeout(timer);
        unsub();
        conn.close(1008, "Auth failed");
      }
    });
  }
}
