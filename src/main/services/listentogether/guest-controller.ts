import crypto from "node:crypto";
import type {
  ListenTogetherActionResult,
  ListenTogetherActiveRoomUIState,
  ListenTogetherEndedUIState,
  ListenTogetherSyncStatus,
} from "~shared/listentogether/ipc";
import { ClockSync } from "~shared/listentogether/clock";
import { DriftController } from "~shared/listentogether/drift";
import {
  redactInviteUrl,
  redactLogUrl,
  type ListenTogetherLogger,
} from "~shared/listentogether/logger";
import {
  computeSkipVotesRequired,
  decodeAppMessage,
  parseInviteUrl,
  type AppMessage,
  type InviteEnvelope,
  type PlaybackAnchor,
  type QueueTrack,
  type QueueTrackMeta,
  type Role,
  type RoomMember,
  type RoomSettings,
} from "~shared/listentogether/protocol";
import { projectAnchorPosSec } from "~shared/listentogether/room-fsm";
import {
  createGuestHandshake,
  decryptFrame,
  encryptFrame,
  HandshakeError,
  type Ed25519Keypair,
  type HostHello,
  type LinkSession,
  type ServerAuth,
} from "./crypto";
import type { FriendsReferralService } from "./friends-referral";
import type { GuestPlaylistStager } from "./guest-playlist-stager";
import type { ListenTogetherPersistence } from "./persistence";
import {
  clampRemotePos,
  sanitizeDisplayName,
  type ActionRejectedReason,
  type ActiveRoomUIBase,
  type FriendAppMessage,
  type RoomSessionRole,
  type RoomStatusMeta,
} from "./session-role";
import {
  DirectWsTransport,
  RelayWsTransport,
  TailcatWsTransport,
  TransportManager,
  type DirectWebSocketFactory,
  type DiscoveredLanRoom,
  type RelayWsTransportOptions,
  type TailcatWsTransportOptions,
  type TransportConnection,
  type TransportMode,
} from "./transport";
import type { YtmPlaybackBridge } from "./ytm-bridge";

const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_JSON_BYTES = 16 * 1024;
const CLOCK_BURST_COUNT = 5;
const CLOCK_BURST_INTERVAL_MS = 200;
const CLOCK_STEADY_INTERVAL_MS = 5_000;
const HOST_GRACE_WINDOW_MS = 20_000;

export type ActiveGuestJoinParams =
  | {
      kind: "url";
      rawUrl: string;
      envelope: InviteEnvelope;
    }
  | {
      kind: "passcode";
      code: string;
      lookupId: string;
      passcodeAuthKey: Buffer;
      lanEndpoint?: string;
    }
  | {
      kind: "friend";
      friendPubKeyB64: string;
      tcAddress: string;
      tcPort: number;
    };

export type GuestAuthResult = {
  session: LinkSession;
  earlyFrames: Buffer[];
};

export interface GuestSessionControllerDeps {
  persistence: ListenTogetherPersistence;
  friendsReferral: FriendsReferralService;
  guestStager: GuestPlaylistStager;
  ytmBridge: YtmPlaybackBridge;
  logger: ListenTogetherLogger;
  nowMs: () => number;
  wallNowMs: () => number;
  isTerminated: () => boolean;
  isEndedStateActive: () => boolean;
  isTailcatAvailable: () => boolean;
  getRawDiscoveredLanRooms: () => DiscoveredLanRoom[];
  getCreateDirectWebSocket: () => DirectWebSocketFactory | undefined;
  getCreateTailcatTransport: () =>
    | ((options: TailcatWsTransportOptions) => TailcatWsTransport)
    | undefined;
  getCreateRelayTransport: () =>
    | ((options: RelayWsTransportOptions) => RelayWsTransport)
    | undefined;
  getRelayTransportOptions: () =>
    | Partial<
        Pick<
          RelayWsTransportOptions,
          | "allowPrivateLiteral"
          | "lookupFn"
          | "createWebSocket"
          | "timeoutMs"
          | "heartbeatIntervalMs"
          | "rejectUnauthorized"
        >
      >
    | undefined;
  getGuestKeypair: () => Ed25519Keypair;
  getLastGuestJoinParams: () => ActiveGuestJoinParams | null;
  setConnectingStage: (stage: string | null) => void;
  setMinorityUnavailable: (unavailable: boolean) => void;
  showTransientNotice: (message: string) => void;
  applyActionRejectedFeedback: (
    reason: ActionRejectedReason,
    retryAfterMs?: number,
  ) => void;
  emitStateChanged: () => void;
  transitionToEndedState: (ended: ListenTogetherEndedUIState) => Promise<void>;
  onMigratePromoteToHost: (params: {
    displayName: string;
    initialQueue: QueueTrack[];
    initialPositionSec?: number;
    initialSettings: RoomSettings;
    ownerPubKey: string;
  }) => Promise<{ ok: boolean; inviteUrl: string | null; hostPubKeyB64: string }>;
  onFollowInviteUrl: (inviteUrl: string) => Promise<ListenTogetherActionResult>;
}

/**
 * Manages a Guest Listen Together session:
 * transport racing, E2EE handshake, clock sync, drift controller,
 * grace-window reconnect, and host migration handoff.
 */
export class GuestSessionController implements RoomSessionRole {
  public readonly mode = "guest" as const;

  private readonly deps: GuestSessionControllerDeps;

