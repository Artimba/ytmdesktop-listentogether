import { Value } from "@sinclair/typebox/value";
import type { ListenTogetherActionResult } from "~shared/listentogether/ipc";
import type { ListenTogetherLogger } from "~shared/listentogether/logger";
import {
  QueueTrackMetaSchema,
  type PlaybackAnchor,
  type QueueTrackMeta,
} from "~shared/listentogether/protocol";
import { projectAnchorPosSec } from "~shared/listentogether/room-fsm";
import type { DriftController } from "~shared/listentogether/drift";
import {
  PlayerSignal,
  VideoState,
  type PlayerState,
} from "~shared/playerstatestore/types";
import { YTMViewStatus } from "~shared/types";
import type PlayerStateStore from "../playerstatestore";
import type ProtectedAPIManager from "../protectedapimanager";
import type { ProtectedAPI } from "../protectedapimanager";
import type ProtocolManager from "../protocolmanager";
import type YTMViewManager from "../ytmviewmanager";
import PlaybackArbiter, { type HostTransportCommand } from "./arbiter";
import {
  VIDEO_ID_RE,
  type RoomSessionRole,
} from "./session-role";

export interface YtmPlaybackBridgeDeps {
  logger: ListenTogetherLogger;
  nowMs: () => number;
  ytmViewManager: YTMViewManager;
  playerStateStore: PlayerStateStore;
  protectedApiManager: ProtectedAPIManager;
  protocolManager: ProtocolManager;
  ensureProtectedApiPortReady: () => Promise<boolean>;
  getActiveRole: () => RoomSessionRole | null;
  getProjectedHostNowMs: () => number;
  getGuestDriftController: () => DriftController | null;
  isAudioBlocked: () => boolean;
  setAudioBlocked: (blocked: boolean) => void;
  setMinorityUnavailable: (unavailable: boolean) => void;
  setDegradedSync: (degraded: boolean) => void;
  isDegradedSync: () => boolean;
  showTransientNotice: (message: string) => void;
  setClickedCandidate: (meta: QueueTrackMeta) => void;
  onHostTransport: (
    action: "play" | "pause" | "skip" | "seek",
    posSec?: number,
  ) => void;
  onQuickAddTrack: (videoId: string) => Promise<ListenTogetherActionResult>;
  onQuickAddPlaylist: (
    playlistId: string,
  ) => Promise<ListenTogetherActionResult>;
  onIncomingInviteUrl: (rawUrl: string) => void;
  emitStateChanged: () => void;
}

/**
 * Bridges Listen Together session state with `YTMViewManager`, `ProtectedAPI`,
 * `PlaybackArbiter`, and `PlayerStateStore` (`state-changed` + `progress-changed`).
 */
export class YtmPlaybackBridge {
  private readonly deps: YtmPlaybackBridgeDeps;

  public readonly listenTogetherApi: ProtectedAPI;
  public readonly arbiter: PlaybackArbiter;

  public listeningMode: "room" | "local" = "room";
  public localTrack: QueueTrackMeta | null = null;
  public localPlaylist: {
    playlistId: string;
    title: string;
    trackCount?: number;
  } | null = null;
  public localInAd = false;
  public lastAppliedSeq: number | null = null;
  public localReadySeq: number | null = null;

  private pendingPlayTimer: ReturnType<typeof setTimeout> | null = null;
  private adPostRollReloadedSeqs = new Set<number>();
  private lastAppliedSessionLock: {
    locked: boolean;
    isHost: boolean;
    canAddSongs: boolean;
    videoId: string | null;
    listeningMode: "room" | "local";
  } | null = null;

  private unbinders: Array<() => void> = [];

  constructor(deps: YtmPlaybackBridgeDeps) {
    this.deps = deps;

    this.arbiter = new PlaybackArbiter({
      logger: deps.logger,
      onHostTransport: (command, ...args) =>
        this.handleArbiterHostTransport(command, ...args),
      onGuestBlockedCommand: () => {
        if (this.deps.getActiveRole()?.mode === "guest") {
          this.deps.showTransientNotice("Playback is controlled by the Host");
        }
      },
      onHostBlockedCommand: () => {
        if (this.deps.getActiveRole()?.mode === "host") {
          this.deps.showTransientNotice(
            "Only Play, Pause, Skip, and Seek are shared",
          );
        }
      },
    });
    this.arbiter.attach(deps.protectedApiManager);

    deps.protocolManager.setPlaybackArbiter(this.arbiter);
    deps.protocolManager.setListenInviteHandler((rawUrl) => {
      deps.onIncomingInviteUrl(rawUrl);
    });

    this.listenTogetherApi =
      deps.protectedApiManager.createOrGetAPI("ListenTogether");

    this.bindProtectedApiListeners();
    this.bindPlayerStateListeners();
    this.bindYtmViewListeners();
  }

