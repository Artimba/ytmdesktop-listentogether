import crypto from "node:crypto";
import type {
  ListenTogetherActionResult,
  ListenTogetherActiveRoomUIState,
  ListenTogetherSyncStatus,
} from "~shared/listentogether/ipc";
import {
  redactInviteUrl,
  redactLogUrl,
  type ListenTogetherLogger,
} from "~shared/listentogether/logger";
import {
  computeSkipVotesRequired,
  decodeAppMessage,
  DEFAULT_ROOM_SETTINGS,
  encodeInviteUrl,
  parseInviteUrl,
  type AppMessage,
  type PlaybackAnchor,
  type QueueTrack,
  type QueueTrackMeta,
  type Role,
  type RoomMember,
  type RoomSettings,
} from "~shared/listentogether/protocol";
import {
  AD_STUCK_TIMEOUT_MS,
  buildPlaybackAnchor,
  createRoomState,
  LOADING_BARRIER_TIMEOUT_MS,
  projectLivePosSec,
  reduceRoomEvent,
  type RoomEffect,
  type RoomEvent,
  type RoomState,
} from "~shared/listentogether/room-fsm";
import { materializeQueue, peekAutoplayNext } from "~shared/listentogether/scheduler";
import {
  createHostHandshake,
  derivePasscodeLookup,
  encryptFrame,
  decryptFrame,
  generatePasscode,
  HandshakeError,
  HostAuthGuard,
  signInviteEnvelope,
  type ClientAuth,
  type ClientHello,
  type Ed25519Keypair,
  type LinkSession,
} from "./crypto";
import type { FriendsReferralService } from "./friends-referral";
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
  DirectWsHost,
  RelayHostClient,
  TailcatHostSidecar,
  type DirectWsHostOptions,
  type RelayHostClientOptions,
  type TailcatHostSidecarOptions,
  type TransportConnection,
} from "./transport";
import type { YtmPlaybackBridge } from "./ytm-bridge";

const MAX_ROOM_MEMBERS = 8;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_JSON_BYTES = 16 * 1024;
const HOST_DURATION_TICK_MS = 1_000;

type AuthenticatedHostPeer = {
  peerId: string;
  conn: TransportConnection;
  session: LinkSession;
  relayClient: RelayHostClient | null;
  unsubMessage: () => void;
  unsubClose: () => void;
  unsubError: () => void;
};

export interface HostSessionControllerDeps {
  persistence: ListenTogetherPersistence;
  friendsReferral: FriendsReferralService;
  ytmBridge: YtmPlaybackBridge;
  logger: ListenTogetherLogger;
  nowMs: () => number;
  isTerminated: () => boolean;
  isTailcatAvailable: () => boolean;
  getDirectHostOptions: () => DirectWsHostOptions | undefined;
  getCreateTailcatHost: () =>
    | ((options: TailcatHostSidecarOptions) => Pick<TailcatHostSidecar, "start" | "stop">)
    | undefined;
  getCreateRelayHostClient: () =>
    | ((options: RelayHostClientOptions) => RelayHostClient)
    | undefined;
  getRelayHostClientOptions: () =>
    | Partial<
        Pick<
          RelayHostClientOptions,
          | "allowPrivateLiteral"
          | "lookupFn"
          | "createWebSocket"
          | "timeoutMs"
          | "heartbeatIntervalMs"
          | "rejectUnauthorized"
        >
      >
    | undefined;
  ensureProtectedApiPortReady: () => Promise<boolean>;
  showTransientNotice: (message: string) => void;
  applyActionRejectedFeedback: (
    reason: ActionRejectedReason,
    retryAfterMs?: number,
  ) => void;
  emitStateChanged: () => void;
  signalingWsToHttpBase: (wsUrl: string | null) => string | null;
  onMigrateDemoteToGuest: (newInviteUrl: string) => Promise<void>;
}

/**
 * Manages a Host-owned Listen Together room session:
 * FSM execution, peer handshakes/encryption, relay/direct/Tailcat hosting,
 * autoplay candidate fetching, and host migration.
 */
export class HostSessionController implements RoomSessionRole {
  public readonly mode = "host" as const;

  private readonly deps: HostSessionControllerDeps;

  private hostKeypair: Ed25519Keypair | null = null;
  private roomOwnerPubKey: string | null = null;
  private pendingMigrationResolve: ((inviteUrl: string | null) => void) | null =
    null;
  private pendingMigrationTargetPeerId: string | null = null;
  private roomState: RoomState | null = null;
  private roomSalt: Buffer | null = null;
  private roomInviteToken: Buffer | null = null;
  private roomTokenEpoch = 1;
  private roomPasscode: string | null = null;
  private roomShortCode: string | null = null;
  private roomShortInviteUrl: string | null = null;
  private roomLookupId: string | null = null;
  private roomPasscodeAuthKey: Buffer | null = null;
  private roomDirectEndpoints: string[] = [];
  private roomInviteUrl: string | null = null;
  private authGuard: HostAuthGuard | null = null;
  private directWsHost: DirectWsHost | null = null;
  private tailcatHostSidecar: Pick<TailcatHostSidecar, "start" | "stop"> | null =
    null;
  private roomTailcatAddress: string | null = null;
  private roomTailcatRemotePort: number | null = null;
  private relayClients = new Set<RelayHostClient>();
  private primaryRelayConnected = false;
  private hostRelayReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private hostRelayReconnectAttempts = 0;
  private hostPeers = new Map<string, AuthenticatedHostPeer>();
  private loadingBarrierTimer: ReturnType<typeof setTimeout> | null = null;
  private adStuckTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private hostDurationTickTimer: ReturnType<typeof setInterval> | null = null;
  private lastDjVideoId: string | null = null;
  private autoplayFetchInFlightKey: string | null = null;
  private dismissedAutoplayVideoIds = new Set<string>();
  private tornDown = false;

  constructor(deps: HostSessionControllerDeps) {
    this.deps = deps;
  }