  private guestKeypair: Ed25519Keypair;
  private guestConn: TransportConnection | null = null;
  private guestSession: LinkSession | null = null;
  private guestTransportMode: TransportMode = "direct";
  private guestEpoch: number | null = null;
  private guestRoomId: string | null = null;
  private guestSettings: RoomSettings | null = null;
  private guestMembers: RoomMember[] = [];
  private guestCurrentTrack: QueueTrack | null = null;
  private guestAnchor: PlaybackAnchor | null = null;
  private guestQueue: QueueTrack[] = [];
  private guestHistory: QueueTrack[] = [];
  private guestSkipVotes: string[] = [];
  private guestAutoplayNext: QueueTrack | null = null;
  private guestLastKnownQueueSnapshot: QueueTrack[] = [];
  private guestClockSync: ClockSync | null = null;
  private guestDriftController: DriftController | null = null;
  private clockBurstTimers: ReturnType<typeof setTimeout>[] = [];
  private clockSteadyTimer: ReturnType<typeof setInterval> | null = null;
  private pendingPings = new Map<string, number>();
  private guestGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private guestGraceDeadlineWallMs: number | null = null;
  private guestReconnecting = false;
  private guestReconnectAbort: AbortController | null = null;
  private guestReconnectRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private guestConnUnsubs: Array<() => void> = [];
  private tornDown = false;

  constructor(deps: GuestSessionControllerDeps) {
    this.deps = deps;
    this.guestKeypair = deps.getGuestKeypair();
  }

  public async connectAndAuthenticate(
    params: ActiveGuestJoinParams,
    displayName: string,
    signal: AbortSignal,
  ) {
    const { persistence, logger } = this.deps;
    let directEndpoints: string[] = [];
    let tailcatTransport: TailcatWsTransport | null = null;
    let relayTransport: RelayWsTransport | null = null;

    const createTailcatTransport = this.deps.getCreateTailcatTransport();
    const createRelayTransport = this.deps.getCreateRelayTransport();
    const relayTransportOptions = this.deps.getRelayTransportOptions();
    const createDirectWebSocket = this.deps.getCreateDirectWebSocket();

    if (params.kind === "url") {
      directEndpoints = params.envelope.ep ?? [];
      if (
        params.envelope.tc &&
        params.envelope.tcp &&
        (createTailcatTransport || this.deps.isTailcatAvailable())
      ) {
        const tcOpts: TailcatWsTransportOptions = {
          tcAddress: params.envelope.tc,
          remotePort: params.envelope.tcp,
          derpMapUrl: persistence.tailcatDerpMapUrl,
          logger,
        };
        tailcatTransport = createTailcatTransport
          ? createTailcatTransport(tcOpts)
          : new TailcatWsTransport(tcOpts);
      }
      if (params.envelope.sig) {
        const relayOpts: RelayWsTransportOptions = {
          signalingUrl: params.envelope.sig,
          lookupId: params.envelope.r,
          allowPrivateLiteral: true,
          logger,
          ...relayTransportOptions,
        };
        relayTransport = createRelayTransport
          ? createRelayTransport(relayOpts)
          : new RelayWsTransport(relayOpts);
      }
    } else if (params.kind === "passcode") {
      const lanMatches = this.deps
        .getRawDiscoveredLanRooms()
        .filter((r) => r.lookupId === params.lookupId)
        .map((r) => r.endpoint);
      directEndpoints = Array.from(
        new Set(
          params.lanEndpoint ? [params.lanEndpoint, ...lanMatches] : lanMatches,
        ),
      );
      if (persistence.signalingUrl) {
        const relayOpts: RelayWsTransportOptions = {
          signalingUrl: persistence.signalingUrl,
          lookupId: params.lookupId,
          allowPrivateLiteral: true,
          logger,
          ...relayTransportOptions,
        };
        relayTransport = createRelayTransport
          ? createRelayTransport(relayOpts)
          : new RelayWsTransport(relayOpts);
      }
      if (directEndpoints.length === 0 && !relayTransport) {
        throw new Error(
          "Room codes need same Wi-Fi, a friend's invite link, or a relay in Advanced.",
        );
      }
    }

    if (params.kind === "friend") {
      if (createTailcatTransport || this.deps.isTailcatAvailable()) {
        const tcOpts: TailcatWsTransportOptions = {
          tcAddress: params.tcAddress,
          remotePort: params.tcPort,
          derpMapUrl: persistence.tailcatDerpMapUrl,
          logger,
        };
        tailcatTransport = createTailcatTransport
          ? createTailcatTransport(tcOpts)
          : new TailcatWsTransport(tcOpts);
      }
      if (!tailcatTransport) {
        throw new Error("Tailcat is required to join friends.");
      }
    }

    const transportManager = new TransportManager({ logger });
    const directTransports = createDirectWebSocket
      ? directEndpoints.map(
          (ep) =>
            new DirectWsTransport(ep, {
              timeoutMs: 3000,
              logger,
              createWebSocket: createDirectWebSocket,
            }),
        )
      : undefined;

    return transportManager.race<GuestAuthResult>({
      directEndpoints,
      directTransports,
      tailcatTransport,
      relayTransport,
      signal,
      authenticate: (conn, authSignal) =>
        this.authenticateGuestConnection(conn, params, displayName, authSignal),
    });
  }

