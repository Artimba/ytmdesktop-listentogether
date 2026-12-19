import path from "node:path";
import { ipcMain, shell, webContents, type IpcMain } from "electron";
import log from "electron-log";
import {
  LISTEN_TOGETHER_IPC,
  type ListenTogetherActionResult,
  type ListenTogetherActiveRoomUIState,
  type ListenTogetherCommand,
  type ListenTogetherEndedUIState,
  type ListenTogetherLanRoomUI,
  type ListenTogetherPendingInviteUI,
  type ListenTogetherUIState,
} from "~shared/listentogether/ipc";
import {
  redactInviteUrl,
  redactLogUrl,
  type ListenTogetherLogger,
} from "~shared/listentogether/logger";
import {
  normalizePasscode,
  parseInviteUrl,
  type QueueTrack,
  type QueueTrackMeta,
  type RoomSettings,
} from "~shared/listentogether/protocol";
import type { MemoryStoreSchema } from "~shared/store/schema";
import type { DependencyConstructor } from "~shared/types";
import ConfigStore from "../configstore";
import MemoryStore from "../memorystore";
import PlayerStateStore from "../playerstatestore";
import ProtectedAPIManager, { type ProtectedAPI } from "../protectedapimanager";
import ProtocolManager from "../protocolmanager";
import Service, { EventEmitterService } from "../service";
import { ServiceHost } from "../servicehost";
import { SANITIZED_LOG_MARKER } from "../watchdog";
import AppWindowManager from "../windowmanager";
import YTMViewManager from "../ytmviewmanager";
import {
  derivePasscodeLookup,
  verifyInviteEnvelope,
  type Ed25519Keypair,
} from "./crypto";
import { FriendsReferralService } from "./friends-referral";
import {
  GuestSessionController,
  type ActiveGuestJoinParams,
} from "./guest-controller";
import {
  GuestPlaylistStager,
  type StagedTrackEntry,
} from "./guest-playlist-stager";
import { HostSessionController } from "./host-controller";
import { ListenTogetherPersistence } from "./persistence";
import {
  extractRelayHost,
  extractVideoIdFromInput,
  mapActionRejectedMessage,
  sanitizeDisplayName,
  VIDEO_ID_RE,
  type ActionRejectedReason,
  type ActiveRoomUIBase,
  type RoomSessionRole,
} from "./session-role";
import {
  DirectWsBrowser,
  disposeTailcatWasmRuntime,
  isTailcatRuntimeAvailable,
  type DirectWebSocketFactory,
  type DirectWsBrowserOptions,
  type DirectWsHostOptions,
  type DiscoveredLanRoom,
  type RelayHostClient,
  type RelayHostClientOptions,
  type RelayWsTransport,
  type RelayWsTransportOptions,
  type TailcatHostSidecar,
  type TailcatHostSidecarOptions,
  type TailcatWsTransport,
  type TailcatWsTransportOptions,
} from "./transport";
import { YtmPlaybackBridge } from "./ytm-bridge";

const CLICKED_CANDIDATE_TTL_MS = 10_000;
const NOTICE_BANNER_TTL_MS = 4_000;

export type ListenTogetherServiceEventMap = {
  "state-changed": [ListenTogetherUIState];
  "panel-toggled": [boolean];
};

export interface ListenTogetherServiceDeps {
  configStore?: ConfigStore;
  memoryStore?: MemoryStore<MemoryStoreSchema>;
  ytmViewManager?: YTMViewManager;
  playerStateStore?: PlayerStateStore;
  protectedApiManager?: ProtectedAPIManager;
  protocolManager?: ProtocolManager;
  windowManager?: AppWindowManager;
  ipcMain?: Pick<IpcMain, "handle" | "on">;
  logger?: ListenTogetherLogger;
  nowMs?: () => number;
  wallNowMs?: () => number;
  directHostOptions?: DirectWsHostOptions;
  directBrowserOptions?: DirectWsBrowserOptions;
  createDirectBrowser?: (
    options: DirectWsBrowserOptions,
  ) => Pick<DirectWsBrowser, "onRoomsChanged" | "start" | "stop">;
  createDirectWebSocket?: DirectWebSocketFactory;
  createRelayHostClient?: (options: RelayHostClientOptions) => RelayHostClient;
  createRelayTransport?: (options: RelayWsTransportOptions) => RelayWsTransport;
  createTailcatHost?: (
    options: TailcatHostSidecarOptions,
  ) => Pick<TailcatHostSidecar, "start" | "stop">;
  createTailcatTransport?: (
    options: TailcatWsTransportOptions,
  ) => TailcatWsTransport;
  resolveTailcatBinaryFn?: () => string | null;
  relayHostClientOptions?: Partial<
    Pick<
      RelayHostClientOptions,
      | "allowPrivateLiteral"
      | "lookupFn"
      | "createWebSocket"
      | "timeoutMs"
      | "heartbeatIntervalMs"
      | "rejectUnauthorized"
    >
  >;
  relayTransportOptions?: Partial<
    Pick<
      RelayWsTransportOptions,
      | "allowPrivateLiteral"
      | "lookupFn"
      | "createWebSocket"
      | "timeoutMs"
      | "heartbeatIntervalMs"
      | "rejectUnauthorized"
    >
  >;
}

const SENSITIVE_LOG_KEY_RE =
  /passcode|roomcode|token|secret|password|privatekey|secretkey|keypair|authkey|lookupid|clientslug|authorization|cookie|sigurl|signalingurl|derpmapurl|inviteurl/i;

function sanitizeLogValue(val: unknown, depth = 0): unknown {
  if (depth > 4) return "[REDACTED]";
  if (typeof val === "string") {
    return redactInviteUrl(redactLogUrl(val));
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (val && typeof val === "object" && !(val instanceof Error)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = SENSITIVE_LOG_KEY_RE.test(k)
        ? "[REDACTED]"
        : sanitizeLogValue(v, depth + 1);
    }
    return out;
  }
  return val;
}