  public async start(options: {
    displayName: string;
    roomName?: string;
    initialQueue?: QueueTrack[];
    initialPositionSec?: number;
    initialSettings?: RoomSettings;
    ownerPubKey?: string;
    activateRole: (role: HostSessionController) => void;
  }): Promise<{ roomId: string; endpoints: string[]; relayConnected: boolean }> {
    const { persistence, logger, ytmBridge } = this.deps;
    const cleanName = sanitizeDisplayName(
      options.displayName || persistence.displayName,
    );
    const { hostKeypair, roomId } = persistence.resolveRoomIdentity();
    const roomSalt = crypto.randomBytes(16);
    const roomInviteToken = crypto.randomBytes(16);
    const tokenEpoch = 1;
    const passcode = generatePasscode();
    const { lookupId, passcodeAuthKey } = await derivePasscodeLookup(passcode, {
      logger,
    });

    const directWsHost = new DirectWsHost({
      logger,
      ...this.deps.getDirectHostOptions(),
    });
    let directPort = 0;
    let endpoints: string[] = [];
    try {
      const started = await directWsHost.start({
        lookupId,
        label: cleanName,
        host: persistence.lanDiscoveryEnabled ? "0.0.0.0" : "127.0.0.1",
        announceMdns: persistence.lanDiscoveryEnabled,
      });
      directPort = started.port;
      endpoints = started.endpoints;
      this.directWsHost = directWsHost;
    } catch (err) {
      logger.warn?.("DirectWsHost failed to bind; continuing", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    let tailcatHostSidecar: Pick<TailcatHostSidecar, "start" | "stop"> | null =
      null;
    let tailcatAddress: string | null = null;
    let tailcatRemotePort: number | null = null;
    const createTailcatHost = this.deps.getCreateTailcatHost();
    if (
      directPort > 0 &&
      (createTailcatHost || this.deps.isTailcatAvailable())
    ) {
      try {
        const sidecarOpts: TailcatHostSidecarOptions = { logger };
        tailcatHostSidecar = createTailcatHost
          ? createTailcatHost(sidecarOpts)
          : new TailcatHostSidecar(sidecarOpts);
        const startedTc = await tailcatHostSidecar.start({
          localPort: directPort,
          derpMapUrl: persistence.tailcatDerpMapUrl,
          stateDir: persistence.getPersistentTailcatStateDir(),
          timeoutMs: 8_000,
        });
        tailcatAddress = startedTc.tcAddress;
        tailcatRemotePort = startedTc.remotePort;
      } catch (err) {
        logger.warn?.(
          "TailcatHostSidecar failed to start; continuing without Tailcat",
          {
            error: redactInviteUrl(
              redactLogUrl(err instanceof Error ? err.message : String(err)),
            ),
          },
        );
        if (tailcatHostSidecar) {
          await tailcatHostSidecar.stop().catch(() => {});
          tailcatHostSidecar = null;
        }
      }
    }

    this.hostKeypair = hostKeypair;
    this.roomOwnerPubKey = options.ownerPubKey ?? hostKeypair.publicKeyB64;
    this.roomSalt = roomSalt;
    this.roomInviteToken = roomInviteToken;
    this.roomTokenEpoch = tokenEpoch;
    this.roomPasscode = passcode;
    this.roomLookupId = lookupId;
    this.roomPasscodeAuthKey = passcodeAuthKey;
    this.roomDirectEndpoints = endpoints;
    this.authGuard = new HostAuthGuard({ logger });
    this.tailcatHostSidecar = tailcatHostSidecar;
    this.roomTailcatAddress = tailcatAddress;
    this.roomTailcatRemotePort = tailcatRemotePort;
    this.lastDjVideoId = null;
    this.autoplayFetchInFlightKey = null;
    this.dismissedAutoplayVideoIds.clear();
    ytmBridge.resetSessionState();

    directWsHost.onConnection((conn) => {
      this.handleHostIncomingConnection(conn, null);
    });

    const initialQueue =
      options.initialQueue ??
      (persistence.persistentRoomEnabled
        ? persistence.loadPersistentQueue(roomId)
        : undefined);

    if (typeof options.roomName === "string") {
      persistence.savePersistentRoomName(options.roomName);
    }

    const resolvedRoomName =
      options.roomName?.trim() ||
      options.initialSettings?.roomName?.trim() ||
      persistence.persistentRoomName.trim() ||
      undefined;
    const initialSettings = resolvedRoomName
      ? {
          ...DEFAULT_ROOM_SETTINGS,
          ...options.initialSettings,
          roomName: resolvedRoomName.slice(0, 64),
        }
      : options.initialSettings;

    this.roomState = createRoomState({
      roomId,
      hostPeerId: hostKeypair.publicKeyB64,
      hostDisplayName: cleanName,
      settings: initialSettings,
      initialQueue,
      nowMs: this.deps.nowMs(),
      logger,
    });

    options.activateRole(this);

    await this.connectHostRelays(lookupId, roomId);
    this.rebuildHostInviteUrl();

    const label =
      resolvedRoomName || `${cleanName || "My"}'s Room`;
    persistence.recordRecentRoom({
      id: hostKeypair.publicKeyB64,
      label,
      ownerName: cleanName || "You",
      hostPubKeyB64: hostKeypair.publicKeyB64,
      hostClientSlug: persistence.clientSlug || null,
      inviteUrl: null,
      passcode: "__host__",
      shortCode: null,
    });

    ytmBridge.arbiter.setSessionState({
      active: true,
      isHost: true,
      listeningMode: "room",
    });
    await ytmBridge.applySessionLockToView(
      true,
      true,
      this.roomState.currentTrack?.videoId ?? null,
      "room",
    );

    this.startHostDurationTicker();

    if (
      (options.initialQueue && options.initialQueue.length > 0) ||
      (initialQueue && initialQueue.length > 0)
    ) {
      this.dispatchRoomEvent({
        type: "HOST_TRANSPORT",
        actorId: hostKeypair.publicKeyB64,
        action: "play",
      });
      if (
        typeof options.initialPositionSec === "number" &&
        options.initialPositionSec > 0
      ) {
        this.dispatchRoomEvent({
          type: "HOST_TRANSPORT",
          actorId: hostKeypair.publicKeyB64,
          action: "seek",
          seekPosSec: options.initialPositionSec,
        });
      }
    } else {
      await ytmBridge.invokeViewSyncPlayback({ action: "pause", posSec: 0 });
    }

    return {
      roomId,
      endpoints,
      relayConnected: this.primaryRelayConnected,
    };
  }

  public getSelfPeerId(): string {
    return this.roomState?.hostPeerId ?? "";
  }

  public getLocalMember(): RoomMember | null {
    if (!this.roomState) return null;
    return this.roomState.members[this.roomState.hostPeerId] ?? null;
  }

  public getLocalRole(): Role {
    return "admin";
  }

  public getRoomId(): string | null {
    return this.roomState?.roomId ?? null;
  }

  public getLookupId(): string | null {
    return this.roomLookupId;
  }

  public getGuestCount(): number {
    if (!this.roomState) return 0;
    return Math.max(
      0,
      Object.keys(this.roomState.members).filter(
        (id) => id !== this.roomState!.hostPeerId,
      ).length,
    );
  }

  public getCurrentTrack(): QueueTrack | null {
    return this.roomState?.currentTrack ?? null;
  }

  public getCurrentAnchor(): PlaybackAnchor | null {
    return this.roomState ? buildPlaybackAnchor(this.roomState) : null;
  }

  public getActiveRoomKey(): string | null {
    return this.hostKeypair?.publicKeyB64 ?? null;
  }

  public getInviteUrl(): string | null {
    return this.roomInviteUrl;
  }

  public getPasscode(): string | null {
    return this.roomPasscode;
  }

  public getShortCode(): string | null {
    return this.roomShortCode;
  }

  public getMembers(): RoomMember[] {
    return this.roomState ? Object.values(this.roomState.members) : [];
  }

  public getTailcatEndpoint(): { address: string | null; port: number | null } {
    return {
      address: this.roomTailcatAddress,
      port: this.roomTailcatRemotePort,
    };
  }

  public isPeerReachable(pubKeyB64: string): boolean {
    return this.hostPeers.has(pubKeyB64);
  }

  public computeSyncStatus(
    degradedSync: boolean,
    localInAd: boolean,
  ): ListenTogetherSyncStatus {
    const anchor = this.getCurrentAnchor();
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
    if (!this.roomState) return null;
    const durationSec = this.roomState.currentTrack?.durationSec ?? 0;
    const remotePositionSec = clampRemotePos(
      projectLivePosSec(this.roomState, this.deps.nowMs()),
      durationSec,
    );
    return {
      roomId: this.roomState.roomId,
      roomName:
        this.roomState.settings.roomName?.trim() ||
        this.deps.persistence.persistentRoomName.trim() ||
        `${displayName || "My"}'s Room`,
      displayName: displayName || undefined,
      memberCount: Object.keys(this.roomState.members).length,
      trackTitle: this.roomState.currentTrack?.title ?? "",
      positionSec: remotePositionSec,
      durationSec,
    };
  }

  public updateDirectStatusMeta(meta: RoomStatusMeta): void {
    this.directWsHost?.setStatusMeta(meta);
  }

  public enqueueTrackMeta(meta: QueueTrackMeta): ListenTogetherActionResult {
    if (!this.roomState) {
      return { ok: false, error: "Not in a room" };
    }
    const hostMember = this.roomState.members[this.roomState.hostPeerId];
    const track: QueueTrack = {
      entryId: crypto.randomUUID(),
      videoId: meta.videoId,
      title: meta.title,
      author: meta.author,
      durationSec: meta.durationSec,
      thumbnailUrl: meta.thumbnailUrl,
      addedBy: this.roomState.hostPeerId,
      addedByName: hostMember?.displayName ?? this.deps.persistence.displayName,
      addedAtMs: this.deps.nowMs(),
      source: "dj",
      pinned: false,
    };
    this.lastDjVideoId = meta.videoId;
    this.dispatchRoomEvent({
      type: "QUEUE_ADD",
      actorId: this.roomState.hostPeerId,
      track,
    });
    return { ok: true };
  }

  public removeTrack(entryId: string): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "QUEUE_REMOVE",
      actorId: this.roomState.hostPeerId,
      entryId,
    });
  }

  public pinTrackNext(entryId: string): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "QUEUE_PIN_NEXT",
      actorId: this.roomState.hostPeerId,
      entryId,
    });
  }

  public unpinTrack(entryId: string): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "QUEUE_UNPIN",
      actorId: this.roomState.hostPeerId,
      entryId,
    });
  }

  public reorderQueue(entryId: string, targetIndex: number): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "QUEUE_REORDER",
      actorId: this.roomState.hostPeerId,
      entryId,
      targetIndex,
    });
  }

  public shuffleQueue(scope: "all" | "own"): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "QUEUE_SHUFFLE",
      actorId: this.roomState.hostPeerId,
      scope,
    });
  }

  public clearQueue(): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "QUEUE_CLEAR",
      actorId: this.roomState.hostPeerId,
    });
  }

  public clearPeerTracks(targetPeerId: string): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "QUEUE_CLEAR_PEER",
      actorId: this.roomState.hostPeerId,
      targetPeerId,
    });
  }

  public jumpToTrack(target: "queue" | "history", entryId: string): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "HOST_JUMP_TRACK",
      actorId: this.roomState.hostPeerId,
      target,
      entryId,
    });
  }

  public voteSkip(): void {
    if (!this.roomState || !this.roomState.currentTrack) return;
    this.dispatchRoomEvent({
      type: "VOTE_SKIP",
      peerId: this.roomState.hostPeerId,
      seq: this.roomState.seq,
    });
  }

  public syncSelfListeningMode(mode: "room" | "local"): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "MEMBER_LISTENING_MODE",
      peerId: this.roomState.hostPeerId,
      listeningMode: mode,
    });
  }

  public handleHostTransport(
    action: "play" | "pause" | "skip" | "seek",
    seekPosSec?: number,
  ): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "HOST_TRANSPORT",
      actorId: this.roomState.hostPeerId,
      action,
      seekPosSec,
    });
  }

  public handleForceResumeFromAd(): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "HOST_FORCE_RESUME_FROM_AD",
      actorId: this.roomState.hostPeerId,
      seq: this.roomState.seq,
    });
  }

  public handleModerateMember(
    targetPeerId: string,
    action:
      | "make-dj"
      | "make-listener"
      | "demote-clear"
      | "kick"
      | "promote-host",
  ): void {
    if (!this.roomState) return;
    if (action === "promote-host") {
      void this.initiateHostMigration(targetPeerId, "promoted", true);
      return;
    }
    this.dispatchRoomEvent({
      type: "HOST_MODERATION",
      actorId: this.roomState.hostPeerId,
      targetPeerId,
      action,
    });
  }

  public handleUpdateSettings(settings: Partial<RoomSettings>): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "HOST_UPDATE_SETTINGS",
      actorId: this.roomState.hostPeerId,
      settings,
    });
  }

  public dismissAutoplayNext(): ListenTogetherActionResult {
    if (!this.roomState) {
      return { ok: false, error: "Host only" };
    }
    const currentAutoplay = peekAutoplayNext(this.roomState.scheduler);
    const beforeLen = this.roomState.scheduler.autoplayPool.length;
    if (currentAutoplay) {
      this.dismissedAutoplayVideoIds.add(currentAutoplay.videoId);
    }
    this.dispatchRoomEvent({
      type: "AUTOPLAY_DISMISS",
      actorId: this.roomState.hostPeerId,
    });
    const afterLen = this.roomState.scheduler.autoplayPool.length;
    this.deps.logger.info?.("Dismissed autoplay suggestion", {
      dismissedVideoId: currentAutoplay?.videoId ?? null,
      beforePoolLen: beforeLen,
      afterPoolLen: afterLen,
    });
    return { ok: true };
  }

  public async resetInviteLinkAndCode(): Promise<ListenTogetherActionResult> {
    if (!this.roomState || !this.hostKeypair) {
      return { ok: false, error: "Only the Host can reset the invite link" };
    }
    const passcode = generatePasscode();
    const { lookupId, passcodeAuthKey } = await derivePasscodeLookup(passcode, {
      logger: this.deps.logger,
    });

    this.roomTokenEpoch += 1;
    this.roomPasscode = passcode;
    this.roomLookupId = lookupId;
    this.roomPasscodeAuthKey = passcodeAuthKey;
    this.roomInviteToken = crypto.randomBytes(16);
    this.authGuard?.resetPasscodeLockout();

    const hostName =
      this.roomState.members[this.roomState.hostPeerId]?.displayName ??
      this.deps.persistence.displayName;
    this.directWsHost?.updateAnnouncement({ lookupId, label: hostName });

    if (this.deps.persistence.signalingUrl) {
      void this.registerRelayLookupClient(lookupId, "create");
    }

    this.rebuildHostInviteUrl();
    this.deps.logger.info?.("Reset Listen Together invite link and room code", {
      roomId: this.roomState.roomId,
      tokenEpoch: this.roomTokenEpoch,
      peerCount: this.hostPeers.size,
      url: this.roomInviteUrl ? redactInviteUrl(this.roomInviteUrl) : null,
    });
    this.deps.emitStateChanged();
    this.deps.showTransientNotice("Created a new invite link and room code");
    return { ok: true };
  }

  public reconnectRelaysNow(): boolean {
    if (!this.roomLookupId || !this.roomState) return false;
    void this.connectHostRelays(
      this.roomLookupId,
      this.roomState.roomId,
      true,
    );
    return true;
  }

  public async migrateToSuccessorBeforeLeaving(): Promise<void> {
    if (this.hostPeers.size === 0) return;
    const candidates = this.pickMigrationCandidates();
    for (const candidate of candidates) {
      if (this.tornDown || !this.hostPeers.has(candidate)) {
        continue;
      }
      try {
        const migrated = await this.initiateHostMigration(
          candidate,
          "host-left",
          false,
        );
        if (migrated || this.tornDown) {
          break;
        }
      } catch (err) {
        this.deps.logger.warn?.(
          "Host migration candidate failed during leave; trying next",
          {
            candidate,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
  }

  public onLocalTrackReady(seq: number): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "TRACK_READY",
      peerId: this.roomState.hostPeerId,
      seq,
    });
  }

  public onLocalTrackEnded(seq: number): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "TRACK_ENDED",
      peerId: this.roomState.hostPeerId,
      seq,
    });
  }

  public onLocalTrackUnavailable(seq: number, reason: string | number): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "TRACK_UNAVAILABLE",
      peerId: this.roomState.hostPeerId,
      seq,
      errorCode: reason,
    });
  }

  public onLocalAdStarted(seq: number): void {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "AD_STARTED",
      peerId: this.roomState.hostPeerId,
      seq,
    });
  }

  public async onLocalAdEnded(seq: number): Promise<void> {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "AD_ENDED",
      peerId: this.roomState.hostPeerId,
      seq,
    });
    if (this.roomState) {
      await this.deps.ytmBridge.applyAnchorToLocalView(
        buildPlaybackAnchor(this.roomState),
      );
    }
  }

  public async onLocalAdPostRollEnded(
    seq: number,
    appliedPendingLoad: boolean,
  ): Promise<void> {
    if (!this.roomState) return;
    this.dispatchRoomEvent({
      type: "AD_ENDED",
      peerId: this.roomState.hostPeerId,
      seq,
    });
    if (appliedPendingLoad && this.roomState) {
      await this.deps.ytmBridge.applyAnchorToLocalView(
        buildPlaybackAnchor(this.roomState),
      );
    }
  }

  public sendFriendAppMessage(targetPeerId: string, msg: FriendAppMessage): void {
    this.sendEncryptedToPeer(targetPeerId, msg);
  }

  public getRateLimitPreset(): "off" | "strict" {
    return this.roomState?.settings.rateLimitPreset ?? "off";
  }

  public buildActiveRoomUIState(
    sharedBase: ActiveRoomUIBase,
  ): ListenTogetherActiveRoomUIState | null {
    if (!this.roomState) return null;
    const anchor = buildPlaybackAnchor(this.roomState);
    const durationSec = this.roomState.currentTrack?.durationSec ?? 0;
    const remotePositionSec = clampRemotePos(
      projectLivePosSec(this.roomState, this.deps.nowMs()),
      durationSec,
    );
    const { persistence } = this.deps;
    return {
      ...sharedBase,
      roomId: this.roomState.roomId,
      roomName:
        this.roomState.settings.roomName?.trim() ||
        persistence.persistentRoomName.trim() ||
        `${persistence.displayName || "My"}'s Room`,
      passcode: this.roomPasscode,
      shortCode: this.roomShortCode,
      shortInviteUrl: this.roomShortInviteUrl,
      inviteUrl: this.roomInviteUrl,
      role: "admin",
      isHost: true,
      selfPeerId: this.roomState.hostPeerId,
      connectionKind: this.primaryRelayConnected
        ? "relay"
        : this.roomTailcatAddress
          ? "tailcat"
          : "direct",
      settings: { ...this.roomState.settings },
      members: Object.values(this.roomState.members),
      currentTrack: this.roomState.currentTrack,
      anchor,
      queue: materializeQueue(this.roomState.scheduler),
      history: [...this.roomState.history],
      autoplayNext: peekAutoplayNext(this.roomState.scheduler),
      skipVotes: [...this.roomState.skipVotes],
      skipVotesRequired: computeSkipVotesRequired(
        this.roomState.settings.voteSkipMode,
        Object.keys(this.roomState.members).length,
      ),
      syncStatus: this.computeSyncStatus(
        sharedBase.degradedSync,
        this.deps.ytmBridge.localInAd,
      ),
      hostGraceDeadlineMs: null,
      isLocalNetworkOnly:
        (persistence.signalingUrl === null || !this.primaryRelayConnected) &&
        !this.roomTailcatAddress,
      remotePositionSec,
      remotePositionAdvancing:
        anchor.desiredState === "PLAYING" && !anchor.pausedForAd,
    };
  }

  public async teardown(options: { sendRoomEnded: boolean }): Promise<void> {
    this.tornDown = true;

    if (this.hostRelayReconnectTimer) {
      clearTimeout(this.hostRelayReconnectTimer);
      this.hostRelayReconnectTimer = null;
    }
    if (this.hostDurationTickTimer) {
      clearInterval(this.hostDurationTickTimer);
      this.hostDurationTickTimer = null;
    }
    if (this.loadingBarrierTimer) {
      clearTimeout(this.loadingBarrierTimer);
      this.loadingBarrierTimer = null;
    }
    for (const timer of this.adStuckTimers.values()) {
      clearTimeout(timer);
    }
    this.adStuckTimers.clear();

    if (this.pendingMigrationResolve) {
      this.pendingMigrationResolve(null);
      this.pendingMigrationResolve = null;
      this.pendingMigrationTargetPeerId = null;
    }

    const sentRoomEndedToPeers = Boolean(
      options.sendRoomEnded &&
        this.roomState &&
        Array.from(this.hostPeers.values()).some((peer) => peer.conn.isOpen),
    );

    if (this.roomState) {
      const snapshot = this.roomState.currentTrack
        ? [
            this.roomState.currentTrack,
            ...materializeQueue(this.roomState.scheduler),
          ]
        : materializeQueue(this.roomState.scheduler);
      this.deps.persistence.savePersistentQueue(this.roomState.roomId, snapshot);

      this.deps.logger.info?.("Tearing down Host session", {
        roomId: this.roomState.roomId,
        sendRoomEnded: options.sendRoomEnded,
        peerCount: this.hostPeers.size,
      });

      if (options.sendRoomEnded) {
        this.broadcastEncryptedToPeers({
          type: "ROOM_ENDED",
          reason: "host-left",
          queueSnapshot: snapshot,
        });
      }
    }

    if (sentRoomEndedToPeers && !this.deps.isTerminated()) {
      await new Promise<void>((r) => setTimeout(r, 150));
    }

    for (const peer of this.hostPeers.values()) {
      peer.unsubMessage();
      peer.unsubClose();
      peer.unsubError();
      peer.conn.close(1000, "Host left");
    }
    this.hostPeers.clear();

    for (const relay of this.relayClients) {
      relay.close();
    }
    this.relayClients.clear();
    this.primaryRelayConnected = false;

    if (this.tailcatHostSidecar) {
      const sidecar = this.tailcatHostSidecar;
      this.tailcatHostSidecar = null;
      await sidecar.stop().catch(() => {});
    }

    if (this.directWsHost) {
      const direct = this.directWsHost;
      this.directWsHost = null;
      await direct.stop();
    }

    this.roomState = null;
    this.hostKeypair = null;
    this.roomSalt = null;
    this.roomInviteToken = null;
    this.roomPasscode = null;
    this.roomShortCode = null;
    this.roomShortInviteUrl = null;
    this.roomLookupId = null;
    this.roomPasscodeAuthKey = null;
    this.roomDirectEndpoints = [];
    this.roomTailcatAddress = null;
    this.roomTailcatRemotePort = null;
    this.roomInviteUrl = null;
    this.authGuard = null;
    this.lastDjVideoId = null;
    this.autoplayFetchInFlightKey = null;
    this.dismissedAutoplayVideoIds.clear();
  }

  private dispatchRoomEvent(event: RoomEvent): void {
    if (this.tornDown || !this.roomState) return;
    const prevState = this.roomState;
    const { state: nextState, effects } = reduceRoomEvent(
      prevState,
      event,
      this.deps.nowMs(),
      this.deps.logger,
    );
    this.roomState = nextState;

    if (
      nextState.currentTrack &&
      nextState.currentTrack.entryId !== prevState.currentTrack?.entryId
    ) {
      if (nextState.currentTrack.source === "dj") {
        this.lastDjVideoId = nextState.currentTrack.videoId;
      }
      if (
        prevState.currentTrack &&
        event.type === "TRACK_UNAVAILABLE" &&
        prevState.seq !== nextState.seq
      ) {
        this.deps.showTransientNotice(
          `Skipped '${prevState.currentTrack.title}' — unavailable`,
        );
      }
    }

    if (
      event.type === "HOST_UPDATE_SETTINGS" &&
      nextState.settings.autoplayMode === "off" &&
      prevState.settings.autoplayMode !== "off"
    ) {
      this.dispatchRoomEvent({
        type: "AUTOPLAY_CANDIDATES",
        actorId: nextState.hostPeerId,
        candidates: [],
      });
    }

    this.executeRoomEffects(effects);
    if (
      event.type !== "AUTOPLAY_DISMISS" ||
      nextState.scheduler.autoplayPool.length === 0
    ) {
      if (
        event.type === "AUTOPLAY_DISMISS" &&
        nextState.scheduler.autoplayPool.length === 0
      ) {
        this.autoplayFetchInFlightKey = null;
      }
      this.maybeRequestLazyAutoplay();
    }
    this.deps.emitStateChanged();
  }

  private executeRoomEffects(effects: RoomEffect[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case "SEND_ROOM_SNAPSHOT": {
          this.sendEncryptedToPeer(effect.peerId, {
            type: "ROOM_SNAPSHOT",
            epoch: effect.epoch,
            roomId: effect.roomId,
            settings: effect.settings,
            members: effect.members,
            currentTrack: effect.currentTrack,
            anchor: effect.anchor,
            queue: effect.queue,
            autoplayNext: effect.autoplayNext,
            history: effect.history,
            skipVotes: effect.skipVotes,
            inviteUrl: this.roomInviteUrl ?? undefined,
          });
          break;
        }

        case "BROADCAST_SYNC_ANCHOR": {
          this.broadcastEncryptedToPeers({
            type: "SYNC_ANCHOR",
            epoch: effect.epoch,
            anchor: effect.anchor,
          });
          void this.deps.ytmBridge.applyAnchorToLocalView(effect.anchor);
          break;
        }

        case "BROADCAST_QUEUE_UPDATED": {
          this.broadcastEncryptedToPeers({
            type: "QUEUE_UPDATED",
            epoch: effect.epoch,
            currentTrack: effect.currentTrack,
            queue: effect.queue,
            autoplayNext: effect.autoplayNext,
            history: effect.history,
            skipVotes: effect.skipVotes,
          });
          break;
        }

        case "BROADCAST_MEMBERS_UPDATED": {
          this.deps.persistence.syncFriendsDisplayNamesFromMembers(
            effect.members,
          );
          this.deps.friendsReferral.flushPendingFriendRemovals(
            effect.members.map((m) => m.peerId),
          );
          this.broadcastEncryptedToPeers({
            type: "MEMBERS_UPDATED",
            epoch: effect.epoch,
            members: effect.members,
          });
          break;
        }

        case "BROADCAST_SETTINGS_UPDATED": {
          this.broadcastEncryptedToPeers({
            type: "SETTINGS_UPDATED",
            epoch: effect.epoch,
            settings: effect.settings,
          });
          break;
        }

        case "SEND_ACTION_REJECTED": {
          if (this.roomState && effect.peerId === this.roomState.hostPeerId) {
            this.deps.applyActionRejectedFeedback(
              effect.reason,
              effect.retryAfterMs,
            );
          } else {
            this.sendEncryptedToPeer(effect.peerId, {
              type: "ACTION_REJECTED",
              reason: effect.reason,
              retryAfterMs: effect.retryAfterMs,
            });
          }
          break;
        }

        case "DISCONNECT_PEER": {
          this.kickHostPeer(effect.peerId, effect.reason);
          break;
        }

        case "SCHEDULE_TIMER": {
          this.scheduleRoomEffectTimer(effect);
          break;
        }

        case "CANCEL_TIMER": {
          this.cancelRoomEffectTimer(effect.timer, effect.peerId);
          break;
        }
      }
    }
  }

  private scheduleRoomEffectTimer(
    effect: Extract<RoomEffect, { type: "SCHEDULE_TIMER" }>,
  ): void {
    if (effect.timer === "LOADING_BARRIER") {
      if (this.loadingBarrierTimer) {
        clearTimeout(this.loadingBarrierTimer);
      }
      const delayMs = effect.delayMs ?? LOADING_BARRIER_TIMEOUT_MS;
      this.loadingBarrierTimer = setTimeout(() => {
        this.loadingBarrierTimer = null;
        if (!this.tornDown && this.roomState) {
          this.dispatchRoomEvent({ type: "TICK" });
        }
      }, delayMs);
      return;
    }

    if (effect.timer === "AD_STUCK" && effect.peerId) {
      const prev = this.adStuckTimers.get(effect.peerId);
      if (prev) clearTimeout(prev);
      const peerId = effect.peerId;
      const delayMs = effect.delayMs ?? AD_STUCK_TIMEOUT_MS;
      const timer = setTimeout(() => {
        this.adStuckTimers.delete(peerId);
        if (!this.tornDown && this.roomState) {
          this.dispatchRoomEvent({ type: "TICK" });
        }
      }, delayMs);
      this.adStuckTimers.set(peerId, timer);
    }
  }

  private cancelRoomEffectTimer(
    timerType: "LOADING_BARRIER" | "AD_STUCK",
    peerId?: string,
  ): void {
    if (timerType === "LOADING_BARRIER") {
      if (this.loadingBarrierTimer) {
        clearTimeout(this.loadingBarrierTimer);
        this.loadingBarrierTimer = null;
      }
      return;
    }

    if (peerId) {
      const existing = this.adStuckTimers.get(peerId);
      if (existing) {
        clearTimeout(existing);
        this.adStuckTimers.delete(peerId);
      }
      return;
    }

    for (const timer of this.adStuckTimers.values()) {
      clearTimeout(timer);
    }
    this.adStuckTimers.clear();
  }

  private startHostDurationTicker(): void {
    if (this.hostDurationTickTimer) {
      clearInterval(this.hostDurationTickTimer);
    }
    this.hostDurationTickTimer = setInterval(() => {
      if (this.tornDown || !this.roomState) return;
      if (
        this.roomState.desiredPlaybackState === "PLAYING" &&
        !this.roomState.pausedForAd &&
        this.roomState.currentTrack !== null &&
        projectLivePosSec(this.roomState, this.deps.nowMs()) >=
          this.roomState.currentTrack.durationSec
      ) {
        this.dispatchRoomEvent({ type: "TICK" });
      }
    }, HOST_DURATION_TICK_MS);
  }

  private dispatchHistoryAutoplayFallback(state: RoomState): void {
    const seen = new Set<string>();
    const sourceTracks: QueueTrack[] = [];
    for (const track of state.history) {
      if (!seen.has(track.videoId)) {
        seen.add(track.videoId);
        sourceTracks.push(track);
      }
    }
    if (
      sourceTracks.length === 0 &&
      state.currentTrack &&
      !seen.has(state.currentTrack.videoId)
    ) {
      sourceTracks.push(state.currentTrack);
    }
    const eligible = sourceTracks.filter(
      (t) => !this.dismissedAutoplayVideoIds.has(t.videoId),
    );
    if (eligible.length === 0) {
      this.deps.logger.info?.(
        "Autoplay history fallback exhausted after dismissals",
      );
      return;
    }
    const shuffled = [...eligible].sort(() => Math.random() - 0.5);
    const candidates: QueueTrack[] = shuffled.slice(0, 5).map((t) => ({
      ...t,
      entryId: crypto.randomUUID(),
      addedBy: state.hostPeerId,
      addedByName:
        state.members[state.hostPeerId]?.displayName ??
        this.deps.persistence.displayName,
      addedAtMs: this.deps.nowMs(),
      source: "autoplay",
      pinned: false,
    }));
    this.dispatchRoomEvent({
      type: "AUTOPLAY_CANDIDATES",
      actorId: state.hostPeerId,
      candidates,
    });
  }

  private maybeRequestLazyAutoplay(): void {
    if (this.tornDown || !this.roomState) return;
    const state = this.roomState;
    if (state.settings.autoplayMode === "off") return;

    const djQueueCount = materializeQueue(state.scheduler).length;
    if (djQueueCount > 1 || state.scheduler.autoplayPool.length > 2) return;

    if (state.settings.autoplayMode === "history") {
      this.dispatchHistoryAutoplayFallback(state);
      return;
    }

    const seedVideoId =
      this.lastDjVideoId ?? state.currentTrack?.videoId ?? null;
    if (!seedVideoId) return;

    const fetchKey = `${seedVideoId}:${state.seq}`;
    if (this.autoplayFetchInFlightKey === fetchKey) return;
    this.autoplayFetchInFlightKey = fetchKey;

    void this.fetchAndApplyHostAutoplayCandidates(seedVideoId, fetchKey);
  }

  private async fetchAndApplyHostAutoplayCandidates(
    seedVideoId: string,
    fetchKey: string,
  ): Promise<void> {
    try {
      await this.deps.ensureProtectedApiPortReady();
      const [res] = (await this.deps.ytmBridge.listenTogetherApi.invokeMessage(
        "fetchAutoplayCandidates",
        { videoId: seedVideoId, limit: 5 },
      )) as [
        | { ok: true; candidates: QueueTrackMeta[] }
        | { ok: false; error: string },
      ];
      if (
        this.tornDown ||
        !this.roomState ||
        this.autoplayFetchInFlightKey !== fetchKey
      ) {
        return;
      }
      if (!res || !res.ok || res.candidates.length === 0) {
        if (!res || !res.ok) {
          this.deps.logger.warn?.("fetchAutoplayCandidates returned error", {
            seedVideoId,
            error: res?.error ?? "EMPTY_RESPONSE",
          });
        }
        this.dispatchHistoryAutoplayFallback(this.roomState);
        return;
      }
      const hostName =
        this.roomState.members[this.roomState.hostPeerId]?.displayName ??
        this.deps.persistence.displayName;
      const now = this.deps.nowMs();
      const filteredCandidates = res.candidates.filter(
        (c) => !this.dismissedAutoplayVideoIds.has(c.videoId),
      );
      if (filteredCandidates.length === 0) {
        this.deps.logger.info?.(
          "All fetched autoplay candidates were dismissed; trying history fallback",
          {
            seedVideoId,
            dismissedCount: this.dismissedAutoplayVideoIds.size,
          },
        );
        this.dispatchHistoryAutoplayFallback(this.roomState);
        return;
      }
      const tracks: QueueTrack[] = filteredCandidates.slice(0, 5).map((c) => ({
        entryId: crypto.randomUUID(),
        videoId: c.videoId,
        title: c.title,
        author: c.author,
        durationSec: c.durationSec,
        thumbnailUrl: c.thumbnailUrl,
        addedBy: this.roomState!.hostPeerId,
        addedByName: hostName,
        addedAtMs: now,
        source: "autoplay",
        pinned: false,
      }));
      this.dispatchRoomEvent({
        type: "AUTOPLAY_CANDIDATES",
        actorId: this.roomState.hostPeerId,
        candidates: tracks,
      });
    } catch (err) {
      this.deps.logger.warn?.("Autoplay candidate fetch failed", {
        seedVideoId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (this.autoplayFetchInFlightKey === fetchKey) {
        this.autoplayFetchInFlightKey = null;
      }
    }
  }

  private async connectHostRelays(
    lookupId: string,
    roomId: string,
    isReconnect = false,
  ): Promise<void> {
    const { signalingUrl } = this.deps.persistence;
    if (!signalingUrl || !this.hostKeypair) {
      this.primaryRelayConnected = false;
      return;
    }

    const mode = isReconnect ? "resume" : "create";
    const results = await Promise.allSettled([
      this.registerRelayLookupClient(lookupId, mode, true),
      this.registerRelayLookupClient(roomId, mode, false),
    ]);

    const anySucceeded = results.some((r) => r.status === "fulfilled");
    this.primaryRelayConnected = anySucceeded;

    this.deps.logger.info?.("Host relay registration completed", {
      roomId,
      mode,
      anySucceeded,
      url: redactLogUrl(signalingUrl),
    });

    if (anySucceeded && isReconnect && this.roomState && !this.tornDown) {
      const prevEpoch = this.roomState.epoch;
      const nextEpoch = prevEpoch + 1;
      this.roomState = {
        ...this.roomState,
        epoch: nextEpoch,
      };
      this.deps.logger.info?.(
        "Host relay reconnected; incremented room epoch and broadcast SYNC_ANCHOR",
        {
          roomId: this.roomState.roomId,
          prevEpoch,
          epoch: nextEpoch,
          seq: this.roomState.seq,
        },
      );
      this.broadcastEncryptedToPeers({
        type: "SYNC_ANCHOR",
        epoch: nextEpoch,
        anchor: buildPlaybackAnchor(this.roomState),
      });
      this.deps.emitStateChanged();
    }
  }

  private async registerRelayLookupClient(
    lookupId: string,
    mode: "create" | "resume",
    trackPrimaryDisconnect = false,
  ): Promise<void> {
    const { signalingUrl } = this.deps.persistence;
    if (!signalingUrl || !this.hostKeypair || this.tornDown) {
      return;
    }

    const relayOptions: RelayHostClientOptions = {
      signalingUrl,
      lookupId,
      hostPubKeyB64: this.hostKeypair.publicKeyB64,
      hostPrivKey: this.hostKeypair.privateKey,
      allowPrivateLiteral: true,
      logger: this.deps.logger,
      ...this.deps.getRelayHostClientOptions(),
    };
    const createClient = this.deps.getCreateRelayHostClient();
    const client = createClient
      ? createClient(relayOptions)
      : new RelayHostClient(relayOptions);

    client.onPeerConnection((conn) => {
      this.handleHostIncomingConnection(conn, client);
    });

    client.onClose((code, reason) => {
      this.relayClients.delete(client);
      if (this.tornDown || this.deps.isTerminated()) return;
      const currentSigUrl = this.deps.persistence.signalingUrl;
      this.deps.logger.warn?.("Host relay connection closed", {
        trackPrimaryDisconnect,
        code,
        reason,
        url: currentSigUrl ? redactLogUrl(currentSigUrl) : null,
      });
      if (trackPrimaryDisconnect) {
        this.primaryRelayConnected = false;
        this.scheduleHostRelayReconnect();
        this.deps.emitStateChanged();
      }
    });

    await client.connect(mode);
    if (this.tornDown || this.deps.isTerminated()) {
      client.close();
      return;
    }
    this.relayClients.add(client);
    if (trackPrimaryDisconnect) {
      this.primaryRelayConnected = true;
      this.hostRelayReconnectAttempts = 0;
    }
  }

  private scheduleHostRelayReconnect(): void {
    if (
      this.hostRelayReconnectTimer ||
      this.tornDown ||
      !this.deps.persistence.signalingUrl ||
      !this.roomLookupId ||
      !this.roomState
    ) {
      return;
    }
    const delayMs = Math.min(
      8_000,
      1_000 * 2 ** this.hostRelayReconnectAttempts,
    );
    this.hostRelayReconnectAttempts += 1;
    this.deps.logger.info?.("Scheduling Host relay reconnect", {
      roomId: this.roomState.roomId,
      attempt: this.hostRelayReconnectAttempts,
      delayMs,
    });
    this.hostRelayReconnectTimer = setTimeout(() => {
      this.hostRelayReconnectTimer = null;
      if (
        !this.tornDown &&
        this.roomLookupId &&
        this.roomState &&
        !this.deps.isTerminated()
      ) {
        void this.connectHostRelays(
          this.roomLookupId,
          this.roomState.roomId,
          true,
        );
      }
    }, delayMs);
  }

  private rebuildHostInviteUrl(): void {
    if (!this.roomState || !this.hostKeypair || !this.roomInviteToken) {
      this.roomInviteUrl = null;
      return;
    }
    const envelope = signInviteEnvelope(
      {
        r: this.roomState.roomId,
        k: this.hostKeypair.publicKeyB64,
        t: this.roomInviteToken.toString("base64url"),
        ep:
          this.roomDirectEndpoints.length > 0
            ? this.roomDirectEndpoints
            : undefined,
        sig: this.deps.persistence.signalingUrl ?? undefined,
        tc: this.roomTailcatAddress ?? undefined,
        tcp: this.roomTailcatRemotePort ?? undefined,
        te: this.roomTokenEpoch,
      },
      this.hostKeypair.privateKey,
    );
    this.roomInviteUrl = encodeInviteUrl(envelope, this.deps.logger);
    this.roomShortCode = null;
    this.roomShortInviteUrl = null;
    void this.publishShortInviteToRelay();
  }

  private async publishShortInviteToRelay(): Promise<void> {
    const inviteUrl = this.roomInviteUrl;
    const base = this.deps.signalingWsToHttpBase(
      this.deps.persistence.signalingUrl,
    );
    if (!inviteUrl || !base || this.tornDown) return;
    try {
      const res = await fetch(`${base}/invites`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inviteUrl }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        code?: string;
        shortUrl?: string;
      };
      if (
        !this.tornDown &&
        this.roomInviteUrl === inviteUrl &&
        typeof data.code === "string"
      ) {
        this.roomShortCode = data.code;
        this.roomShortInviteUrl =
          typeof data.shortUrl === "string"
            ? data.shortUrl
            : `ytmd://join/${data.code}`;
        this.deps.emitStateChanged();
      }
    } catch {
      // Relay short-code publishing is best-effort; full inviteUrl still works
    }
  }

  private handleHostIncomingConnection(
    conn: TransportConnection,
    relayClient: RelayHostClient | null,
  ): void {
    if (
      this.tornDown ||
      !this.roomState ||
      !this.hostKeypair ||
      !this.roomSalt ||
      !this.roomLookupId
    ) {
      conn.close(1008, "Room closed");
      return;
    }

    const peerRateKey = conn.peerAddress
      ? `direct:${conn.peerAddress}`
      : conn.remoteLabel;

    const handshake = createHostHandshake({
      roomId: this.roomState.roomId,
      lookupId: this.roomLookupId,
      epoch: this.roomState.epoch,
      roomSalt: this.roomSalt,
      hostKeypair: this.hostKeypair,
      roomInviteToken: this.roomInviteToken ?? undefined,
      roomTokenEpoch: this.roomTokenEpoch,
      passcodeAuthKey: this.roomPasscodeAuthKey ?? undefined,
      isTrustedFriend: (pubKey) =>
        this.deps.persistence.friends.some((f) => f.pubKeyB64 === pubKey),
      authGuard: this.authGuard ?? undefined,
      peerRateKey,
      logger: this.deps.logger,
    });

    let stage: "await_hello" | "await_auth" | "authenticated" = "await_hello";
    let settled = false;

    const handshakeTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanupHandshakeListeners();
        this.deps.logger.warn?.("Host incoming peer handshake timed out", {
          remoteLabel: redactLogUrl(conn.remoteLabel),
          stage,
        });
        conn.close(1008, "Handshake timeout");
      }
    }, HANDSHAKE_TIMEOUT_MS);

    const failHandshake = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      cleanupHandshakeListeners();
      const reason =
        err instanceof HandshakeError ? err.code : "HANDSHAKE_FAILED";
      this.deps.logger.warn?.("Host incoming peer handshake failed", {
        remoteLabel: redactLogUrl(conn.remoteLabel),
        stage,
        reason,
      });
      conn.close(1008, reason);
    };

    const onMessage = (buf: Buffer) => {
      if (stage === "authenticated") return;
      if (buf.length > MAX_HANDSHAKE_JSON_BYTES) {
        failHandshake(
          new HandshakeError("MALFORMED", "Handshake frame too big"),
        );
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(buf.toString("utf8"));
      } catch {
        failHandshake(new HandshakeError("MALFORMED", "Invalid JSON"));
        return;
      }

      try {
        if (stage === "await_hello") {
          const hello = parsed as ClientHello;
          const hostHello = handshake.receiveClientHello(hello);
          stage = "await_auth";
          conn.send(Buffer.from(JSON.stringify(hostHello), "utf8"));
          return;
        }

        if (stage === "await_auth") {
          const authWithMeta = parsed as ClientAuth & { displayName?: unknown };
          const guestName = sanitizeDisplayName(
            typeof authWithMeta.displayName === "string"
              ? authWithMeta.displayName
              : "Friend",
          );
          const result = handshake.verifyClientAuth(authWithMeta);

          if (
            !this.roomState ||
            (!this.roomState.members[result.clientIdentityPubB64] &&
              Object.keys(this.roomState.members).length >= MAX_ROOM_MEMBERS)
          ) {
            settled = true;
            clearTimeout(handshakeTimer);
            cleanupHandshakeListeners();
            this.deps.logger.warn?.("Rejected guest connection: room full", {
              roomId: this.roomState?.roomId ?? null,
              peerId: result.clientIdentityPubB64,
              maxMembers: MAX_ROOM_MEMBERS,
            });
            conn.close(1008, "Room full");
            return;
          }

          stage = "authenticated";
          settled = true;
          clearTimeout(handshakeTimer);
          cleanupHandshakeListeners();

          conn.send(Buffer.from(JSON.stringify(result.serverAuth), "utf8"));
          if (relayClient) {
            relayClient.admitPeer(conn.id);
          }

          this.attachAuthenticatedHostPeer({
            peerId: result.clientIdentityPubB64,
            displayName: guestName,
            conn,
            session: result.session,
            relayClient,
            consumedAuthBuffer: buf,
          });
        }
      } catch (err) {
        failHandshake(err);
      }
    };

    const onClose = () => {
      if (!settled) {
        settled = true;
        clearTimeout(handshakeTimer);
        cleanupHandshakeListeners();
      }
    };

    const onError = () => {
      failHandshake(new Error("Socket error during handshake"));
    };

    const unsubMsg = conn.onMessage(onMessage);
    const unsubClose = conn.onClose(onClose);
    const unsubError = conn.onError(onError);

    function cleanupHandshakeListeners(): void {
      unsubMsg();
      unsubClose();
      unsubError();
    }
  }

  private attachAuthenticatedHostPeer(params: {
    peerId: string;
    displayName: string;
    conn: TransportConnection;
    session: LinkSession;
    relayClient: RelayHostClient | null;
    consumedAuthBuffer?: Buffer;
  }): void {
    const existing = this.hostPeers.get(params.peerId);
    if (existing) {
      this.deps.logger.info?.(
        "Replacing existing connection for authenticated peer",
        {
          peerId: params.peerId,
        },
      );
      existing.unsubMessage();
      existing.unsubClose();
      existing.unsubError();
      this.hostPeers.delete(params.peerId);
      existing.conn.close(1000, "Replaced by newer connection");
    }

    let consumedAuthBuffer: Buffer | null = params.consumedAuthBuffer ?? null;
    queueMicrotask(() => {
      consumedAuthBuffer = null;
    });

    const unsubMessage = params.conn.onMessage((buf) => {
      if (consumedAuthBuffer && buf === consumedAuthBuffer) {
        consumedAuthBuffer = null;
        return;
      }
      consumedAuthBuffer = null;
      this.handleHostEncryptedPeerFrame(params.peerId, buf);
    });

    const unsubClose = params.conn.onClose((code, reason) => {
      const current = this.hostPeers.get(params.peerId);
      if (current?.conn === params.conn) {
        current.unsubMessage();
        current.unsubClose();
        current.unsubError();
        this.hostPeers.delete(params.peerId);
        this.deps.logger.info?.("Authenticated peer disconnected", {
          peerId: params.peerId,
          code,
          reason,
        });
        if (
          this.pendingMigrationTargetPeerId === params.peerId &&
          this.pendingMigrationResolve
        ) {
          this.deps.logger.warn?.(
            "Fast-failing host migration because target peer disconnected",
            { peerId: params.peerId },
          );
          this.pendingMigrationResolve(null);
        }
        if (!this.tornDown && this.roomState) {
          this.dispatchRoomEvent({ type: "PEER_LEFT", peerId: params.peerId });
        }
      }
    });

    const unsubError = params.conn.onError((err) => {
      this.deps.logger.warn?.("Host peer connection error", {
        peerId: params.peerId,
        error: err.message,
      });
    });

    this.hostPeers.set(params.peerId, {
      peerId: params.peerId,
      conn: params.conn,
      session: params.session,
      relayClient: params.relayClient,
      unsubMessage,
      unsubClose,
      unsubError,
    });

    this.dispatchRoomEvent({
      type: "PEER_JOINED",
      peerId: params.peerId,
      displayName: params.displayName,
      transport: params.conn.mode,
    });
  }

  private handleHostEncryptedPeerFrame(peerId: string, frame: Buffer): void {
    const peer = this.hostPeers.get(peerId);
    if (!peer || this.tornDown || !this.roomState) return;

    let plaintext: Buffer;
    try {
      plaintext = decryptFrame(peer.session, frame, this.deps.logger);
    } catch (err) {
      this.deps.logger.warn?.("Host decryptFrame failed", {
        peerId,
        byteLength: frame.length,
        error: err instanceof Error ? err.message : String(err),
      });
      peer.conn.close(1008, "Decryption failed");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString("utf8"));
    } catch {
      this.deps.logger.warn?.("Host received non-JSON decrypted peer message", {
        peerId,
      });
      return;
    }

    const msg = decodeAppMessage(parsed, this.deps.logger);
    if (!msg) return;

    switch (msg.type) {
      case "PING": {
        const t1 = this.deps.nowMs();
        this.sendEncryptedToPeer(peerId, {
          type: "PONG",
          pingId: msg.pingId,
          t0: msg.t0,
          t1,
          t2: this.deps.nowMs(),
        });
        return;
      }

      case "TRACK_READY": {
        this.dispatchRoomEvent({
          type: "TRACK_READY",
          peerId,
          seq: msg.seq,
        });
        return;
      }

      case "TRACK_ENDED": {
        this.dispatchRoomEvent({
          type: "TRACK_ENDED",
          peerId,
          seq: msg.seq,
        });
        return;
      }

      case "TRACK_UNAVAILABLE": {
        this.dispatchRoomEvent({
          type: "TRACK_UNAVAILABLE",
          peerId,
          seq: msg.seq,
          errorCode: msg.errorCode,
        });
        return;
      }

      case "AD_STARTED": {
        this.dispatchRoomEvent({
          type: "AD_STARTED",
          peerId,
          seq: msg.seq,
        });
        return;
      }

      case "AD_ENDED": {
        this.dispatchRoomEvent({
          type: "AD_ENDED",
          peerId,
          seq: msg.seq,
        });
        return;
      }

      case "QUEUE_ADD": {
        const member = this.roomState.members[peerId];
        const track: QueueTrack = {
          entryId: crypto.randomUUID(),
          videoId: msg.videoId,
          title: msg.title,
          author: msg.author,
          durationSec: msg.durationSec,
          thumbnailUrl: msg.thumbnailUrl,
          addedBy: peerId,
          addedByName: member?.displayName ?? "Friend",
          addedAtMs: this.deps.nowMs(),
          source: "dj",
          pinned: false,
        };
        this.lastDjVideoId = msg.videoId;
        this.dispatchRoomEvent({
          type: "QUEUE_ADD",
          actorId: peerId,
          track,
        });
        return;
      }

      case "QUEUE_REMOVE": {
        this.dispatchRoomEvent({
          type: "QUEUE_REMOVE",
          actorId: peerId,
          entryId: msg.entryId,
        });
        return;
      }

      case "QUEUE_PIN_NEXT": {
        this.dispatchRoomEvent({
          type: "QUEUE_PIN_NEXT",
          actorId: peerId,
          entryId: msg.entryId,
        });
        return;
      }

      case "QUEUE_UNPIN": {
        this.dispatchRoomEvent({
          type: "QUEUE_UNPIN",
          actorId: peerId,
          entryId: msg.entryId,
        });
        return;
      }

      case "QUEUE_REORDER": {
        this.dispatchRoomEvent({
          type: "QUEUE_REORDER",
          actorId: peerId,
          entryId: msg.entryId,
          targetIndex: msg.targetIndex,
        });
        return;
      }

      case "QUEUE_SHUFFLE": {
        this.dispatchRoomEvent({
          type: "QUEUE_SHUFFLE",
          actorId: peerId,
          scope: msg.scope,
        });
        return;
      }

      case "QUEUE_CLEAR": {
        this.dispatchRoomEvent({
          type: "QUEUE_CLEAR",
          actorId: peerId,
        });
        return;
      }

      case "QUEUE_CLEAR_PEER": {
        this.dispatchRoomEvent({
          type: "QUEUE_CLEAR_PEER",
          actorId: peerId,
          targetPeerId: msg.targetPeerId,
        });
        return;
      }

      case "HOST_JUMP_TRACK": {
        this.dispatchRoomEvent({
          type: "HOST_JUMP_TRACK",
          actorId: peerId,
          target: msg.target,
          entryId: msg.entryId,
        });
        return;
      }

      case "VOTE_SKIP": {
        this.dispatchRoomEvent({
          type: "VOTE_SKIP",
          peerId,
          seq: msg.seq,
        });
        return;
      }

      case "SET_LISTENING_MODE": {
        this.dispatchRoomEvent({
          type: "MEMBER_LISTENING_MODE",
          peerId,
          listeningMode: msg.listeningMode,
        });
        return;
      }

      case "HOST_MIGRATION_READY": {
        if (this.pendingMigrationResolve) {
          this.pendingMigrationResolve(msg.newInviteUrl);
        }
        return;
      }

      case "AUTOPLAY_CANDIDATES": {
        const member = this.roomState.members[peerId];
        const now = this.deps.nowMs();
        const candidates: QueueTrack[] = msg.candidates
          .slice(0, 5)
          .map((c) => ({
            entryId: crypto.randomUUID(),
            videoId: c.videoId,
            title: c.title,
            author: c.author,
            durationSec: c.durationSec,
            thumbnailUrl: c.thumbnailUrl,
            addedBy: peerId,
            addedByName: member?.displayName ?? "Friend",
            addedAtMs: now,
            source: "autoplay",
            pinned: false,
          }));
        this.dispatchRoomEvent({
          type: "AUTOPLAY_CANDIDATES",
          actorId: peerId,
          candidates,
        });
        return;
      }

      case "HOST_TRANSPORT":
      case "HOST_FORCE_RESUME_FROM_AD":
      case "HOST_MODERATION":
      case "HOST_UPDATE_SETTINGS": {
        this.dispatchRoomEvent({
          ...msg,
          actorId: peerId,
        });
        return;
      }

      case "FRIEND_REQUEST":
      case "FRIEND_ACCEPT":
      case "FRIEND_REMOVE": {
        const hostPeerId = this.hostKeypair?.publicKeyB64;
        if (msg.targetPeerId === hostPeerId) {
          this.deps.friendsReferral.handleIncomingFriendMessage({
            ...msg,
            fromPeerId: peerId,
          });
        } else if (this.hostPeers.has(msg.targetPeerId)) {
          this.sendEncryptedToPeer(msg.targetPeerId, {
            ...msg,
            fromPeerId: peerId,
          });
        }
        return;
      }

      case "FRIEND_ANNOUNCE": {
        const announced = { ...msg, fromPeerId: peerId };
        this.deps.friendsReferral.handleFriendAnnounce(announced);
        for (const [otherPeerId] of this.hostPeers) {
          if (otherPeerId !== peerId) {
            this.sendEncryptedToPeer(otherPeerId, announced);
          }
        }
        return;
      }
    }
  }

  private pickMigrationCandidates(): string[] {
    if (!this.roomState) return [];
    const connectedIds = [...this.hostPeers.keys()];
    if (connectedIds.length === 0) return [];
    const djs = connectedIds.filter(
      (id) => this.roomState?.members[id]?.role === "dj",
    );
    const others = connectedIds.filter(
      (id) => this.roomState?.members[id]?.role !== "dj",
    );
    return [...djs, ...others];
  }

  private async initiateHostMigration(
    targetPeerId: string,
    reason: "promoted" | "host-left" | "host-reclaimed",
    rejoinAsGuest: boolean,
  ): Promise<boolean> {
    if (this.tornDown || !this.roomState) return false;
    const targetPeer = this.hostPeers.get(targetPeerId);
    if (!targetPeer) return false;

    const queueSnapshot = this.roomState.currentTrack
      ? [
          this.roomState.currentTrack,
          ...materializeQueue(this.roomState.scheduler),
        ]
      : materializeQueue(this.roomState.scheduler);

    const newInviteUrl = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingMigrationResolve === finish) {
          this.pendingMigrationResolve = null;
          this.pendingMigrationTargetPeerId = null;
          resolve(null);
        }
      }, 15_000);
      const finish = (url: string | null) => {
        clearTimeout(timer);
        if (this.pendingMigrationResolve === finish) {
          this.pendingMigrationResolve = null;
          this.pendingMigrationTargetPeerId = null;
        }
        resolve(url);
      };
      this.pendingMigrationTargetPeerId = targetPeerId;
      this.pendingMigrationResolve = finish;
      const anchor = this.getCurrentAnchor();
      const initialPositionSec = anchor
        ? this.deps.ytmBridge.projectCurrentRoomPosSec(anchor)
        : 0;
      this.sendEncryptedToPeer(targetPeerId, {
        type: "HOST_MIGRATION_PREPARE",
        targetPeerId,
        ownerPubKey: targetPeerId,
        reason,
        settings: { ...this.roomState!.settings },
        queueSnapshot,
        initialPositionSec,
        history: [...this.roomState!.history],
      });
    });

    if (!newInviteUrl || this.tornDown) {
      this.deps.logger.warn?.("Host migration timed out or cancelled", {
        targetPeerId,
        reason,
      });
      return false;
    }

    const parsedInvite = parseInviteUrl(newInviteUrl, this.deps.logger);
    if (
      parsedInvite?.tc &&
      parsedInvite.tcp &&
      this.deps.persistence.friends.some((f) => f.pubKeyB64 === targetPeerId)
    ) {
      this.deps.persistence.upsertFriend({
        pubKeyB64: targetPeerId,
        displayName:
          this.deps.persistence.friends.find(
            (f) => f.pubKeyB64 === targetPeerId,
          )?.displayName ?? "Friend",
        tcAddress: parsedInvite.tc,
        tcPort: parsedInvite.tcp,
      });
    }

    this.deps.logger.info?.("Broadcasting HOST_MIGRATED to peers", {
      targetPeerId,
      reason,
      rejoinAsGuest,
    });
    for (const [peerId] of this.hostPeers) {
      if (peerId === targetPeerId) continue;
      this.sendEncryptedToPeer(peerId, {
        type: "HOST_MIGRATED",
        newHostPeerId: targetPeerId,
        newInviteUrl,
        reason,
      });
    }

    if (rejoinAsGuest) {
      await this.deps.onMigrateDemoteToGuest(newInviteUrl);
    }
    return true;
  }

  private kickHostPeer(peerId: string, reason: "kicked"): void {
    this.authGuard?.banPeer(peerId);
    this.roomTokenEpoch += 1;
    this.rebuildHostInviteUrl();
    this.deps.logger.info?.("Kicked peer and rotated token epoch", {
      peerId,
      reason,
      tokenEpoch: this.roomTokenEpoch,
    });

    const peer = this.hostPeers.get(peerId);
    if (peer) {
      this.sendEncryptedToPeer(peerId, {
        type: "ROOM_ENDED",
        reason,
        queueSnapshot: [],
      });
      peer.unsubMessage();
      peer.unsubClose();
      peer.unsubError();
      this.hostPeers.delete(peerId);
      if (peer.relayClient) {
        peer.relayClient.dropPeer(peerId, "Kicked by host");
      } else {
        peer.conn.close(1000, "Kicked by host");
      }
    }
  }

  private sendEncrypted(
    conn: TransportConnection,
    session: LinkSession,
    serialized: string,
    msgType: AppMessage["type"],
    logLabel: string,
    extraContext?: Record<string, unknown>,
  ): void {
    try {
      const frame = encryptFrame(session, serialized, this.deps.logger);
      conn.send(frame);
    } catch (err) {
      this.deps.logger.warn?.(logLabel, {
        ...extraContext,
        type: msgType,
        error: err instanceof Error ? err.message : String(err),
      });
      conn.close(1008, "Rekey required");
    }
  }

  private sendEncryptedToPeer(peerId: string, msg: AppMessage): void {
    const peer = this.hostPeers.get(peerId);
    if (!peer || !peer.conn.isOpen) return;
    this.sendEncrypted(
      peer.conn,
      peer.session,
      JSON.stringify(msg),
      msg.type,
      "Failed to encrypt/send message to peer",
      { peerId },
    );
  }

  private broadcastEncryptedToPeers(msg: AppMessage): void {
    const serialized = JSON.stringify(msg);
    for (const peer of this.hostPeers.values()) {
      if (!peer.conn.isOpen) continue;
      this.sendEncrypted(
        peer.conn,
        peer.session,
        serialized,
        msg.type,
        "Failed to broadcast encrypted message to peer",
        { peerId: peer.peerId },
      );
    }
  }
}