  public activateSession(
    conn: TransportConnection,
    mode: TransportMode,
    session: LinkSession,
    earlyFrames: Buffer[],
    activateRole: (role: GuestSessionController) => void,
  ): void {
    const wasInGraceWindow = this.guestGraceTimer !== null;
    const remainingGraceMs =
      this.guestGraceDeadlineWallMs !== null
        ? Math.max(0, Math.ceil(this.guestGraceDeadlineWallMs - this.deps.wallNowMs()))
        : null;
    this.cleanupGuestTransportOnly();

    this.guestConn = conn;
    this.guestTransportMode = mode;
    this.guestSession = session;
    this.guestReconnecting = false;
    this.clearGuestGraceTimers();

    activateRole(this);

    if (wasInGraceWindow) {
      this.deps.logger.info?.(
        "Recovered connection to Host within grace window",
        {
          roomId: this.guestRoomId,
          mode,
          remainingGraceMs,
        },
      );
    }

    if (!this.guestClockSync) {
      this.guestClockSync = new ClockSync(this.deps.logger);
    } else {
      this.guestClockSync.reset();
    }
    if (!this.guestDriftController) {
      this.guestDriftController = new DriftController(this.deps.logger);
    } else {
      this.guestDriftController.reset();
    }

    const { ytmBridge } = this.deps;
    ytmBridge.arbiter.setSessionState({
      active: true,
      isHost: false,
      listeningMode: ytmBridge.listeningMode,
    });
    void ytmBridge.applySessionLockToView(
      true,
      false,
      this.guestCurrentTrack?.videoId ?? null,
      ytmBridge.listeningMode,
    );

    const unsubMsg = conn.onMessage((buf) => {
      this.handleGuestEncryptedFrame(buf);
    });
    const unsubClose = conn.onClose(() => {
      if (this.guestConn === conn) {
        this.handleGuestUnexpectedDisconnect();
      }
    });
    const unsubError = conn.onError((err) => {
      this.deps.logger.warn?.("Guest transport error", { error: err.message });
    });
    this.guestConnUnsubs = [unsubMsg, unsubClose, unsubError];

    for (const frame of earlyFrames) {
      this.handleGuestEncryptedFrame(frame);
    }

    this.startGuestClockSync();
    this.deps.emitStateChanged();
  }

  public getSelfPeerId(): string {
    return this.guestKeypair.publicKeyB64;
  }

  public getLocalMember(): RoomMember | null {
    const selfId = this.getSelfPeerId();
    if (!selfId) return null;
    return this.guestMembers.find((m) => m.peerId === selfId) ?? null;
  }

  public getLocalRole(): Role {
    return (
      this.getLocalMember()?.role ?? this.guestSettings?.defaultJoinRole ?? "dj"
    );
  }

  public getRoomId(): string | null {
    return this.guestRoomId;
  }

  public getSettings(): RoomSettings | null {
    return this.guestSettings;
  }

  public getCurrentTrack(): QueueTrack | null {
    return this.guestCurrentTrack;
  }

  public getCurrentAnchor(): PlaybackAnchor | null {
    return this.guestAnchor;
  }

  public getDriftController(): DriftController | null {
    return this.guestDriftController;
  }

  public getProjectedHostNowMs(): number {
    return this.guestClockSync
      ? this.guestClockSync.projectHostNow(this.deps.nowMs())
      : this.deps.nowMs();
  }

  public isConnectionOpen(): boolean {
    return Boolean(this.guestConn?.isOpen && this.guestSession);
  }

  public countSelfTracksByVideoId(videoId: string): number {
    const selfId = this.getSelfPeerId();
    if (!selfId) return 0;
    let count = 0;
    if (
      this.guestCurrentTrack &&
      this.guestCurrentTrack.addedBy === selfId &&
      this.guestCurrentTrack.videoId === videoId
    ) {
      count += 1;
    }
    for (const track of this.guestQueue) {
      if (track.addedBy === selfId && track.videoId === videoId) {
        count += 1;
      }
    }
    return count;
  }

  public getActiveRoomKey(): string | null {
    const lastParams = this.deps.getLastGuestJoinParams();
    return lastParams?.kind === "url"
      ? lastParams.envelope.k
      : this.guestRoomId;
  }

  public getMembers(): RoomMember[] {
    return [...this.guestMembers];
  }

  public getTailcatEndpoint(): { address: string | null; port: number | null } {
    return this.deps.friendsReferral.getGuestReferralEndpoint();
  }

  public isPeerReachable(pubKeyB64: string): boolean {
    return this.guestMembers.some((m) => m.peerId === pubKeyB64);
  }

  public computeSyncStatus(
    degradedSync: boolean,
    localInAd: boolean,
  ): ListenTogetherSyncStatus {
    if (this.guestGraceTimer !== null) {
      return "host-disconnected";
    }
    if (this.guestReconnecting) {
      return "reconnecting";
    }
    const anchor = this.guestAnchor;
    if (anchor?.pausedForAd || localInAd) {
      return "paused-for-ad";
    }
    if (anchor?.desiredState === "LOADING_BARRIER") {
      return "starting";
    }
    const localStatus = this.getLocalMember()?.status;
    if (
      degradedSync ||
      localStatus === "catching-up" ||
      localStatus === "buffering"
    ) {
      return "syncing";
    }
    return "synced";
  }

  public getStatusMeta(displayName: string): RoomStatusMeta | null {
    if (!this.guestRoomId || !this.guestSettings) return null;
    const anchor = this.guestAnchor;
    const durationSec = this.guestCurrentTrack?.durationSec ?? 0;
    const hostNowMs = this.guestClockSync
      ? this.guestClockSync.projectHostNow(this.deps.nowMs())
      : null;
    const rawPos = anchor
      ? hostNowMs !== null
        ? projectAnchorPosSec(anchor, hostNowMs)
        : anchor.anchorPosSec
      : 0;
    const hostMember = this.guestMembers.find((m) => m.role === "admin");
    return {
      roomId: this.guestRoomId,
      roomName:
        this.guestSettings.roomName?.trim() ||
        (hostMember ? `${hostMember.displayName}'s Room` : "Listen Together"),
      displayName: displayName || undefined,
      memberCount: this.guestMembers.length,
      trackTitle: this.guestCurrentTrack?.title ?? "",
      positionSec: clampRemotePos(rawPos, durationSec),
      durationSec,
    };
  }