function sanitizeAndMarkLogContext(
  context: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized = sanitizeLogValue(context) as Record<string, unknown>;
  if (sanitized && typeof sanitized === "object") {
    Object.defineProperty(sanitized, SANITIZED_LOG_MARKER, {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }
  return sanitized;
}

function createServiceLogger(): ListenTogetherLogger {
  return {
    debug: (message, context) => {
      const safeMsg = redactInviteUrl(redactLogUrl(message));
      if (context) {
        log.debug(`[ListenTogether] ${safeMsg}`, sanitizeAndMarkLogContext(context));
      } else {
        log.debug(`[ListenTogether] ${safeMsg}`);
      }
    },
    info: (message, context) => {
      const safeMsg = redactInviteUrl(redactLogUrl(message));
      if (context) {
        log.info(`[ListenTogether] ${safeMsg}`, sanitizeAndMarkLogContext(context));
      } else {
        log.info(`[ListenTogether] ${safeMsg}`);
      }
    },
    warn: (message, context) => {
      const safeMsg = redactInviteUrl(redactLogUrl(message));
      if (context) {
        log.warn(`[ListenTogether] ${safeMsg}`, sanitizeAndMarkLogContext(context));
      } else {
        log.warn(`[ListenTogether] ${safeMsg}`);
      }
    },
    error: (message, context) => {
      const safeMsg = redactInviteUrl(redactLogUrl(message));
      if (context) {
        log.error(`[ListenTogether] ${safeMsg}`, sanitizeAndMarkLogContext(context));
      } else {
        log.error(`[ListenTogether] ${safeMsg}`);
      }
    },
  };
}

/**
 * Main-process orchestrator for Listen Together rooms, cryptography, transports,
 * clock sync, drift correction, ad handling, and renderer IPC.
 */
export default class ListenTogetherService extends EventEmitterService<ListenTogetherServiceEventMap> {
  public static override readonly dependencies: DependencyConstructor<Service>[] =
    [
      ConfigStore,
      MemoryStore<MemoryStoreSchema>,
      YTMViewManager,
      PlayerStateStore,
      ProtectedAPIManager,
      ProtocolManager,
      AppWindowManager,
    ];

  private logger: ListenTogetherLogger = createServiceLogger();
  private injectedDeps: ListenTogetherServiceDeps = {};

  private configStore!: ConfigStore;
  private memoryStore!: MemoryStore<MemoryStoreSchema>;
  private ytmViewManager!: YTMViewManager;
  private playerStateStore!: PlayerStateStore;
  private protectedApiManager!: ProtectedAPIManager;
  private protocolManager!: ProtocolManager;
  private windowManager!: AppWindowManager;

  private persistence!: ListenTogetherPersistence;
  private friendsReferral!: FriendsReferralService;
  private guestStager!: GuestPlaylistStager;
  private ytmBridge!: YtmPlaybackBridge;
  private activeRole: RoomSessionRole | null = null;
  private configUnsubscribe: (() => void) | null = null;

  private nowMs: () => number = () => performance.now();
  private wallNowMs: () => number = () => Date.now();

  private authorizedSenderIds = new Set<number>();
  private initialized = false;
  private terminated = false;
  private quitting = false;

  // UI state
  private panelOpen = false;
  private lanRooms: ListenTogetherLanRoomUI[] = [];
  private rawDiscoveredLanRooms: DiscoveredLanRoom[] = [];
  private pendingInvite: ListenTogetherPendingInviteUI | null = null;
  private connectingStage: string | null = null;
  private errorBanner: string | null = null;
  private errorDetail: string | null = null;
  private endedState: ListenTogetherEndedUIState | null = null;
  private audioBlocked = false;
  private minorityUnavailable = false;
  private degradedSync = false;
  private clickedCandidate: QueueTrackMeta | null = null;
  private clickedCandidateTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeBanner: string | null = null;
  private noticeBannerTimer: ReturnType<typeof setTimeout> | null = null;
  private rateLimitUntilMs: number | null = null;
  private rateLimitReason: string | null = null;
  private rateLimitClearTimer: ReturnType<typeof setTimeout> | null = null;

  // Discovery
  private lanBrowser: Pick<
    DirectWsBrowser,
    "onRoomsChanged" | "start" | "stop"
  > | null = null;

  // Guest identity & pending join attempt state
  private guestKeypair: Ed25519Keypair | null = null;
  private guestJoinAbort: AbortController | null = null;
  private lastGuestJoinParams: ActiveGuestJoinParams | null = null;

  // E2E & test hook accessors
  private get listenTogetherApi(): ProtectedAPI {
    return this.ytmBridge.listenTogetherApi;
  }

  private get guestLastEnqueueSentAtMs(): number | null {
    return this.guestStager?.lastEnqueueSentAtMs ?? null;
  }

  private set guestLastEnqueueSentAtMs(val: number | null) {
    if (this.guestStager) {
      this.guestStager.lastEnqueueSentAtMs = val;
    }
  }

  private get guestStagedQueue(): StagedTrackEntry[] {
    return this.guestStager?.stagedQueue ?? [];
  }

  private set guestStagedQueue(val: StagedTrackEntry[]) {
    if (this.guestStager) {
      this.guestStager.stagedQueue = val;
    }
  }

  private get guestStagedTimer(): ReturnType<typeof setTimeout> | null {
    return this.guestStager?.stagedTimer ?? null;
  }

  private set guestStagedTimer(val: ReturnType<typeof setTimeout> | null) {
    if (this.guestStager) {
      this.guestStager.stagedTimer = val;
    }
  }

  private get guestStagedAckTimer(): ReturnType<typeof setTimeout> | null {
    return this.guestStager?.stagedAckTimer ?? null;
  }

  private set guestStagedAckTimer(val: ReturnType<typeof setTimeout> | null) {
    if (this.guestStager) {
      this.guestStager.stagedAckTimer = val;
    }
  }

  public setDependencies(deps: ListenTogetherServiceDeps): this {
    this.injectedDeps = deps;
    if (deps.logger) {
      this.logger = deps.logger;
    }
    if (deps.nowMs) {
      this.nowMs = deps.nowMs;
    }
    if (deps.wallNowMs) {
      this.wallNowMs = deps.wallNowMs;
    }
    return this;
  }

  public override [ServiceHost.INJECT](host: ServiceHost) {
    super[ServiceHost.INJECT](host);
  }

  public override onPreInitialized(): void {}

  public override onInitialized(): void {
    if (this.initialized) {
      throw new Error("ListenTogetherService is already initialized!");
    }
    this.initialized = true;

    this.configStore =
      this.injectedDeps.configStore ?? this.getDependency(ConfigStore);
    this.memoryStore =
      this.injectedDeps.memoryStore ??
      this.getDependency(MemoryStore<MemoryStoreSchema>);
    this.ytmViewManager =
      this.injectedDeps.ytmViewManager ?? this.getDependency(YTMViewManager);
    this.playerStateStore =
      this.injectedDeps.playerStateStore ??
      this.getDependency(PlayerStateStore);
    this.protectedApiManager =
      this.injectedDeps.protectedApiManager ??
      this.getDependency(ProtectedAPIManager);
    this.protocolManager =
      this.injectedDeps.protocolManager ?? this.getDependency(ProtocolManager);
    this.windowManager =
      this.injectedDeps.windowManager ?? this.getDependency(AppWindowManager);

    this.persistence = new ListenTogetherPersistence({
      configStore: this.configStore,
      logger: this.logger,
      nowMs: () => this.nowMs(),
      wallNowMs: () => this.wallNowMs(),
    });
    this.persistence.loadConfigState();
    this.configUnsubscribe = this.configStore.onDidChange(
      "listenTogether",
      () => {
        this.persistence.loadConfigState();
        this.emitStateChanged();
      },
    );

    this.friendsReferral = new FriendsReferralService({
      persistence: this.persistence,
      logger: this.logger,
      nowMs: () => this.nowMs(),
      isTerminated: () => this.terminated || this.quitting,
      isTailcatAvailable: () => this.isTailcatAvailable(),
      getActiveRole: () => this.activeRole,
      getDirectHostOptions: () => this.injectedDeps.directHostOptions,
      getCreateTailcatHost: () => this.injectedDeps.createTailcatHost,
      emitStateChanged: () => this.emitStateChanged(),
      executeGuestFriendJoin: (params) =>
        this.executeGuestJoin(
          {
            kind: "friend",
            ...params,
          },
          this.persistence.displayName || "Listener",
        ),
      sendGuestFriendAnnounce: (msg) => {
        if (this.activeRole instanceof GuestSessionController) {
          this.activeRole.sendGuestAppMessage({
            type: "FRIEND_ANNOUNCE",
            ...msg,
          });
        }
      },
    });

    this.guestStager = new GuestPlaylistStager({
      logger: this.logger,
      nowMs: () => this.nowMs(),
      isGuestActive: () => this.activeRole?.mode === "guest",
      getLocalRole: () => this.getLocalRole(),
      getGuestSettings: () =>
        this.activeRole instanceof GuestSessionController
          ? this.activeRole.getSettings()
          : null,
      isConnectionReady: () =>
        this.activeRole instanceof GuestSessionController &&
        this.activeRole.isConnectionOpen(),
      sendQueueAdd: (track) => {
        if (this.activeRole instanceof GuestSessionController) {
          this.activeRole.sendGuestAppMessage({
            type: "QUEUE_ADD",
            videoId: track.videoId,
            title: track.title,
            author: track.author,
            durationSec: track.durationSec,
            thumbnailUrl: track.thumbnailUrl,
          });
        }
      },
      countSelfTracksByVideoId: (videoId) =>
        this.activeRole instanceof GuestSessionController
          ? this.activeRole.countSelfTracksByVideoId(videoId)
          : 0,
      showTransientNotice: (message) => this.showTransientNotice(message),
      isRateLimited: () => this.rateLimitUntilMs !== null,
      clearRateLimit: () => this.clearRateLimit(),
      applyActionRejectedFeedback: (reason, retryAfterMs) =>
        this.applyActionRejectedFeedback(reason, retryAfterMs),
    });

    this.ytmBridge = new YtmPlaybackBridge({
      logger: this.logger,
      nowMs: () => this.nowMs(),
      ytmViewManager: this.ytmViewManager,
      playerStateStore: this.playerStateStore,
      protectedApiManager: this.protectedApiManager,
      protocolManager: this.protocolManager,
      ensureProtectedApiPortReady: () => this.ensureProtectedApiPortReady(),
      getActiveRole: () => this.activeRole,
      getProjectedHostNowMs: () =>
        this.activeRole instanceof GuestSessionController
          ? this.activeRole.getProjectedHostNowMs()
          : this.nowMs(),
      getGuestDriftController: () =>
        this.activeRole instanceof GuestSessionController
          ? this.activeRole.getDriftController()
          : null,
      isAudioBlocked: () => this.audioBlocked,
      setAudioBlocked: (blocked) => {
        this.audioBlocked = blocked;
      },
      setMinorityUnavailable: (unavailable) => {
        this.minorityUnavailable = unavailable;
      },
      setDegradedSync: (degraded) => {
        this.degradedSync = degraded;
      },
      isDegradedSync: () => this.degradedSync,
      showTransientNotice: (message) => this.showTransientNotice(message),
      setClickedCandidate: (meta) => this.setClickedCandidate(meta),
      onHostTransport: (action, posSec) => {
        if (
          this.activeRole instanceof HostSessionController &&
          this.ytmBridge.listeningMode !== "local"
        ) {
          this.activeRole.handleHostTransport(action, posSec);
        }
      },
      onQuickAddTrack: (videoId) => this.handleQuickAddTrack(videoId),
      onQuickAddPlaylist: (playlistId) =>
        this.handleQuickAddPlaylist(playlistId),
      onIncomingInviteUrl: (rawUrl) => this.handleIncomingInviteUrl(rawUrl),
      emitStateChanged: () => this.emitStateChanged(),
    });

    this.bindIpcHandlers();
    this.logger.info?.("ListenTogetherService initialized");
  }

  public override onPostInitialized(): void {
    if (this.persistence.lanDiscoveryEnabled) {
      this.startLanDiscovery();
    }
  }

  public cancelFriendProbesForQuit(): void {
    this.quitting = true;
    this.friendsReferral?.cancelFriendProbes();
  }

  public override onTerminated(): void {
    this.terminated = true;
    this.friendsReferral?.cancelFriendProbes();
    this.configUnsubscribe?.();
    this.configUnsubscribe = null;
    this.stopLanDiscovery();
    void this.teardownActiveSession({ sendRoomEnded: true, unlockView: false });
    this.clearUiTimers();
    this.ytmBridge?.dispose();
    void disposeTailcatWasmRuntime();
    this.logger.info?.("ListenTogetherService terminated");
  }

  /**
   * Restricts `listenTogether:*` IPC handlers to the given Main-owned `webContents.id`s.
   */
  public setAuthorizedSenderIds(ids: number[]): void {
    this.authorizedSenderIds = new Set(
      ids.filter((id) => Number.isInteger(id) && id > 0),
    );
    this.logger.debug?.("Updated authorized Listen Together IPC sender IDs", {
      senderIds: [...this.authorizedSenderIds],
    });
  }

  /**
   * Returns Host quit-confirmation metadata for `Main` window close guarding.
   */
  public getHostQuitGuardInfo(): {
    shouldConfirm: boolean;
    guestCount: number;
  } {
    if (!(this.activeRole instanceof HostSessionController)) {
      return { shouldConfirm: false, guestCount: 0 };
    }
    const guestCount = this.activeRole.getGuestCount();
    return {
      shouldConfirm: guestCount >= 1,
      guestCount,
    };
  }

  /**
   * Returns a snapshot of the full Listen Together UI state for renderer windows.
   */
  public getUIState(): ListenTogetherUIState {
    let view: ListenTogetherUIState["view"] = "lobby";
    if (this.endedState) {
      view = "ended";
    } else if (this.activeRole !== null) {
      view = "active";
    } else if (this.connectingStage !== null) {
      view = "connecting";
    } else if (this.pendingInvite !== null) {
      view = "invite-confirm";
    }

    return {
      view,
      panelOpen: this.panelOpen,
      clientSlug: this.persistence.clientSlug,
      displayName: this.persistence.displayName,
      persistentRoomEnabled: this.persistence.persistentRoomEnabled,
      persistentRoomName: this.persistence.persistentRoomName,
      favoriteRooms: [...this.persistence.favoriteRooms].slice(0, 5),
      recentRooms: [...this.persistence.recentRooms].slice(0, 5),
      friends: this.persistence.friends.map((f) => ({ ...f })),
      pendingFriendRequests: this.friendsReferral.pendingFriendRequests.map(
        (r) => ({ ...r }),
      ),
      signalingUrl: this.persistence.signalingUrl,
      trustedSignalingHosts: [...this.persistence.trustedSignalingHosts],
      lanDiscoveryEnabled: this.persistence.lanDiscoveryEnabled,
      tailcatAvailable: this.isTailcatAvailable(),
      tailcatDerpMapUrl: this.persistence.tailcatDerpMapUrl,
      logFilePath: this.getLogFilePath(),
      lanRooms: [...this.lanRooms],
      pendingInvite: this.pendingInvite ? { ...this.pendingInvite } : null,
      connectingStage: this.connectingStage,
      errorBanner: this.errorBanner,
      errorDetail: this.errorDetail,
      room: this.buildActiveRoomUIState(),
      ended: this.endedState
        ? {
            ...this.endedState,
            queueSnapshot: [...this.endedState.queueSnapshot],
          }
        : null,
    };
  }

  public setPanelOpen(open: boolean): void {
    const next = Boolean(open);
    if (this.panelOpen === next) return;
    this.panelOpen = next;
    this.emit("panel-toggled", next);
    this.emitStateChanged();
    if (
      next &&
      this.activeRole === null &&
      !this.pendingInvite &&
      !this.connectingStage
    ) {
      const autoFav = this.persistence.favoriteRooms.find((r) => r.autoJoin);
      if (autoFav) {
        void this.joinFavoriteRoom(autoFav.id);
      }
    }
  }

  public togglePanel(): void {
    this.setPanelOpen(!this.panelOpen);
  }

  /**
   * Handles a `ytmd://listen/v1/...` deep link by opening the confirmation card.
   */
  public handleIncomingInviteUrl(rawUrl: string): void {
    const safeUrl = redactInviteUrl(redactLogUrl(rawUrl));
    const envelope = parseInviteUrl(rawUrl, this.logger);
    if (!envelope) {
      this.logger.warn?.("Rejected incoming invite URL: parse failed", {
        url: safeUrl,
      });
      if (this.activeRole === null) {
        this.endedState = null;
        this.pendingInvite = null;
      }
      this.errorBanner = "Invalid invite link";
      this.errorDetail =
        "The link is malformed or corrupted. Ask the host for a fresh invite link.";
      this.setPanelOpen(true);
      this.emitStateChanged();
      return;
    }

    if (!verifyInviteEnvelope(envelope, { logger: this.logger })) {
      this.logger.warn?.("Rejected incoming invite URL: verification failed", {
        roomId: envelope.r,
        url: safeUrl,
      });
      if (this.activeRole === null) {
        this.endedState = null;
        this.pendingInvite = null;
      }
      this.errorBanner = "Invite link expired or invalid";
      this.errorDetail =
        "Ask the host to share a fresh Listen Together invite link.";
      this.setPanelOpen(true);
      this.emitStateChanged();
      return;
    }

    const relayHost = extractRelayHost(envelope.sig);
    const relayTrusted =
      relayHost === null ||
      this.persistence.trustedSignalingHosts.includes(relayHost);

    if (this.activeRole === null) {
      this.endedState = null;
    }
    this.pendingInvite = {
      rawUrl,
      envelope,
      relayHost,
      relayTrusted,
    };
    this.errorBanner = null;
    this.errorDetail = null;
    this.panelOpen = true;
    this.emit("panel-toggled", true);
    this.emitStateChanged();

    if (this.windowManager.hasWindow("Main")) {
      this.windowManager.getWindow("Main").showAndFocus();
    }
    this.logger.info?.("Prepared invite confirmation card", {
      roomId: envelope.r,
      url: redactInviteUrl(rawUrl),
      hasRelay: Boolean(envelope.sig),
      directCount: envelope.ep?.length ?? 0,
    });
  }

  /**
   * Creates and hosts a new Listen Together room.
   */
  public async createRoom(options: {
    displayName: string;
    roomName?: string;
    initialQueue?: QueueTrack[];
    initialPositionSec?: number;
    initialSettings?: RoomSettings;
    ownerPubKey?: string;
  }): Promise<ListenTogetherActionResult> {
    const cleanName = sanitizeDisplayName(
      options.displayName || this.persistence.displayName,
    );
    this.persistence.saveDisplayName(cleanName);

    await this.teardownActiveSession({
      sendRoomEnded: true,
      unlockView: false,
    });
    this.endedState = null;
    this.pendingInvite = null;
    this.errorBanner = null;
    this.errorDetail = null;
    this.connectingStage = "Creating room…";
    this.emitStateChanged();
    this.logger.info?.("Creating Listen Together room", {
      initialQueueCount: options.initialQueue?.length ?? 0,
      hasSignalingUrl: Boolean(this.persistence.signalingUrl),
    });

    const controller = new HostSessionController({
      persistence: this.persistence,
      friendsReferral: this.friendsReferral,
      ytmBridge: this.ytmBridge,
      logger: this.logger,
      nowMs: () => this.nowMs(),
      isTerminated: () => this.terminated,
      isTailcatAvailable: () => this.isTailcatAvailable(),
      getDirectHostOptions: () => this.injectedDeps.directHostOptions,
      getCreateTailcatHost: () => this.injectedDeps.createTailcatHost,
      getCreateRelayHostClient: () => this.injectedDeps.createRelayHostClient,
      getRelayHostClientOptions: () => this.injectedDeps.relayHostClientOptions,
      ensureProtectedApiPortReady: () => this.ensureProtectedApiPortReady(),
      showTransientNotice: (msg) => this.showTransientNotice(msg),
      applyActionRejectedFeedback: (reason, retryAfterMs) =>
        this.applyActionRejectedFeedback(reason, retryAfterMs),
      emitStateChanged: () => this.emitStateChanged(),
      signalingWsToHttpBase: (wsUrl) => this.signalingWsToHttpBase(wsUrl),
      onMigrateDemoteToGuest: async (newInviteUrl) => {
        await this.teardownActiveSession({
          sendRoomEnded: false,
          unlockView: false,
        });
        await this.joinByUrl(newInviteUrl, {
          displayName: this.persistence.displayName,
          trustRelayHost: true,
        });
      },
    });

    try {
      const started = await controller.start({
        ...options,
        displayName: cleanName,
        activateRole: (role) => {
          this.activeRole = role;
        },
      });
      this.connectingStage = null;
      this.emitStateChanged();
      this.logger.info?.("Created Listen Together room", {
        roomId: started.roomId,
        directEndpointCount: started.endpoints.length,
        relayConnected: started.relayConnected,
      });
      return { ok: true };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to create room";
      this.logger.error?.("Failed to create Listen Together room", {
        error: redactInviteUrl(redactLogUrl(message)),
      });
      this.activeRole = controller;
      await this.teardownActiveSession({
        sendRoomEnded: false,
        unlockView: true,
      });
      this.connectingStage = null;
      this.errorBanner = "Couldn't create room";
      this.errorDetail = message;
      this.emitStateChanged();
      return { ok: false, error: message };
    }
  }

  /**
   * Regenerates the room passcode and invite token (`tokenEpoch += 1`) without dropping active peers.
   */
  public async resetInviteLinkAndCode(): Promise<ListenTogetherActionResult> {
    if (!(this.activeRole instanceof HostSessionController)) {
      this.logger.warn?.(
        "Rejected resetInviteLinkAndCode: caller is not an active Host",
        { sessionMode: this.activeRole?.mode ?? "none" },
      );
      return { ok: false, error: "Only the Host can reset the invite link" };
    }
    return this.activeRole.resetInviteLinkAndCode();
  }

  /**
   * Joins a room via `ytmd://listen/v1/...` invite URL using `TransportManager` connection racing.
   */
  public async joinByUrl(
    rawUrl: string,
    opts: { displayName?: string; trustRelayHost?: boolean } = {},
  ): Promise<ListenTogetherActionResult> {
    let resolvedUrl = rawUrl.trim();
    const shortCode = this.extractShortCodeFromInput(resolvedUrl);
    if (shortCode) {
      const unwrapped = await this.resolveShortInviteFromRelay(shortCode);
      if (unwrapped) {
        resolvedUrl = unwrapped;
      } else {
        return this.joinByPasscode(shortCode, {
          displayName: opts.displayName,
        });
      }
    }

    const safeUrl = redactInviteUrl(redactLogUrl(resolvedUrl));
    const envelope = parseInviteUrl(resolvedUrl, this.logger);
    if (!envelope || !verifyInviteEnvelope(envelope, { logger: this.logger })) {
      this.logger.warn?.("Rejected joinByUrl: invalid or expired invite link", {
        url: safeUrl,
      });
      this.pendingInvite = null;
      this.errorBanner = "Invite link expired or invalid";
      this.errorDetail =
        "Ask the host to share a fresh Listen Together invite link.";
      this.emitStateChanged();
      return { ok: false, error: "Invalid or expired invite link" };
    }

    const cleanName = sanitizeDisplayName(
      opts.displayName ?? this.persistence.displayName,
    );
    this.persistence.saveDisplayName(cleanName);

    const relayHost = extractRelayHost(envelope.sig);
    if (opts.trustRelayHost && relayHost && envelope.sig) {
      this.persistence.trustSignalingHost(relayHost);
      if (!this.persistence.signalingUrl) {
        this.persistence.saveSignalingUrl(envelope.sig);
      }
    }

    this.logger.info?.("Joining Listen Together room by invite URL", {
      roomId: envelope.r,
      url: safeUrl,
      hasRelay: Boolean(envelope.sig),
      directCount: envelope.ep?.length ?? 0,
      trustRelayHost: Boolean(opts.trustRelayHost),
    });

    return this.executeGuestJoin(
      {
        kind: "url",
        rawUrl: resolvedUrl,
        envelope,
      },
      cleanName,
    );
  }

  /**
   * Joins a room via an 8-character Crockford Base32 passcode (`XXXX-XXXX`).
   */
  public async joinByPasscode(
    code: string,
    opts: { displayName?: string; lanEndpoint?: string } = {},
  ): Promise<ListenTogetherActionResult> {
    const normalized = normalizePasscode(code, this.logger);
    if (!normalized) {
      this.logger.warn?.("Rejected joinByPasscode: invalid room code format");
      this.errorBanner = "Invalid room code";
      this.errorDetail = "Enter the 8-character code shown by the host.";
      this.emitStateChanged();
      return { ok: false, error: "Invalid room code" };
    }

    const cleanName = sanitizeDisplayName(
      opts.displayName ?? this.persistence.displayName,
    );
    this.persistence.saveDisplayName(cleanName);

    this.endedState = null;
    this.pendingInvite = null;
    this.errorBanner = null;
    this.errorDetail = null;
    this.connectingStage = "Checking passcode…";
    this.emitStateChanged();

    let lookup: { lookupId: string; passcodeAuthKey: Buffer };
    try {
      lookup = await derivePasscodeLookup(normalized, { logger: this.logger });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to verify passcode";
      this.logger.warn?.(
        "Rejected joinByPasscode: passcode derivation failed",
        { error: msg },
      );
      this.connectingStage = null;
      this.errorBanner = "Invalid room code";
      this.errorDetail = msg;
      this.emitStateChanged();
      return { ok: false, error: msg };
    }

    this.logger.info?.("Joining Listen Together room by passcode", {
      lookupId: lookup.lookupId,
      hasLanEndpoint: Boolean(opts.lanEndpoint),
      hasRelay: Boolean(this.persistence.signalingUrl),
    });

    return this.executeGuestJoin(
      {
        kind: "passcode",
        code: normalized,
        lookupId: lookup.lookupId,
        passcodeAuthKey: lookup.passcodeAuthKey,
        lanEndpoint: opts.lanEndpoint,
      },
      cleanName,
    );
  }

  /**
   * Starts a fresh room preloaded with `queueSnapshot` from the `ended` state.
   */
  public async hostNewRoomWithQueue(): Promise<ListenTogetherActionResult> {
    const queueSnapshot = this.endedState?.queueSnapshot ?? [];
    const name = this.persistence.displayName || "Host";
    this.logger.info?.(
      "Starting new Listen Together room from ended queue snapshot",
      {
        queueSnapshotCount: queueSnapshot.length,
        previousEndedReason: this.endedState?.reason ?? null,
      },
    );
    await this.leaveRoom();
    return this.createRoom({
      displayName: name,
      initialQueue: queueSnapshot,
    });
  }

  /**
   * Leaves or ends the current room cleanly, releasing player locks and closing transports.
   */
  public async leaveRoom(endForAll = true): Promise<void> {
    this.logger.info?.("Leaving Listen Together room", {
      previousMode: this.activeRole?.mode ?? "none",
      roomId: this.activeRole?.getRoomId() ?? null,
      endForAll,
    });
    if (!endForAll && this.activeRole instanceof HostSessionController) {
      await this.activeRole.migrateToSuccessorBeforeLeaving();
    }
    await this.teardownActiveSession({ sendRoomEnded: true, unlockView: true });
    this.endedState = null;
    this.pendingInvite = null;
    this.connectingStage = null;
    this.errorBanner = null;
    this.errorDetail = null;
    this.emitStateChanged();
  }

  /**
   * Executes a renderer UI command received via `listenTogether:action`.
   */
  public async handleCommand(
    command: ListenTogetherCommand,
  ): Promise<ListenTogetherActionResult> {
    this.logger.debug?.("Handling Listen Together UI command", {
      type: command.type,
    });
    switch (command.type) {
      case "setDisplayName": {
        const clean = command.displayName.trim().slice(0, 32);
        this.persistence.saveDisplayName(clean);
        this.emitStateChanged();
        return { ok: true };
      }

      case "setPersistentRoom": {
        this.persistence.savePersistentRoom(command.enabled, command.roomName);
        if (
          typeof command.roomName === "string" &&
          this.activeRole instanceof HostSessionController
        ) {
          this.activeRole.handleUpdateSettings({
            roomName: this.persistence.persistentRoomName || undefined,
          });
        }
        this.emitStateChanged();
        return { ok: true };
      }

      case "openAddToPlaylist": {
        const cleanId = extractVideoIdFromInput(command.videoId);
        this.logger.info?.("Handling openAddToPlaylist command", {
          videoId: cleanId,
        });
        if (!cleanId) {
          return { ok: false, error: "Invalid video ID" };
        }
        try {
          await this.ensureProtectedApiPortReady();
          const res = (await this.listenTogetherApi.invokeMessage(
            "openAddToPlaylist",
            { videoId: cleanId },
          )) as [{ ok?: boolean; error?: string }] | undefined;
          const result = Array.isArray(res) ? res[0] : undefined;
          this.logger.info?.("openAddToPlaylist view invocation result", {
            videoId: cleanId,
            result: result ?? null,
          });
          if (!result?.ok) {
            return {
              ok: false,
              error: result?.error ?? "Could not open playlist menu",
            };
          }
          return { ok: true };
        } catch (err) {
          this.logger.warn?.("openAddToPlaylist failed", {
            videoId: cleanId,
            error: err instanceof Error ? err.message : String(err),
          });
          return {
            ok: false,
            error:
              err instanceof Error
                ? err.message
                : "Failed to open playlist menu",
          };
        }
      }

      case "dismissAutoplayNext": {
        if (!(this.activeRole instanceof HostSessionController)) {
          this.logger.warn?.("Rejected dismissAutoplayNext: host only", {
            sessionMode: this.activeRole?.mode ?? "none",
          });
          return { ok: false, error: "Host only" };
        }
        return this.activeRole.dismissAutoplayNext();
      }

      case "saveFavoriteRoom": {
        return this.saveActiveRoomAsFavorite(command.label, command.autoJoin);
      }

      case "removeFavoriteRoom": {
        this.persistence.removeFavoriteRoom(command.id);
        this.emitStateChanged();
        return { ok: true };
      }

      case "toggleFavoriteAutoJoin": {
        this.persistence.toggleFavoriteAutoJoin(command.id, command.autoJoin);
        this.emitStateChanged();
        return { ok: true };
      }

      case "joinFavoriteRoom": {
        return this.joinFavoriteRoom(command.id);
      }

      case "sendFriendRequest": {
        return this.friendsReferral.sendFriendRequest(command.targetPeerId);
      }

      case "respondFriendRequest": {
        return this.friendsReferral.respondFriendRequest(
          command.requestId,
          command.accept,
        );
      }

      case "removeFriend": {
        return this.friendsReferral.removeFriend(command.pubKeyB64);
      }

      case "joinFriend": {
        return this.friendsReferral.joinFriend(command.pubKeyB64);
      }

      case "refreshFriends": {
        if (this.terminated || this.quitting) {
          return { ok: true };
        }
        void this.friendsReferral.refreshFriendsStatus();
        return { ok: true };
      }

      case "setSignalingUrl": {
        const res = this.persistence.updateSignalingUrl(command.signalingUrl);
        if (res.ok) this.emitStateChanged();
        return res;
      }

      case "setLanDiscovery": {
        this.persistence.saveLanDiscoveryEnabled(command.enabled);
        if (this.persistence.lanDiscoveryEnabled) {
          this.startLanDiscovery();
        } else {
          this.stopLanDiscovery();
          this.rawDiscoveredLanRooms = [];
          this.lanRooms = [];
        }
        this.emitStateChanged();
        return { ok: true };
      }

      case "setTailcatDerpMapUrl": {
        const res = this.persistence.updateTailcatDerpMapUrl(command.url);
        if (res.ok) this.emitStateChanged();
        return res;
      }

      case "createRoom": {
        return this.createRoom({
          displayName: command.displayName ?? this.persistence.displayName,
          roomName: (command as { roomName?: string }).roomName,
          initialQueue: command.initialQueue,
        });
      }

      case "joinByUrl": {
        return this.joinByUrl(command.rawUrl, {
          displayName: command.displayName,
          trustRelayHost: command.trustRelayHost,
        });
      }

      case "joinByPasscode": {
        return this.joinByPasscode(command.code, {
          displayName: command.displayName,
          lanEndpoint: command.lanEndpoint,
        });
      }

      case "confirmPendingInvite": {
        if (!this.pendingInvite) {
          return { ok: false, error: "No pending invite" };
        }
        const rawUrl = this.pendingInvite.rawUrl;
        return this.joinByUrl(rawUrl, {
          displayName: command.displayName,
          trustRelayHost: command.trustRelayHost,
        });
      }

      case "cancelPendingInvite": {
        this.pendingInvite = null;
        this.emitStateChanged();
        return { ok: true };
      }

      case "cancelConnecting": {
        this.logger.info?.("Cancelled Listen Together connection attempt");
        this.guestJoinAbort?.abort();
        this.guestJoinAbort = null;
        this.connectingStage = null;
        await this.teardownActiveSession({
          sendRoomEnded: false,
          unlockView: true,
        });
        this.emitStateChanged();
        return { ok: true };
      }

      case "retryConnect": {
        if (!this.lastGuestJoinParams) {
          return { ok: false, error: "Nothing to retry" };
        }
        return this.executeGuestJoin(
          this.lastGuestJoinParams,
          sanitizeDisplayName(this.persistence.displayName),
        );
      }

      case "dismissError": {
        this.errorBanner = null;
        this.errorDetail = null;
        this.emitStateChanged();
        return { ok: true };
      }

      case "leaveRoom": {
        await this.leaveRoom(command.endForAll ?? true);
        return { ok: true };
      }

      case "addSongByUrlOrId": {
        return this.addSongByInput(command.input);
      }

      case "acceptClickedCandidate": {
        const candidate = this.clickedCandidate;
        if (!candidate) {
          return { ok: false, error: "No selected candidate" };
        }
        this.clearClickedCandidate();
        return this.enqueueTrackMeta(candidate);
      }

      case "dismissClickedCandidate": {
        this.clearClickedCandidate();
        return { ok: true };
      }

      case "removeTrack": {
        this.activeRole?.removeTrack(command.entryId);
        return { ok: true };
      }

      case "pinTrackNext": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.pinTrackNext(command.entryId);
        }
        return { ok: true };
      }

      case "unpinTrack": {
        this.activeRole?.unpinTrack(command.entryId);
        return { ok: true };
      }

      case "reorderQueue": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.reorderQueue(command.entryId, command.targetIndex);
        }
        return { ok: true };
      }

      case "shuffleQueue": {
        this.activeRole?.shuffleQueue(command.scope);
        return { ok: true };
      }

      case "clearQueue": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.clearQueue();
        }
        return { ok: true };
      }

      case "clearPeerTracks": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.clearPeerTracks(command.targetPeerId);
        }
        return { ok: true };
      }

      case "jumpToTrack": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.jumpToTrack(command.target, command.entryId);
        }
        return { ok: true };
      }

      case "voteSkip": {
        this.activeRole?.voteSkip();
        return { ok: true };
      }

      case "tuneBackIn": {
        await this.ytmBridge.handleTuneBackIn();
        return { ok: true };
      }

      case "tuneOut": {
        await this.ytmBridge.handleTuneOut();
        return { ok: true };
      }

      case "addLocalTrackToQueue": {
        return this.handleAddLocalTrackToQueue();
      }

      case "addLocalPlaylistToQueue": {
        return this.handleAddLocalPlaylistToQueue();
      }

      case "hostTransport": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.handleHostTransport(
            command.action,
            command.seekPosSec,
          );
        }
        return { ok: true };
      }

      case "forceResumeFromAd": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.handleForceResumeFromAd();
        }
        return { ok: true };
      }

      case "moderateMember": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.handleModerateMember(
            command.targetPeerId,
            command.action,
          );
        }
        return { ok: true };
      }

      case "updateRoomSettings": {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.handleUpdateSettings(command.settings);
        }
        return { ok: true };
      }

      case "resetInviteLinkAndCode": {
        return this.resetInviteLinkAndCode();
      }

      case "enableAudio": {
        return this.ytmBridge.resumeBlockedAudio();
      }

      case "reconnectNow": {
        if (this.activeRole instanceof GuestSessionController) {
          this.activeRole.triggerReconnectAttempt();
          return { ok: true };
        }
        if (
          this.activeRole instanceof HostSessionController &&
          this.activeRole.reconnectRelaysNow()
        ) {
          return { ok: true };
        }
        return { ok: false, error: "Not in a room" };
      }

      case "dismissNotice": {
        this.clearNoticeBanner();
        return { ok: true };
      }

      case "hostNewRoomWithQueue": {
        return this.hostNewRoomWithQueue();
      }

      case "returnToLobby": {
        await this.leaveRoom();
        return { ok: true };
      }

      case "openLogFile": {
        return this.openLogFile();
      }
    }
  }

  private saveActiveRoomAsFavorite(
    label?: string,
    autoJoin = false,
  ): ListenTogetherActionResult {
    const hostPubKeyB64 = this.activeRole?.getActiveRoomKey() ?? "";
    if (!hostPubKeyB64 || !this.activeRole) {
      return { ok: false, error: "No active room to favorite" };
    }
    const members = this.activeRole.getMembers();
    const hostMember = members.find((m) => m.role === "admin");
    const uiRoom = this.buildActiveRoomUIState();
    const cleanLabel =
      (typeof label === "string" && label.trim()) ||
      uiRoom?.roomName?.trim() ||
      (hostMember ? `${hostMember.displayName}'s Room` : "Saved Room");

    const inviteUrl =
      this.activeRole instanceof HostSessionController
        ? this.activeRole.getInviteUrl()
        : this.lastGuestJoinParams?.kind === "url"
          ? this.lastGuestJoinParams.rawUrl
          : null;
    const passcode =
      this.activeRole instanceof HostSessionController
        ? this.activeRole.getPasscode()
        : this.lastGuestJoinParams?.kind === "passcode"
          ? this.lastGuestJoinParams.code
          : null;
    const shortCode =
      this.activeRole instanceof HostSessionController
        ? this.activeRole.getShortCode()
        : null;

    this.persistence.toggleFavoriteRoom({
      id: hostPubKeyB64,
      label: cleanLabel.slice(0, 64),
      ownerName: hostMember?.displayName ?? null,
      hostPubKeyB64,
      hostClientSlug: hostMember?.clientSlug ?? null,
      inviteUrl,
      passcode,
      shortCode,
      signalingUrl: this.persistence.signalingUrl,
      autoJoin: Boolean(autoJoin),
    });
    this.emitStateChanged();
    return { ok: true };
  }

  private async joinFavoriteRoom(
    id: string,
  ): Promise<ListenTogetherActionResult> {
    const fav = this.persistence.findSavedRoom(id);
    if (!fav) {
      return { ok: false, error: "Saved room not found" };
    }
    if (fav.passcode === "__host__") {
      return this.createRoom({ displayName: this.persistence.displayName });
    }
    if (fav.shortCode) {
      const res = await this.joinByUrl(fav.shortCode, {
        displayName: this.persistence.displayName,
        trustRelayHost: true,
      });
      if (res.ok) return res;
    }
    if (fav.inviteUrl) {
      const res = await this.joinByUrl(fav.inviteUrl, {
        displayName: this.persistence.displayName,
        trustRelayHost: true,
      });
      if (res.ok) return res;
    }
    if (fav.passcode) {
      return this.joinByPasscode(fav.passcode, {
        displayName: this.persistence.displayName,
      });
    }
    return { ok: false, error: "No saved invite link or code for this room" };
  }

  private async executeGuestJoin(
    params: ActiveGuestJoinParams,
    displayName: string,
  ): Promise<ListenTogetherActionResult> {
    await this.teardownActiveSession({
      sendRoomEnded: false,
      unlockView: false,
    });

    this.endedState = null;
    this.pendingInvite = null;
    this.errorBanner = null;
    this.errorDetail = null;
    this.lastGuestJoinParams = params;
    this.connectingStage =
      params.kind === "passcode" ? "Checking passcode…" : "Connecting…";
    this.emitStateChanged();

    const controller = new AbortController();
    this.guestJoinAbort = controller;

    if (!this.guestKeypair) {
      this.guestKeypair = this.persistence.resolveRoomIdentity().hostKeypair;
    }

    const guestController = new GuestSessionController({
      persistence: this.persistence,
      friendsReferral: this.friendsReferral,
      guestStager: this.guestStager,
      ytmBridge: this.ytmBridge,
      logger: this.logger,
      nowMs: () => this.nowMs(),
      wallNowMs: () => this.wallNowMs(),
      isTerminated: () => this.terminated,
      isEndedStateActive: () => this.endedState !== null,
      isTailcatAvailable: () => this.isTailcatAvailable(),
      getRawDiscoveredLanRooms: () => this.rawDiscoveredLanRooms,
      getCreateDirectWebSocket: () => this.injectedDeps.createDirectWebSocket,
      getCreateTailcatTransport: () => this.injectedDeps.createTailcatTransport,
      getCreateRelayTransport: () => this.injectedDeps.createRelayTransport,
      getRelayTransportOptions: () => this.injectedDeps.relayTransportOptions,
      getGuestKeypair: () => this.guestKeypair!,
      getLastGuestJoinParams: () => this.lastGuestJoinParams,
      setConnectingStage: (stage) => {
        this.connectingStage = stage;
      },
      setMinorityUnavailable: (unavailable) => {
        this.minorityUnavailable = unavailable;
      },
      showTransientNotice: (msg) => this.showTransientNotice(msg),
      applyActionRejectedFeedback: (reason, retryAfterMs) =>
        this.applyActionRejectedFeedback(reason, retryAfterMs),
      emitStateChanged: () => this.emitStateChanged(),
      transitionToEndedState: (ended) => this.transitionToEndedState(ended),
      onMigratePromoteToHost: async (migrationParams) => {
        const res = await this.createRoom(migrationParams);
        return {
          ok: res.ok,
          inviteUrl:
            this.activeRole instanceof HostSessionController
              ? this.activeRole.getInviteUrl()
              : null,
          hostPubKeyB64:
            this.activeRole instanceof HostSessionController
              ? this.activeRole.getSelfPeerId()
              : "",
        };
      },
      onFollowInviteUrl: (inviteUrl) =>
        this.joinByUrl(inviteUrl, {
          displayName: this.persistence.displayName,
          trustRelayHost: true,
        }),
    });

    try {
      const result = await guestController.connectAndAuthenticate(
        params,
        displayName,
        controller.signal,
      );

      if (controller.signal.aborted) {
        result.connection.close(1000, "Join cancelled");
        return { ok: false, error: "Connection cancelled" };
      }

      this.guestJoinAbort = null;
      this.connectingStage = "Syncing playback…";
      this.emitStateChanged();

      guestController.activateSession(
        result.connection,
        result.mode,
        result.auth.session,
        result.auth.earlyFrames,
        (role) => {
          this.activeRole = role;
        },
      );
      this.logger.info?.("Joined Listen Together room as guest", {
        mode: result.mode,
        kind: params.kind,
      });
      return { ok: true };
    } catch (err) {
      this.guestJoinAbort = null;
      this.connectingStage = null;
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeError = redactInviteUrl(redactLogUrl(rawMessage));
      if (controller.signal.aborted) {
        this.logger.info?.("Guest room join cancelled", { kind: params.kind });
        this.emitStateChanged();
        return { ok: false, error: "Connection cancelled" };
      }
      this.logger.warn?.("Guest room join failed", {
        kind: params.kind,
        error: safeError,
      });
      this.errorBanner = "Couldn't reach this room";
      this.errorDetail =
        params.kind === "passcode"
          ? "Check the room code or ask the host for a new invite link."
          : safeError;
      this.emitStateChanged();
      return { ok: false, error: rawMessage };
    }
  }

  private async transitionToEndedState(
    ended: ListenTogetherEndedUIState,
  ): Promise<void> {
    this.logger.info?.("Listen Together room ended", {
      reason: ended.reason,
      roomId: this.activeRole?.getRoomId() ?? null,
      queueSnapshotCount: ended.queueSnapshot.length,
    });
    await this.teardownActiveSession({
      sendRoomEnded: false,
      unlockView: true,
    });
    this.endedState = ended;
    this.connectingStage = null;
    this.emitStateChanged();
  }

  private async teardownActiveSession(options: {
    sendRoomEnded: boolean;
    unlockView: boolean;
  }): Promise<void> {
    this.ytmBridge.clearPendingPlayTimer();
    this.clearClickedCandidate();
    this.clearNoticeBanner();
    this.clearRateLimit();

    if (this.activeRole) {
      const role = this.activeRole;
      this.activeRole = null;
      await role.teardown({ sendRoomEnded: options.sendRoomEnded });
    }

    this.ytmBridge.resetSessionState();
    this.audioBlocked = false;
    this.minorityUnavailable = false;
    this.degradedSync = false;

    this.ytmBridge.arbiter.setSessionState({
      active: false,
      isHost: false,
      listeningMode: "room",
    });
    if (options.unlockView) {
      await this.ytmBridge.applySessionLockToView(false, false, null, "room");
      await this.ytmBridge.invokeViewSyncPlayback({ action: "pause" });
    }
  }

  private async ensureProtectedApiPortReady(): Promise<boolean> {
    return this.ytmBridge.defaultEnsureProtectedApiPortReady();
  }

  private enqueueTrackMeta(meta: QueueTrackMeta): ListenTogetherActionResult {
    if (!this.activeRole) {
      return { ok: false, error: "Not in a room" };
    }
    return this.activeRole.enqueueTrackMeta(meta);
  }

  private async addSongByInput(
    input: string,
  ): Promise<ListenTogetherActionResult> {
    if (!this.activeRole) {
      return { ok: false, error: "Not in a room" };
    }
    if (this.getLocalRole() === "listener") {
      this.showTransientNotice("Only Host and DJs can add songs");
      return { ok: false, error: "Listeners cannot add songs" };
    }

    const videoId = extractVideoIdFromInput(input);
    if (!videoId) {
      this.showTransientNotice("Paste a valid YouTube Music song link");
      return { ok: false, error: "Invalid YouTube Music link or video ID" };
    }

    try {
      await this.ensureProtectedApiPortReady();
      const [res] = (await this.listenTogetherApi.invokeMessage(
        "resolveVideoMeta",
        videoId,
      )) as [
        { ok: true; meta: QueueTrackMeta } | { ok: false; error: string },
      ];
      if (!res || !res.ok) {
        this.logger.warn?.("resolveVideoMeta failed for user song input", {
          videoId,
          error: res?.error ?? "Unavailable track",
        });
        this.showTransientNotice(
          "This track isn't available or is a live stream",
        );
        return { ok: false, error: res?.error ?? "Unavailable track" };
      }
      return this.enqueueTrackMeta(res.meta);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to resolve track";
      this.logger.warn?.("addSongByInput failed while resolving track", {
        videoId,
        error: message,
      });
      this.showTransientNotice("Could not load song details");
      return { ok: false, error: message };
    }
  }

  private handleAddLocalTrackToQueue(): ListenTogetherActionResult {
    if (!this.activeRole) {
      return { ok: false, error: "Not in a room" };
    }
    if (this.getLocalRole() === "listener") {
      this.showTransientNotice("Only Host and DJs can add songs");
      return { ok: false, error: "Listeners cannot add songs" };
    }

    let meta = this.ytmBridge.localTrack;
    if (!meta) {
      const details = this.playerStateStore.getState?.()?.videoDetails;
      if (details && VIDEO_ID_RE.test(details.id)) {
        meta = {
          videoId: details.id,
          title: details.title || `Track (${details.id})`,
          author: details.author || "",
          durationSec: Math.max(1, Math.round(details.durationSeconds || 180)),
          thumbnailUrl: `https://i.ytimg.com/vi/${details.id}/hqdefault.jpg`,
        };
      }
    }

    if (!meta) {
      return { ok: false, error: "No local track selected" };
    }

    const res = this.enqueueTrackMeta(meta);
    if (res.ok) {
      this.showTransientNotice(`Added '${meta.title}' to Room Queue`);
    }
    return res;
  }

  private async handleAddLocalPlaylistToQueue(): Promise<ListenTogetherActionResult> {
    if (!this.activeRole) {
      return { ok: false, error: "Not in a room" };
    }
    if (this.getLocalRole() === "listener") {
      this.showTransientNotice("Only Host and DJs can add songs");
      return { ok: false, error: "Listeners cannot add songs" };
    }
    if (!this.ytmBridge.localPlaylist?.playlistId) {
      return { ok: false, error: "No local playlist active" };
    }

    return this.handleQuickAddPlaylist(this.ytmBridge.localPlaylist.playlistId);
  }

  private async handleQuickAddTrack(
    videoId: string,
  ): Promise<ListenTogetherActionResult> {
    const res = await this.addSongByInput(videoId);
    if (res.ok) {
      this.showTransientNotice("Added song to Room Queue");
    }
    return res;
  }

  private async handleQuickAddPlaylist(
    playlistId: string,
  ): Promise<ListenTogetherActionResult> {
    if (!this.activeRole) {
      return { ok: false, error: "Not in a room" };
    }
    if (this.getLocalRole() === "listener") {
      this.showTransientNotice("Only Host and DJs can add songs");
      return { ok: false, error: "Listeners cannot add songs" };
    }
    const cleanId = playlistId.trim();
    if (!cleanId) {
      return { ok: false, error: "No playlist specified" };
    }

    try {
      await this.ensureProtectedApiPortReady();
      const [res] = (await this.listenTogetherApi.invokeMessage(
        "resolvePlaylistTracks",
        { playlistId: cleanId, limit: 25 },
      )) as [
        | { ok: true; tracks: QueueTrackMeta[]; title: string }
        | { ok: false; error: string },
      ];
      if (!res || !res.ok || res.tracks.length === 0) {
        const error = !res?.ok
          ? (res?.error ?? "EMPTY_PLAYLIST")
          : "No playable songs found";
        this.showTransientNotice("Could not load playlist songs");
        return { ok: false, error };
      }

      if (!this.activeRole) {
        return { ok: false, error: "Not in a room" };
      }
      if (this.getLocalRole() === "listener") {
        this.showTransientNotice("Only Host and DJs can add songs");
        return { ok: false, error: "Listeners cannot add songs" };
      }

      const normalizedTracks: QueueTrackMeta[] = res.tracks.map((track) => ({
        ...track,
        durationSec: Math.max(1, Math.round(track.durationSec || 180)),
      }));

      if (this.activeRole.mode === "guest") {
        this.guestStager.stageTracks(normalizedTracks);
        return { ok: true };
      }

      let addedCount = 0;
      for (const track of normalizedTracks) {
        const enqueueRes = this.enqueueTrackMeta(track);
        if (!enqueueRes.ok) break;
        addedCount += 1;
      }

      if (addedCount > 0) {
        this.showTransientNotice(
          `Added ${addedCount} ${addedCount === 1 ? "song" : "songs"} from playlist`,
        );
        return { ok: true };
      }
      return { ok: false, error: "Queue limit reached" };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to load playlist";
      this.showTransientNotice("Could not load playlist songs");
      return { ok: false, error: message };
    }
  }

  private extractShortCodeFromInput(raw: string): string | null {
    const trimmed = raw.trim();
    const joinPrefixMatch = /^ytmd:\/\/join\/([A-Za-z0-9-]+)\/?$/i.exec(
      trimmed,
    );
    const candidate = joinPrefixMatch ? joinPrefixMatch[1]! : trimmed;
    if (
      trimmed.toLowerCase().startsWith("ytmd://listen/") ||
      (trimmed.includes("://") && !joinPrefixMatch)
    ) {
      return null;
    }
    return normalizePasscode(candidate, this.logger);
  }

  private signalingWsToHttpBase(wsUrl: string | null): string | null {
    if (!wsUrl) return null;
    try {
      const parsed = new URL(wsUrl);
      parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
      parsed.pathname = "";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString().replace(/\/+$/, "");
    } catch {
      return null;
    }
  }

  private async resolveShortInviteFromRelay(
    code: string,
  ): Promise<string | null> {
    const base = this.signalingWsToHttpBase(this.persistence.signalingUrl);
    if (!base) return null;
    try {
      const res = await fetch(
        `${base}/invites/${encodeURIComponent(code)}`,
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { inviteUrl?: unknown };
      return typeof data.inviteUrl === "string" ? data.inviteUrl : null;
    } catch {
      return null;
    }
  }

  private isTailcatAvailable(): boolean {
    if (this.injectedDeps.resolveTailcatBinaryFn) {
      return Boolean(this.injectedDeps.resolveTailcatBinaryFn());
    }
    return isTailcatRuntimeAvailable();
  }

  private startLanDiscovery(): void {
    if (this.lanBrowser || this.terminated) return;
    try {
      const browserOpts: DirectWsBrowserOptions = {
        logger: this.logger,
        ...this.injectedDeps.directBrowserOptions,
      };
      const browser = this.injectedDeps.createDirectBrowser
        ? this.injectedDeps.createDirectBrowser(browserOpts)
        : new DirectWsBrowser(browserOpts);
      browser.onRoomsChanged((rooms) => {
        this.rawDiscoveredLanRooms = rooms;
        this.syncLanRoomsUI();
      });
      browser.start();
      this.lanBrowser = browser;
    } catch (err) {
      this.logger.warn?.("Failed to initialize LAN mDNS browser", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private stopLanDiscovery(): void {
    if (!this.lanBrowser) return;
    const browser = this.lanBrowser;
    this.lanBrowser = null;
    void browser.stop();
  }

  private syncLanRoomsUI(): void {
    const ownLookupId =
      this.activeRole instanceof HostSessionController
        ? this.activeRole.getLookupId()
        : null;
    this.lanRooms = this.rawDiscoveredLanRooms
      .filter((r) => !ownLookupId || r.lookupId !== ownLookupId)
      .map((r) => ({
        lookupId: r.lookupId,
        label: r.label,
        port: r.port,
        ip: r.host,
      }));
    this.emitStateChanged();
  }

  private bindIpcHandlers(): void {
    const ipc = this.injectedDeps.ipcMain ?? ipcMain;

    ipc.handle(LISTEN_TOGETHER_IPC.getState, (event) => {
      this.assertAuthorizedSender(
        event.sender?.id,
        LISTEN_TOGETHER_IPC.getState,
      );
      return this.getUIState();
    });

    ipc.handle(
      LISTEN_TOGETHER_IPC.action,
      async (event, command: ListenTogetherCommand) => {
        this.assertAuthorizedSender(
          event.sender?.id,
          LISTEN_TOGETHER_IPC.action,
        );
        return this.handleCommand(command);
      },
    );

    ipc.on(LISTEN_TOGETHER_IPC.togglePanel, (event) => {
      if (!this.isAuthorizedSender(event.sender?.id)) {
        this.logger.warn?.("Rejected unauthorized Listen Together IPC", {
          channel: LISTEN_TOGETHER_IPC.togglePanel,
          senderId: event.sender?.id ?? null,
        });
        return;
      }
      this.togglePanel();
    });

    ipc.on(LISTEN_TOGETHER_IPC.closePanel, (event) => {
      if (!this.isAuthorizedSender(event.sender?.id)) {
        this.logger.warn?.("Rejected unauthorized Listen Together IPC", {
          channel: LISTEN_TOGETHER_IPC.closePanel,
          senderId: event.sender?.id ?? null,
        });
        return;
      }
      this.setPanelOpen(false);
    });
  }

  private isAuthorizedSender(senderId: number | undefined): boolean {
    return (
      typeof senderId === "number" && this.authorizedSenderIds.has(senderId)
    );
  }

  private assertAuthorizedSender(
    senderId: number | undefined,
    channel: string,
  ): void {
    if (!this.isAuthorizedSender(senderId)) {
      this.logger.warn?.("Rejected unauthorized Listen Together IPC", {
        channel,
        senderId: senderId ?? null,
      });
      throw new Error(`Unauthorized sender for ${channel}`);
    }
  }

  private emitStateChanged(): void {
    const snapshot = this.getUIState();
    if (this.activeRole && snapshot.room) {
      const statusMeta = this.activeRole.getStatusMeta(
        this.persistence.displayName,
      );
      if (statusMeta) {
        if (this.activeRole instanceof HostSessionController) {
          this.activeRole.updateDirectStatusMeta(statusMeta);
        } else if (this.activeRole instanceof GuestSessionController) {
          this.friendsReferral.updateReferralStatusMeta(statusMeta);
        }
      }
    }
    this.emit("state-changed", snapshot);

    const sentIds = new Set<number>();
    for (const win of this.windowManager.getWindows()) {
      const wcId = win.webContents?.id;
      if (wcId !== undefined) {
        sentIds.add(wcId);
      }
      win.ipcBroadcast(LISTEN_TOGETHER_IPC.stateChanged, snapshot);
    }

    for (const id of this.authorizedSenderIds) {
      if (sentIds.has(id)) continue;
      try {
        const wc = webContents.fromId(id);
        if (wc && !wc.isDestroyed()) {
          wc.send(LISTEN_TOGETHER_IPC.stateChanged, snapshot);
        }
      } catch {
        // Ignore in non-Electron test environments
      }
    }
  }

  private getLogFilePath(): string | null {
    return (
      (
        log as unknown as {
          transports?: { file?: { getFile?: () => { path?: string } | null } };
        }
      ).transports?.file?.getFile?.()?.path ?? null
    );
  }

  private async openLogFile(): Promise<ListenTogetherActionResult> {
    const filePath = this.getLogFilePath();
    if (!filePath) {
      return { ok: false, error: "Log file path unavailable" };
    }
    try {
      if (typeof shell.showItemInFolder === "function") {
        shell.showItemInFolder(filePath);
        return { ok: true };
      }
      if (typeof shell.openPath === "function") {
        const errMsg = await shell.openPath(path.dirname(filePath));
        if (errMsg) {
          return { ok: false, error: errMsg };
        }
        return { ok: true };
      }
      return { ok: false, error: "File manager unavailable" };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to open log file",
      };
    }
  }

  private setClickedCandidate(meta: QueueTrackMeta): void {
    this.clearClickedCandidate();
    this.clickedCandidate = meta;
    this.clickedCandidateTimer = setTimeout(() => {
      this.clickedCandidateTimer = null;
      this.clickedCandidate = null;
      this.emitStateChanged();
    }, CLICKED_CANDIDATE_TTL_MS);
    this.emitStateChanged();
  }

  private clearClickedCandidate(): void {
    if (this.clickedCandidateTimer) {
      clearTimeout(this.clickedCandidateTimer);
      this.clickedCandidateTimer = null;
    }
    if (this.clickedCandidate !== null) {
      this.clickedCandidate = null;
      this.emitStateChanged();
    }
  }

  private showTransientNotice(message: string): void {
    if (this.noticeBannerTimer) {
      clearTimeout(this.noticeBannerTimer);
    }
    this.noticeBanner = message;
    this.noticeBannerTimer = setTimeout(() => {
      this.noticeBannerTimer = null;
      this.noticeBanner = null;
      this.emitStateChanged();
    }, NOTICE_BANNER_TTL_MS);
    this.emitStateChanged();
  }

  private clearNoticeBanner(): void {
    if (this.noticeBannerTimer) {
      clearTimeout(this.noticeBannerTimer);
      this.noticeBannerTimer = null;
    }
    if (this.noticeBanner !== null) {
      this.noticeBanner = null;
      this.emitStateChanged();
    }
  }

  private applyActionRejectedFeedback(
    reason: ActionRejectedReason,
    retryAfterMs?: number,
  ): void {
    this.logger.info?.("Listen Together action rejected", {
      reason,
      retryAfterMs: retryAfterMs ?? null,
      sessionMode: this.activeRole?.mode ?? "none",
    });
    const preset =
      this.activeRole instanceof HostSessionController
        ? this.activeRole.getRateLimitPreset()
        : this.activeRole instanceof GuestSessionController
          ? this.activeRole.getRateLimitPreset()
          : "off";
    const mapped = mapActionRejectedMessage(reason, preset, retryAfterMs);
    this.clearRateLimit();
    this.rateLimitReason = mapped.reasonText;

    if (mapped.remainingSec > 0) {
      const durationMs = mapped.remainingSec * 1_000;
      this.rateLimitUntilMs = this.wallNowMs() + durationMs;
      this.rateLimitClearTimer = setTimeout(() => {
        this.rateLimitClearTimer = null;
        this.clearRateLimit();
        this.emitStateChanged();
      }, durationMs);
    } else {
      this.rateLimitUntilMs = null;
      this.rateLimitClearTimer = setTimeout(() => {
        this.rateLimitClearTimer = null;
        if (this.rateLimitReason === mapped.reasonText) {
          this.clearRateLimit();
          this.emitStateChanged();
        }
      }, NOTICE_BANNER_TTL_MS);
    }

    this.showTransientNotice(mapped.notice);
  }

  private clearRateLimit(): void {
    if (this.rateLimitClearTimer) {
      clearTimeout(this.rateLimitClearTimer);
      this.rateLimitClearTimer = null;
    }
    this.rateLimitUntilMs = null;
    this.rateLimitReason = null;
  }

  private clearUiTimers(): void {
    this.clearClickedCandidate();
    this.clearNoticeBanner();
    this.clearRateLimit();
    this.ytmBridge?.clearPendingPlayTimer();
  }

  private getLocalRole() {
    return this.activeRole?.getLocalRole() ?? "dj";
  }

  private buildActiveRoomUIState(): ListenTogetherActiveRoomUIState | null {
    if (!this.activeRole) return null;
    const sharedBase: ActiveRoomUIBase = {
      isFavorite: this.persistence.isRoomFavorited(
        this.activeRole.getActiveRoomKey(),
      ),
      persistentRoomEnabled: this.persistence.persistentRoomEnabled,
      lanDiscoveryEnabled: this.persistence.lanDiscoveryEnabled,
      degradedSync: this.degradedSync,
      audioBlocked: this.audioBlocked,
      minorityUnavailable: this.minorityUnavailable,
      clickedCandidate: this.clickedCandidate,
      noticeBanner: this.noticeBanner,
      rateLimitUntilMs: this.rateLimitUntilMs,
      rateLimitReason: this.rateLimitReason,
      listeningMode: this.ytmBridge.listeningMode,
      remotePositionCapturedAtMs: this.wallNowMs(),
      localTrack: this.ytmBridge.localTrack
        ? { ...this.ytmBridge.localTrack }
        : null,
      localPlaylist: this.ytmBridge.localPlaylist
        ? { ...this.ytmBridge.localPlaylist }
        : null,
      pendingFriendRequests: this.friendsReferral.pendingFriendRequests.map(
        (r) => ({ ...r }),
      ),
      sentFriendRequestPeerIds: [
        ...this.friendsReferral.sentFriendRequestPeerIds,
      ],
      friendPubKeys: this.persistence.friends.map((f) => f.pubKeyB64),
    };
    return this.activeRole.buildActiveRoomUIState(sharedBase);
  }
}

export { extractVideoIdFromInput };