  public dispose(): void {
    this.clearPendingPlayTimer();
    for (const unbind of this.unbinders) {
      unbind();
    }
    this.unbinders = [];
    this.arbiter.detach();
    this.deps.protocolManager.setListenInviteHandler(null);
    this.deps.protocolManager.setPlaybackArbiter(null);
  }

  public resetSessionState(): void {
    this.clearPendingPlayTimer();
    this.listeningMode = "room";
    this.localTrack = null;
    this.localPlaylist = null;
    this.localInAd = false;
    this.lastAppliedSeq = null;
    this.localReadySeq = null;
    this.adPostRollReloadedSeqs.clear();
  }

  public clearPendingPlayTimer(): void {
    if (this.pendingPlayTimer) {
      clearTimeout(this.pendingPlayTimer);
      this.pendingPlayTimer = null;
    }
  }

  public projectCurrentRoomPosSec(anchor: PlaybackAnchor): number {
    const hostNowMs = this.deps.getProjectedHostNowMs();
    const driftController = this.deps.getGuestDriftController();
    if (driftController) {
      return driftController.projectTargetPosSec(anchor, hostNowMs).posSec;
    }
    return projectAnchorPosSec(anchor, hostNowMs);
  }

  public async defaultEnsureProtectedApiPortReady(): Promise<boolean> {
    if (
      !this.deps.ytmViewManager.isInitialized() ||
      this.deps.ytmViewManager.status !== YTMViewStatus.Ready
    ) {
      this.deps.logger.debug?.(
        "ProtectedAPI port unavailable: YTMView not initialized or not Ready",
        {
          isInitialized: this.deps.ytmViewManager.isInitialized(),
          status: this.deps.ytmViewManager.status,
        },
      );
      return false;
    }
    if (!this.listenTogetherApi.isPortBound) {
      await this.listenTogetherApi.waitForPort(5_000);
    }
    return this.listenTogetherApi.isPortBound;
  }