  public enqueueTrackMeta(meta: QueueTrackMeta): ListenTogetherActionResult {
    this.deps.guestStager.markEnqueueSent(this.deps.nowMs());
    this.sendGuestAppMessage({
      type: "QUEUE_ADD",
      videoId: meta.videoId,
      title: meta.title,
      author: meta.author,
      durationSec: meta.durationSec,
      thumbnailUrl: meta.thumbnailUrl,
    });
    return { ok: true };
  }

  public removeTrack(entryId: string): void {
    this.sendGuestAppMessage({ type: "QUEUE_REMOVE", entryId });
  }

  public unpinTrack(entryId: string): void {
    this.sendGuestAppMessage({ type: "QUEUE_UNPIN", entryId });
  }

  public shuffleQueue(scope: "all" | "own"): void {
    if (scope === "own") {
      this.sendGuestAppMessage({ type: "QUEUE_SHUFFLE", scope: "own" });
    }
  }

  public voteSkip(): void {
    if (!this.guestAnchor || !this.guestCurrentTrack) return;
    this.sendGuestAppMessage({
      type: "VOTE_SKIP",
      seq: this.guestAnchor.seq,
    });
  }

  public syncSelfListeningMode(mode: "room" | "local"): void {
    this.sendGuestAppMessage({
      type: "SET_LISTENING_MODE",
      listeningMode: mode,
    });
  }

  public onLocalTrackReady(seq: number): void {
    this.sendGuestAppMessage({ type: "TRACK_READY", seq });
    const anchor = this.guestAnchor;
    if (anchor && anchor.desiredState === "PLAYING" && !anchor.pausedForAd) {
      void this.deps.ytmBridge.applyAnchorToLocalView(anchor);
    }
  }

  public onLocalTrackEnded(seq: number): void {
    this.sendGuestAppMessage({ type: "TRACK_ENDED", seq });
  }

  public onLocalTrackUnavailable(seq: number, reason: string | number): void {
    const localMember = this.getLocalMember();
    if (
      localMember?.role !== "admin" &&
      this.guestCurrentTrack &&
      this.guestCurrentTrack.addedBy !== this.getSelfPeerId()
    ) {
      this.deps.setMinorityUnavailable(true);
      this.deps.emitStateChanged();
    }
    this.sendGuestAppMessage({
      type: "TRACK_UNAVAILABLE",
      seq,
      errorCode: reason,
    });
  }

  public onLocalAdStarted(seq: number): void {
    this.sendGuestAppMessage({ type: "AD_STARTED", seq });
  }

  public async onLocalAdEnded(seq: number): Promise<void> {
    this.sendGuestAppMessage({ type: "AD_ENDED", seq });
    if (this.guestAnchor) {
      await this.deps.ytmBridge.applyAnchorToLocalView(this.guestAnchor);
    }
  }

  public async onLocalAdPostRollEnded(
    seq: number,
    _appliedPendingLoad: boolean,
  ): Promise<void> {
    this.sendGuestAppMessage({ type: "AD_ENDED", seq });
    if (this.guestAnchor) {
      await this.deps.ytmBridge.applyAnchorToLocalView(this.guestAnchor);
    }
  }

  public sendFriendAppMessage(_targetPeerId: string, msg: FriendAppMessage): void {
    this.sendGuestAppMessage(msg);
  }

  public sendGuestAppMessage(msg: AppMessage): void {
    if (this.tornDown || !this.guestConn?.isOpen || !this.guestSession) {
      return;
    }
    try {
      const frame = encryptFrame(
        this.guestSession,
        JSON.stringify(msg),
        this.deps.logger,
      );
      this.guestConn.send(frame);
    } catch (err) {
      this.deps.logger.warn?.("Failed to encrypt/send guest message", {
        type: msg.type,
        error: err instanceof Error ? err.message : String(err),
      });
      this.guestConn.close(1008, "Rekey required");
    }
  }

  public getRateLimitPreset(): "off" | "strict" {
    return this.guestSettings?.rateLimitPreset ?? "off";
  }

  public triggerReconnectAttempt(): void {
    const params = this.deps.getLastGuestJoinParams();
    if (
      this.tornDown ||
      !params ||
      this.guestReconnectAbort ||
      this.deps.isTerminated()
    ) {
      return;
    }
    const controller = new AbortController();
    this.guestReconnectAbort = controller;

    this.deps.logger.info?.(
      "Attempting guest reconnect during Host grace window",
      {
        roomId: this.guestRoomId,
        kind: params.kind,
      },
    );

    void this.connectAndAuthenticate(
      params,
      sanitizeDisplayName(this.deps.persistence.displayName),
      controller.signal,
    )
      .then((result) => {
        if (this.guestReconnectAbort !== controller) {
          result.connection.close(1000, "Stale reconnect");
          return;
        }
        this.guestReconnectAbort = null;
        if (
          this.tornDown ||
          this.deps.isEndedStateActive() ||
          this.deps.isTerminated()
        ) {
          result.connection.close(1000, "Session ended");
          return;
        }
        this.activateSession(
          result.connection,
          result.mode,
          result.auth.session,
          result.auth.earlyFrames,
          () => {},
        );
      })
      .catch((err) => {
        if (this.guestReconnectAbort !== controller) return;
        this.guestReconnectAbort = null;
        this.deps.logger.warn?.(
          "Guest reconnect attempt failed; scheduling retry if grace window remains",
          {
            roomId: this.guestRoomId,
            error: redactInviteUrl(
              redactLogUrl(err instanceof Error ? err.message : String(err)),
            ),
          },
        );
        if (
          !this.tornDown &&
          this.guestGraceTimer !== null &&
          !this.deps.isTerminated()
        ) {
          if (this.guestReconnectRetryTimer) {
            clearTimeout(this.guestReconnectRetryTimer);
          }
          this.guestReconnectRetryTimer = setTimeout(() => {
            this.guestReconnectRetryTimer = null;
            if (
              !this.tornDown &&
              this.guestGraceTimer !== null &&
              !this.guestConn?.isOpen &&
              !this.deps.isTerminated()
            ) {
              this.triggerReconnectAttempt();
            }
          }, 1_500);
        }
      });
  }

  /**
   * Detaches the current connection and session prior to host promotion
   * so `HOST_MIGRATION_READY` can still be sent after `teardown()` runs.
   */
  public detachConnectionForMigration(): {
    conn: TransportConnection | null;
    session: LinkSession | null;
  } {
    const conn = this.guestConn;
    const session = this.guestSession;
    this.guestConn = null;
    this.guestSession = null;
    for (const unsub of this.guestConnUnsubs) {
      unsub();
    }
    this.guestConnUnsubs = [];
    this.stopGuestClockSync();
    return { conn, session };
  }

  public buildActiveRoomUIState(
    sharedBase: ActiveRoomUIBase,
  ): ListenTogetherActiveRoomUIState | null {
    if (!this.guestRoomId || !this.guestSettings) return null;
    const anchor = this.guestAnchor;
    const durationSec = this.guestCurrentTrack?.durationSec ?? 0;
    const hostNowMs = this.guestClockSync
      ? this.guestClockSync.projectHostNow(this.deps.nowMs())
      : null;
    const rawPos = anchor
      ? hostNowMs !== null
        ? projectAnchorPosSec(anchor, hostNowMs)
        : anchor.anchorPosSec
      : 0;
    const hostMember = this.guestMembers.find((m) => m.role === "admin");
    return {
      ...sharedBase,
      roomId: this.guestRoomId,
      roomName:
        this.guestSettings.roomName?.trim() ||
        (hostMember ? `${hostMember.displayName}'s Room` : "Listen Together"),
      passcode: null,
      shortCode: null,
      shortInviteUrl: null,
      inviteUrl: null,
      role: this.getLocalRole(),
      isHost: false,
      selfPeerId: this.getSelfPeerId(),
      connectionKind: this.guestTransportMode,
      settings: { ...this.guestSettings },
      members: [...this.guestMembers],
      currentTrack: this.guestCurrentTrack,
      anchor,
      queue: [...this.guestQueue],
      history: [...this.guestHistory],
      autoplayNext: this.guestAutoplayNext,
      skipVotes: [...this.guestSkipVotes],
      skipVotesRequired: computeSkipVotesRequired(
        this.guestSettings.voteSkipMode,
        this.guestMembers.length,
      ),
      syncStatus: this.computeSyncStatus(
        sharedBase.degradedSync,
        this.deps.ytmBridge.localInAd,
      ),
      hostGraceDeadlineMs: this.guestGraceDeadlineWallMs,
      isLocalNetworkOnly: this.guestTransportMode === "direct",
      remotePositionSec: clampRemotePos(rawPos, durationSec),
      remotePositionAdvancing: Boolean(
        anchor && anchor.desiredState === "PLAYING" && !anchor.pausedForAd,
      ),
    };
  }

  public async teardown(_options: { sendRoomEnded: boolean }): Promise<void> {
    this.tornDown = true;
    this.deps.logger.info?.("Tearing down Guest session", {
      roomId: this.guestRoomId ?? null,
    });
    this.deps.guestStager.clear({ resetLastEnqueue: true });
    this.clearGuestGraceTimers();
    this.cleanupGuestTransportOnly();
    await this.deps.friendsReferral.stopGuestReferralListener();
    this.guestClockSync = null;
    this.guestDriftController = null;
    this.guestEpoch = null;
    this.guestRoomId = null;
    this.guestSettings = null;
    this.guestMembers = [];
    this.guestCurrentTrack = null;
    this.guestAnchor = null;
    this.guestQueue = [];
    this.guestHistory = [];
    this.guestSkipVotes = [];
    this.guestAutoplayNext = null;
    this.guestLastKnownQueueSnapshot = [];
    this.guestReconnecting = false;
  }

  private authenticateGuestConnection(
    conn: TransportConnection,
    params: ActiveGuestJoinParams,
    displayName: string,
    signal: AbortSignal,
  ): Promise<GuestAuthResult> {
    return new Promise<GuestAuthResult>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Guest handshake aborted"));
        return;
      }

      const authSecret =
        params.kind === "url"
          ? Buffer.from(params.envelope.t, "base64url")
          : params.kind === "friend"
            ? Buffer.alloc(0)
            : params.passcodeAuthKey;

      const handshake = createGuestHandshake({
        guestKeypair: this.guestKeypair,
        expectedRoomId: params.kind === "url" ? params.envelope.r : undefined,
        expectedLookupId:
          params.kind === "passcode" ? params.lookupId : undefined,
        expectedHostPubKeyB64:
          params.kind === "url"
            ? params.envelope.k
            : params.kind === "friend"
              ? params.friendPubKeyB64
              : undefined,
        authMode:
          params.kind === "url"
            ? "token"
            : params.kind === "friend"
              ? "friend"
              : "passcode",
        authSecret,
        tokenEpoch: params.kind === "url" ? params.envelope.te : undefined,
        logger: this.deps.logger,
      });

      let stage: "await_host_hello" | "await_server_auth" | "done" =
        "await_host_hello";
      let settled = false;
      let session: LinkSession | null = null;
      const earlyFrames: Buffer[] = [];