  public async applySessionLockToView(
    locked: boolean,
    isHost: boolean,
    currentRoomVideoId: string | null,
    listeningMode: "room" | "local" = "room",
  ): Promise<void> {
    const role = this.deps.getActiveRole();
    const canAddSongs =
      locked && (isHost || role?.getLocalRole() === "dj");
    const next = {
      locked,
      isHost,
      canAddSongs,
      videoId: currentRoomVideoId,
      listeningMode,
    };
    if (
      this.lastAppliedSessionLock &&
      this.lastAppliedSessionLock.locked === next.locked &&
      this.lastAppliedSessionLock.isHost === next.isHost &&
      this.lastAppliedSessionLock.canAddSongs === next.canAddSongs &&
      this.lastAppliedSessionLock.videoId === next.videoId &&
      this.lastAppliedSessionLock.listeningMode === next.listeningMode
    ) {
      return;
    }
    try {
      if (!(await this.deps.ensureProtectedApiPortReady())) return;
      this.lastAppliedSessionLock = next;
      await this.listenTogetherApi.invokeMessage("setSessionLock", {
        locked,
        isHost,
        canAddSongs,
        currentRoomVideoId,
        listeningMode,
      });
    } catch (err) {
      this.deps.logger.debug?.(
        "applySessionLockToView failed while view loading or reloading",
        {
          locked,
          isHost,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  public async invokeViewLoadExactVideo(params: {
    videoId: string;
    startPosSec: number;
    pausedForBarrier: boolean;
  }): Promise<void> {
    try {
      if (!(await this.deps.ensureProtectedApiPortReady())) return;
      await this.listenTogetherApi.invokeMessage("loadExactVideo", params);
    } catch (err) {
      this.deps.logger.warn?.("Failed to invoke loadExactVideo", {
        videoId: params.videoId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async invokeViewSyncPlayback(params: {
    action: "play" | "pause" | "seek";
    posSec?: number;
  }): Promise<void> {
    try {
      if (!(await this.deps.ensureProtectedApiPortReady())) return;
      await this.listenTogetherApi.invokeMessage("syncPlayback", params);
    } catch (err) {
      this.deps.logger.warn?.("Failed to invoke syncPlayback", {
        action: params.action,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async applyAnchorToLocalView(anchor: PlaybackAnchor): Promise<void> {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode === "local") return;

    this.clearPendingPlayTimer();
    const isHost = role.mode === "host";
    const isNewSeq = this.lastAppliedSeq !== anchor.seq;

    if (isNewSeq) {
      this.lastAppliedSeq = anchor.seq;
      this.deps.getGuestDriftController()?.reset();
      this.deps.setMinorityUnavailable(false);
      this.deps.setDegradedSync(false);

      if (anchor.videoId) {
        const startPosSec = this.projectCurrentRoomPosSec(anchor);
        const pausedForBarrier =
          anchor.desiredState === "LOADING_BARRIER" ||
          anchor.pausedForAd ||
          anchor.desiredState === "PAUSED_BY_USER";
        await this.applySessionLockToView(true, isHost, anchor.videoId);
        await this.invokeViewLoadExactVideo({
          videoId: anchor.videoId,
          startPosSec,
          pausedForBarrier,
        });
        return;
      }

      await this.applySessionLockToView(true, isHost, null);
      await this.invokeViewSyncPlayback({ action: "pause", posSec: 0 });
      return;
    }

    if (this.localInAd) return;

    if (
      anchor.pausedForAd ||
      anchor.desiredState === "PAUSED_BY_USER" ||
      anchor.desiredState === "IDLE"
    ) {
      await this.invokeViewSyncPlayback({
        action: "pause",
        posSec: anchor.anchorPosSec,
      });
      return;
    }

    if (anchor.desiredState === "PLAYING") {
      const hostNowMs = this.deps.getProjectedHostNowMs();
      const waitToPlayMs = anchor.anchorHostTimeMs - hostNowMs;

      if (waitToPlayMs > 5) {
        await this.invokeViewSyncPlayback({
          action: "pause",
          posSec: anchor.anchorPosSec,
        });
        this.pendingPlayTimer = setTimeout(() => {
          this.pendingPlayTimer = null;
          if (this.deps.getActiveRole() && !this.localInAd) {
            void this.invokeViewSyncPlayback({
              action: "play",
              posSec: anchor.anchorPosSec,
            });
          }
        }, waitToPlayMs);
      } else {
        await this.invokeViewSyncPlayback({
          action: "play",
          posSec: this.projectCurrentRoomPosSec(anchor),
        });
      }
    }
  }

  public async resumeBlockedAudio(): Promise<ListenTogetherActionResult> {
    const role = this.deps.getActiveRole();
    try {
      if (!(await this.deps.ensureProtectedApiPortReady())) {
        this.deps.logger.warn?.(
          "resumeBlockedAudio failed: YTMView is not ready",
        );
        return { ok: false, error: "YouTube Music view is not ready" };
      }
      const [res] = (await this.listenTogetherApi.invokeMessage(
        "resumeBlockedAudio",
      )) as [{ ok: true } | { ok: false; error: string }];
      if (res?.ok) {
        this.deps.setAudioBlocked(false);
        this.deps.logger.info?.("Resumed blocked audio via user action", {
          sessionMode: role?.mode ?? "none",
          roomId: role?.getRoomId() ?? null,
        });
        const anchor = role?.getCurrentAnchor() ?? null;
        if (
          anchor &&
          anchor.desiredState === "PLAYING" &&
          !anchor.pausedForAd
        ) {
          await this.invokeViewSyncPlayback({
            action: "play",
            posSec: this.projectCurrentRoomPosSec(anchor),
          });
        }
        this.deps.emitStateChanged();
        return { ok: true };
      }
      this.deps.logger.warn?.("resumeBlockedAudio returned failure", {
        error: res?.error ?? "Audio still blocked",
      });
      return { ok: false, error: res?.error ?? "Audio still blocked" };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to enable audio";
      this.deps.logger.warn?.("resumeBlockedAudio threw error", {
        error: message,
      });
      return {
        ok: false,
        error: message,
      };
    }
  }

  public async handleTuneBackIn(): Promise<void> {
    const role = this.deps.getActiveRole();
    if (!role) return;
    const isHost = role.mode === "host";
    const currentTrack = role.getCurrentTrack();
    const anchor = role.getCurrentAnchor();

    this.listeningMode = "room";
    this.localTrack = null;
    this.localPlaylist = null;
    this.arbiter.setSessionState({
      active: true,
      isHost,
      listeningMode: "room",
    });

    await this.applySessionLockToView(
      true,
      isHost,
      currentTrack?.videoId ?? null,
      "room",
    );

    this.lastAppliedSeq = null;
    if (anchor) {
      await this.applyAnchorToLocalView(anchor);
    }

    this.deps.logger.info?.("Tuned back into Listen Together room", {
      isHost,
      videoId: currentTrack?.videoId ?? null,
      seq: anchor?.seq ?? null,
    });
    role.syncSelfListeningMode("room");
    this.deps.emitStateChanged();
  }

  public async handleTuneOut(): Promise<void> {
    const role = this.deps.getActiveRole();
    if (!role) return;
    const isHost = role.mode === "host";
    const currentTrack = role.getCurrentTrack();

    this.listeningMode = "local";
    this.clearPendingPlayTimer();
    this.arbiter.setSessionState({
      active: true,
      isHost,
      listeningMode: "local",
    });
    role.syncSelfListeningMode("local");

    await this.applySessionLockToView(
      true,
      isHost,
      currentTrack?.videoId ?? null,
      "local",
    );
    await this.invokeViewSyncPlayback({ action: "pause", posSec: 0 });

    this.deps.logger.info?.("Tuned out of Listen Together room", {
      isHost,
      videoId: currentTrack?.videoId ?? null,
    });
    this.deps.emitStateChanged();
  }

  public async resyncViewAfterReady(): Promise<void> {
    const role = this.deps.getActiveRole();
    if (!role) return;
    const isHost = role.mode === "host";
    const currentTrack = role.getCurrentTrack();
    const anchor = role.getCurrentAnchor();
    this.deps.logger.info?.("Relocking and resyncing YTMView after ready", {
      isHost,
      listeningMode: this.listeningMode,
      videoId: currentTrack?.videoId ?? null,
      seq: anchor?.seq ?? null,
    });
    await this.applySessionLockToView(
      true,
      isHost,
      currentTrack?.videoId ?? null,
      this.listeningMode,
    );
    if (this.listeningMode === "room" && anchor && currentTrack) {
      this.lastAppliedSeq = null;
      await this.applyAnchorToLocalView(anchor);
    }
  }

  private bindProtectedApiListeners(): void {
    const onHostTransportRequested = (payload: {
      action?: "play" | "pause" | "seek" | "skip";
      posSec?: number;
    }) => {
      const role = this.deps.getActiveRole();
      if (
        role?.mode !== "host" ||
        this.listeningMode === "local" ||
        !payload?.action
      ) {
        return;
      }
      this.deps.onHostTransport(payload.action, payload.posSec);
    };

    const onTrackSelectedCandidate = (rawMeta: unknown) => {
      const role = this.deps.getActiveRole();
      if (!role) return;
      if (role.getLocalRole() === "listener") {
        this.deps.showTransientNotice(
          "You are a Listener — only Host and DJs can queue songs",
        );
        return;
      }
      if (!Value.Check(QueueTrackMetaSchema, rawMeta)) {
        this.deps.showTransientNotice(
          "This track isn't available or is a live stream",
        );
        return;
      }
      this.deps.setClickedCandidate(rawMeta);
    };

    const onBlockedAction = (payload: {
      action?: string;
      videoId?: string;
      error?: string;
    }) => {
      const role = this.deps.getActiveRole();
      if (!role) return;
      const action = payload?.action;
      if (action === "playlist") {
        this.deps.showTransientNotice("Playlists can't be queued — pick a song");
      } else if (action === "invalidTrack") {
        this.deps.showTransientNotice(
          "This track isn't available or is a live stream",
        );
      } else if (action === "avToggle") {
        return;
      } else if (role.mode === "guest") {
        this.deps.showTransientNotice("Playback is controlled by the Host");
      }
    };

    const onAudioBlocked = () => {
      const role = this.deps.getActiveRole();
      if (!role) return;
      this.deps.setAudioBlocked(true);
      this.deps.logger.warn?.(
        "Playback blocked by autoplay policy (NotAllowedError); audioBlocked=true",
        {
          sessionMode: role.mode,
          roomId: role.getRoomId(),
        },
      );
      this.deps.emitStateChanged();
    };

    const onTrackReady = (payload: { videoId?: string }) => {
      this.handleLocalTrackReady(payload?.videoId ?? null);
    };

    const onAdStarted = () => {
      this.handleLocalAdStarted();
    };

    const onAdEnded = (payload: { localVideoId?: string | null }) => {
      void this.handleLocalAdEnded(payload?.localVideoId ?? null);
    };

    const onAdPostRollEnded = (payload: {
      appliedPendingLoad?: boolean;
      videoId?: string;
      localVideoId?: string | null;
    }) => {
      void this.handleLocalAdPostRollEnded(payload);
    };

    const onLocalPlaybackStarted = (payload: {
      kind?: "track" | "playlist";
      videoId?: string | null;
      playlistId?: string | null;
      title?: string | null;
    }) => {
      this.handleLocalPlaybackStarted(payload ?? {});
    };

    const onLocalPlaylistResolved = (payload: {
      playlistId?: string;
      title?: string;
      trackCount?: number;
    }) => {
      this.handleLocalPlaylistResolved(payload ?? {});
    };

    const onLocalTrackMetaResolved = (rawMeta: unknown) => {
      this.handleLocalTrackMetaUpdated(rawMeta);
    };

    const onLocalTrackUpdated = (rawMeta: unknown) => {
      this.handleLocalTrackMetaUpdated(rawMeta);
    };

    const onQuickAddTrack = (payload: { videoId?: string }) => {
      if (typeof payload?.videoId === "string") {
        void this.deps.onQuickAddTrack(payload.videoId);
      }
    };

    const onQuickAddPlaylist = (payload: { playlistId?: string }) => {
      if (typeof payload?.playlistId === "string") {
        void this.deps.onQuickAddPlaylist(payload.playlistId);
      }
    };

    const onYtmViewLog = (payload: {
      level?: "debug" | "info" | "warn" | "error";
      message?: string;
      context?: Record<string, unknown>;
    }) => {
      if (!payload || typeof payload.message !== "string") return;
      const level =
        payload.level === "debug" ||
        payload.level === "info" ||
        payload.level === "warn" ||
        payload.level === "error"
          ? payload.level
          : "info";
      this.deps.logger[level]?.(`[YTMView] ${payload.message}`, payload.context);
    };

    const bindApi = <TArgs extends unknown[]>(
      event: string,
      fn: (...args: TArgs) => void,
    ) => {
      const wrapped = (...args: unknown[]) => fn(...(args as TArgs));
      this.listenTogetherApi.on(event, wrapped);
      this.unbinders.push(() => this.listenTogetherApi.off(event, wrapped));
    };

    bindApi("hostTransportRequested", onHostTransportRequested);
    bindApi("trackSelectedCandidate", onTrackSelectedCandidate);
    bindApi("blockedAction", onBlockedAction);
    bindApi("audioBlocked", onAudioBlocked);
    bindApi("trackReady", onTrackReady);
    bindApi("adStarted", onAdStarted);
    bindApi("adEnded", onAdEnded);
    bindApi("adPostRollEnded", onAdPostRollEnded);
    bindApi("localPlaybackStarted", onLocalPlaybackStarted);
    bindApi("localPlaylistResolved", onLocalPlaylistResolved);
    bindApi("localTrackMetaResolved", onLocalTrackMetaResolved);
    bindApi("localTrackUpdated", onLocalTrackUpdated);
    bindApi("quickAddTrack", onQuickAddTrack);
    bindApi("quickAddPlaylist", onQuickAddPlaylist);
    bindApi("ytmViewLog", onYtmViewLog);
  }

  private bindPlayerStateListeners(): void {
    const onStateChanged = (playerState: PlayerState) => {
      this.handlePlayerStateChanged(playerState);
    };
    const onProgressChanged = (payload: {
      videoProgress: number;
      progressCapturedAtMs: number;
      videoId: string | null;
    }) => {
      this.handlePlayerProgressChanged(payload);
    };
    const onPlayerSignal = (signal: PlayerSignal) => {
      if (signal === PlayerSignal.TrackEnded) {
        this.handleLocalTrackEnded();
      }
    };
    const onTrackUnavailable = (_videoId: string | null, reason: string | number) => {
      this.handleLocalTrackUnavailable(reason);
    };

    this.deps.playerStateStore.on("state-changed", onStateChanged);
    this.deps.playerStateStore.on("progress-changed", onProgressChanged);
    this.deps.playerStateStore.on("player-signal", onPlayerSignal);
    this.deps.playerStateStore.on("track-unavailable", onTrackUnavailable);

    this.unbinders.push(() => {
      this.deps.playerStateStore.off("state-changed", onStateChanged);
      this.deps.playerStateStore.off("progress-changed", onProgressChanged);
      this.deps.playerStateStore.off("player-signal", onPlayerSignal);
      this.deps.playerStateStore.off("track-unavailable", onTrackUnavailable);
    });
  }

  private bindYtmViewListeners(): void {
    const onStatusChanged = () => {
      const role = this.deps.getActiveRole();
      if (
        this.deps.ytmViewManager.status === YTMViewStatus.Ready &&
        role !== null
      ) {
        this.deps.logger.info?.(
          "YTMView entered Ready state during active session; resyncing view",
          {
            sessionMode: role.mode,
            roomId: role.getRoomId(),
          },
        );
        void this.resyncViewAfterReady();
      }
    };

    const onViewRecreated = () => {
      this.lastAppliedSessionLock = null;
      const role = this.deps.getActiveRole();
      if (role !== null) {
        this.deps.logger.info?.(
          "YTMView recreated during active session; cleared lock cache and scheduling relock/resync",
          {
            sessionMode: role.mode,
            roomId: role.getRoomId(),
          },
        );
        void this.resyncViewAfterReady();
      }
    };

    this.deps.ytmViewManager.on("status-changed", onStatusChanged);
    this.deps.ytmViewManager.on("view-recreated", onViewRecreated);

    this.unbinders.push(() => {
      this.deps.ytmViewManager.off("status-changed", onStatusChanged);
      this.deps.ytmViewManager.off("view-recreated", onViewRecreated);
    });
  }

  private handleArbiterHostTransport(
    command: HostTransportCommand,
    ...args: unknown[]
  ): void {
    const role = this.deps.getActiveRole();
    if (role?.mode !== "host") return;
    if (command === "play") {
      this.deps.onHostTransport("play");
    } else if (command === "pause") {
      this.deps.onHostTransport("pause");
    } else if (command === "playPause") {
      const anchor = role.getCurrentAnchor();
      const nextAction =
        anchor?.desiredState === "PLAYING" ? "pause" : "play";
      this.deps.onHostTransport(nextAction);
    } else if (command === "next") {
      this.deps.onHostTransport("skip");
    } else if (command === "seekTo") {
      const posSec = typeof args[0] === "number" ? args[0] : undefined;
      if (posSec !== undefined && Number.isFinite(posSec)) {
        this.deps.onHostTransport("seek", posSec);
      }
    }
  }

  private handlePlayerStateChanged(playerState: PlayerState): void {
    const role = this.deps.getActiveRole();
    if (role?.mode !== "guest" || this.listeningMode === "local") return;
    if (this.localInAd || playerState.adPlaying) return;

    if (
      playerState.trackState === VideoState.Playing &&
      this.deps.isAudioBlocked()
    ) {
      this.deps.setAudioBlocked(false);
      this.deps.logger.info?.(
        "Guest playback entered Playing state; cleared audioBlocked",
        { roomId: role.getRoomId() },
      );
      this.deps.emitStateChanged();
    }

    const track = role.getCurrentTrack();
    if (!track || playerState.videoDetails?.id !== track.videoId) {
      return;
    }

    this.evaluateGuestDrift(playerState.videoProgress);
  }

  private handlePlayerProgressChanged(payload: {
    videoProgress: number;
    progressCapturedAtMs: number;
    videoId: string | null;
  }): void {
    const role = this.deps.getActiveRole();
    if (role?.mode !== "guest" || this.listeningMode === "local") return;
    if (this.localInAd || this.deps.playerStateStore.getState?.()?.adPlaying) {
      return;
    }

    const track = role.getCurrentTrack();
    if (!track || payload.videoId !== track.videoId) {
      return;
    }

    this.evaluateGuestDrift(payload.videoProgress);
  }

  private evaluateGuestDrift(localProgressSec: number): void {
    const role = this.deps.getActiveRole();
    if (role?.mode !== "guest") return;
    const anchor = role.getCurrentAnchor();
    const driftController = this.deps.getGuestDriftController();
    if (!anchor || !driftController) return;

    const localNowMs = this.deps.nowMs();
    const hostNowMs = this.deps.getProjectedHostNowMs();
    const evaluation = driftController.evaluateDrift(
      anchor,
      localProgressSec,
      hostNowMs,
      localNowMs,
    );

    if (evaluation.action === "seek" && evaluation.targetPosSec !== undefined) {
      driftController.markSeekIssued(localNowMs);
      const nextDegraded = driftController.isDegraded(localNowMs);
      if (nextDegraded !== this.deps.isDegradedSync()) {
        this.deps.setDegradedSync(nextDegraded);
        this.deps.emitStateChanged();
      }
      void this.invokeViewSyncPlayback({
        action: "seek",
        posSec: evaluation.targetPosSec,
      });
    } else {
      const nextDegraded = driftController.isDegraded(localNowMs);
      if (nextDegraded !== this.deps.isDegradedSync()) {
        this.deps.setDegradedSync(nextDegraded);
        this.deps.emitStateChanged();
      }
    }
  }

  private handleLocalTrackReady(videoId: string | null): void {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode === "local" || this.localInAd) return;
    const currentTrack = role.getCurrentTrack();
    const anchor = role.getCurrentAnchor();
    if (
      !currentTrack ||
      !anchor ||
      !videoId ||
      videoId !== currentTrack.videoId
    ) {
      return;
    }
    this.localReadySeq = anchor.seq;
    role.onLocalTrackReady(anchor.seq);
  }

  private handleLocalTrackEnded(): void {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode === "local" || this.localInAd) return;
    const currentTrack = role.getCurrentTrack();
    const anchor = role.getCurrentAnchor();
    if (!currentTrack || !anchor) return;
    if (this.localReadySeq !== anchor.seq) {
      this.deps.logger.debug?.(
        "Ignoring stale local TrackEnded before trackReady for current seq",
        {
          anchorSeq: anchor.seq,
          localReadySeq: this.localReadySeq,
          videoId: currentTrack.videoId,
        },
      );
      return;
    }
    role.onLocalTrackEnded(anchor.seq);
  }

  private handleLocalTrackUnavailable(reason: string | number): void {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode === "local" || this.localInAd) return;
    const currentTrack = role.getCurrentTrack();
    const anchor = role.getCurrentAnchor();
    if (!currentTrack || !anchor) return;
    role.onLocalTrackUnavailable(anchor.seq, reason);
  }

  private handleLocalAdStarted(): void {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode === "local") return;
    this.localInAd = true;
    this.clearPendingPlayTimer();
    const anchor = role.getCurrentAnchor();
    this.deps.logger.info?.("Local ad started", {
      sessionMode: role.mode,
      seq: anchor?.seq ?? null,
    });
    if (!anchor) {
      this.deps.emitStateChanged();
      return;
    }
    role.onLocalAdStarted(anchor.seq);
    this.deps.emitStateChanged();
  }

  private async handleLocalAdEnded(
    localVideoId: string | null,
  ): Promise<void> {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode === "local") return;
    this.localInAd = false;
    const currentTrack = role.getCurrentTrack();
    const anchor = role.getCurrentAnchor();
    this.deps.logger.info?.("Local ad ended", {
      sessionMode: role.mode,
      seq: anchor?.seq ?? null,
      localVideoId,
    });
    if (!anchor) {
      this.deps.emitStateChanged();
      return;
    }

    if (currentTrack) {
      const projectedPosSec = this.projectCurrentRoomPosSec(anchor);
      if (projectedPosSec >= currentTrack.durationSec - 1.5) {
        this.handleLocalTrackEnded();
      } else if (
        localVideoId &&
        localVideoId !== currentTrack.videoId &&
        !this.adPostRollReloadedSeqs.has(anchor.seq)
      ) {
        this.adPostRollReloadedSeqs.add(anchor.seq);
        await this.invokeViewLoadExactVideo({
          videoId: currentTrack.videoId,
          startPosSec: projectedPosSec,
          pausedForBarrier:
            anchor.desiredState === "LOADING_BARRIER" ||
            anchor.pausedForAd ||
            anchor.desiredState === "PAUSED_BY_USER",
        });
      } else if (anchor.pausedForAd) {
        await this.invokeViewSyncPlayback({
          action: "pause",
          posSec: anchor.anchorPosSec,
        });
      }
    }

    await role.onLocalAdEnded(anchor.seq);
    this.deps.emitStateChanged();
  }

  private async handleLocalAdPostRollEnded(payload: {
    appliedPendingLoad?: boolean;
    videoId?: string;
    localVideoId?: string | null;
  }): Promise<void> {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode === "local") return;
    this.localInAd = false;
    const anchor = role.getCurrentAnchor();
    this.deps.logger.info?.("Local ad post-roll ended", {
      sessionMode: role.mode,
      seq: anchor?.seq ?? null,
      appliedPendingLoad: Boolean(payload?.appliedPendingLoad),
      videoId: payload?.videoId ?? null,
    });
    if (!anchor) {
      this.deps.emitStateChanged();
      return;
    }

    await role.onLocalAdPostRollEnded(
      anchor.seq,
      Boolean(payload?.appliedPendingLoad),
    );
    this.deps.emitStateChanged();
  }

  private handleLocalPlaybackStarted(payload: {
    kind?: "track" | "playlist";
    videoId?: string | null;
    playlistId?: string | null;
    title?: string | null;
  }): void {
    const role = this.deps.getActiveRole();
    if (!role) return;
    const isHost = role.mode === "host";
    this.listeningMode = "local";
    if (this.lastAppliedSessionLock) {
      this.lastAppliedSessionLock = {
        ...this.lastAppliedSessionLock,
        listeningMode: "local",
      };
    }
    this.clearPendingPlayTimer();
    this.arbiter.setSessionState({
      active: true,
      isHost,
      listeningMode: "local",
    });
    role.syncSelfListeningMode("local");

    if (payload.kind === "playlist" && payload.playlistId) {
      this.localPlaylist = {
        playlistId: payload.playlistId,
        title:
          typeof payload.title === "string" && payload.title.trim()
            ? payload.title.trim().slice(0, 120)
            : `Playlist (${payload.playlistId.slice(0, 12)})`,
      };
    } else if (payload.kind === "track") {
      this.localPlaylist = null;
    }

    const vid =
      typeof payload.videoId === "string" && VIDEO_ID_RE.test(payload.videoId)
        ? payload.videoId
        : null;
    if (vid && this.localTrack?.videoId !== vid) {
      const playerDetails = this.deps.playerStateStore.getState?.()?.videoDetails;
      if (playerDetails && playerDetails.id === vid) {
        this.localTrack = {
          videoId: vid,
          title: playerDetails.title || `Track (${vid})`,
          author: playerDetails.author || "",
          durationSec: Math.max(
            1,
            Math.round(playerDetails.durationSeconds || 180),
          ),
          thumbnailUrl: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        };
      } else {
        this.localTrack = {
          videoId: vid,
          title:
            typeof payload.title === "string" && payload.title.trim()
              ? payload.title.trim().slice(0, 200)
              : `Playing track (${vid})`,
          author: "",
          durationSec: 180,
          thumbnailUrl: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        };
      }
    }

    this.deps.logger.info?.("Entered local listening mode", {
      kind: payload.kind ?? "track",
      videoId: vid,
      playlistId: payload.playlistId ?? null,
    });
    this.deps.emitStateChanged();
  }

  private handleLocalPlaylistResolved(payload: {
    playlistId?: string;
    title?: string;
    trackCount?: number;
  }): void {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode !== "local" || !payload.playlistId) {
      return;
    }
    this.localPlaylist = {
      playlistId: payload.playlistId,
      title:
        typeof payload.title === "string" && payload.title.trim()
          ? payload.title.trim().slice(0, 120)
          : `Playlist (${payload.playlistId.slice(0, 12)})`,
      trackCount:
        typeof payload.trackCount === "number" ? payload.trackCount : undefined,
    };
    this.deps.emitStateChanged();
  }

  private handleLocalTrackMetaUpdated(rawMeta: unknown): void {
    const role = this.deps.getActiveRole();
    if (!role || this.listeningMode !== "local") return;
    if (!rawMeta || typeof rawMeta !== "object") return;
    const candidate = { ...(rawMeta as Record<string, unknown>) };
    if (
      candidate.thumbnailUrl == null &&
      typeof candidate.videoId === "string" &&
      VIDEO_ID_RE.test(candidate.videoId)
    ) {
      candidate.thumbnailUrl = `https://i.ytimg.com/vi/${candidate.videoId}/hqdefault.jpg`;
    }
    if (!Value.Check(QueueTrackMetaSchema, candidate)) return;
    this.localTrack = candidate;
    this.deps.emitStateChanged();
  }
}