      const timer = setTimeout(() => {
        this.deps.logger.warn?.("Guest handshake timed out", {
          remoteLabel: redactLogUrl(conn.remoteLabel),
          stage,
        });
        fail(new Error("Handshake timed out"));
      }, HANDSHAKE_TIMEOUT_MS);

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        unsubMsg();
        unsubClose();
        unsubError();
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        const safeErr = redactInviteUrl(
          redactLogUrl(err instanceof Error ? err.message : String(err)),
        );
        this.deps.logger.warn?.("Guest handshake failed", {
          remoteLabel: redactLogUrl(conn.remoteLabel),
          stage,
          error: safeErr,
        });
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onAbort = () => {
        fail(new Error("Guest handshake aborted"));
      };

      const unsubMsg = conn.onMessage((buf) => {
        if (stage === "done" && session) {
          earlyFrames.push(buf);
          return;
        }
        if (buf.length > MAX_HANDSHAKE_JSON_BYTES) {
          fail(new HandshakeError("MALFORMED", "Handshake frame too big"));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(buf.toString("utf8"));
        } catch {
          fail(new HandshakeError("MALFORMED", "Invalid handshake JSON"));
          return;
        }

        try {
          if (stage === "await_host_hello") {
            const clientAuth = handshake.receiveHostHello(parsed as HostHello);
            stage = "await_server_auth";
            conn.send(
              Buffer.from(
                JSON.stringify({ ...clientAuth, displayName }),
                "utf8",
              ),
            );
            return;
          }

          if (stage === "await_server_auth") {
            session = handshake.verifyServerAuth(parsed as ServerAuth);
            stage = "done";
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            unsubClose();
            unsubError();
            queueMicrotask(() => {
              unsubMsg();
            });
            resolve({ session, earlyFrames });
          }
        } catch (err) {
          fail(err);
        }
      });

      const unsubClose = conn.onClose((code, reason) => {
        fail(
          new Error(
            `Connection closed during handshake (${code}${reason ? `: ${reason}` : ""})`,
          ),
        );
      });

      const unsubError = conn.onError((err) => {
        fail(err);
      });

      signal.addEventListener("abort", onAbort, { once: true });

      try {
        const clientHello = handshake.createClientHello();
        conn.send(Buffer.from(JSON.stringify(clientHello), "utf8"));
      } catch (err) {
        fail(err);
      }
    });
  }

  private handleGuestEncryptedFrame(frame: Buffer): void {
    if (this.tornDown || !this.guestSession) return;

    let plaintext: Buffer;
    try {
      plaintext = decryptFrame(this.guestSession, frame, this.deps.logger);
    } catch (err) {
      this.deps.logger.warn?.("Guest decryptFrame failed", {
        byteLength: frame.length,
        error: err instanceof Error ? err.message : String(err),
      });
      this.guestConn?.close(1008, "Decryption failed");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString("utf8"));
    } catch {
      this.deps.logger.warn?.("Guest received non-JSON decrypted message");
      return;
    }

    const msg = decodeAppMessage(parsed, this.deps.logger);
    if (!msg) return;

    const { persistence, friendsReferral, guestStager, ytmBridge } = this.deps;

    switch (msg.type) {
      case "PONG": {
        const sentAt = this.pendingPings.get(msg.pingId);
        if (sentAt !== undefined) {
          this.pendingPings.delete(msg.pingId);
          this.guestClockSync?.recordSample(
            msg.t0,
            msg.t1,
            msg.t2,
            this.deps.nowMs(),
          );
        }
        return;
      }

      case "ROOM_SNAPSHOT": {
        this.deps.setConnectingStage(null);
        this.guestRoomId = msg.roomId;
        this.guestSettings = msg.settings;
        this.guestMembers = msg.members;
        persistence.syncFriendsDisplayNamesFromMembers(msg.members);
        friendsReferral.flushPendingFriendRemovals(
          msg.members.map((m) => m.peerId),
        );
        this.guestCurrentTrack = msg.currentTrack;
        this.guestAnchor = msg.anchor;
        this.guestQueue = msg.queue;
        this.guestHistory = msg.history ?? [];
        this.guestSkipVotes = msg.skipVotes ?? [];
        this.guestAutoplayNext = msg.autoplayNext;
        this.guestLastKnownQueueSnapshot = msg.currentTrack
          ? [msg.currentTrack, ...msg.queue]
          : [...msg.queue];
        this.handleEpochChange("ROOM_SNAPSHOT", msg.epoch);
        void ytmBridge.applyAnchorToLocalView(msg.anchor);
        this.recordRecentGuestRoom();
        if (msg.inviteUrl) {
          const parsedInvite = parseInviteUrl(msg.inviteUrl, this.deps.logger);
          if (
            parsedInvite?.tc &&
            parsedInvite.tcp &&
            persistence.friends.some((f) => f.pubKeyB64 === parsedInvite.k)
          ) {
            persistence.upsertFriend({
              pubKeyB64: parsedInvite.k,
              displayName:
                persistence.friends.find((f) => f.pubKeyB64 === parsedInvite.k)
                  ?.displayName ?? "Friend",
              tcAddress: parsedInvite.tc,
              tcPort: parsedInvite.tcp,
            });
          }
          const hostMember = this.guestMembers.find((m) => m.role === "admin");
          const roomName =
            this.guestSettings.roomName?.trim() ||
            (hostMember ? `${hostMember.displayName}'s Room` : "");
          void friendsReferral.startGuestReferralListener({
            inviteUrl: msg.inviteUrl,
            roomId: this.guestRoomId,
            roomName,
            memberCount: this.guestMembers.length,
          });
        }
        guestStager.onRoomSnapshot();
        this.deps.emitStateChanged();
        return;
      }

      case "SYNC_ANCHOR": {
        this.guestAnchor = msg.anchor;
        this.handleEpochChange("SYNC_ANCHOR", msg.epoch);
        void ytmBridge.applyAnchorToLocalView(msg.anchor);
        void ytmBridge.applySessionLockToView(
          true,
          false,
          this.guestCurrentTrack?.videoId ?? null,
          ytmBridge.listeningMode,
        );
        this.deps.emitStateChanged();
        return;
      }

      case "QUEUE_UPDATED": {
        this.guestCurrentTrack = msg.currentTrack;
        this.guestQueue = msg.queue;
        if (msg.history !== undefined) {
          this.guestHistory = msg.history;
        }
        if (msg.skipVotes !== undefined) {
          this.guestSkipVotes = msg.skipVotes;
        }
        this.guestAutoplayNext = msg.autoplayNext;
        this.guestLastKnownQueueSnapshot = msg.currentTrack
          ? [msg.currentTrack, ...msg.queue]
          : [...msg.queue];
        guestStager.onQueueUpdated();
        this.deps.emitStateChanged();
        return;
      }

      case "MEMBERS_UPDATED": {
        const prevRole = this.getLocalRole();
        this.guestMembers = msg.members;
        persistence.syncFriendsDisplayNamesFromMembers(msg.members);
        friendsReferral.flushPendingFriendRemovals(
          msg.members.map((m) => m.peerId),
        );
        const nextRole = this.getLocalRole();
        if (prevRole !== nextRole) {
          void ytmBridge.applySessionLockToView(
            true,
            false,
            this.guestCurrentTrack?.videoId ?? null,
            ytmBridge.listeningMode,
          );
          if (nextRole === "listener") {
            guestStager.clear();
            this.deps.showTransientNotice(
              "You are now a Listener — only Host/DJs can queue songs",
            );
          } else if (nextRole === "dj") {
            this.deps.showTransientNotice(
              "You are now a DJ — you can add songs",
            );
          }
        }
        this.deps.emitStateChanged();
        return;
      }

      case "SETTINGS_UPDATED": {
        this.guestSettings = msg.settings;
        guestStager.onSettingsUpdated();
        this.deps.emitStateChanged();
        return;
      }

      case "ACTION_REJECTED": {
        if (guestStager.handleRejected(msg.reason, msg.retryAfterMs)) {
          this.deps.emitStateChanged();
          return;
        }
        this.deps.applyActionRejectedFeedback(msg.reason, msg.retryAfterMs);
        this.deps.emitStateChanged();
        return;
      }

      case "FRIEND_REQUEST":
      case "FRIEND_ACCEPT":
      case "FRIEND_REMOVE": {
        friendsReferral.handleIncomingFriendMessage(msg);
        return;
      }

      case "ROOM_ENDED": {
        const hostName =
          this.guestMembers.find((m) => m.role === "admin")?.displayName ??
          null;
        const snapshot =
          msg.queueSnapshot.length > 0
            ? msg.queueSnapshot
            : this.guestLastKnownQueueSnapshot;
        void this.deps.transitionToEndedState({
          reason: msg.reason,
          hostName,
          queueSnapshot: snapshot,
        });
        return;
      }

      case "HOST_MIGRATION_PREPARE": {
        const { conn: oldConn, session: oldSession } =
          this.detachConnectionForMigration();
        void this.deps
          .onMigratePromoteToHost({
            displayName: persistence.displayName,
            initialQueue: msg.queueSnapshot,
            initialPositionSec: msg.initialPositionSec,
            initialSettings: msg.settings,
            ownerPubKey: msg.ownerPubKey,
          })
          .then((res) => {
            if (!oldConn || !oldSession) return;
            try {
              if (res.ok && res.inviteUrl) {
                const payload = Buffer.from(
                  JSON.stringify({
                    type: "HOST_MIGRATION_READY",
                    newHostPeerId: res.hostPubKeyB64,
                    newInviteUrl: res.inviteUrl,
                  }),
                  "utf8",
                );
                let encrypted: Buffer;
                try {
                  encrypted = encryptFrame(oldSession, payload, this.deps.logger);
                } catch (err) {
                  this.deps.logger.warn?.(
                    "Failed to encrypt HOST_MIGRATION_READY",
                    {
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                  return;
                }
                try {
                  if (oldConn.isOpen) {
                    oldConn.send(encrypted);
                  }
                } catch (err) {
                  this.deps.logger.warn?.(
                    "Failed to send HOST_MIGRATION_READY",
                    {
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                }
              }
            } finally {
              oldConn.close(1000, "Migrated to host");
            }
          });
        return;
      }

      case "HOST_MIGRATED": {
        this.deps.logger.info?.("Following HOST_MIGRATED to new host", {
          newHostPeerId: msg.newHostPeerId,
          reason: msg.reason,
        });
        const parsedInvite = parseInviteUrl(msg.newInviteUrl, this.deps.logger);
        if (
          parsedInvite?.tc &&
          parsedInvite.tcp &&
          persistence.friends.some((f) => f.pubKeyB64 === msg.newHostPeerId)
        ) {
          persistence.upsertFriend({
            pubKeyB64: msg.newHostPeerId,
            displayName:
              persistence.friends.find((f) => f.pubKeyB64 === msg.newHostPeerId)
                ?.displayName ?? "Friend",
            tcAddress: parsedInvite.tc,
            tcPort: parsedInvite.tcp,
          });
        }
        void this.deps.onFollowInviteUrl(msg.newInviteUrl);
        return;
      }

      case "FRIEND_REFERRAL": {
        this.deps.logger.info?.("Following FRIEND_REFERRAL to host room");
        void this.deps.onFollowInviteUrl(msg.inviteUrl);
        return;
      }

      case "FRIEND_ANNOUNCE": {
        friendsReferral.handleFriendAnnounce(msg);
        return;
      }
    }
  }

  private recordRecentGuestRoom(): void {
    const lastParams = this.deps.getLastGuestJoinParams();
    const hostPubKeyB64 =
      lastParams?.kind === "url"
        ? lastParams.envelope.k
        : (this.guestRoomId ?? "");
    if (!hostPubKeyB64) return;
    const hostMember = this.guestMembers.find((m) => m.role === "admin");
    const label =
      this.guestSettings?.roomName?.trim() ||
      (hostMember ? `${hostMember.displayName}'s Room` : "Recent Room");
    this.deps.persistence.recordRecentRoom({
      id: hostPubKeyB64,
      label,
      ownerName: hostMember?.displayName ?? null,
      hostPubKeyB64,
      hostClientSlug: hostMember?.clientSlug ?? null,
      inviteUrl: lastParams?.kind === "url" ? lastParams.rawUrl : null,
      passcode: lastParams?.kind === "passcode" ? lastParams.code : null,
      shortCode: null,
    });
  }

  private startGuestClockSync(): void {
    this.stopGuestClockSync();
    for (let i = 0; i < CLOCK_BURST_COUNT; i++) {
      const t = setTimeout(() => {
        this.sendGuestPing();
      }, i * CLOCK_BURST_INTERVAL_MS);
      this.clockBurstTimers.push(t);
    }
    this.clockSteadyTimer = setInterval(() => {
      this.sendGuestPing();
    }, CLOCK_STEADY_INTERVAL_MS);
  }

  private stopGuestClockSync(): void {
    for (const t of this.clockBurstTimers) {
      clearTimeout(t);
    }
    this.clockBurstTimers = [];
    if (this.clockSteadyTimer) {
      clearInterval(this.clockSteadyTimer);
      this.clockSteadyTimer = null;
    }
    this.pendingPings.clear();
  }

  private sendGuestPing(): void {
    if (this.tornDown || !this.guestConn?.isOpen) return;
    const pingId = crypto.randomUUID().slice(0, 12);
    const t0 = this.deps.nowMs();
    this.pendingPings.set(pingId, t0);
    if (this.pendingPings.size > 32) {
      const firstKey = this.pendingPings.keys().next().value;
      if (firstKey !== undefined) this.pendingPings.delete(firstKey);
    }
    this.sendGuestAppMessage({
      type: "PING",
      pingId,
      t0,
    });
  }

  private handleEpochChange(
    messageType: "ROOM_SNAPSHOT" | "SYNC_ANCHOR",
    nextEpoch: number,
  ): void {
    const prevEpoch = this.guestEpoch;
    this.guestEpoch = nextEpoch;
    if (prevEpoch !== null && nextEpoch !== prevEpoch) {
      this.deps.logger.info?.(
        "Guest observed room epoch change; resetting ClockSync and DriftController",
        {
          messageType,
          prevEpoch,
          epoch: nextEpoch,
          roomId: this.guestRoomId,
        },
      );
      this.guestClockSync?.reset();
      this.guestDriftController?.reset();
      this.startGuestClockSync();
    }
  }

  private handleGuestUnexpectedDisconnect(): void {
    if (
      this.tornDown ||
      this.deps.isTerminated() ||
      this.deps.isEndedStateActive()
    ) {
      return;
    }
    this.deps.guestStager.clearTimersForDisconnect();
    this.cleanupGuestTransportOnly();
    this.guestReconnecting = true;

    if (!this.guestGraceTimer) {
      const wallDeadline = this.deps.wallNowMs() + HOST_GRACE_WINDOW_MS;
      this.guestGraceDeadlineWallMs = wallDeadline;

      this.deps.logger.warn?.(
        "Guest lost connection to Host; starting 20s Host grace window",
        {
          roomId: this.guestRoomId,
          graceWindowMs: HOST_GRACE_WINDOW_MS,
          deadlineMs: wallDeadline,
        },
      );

      this.guestGraceTimer = setTimeout(() => {
        this.deps.logger.warn?.(
          "Host grace window expired; ending guest session",
          {
            roomId: this.guestRoomId,
            graceWindowMs: HOST_GRACE_WINDOW_MS,
          },
        );
        const hostName =
          this.guestMembers.find((m) => m.role === "admin")?.displayName ??
          null;
        void this.deps.transitionToEndedState({
          reason: "timeout",
          hostName,
          queueSnapshot: this.guestLastKnownQueueSnapshot,
        });
      }, HOST_GRACE_WINDOW_MS);
    } else {
      const remainingMs =
        this.guestGraceDeadlineWallMs !== null
          ? Math.max(0, Math.ceil(this.guestGraceDeadlineWallMs - this.deps.wallNowMs()))
          : null;
      this.deps.logger.debug?.(
        "Guest disconnected again during active Host grace window",
        {
          roomId: this.guestRoomId,
          remainingMs,
        },
      );
    }

    this.deps.emitStateChanged();
    this.triggerReconnectAttempt();
  }

  private clearGuestGraceTimers(): void {
    if (this.guestGraceTimer) {
      clearTimeout(this.guestGraceTimer);
      this.guestGraceTimer = null;
    }
    if (this.guestReconnectRetryTimer) {
      clearTimeout(this.guestReconnectRetryTimer);
      this.guestReconnectRetryTimer = null;
    }
    this.guestGraceDeadlineWallMs = null;
    this.guestReconnectAbort?.abort();
    this.guestReconnectAbort = null;
  }

  private cleanupGuestTransportOnly(): void {
    this.stopGuestClockSync();
    for (const unsub of this.guestConnUnsubs) {
      unsub();
    }
    this.guestConnUnsubs = [];
    if (this.guestConn) {
      const conn = this.guestConn;
      this.guestConn = null;
      conn.close(1000, "Session closing");
    }
    this.guestSession = null;
  }
}
