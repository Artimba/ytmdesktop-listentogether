import type { ListenTogetherLogger } from "~shared/listentogether/logger";
import type {
  QueueTrackMeta,
  Role,
  RoomSettings,
} from "~shared/listentogether/protocol";
import { OFF_DEBOUNCE_MS, STRICT_COOLDOWN_MS } from "~shared/listentogether/scheduler";
import type { ActionRejectedReason } from "./session-role";

const STAGING_RATE_LIMIT_BUFFER_MS = 75;
const STAGING_ACK_TIMEOUT_MS = 5_000;
const STAGING_MAX_RATE_LIMIT_RETRIES = 3;

export type StagedTrackEntry = { track: QueueTrackMeta; retries: number };

export interface GuestPlaylistStagerDeps {
  logger: ListenTogetherLogger;
  nowMs: () => number;
  isGuestActive: () => boolean;
  getLocalRole: () => Role;
  getGuestSettings: () => RoomSettings | null;
  isConnectionReady: () => boolean;
  sendQueueAdd: (track: QueueTrackMeta) => void;
  countSelfTracksByVideoId: (videoId: string) => number;
  showTransientNotice: (message: string) => void;
  isRateLimited: () => boolean;
  clearRateLimit: () => void;
  applyActionRejectedFeedback: (
    reason: ActionRejectedReason,
    retryAfterMs?: number,
  ) => void;
}

/**
 * Rate-limit-aware staging queue for Guest DJ playlist bulk additions.
 */
export class GuestPlaylistStager {
  private readonly deps: GuestPlaylistStagerDeps;

  public stagedQueue: StagedTrackEntry[] = [];
  public stagedTimer: ReturnType<typeof setTimeout> | null = null;
  public stagedAckTimer: ReturnType<typeof setTimeout> | null = null;
  public lastEnqueueSentAtMs: number | null = null;

  private stagedInFlight: {
    track: QueueTrackMeta;
    retries: number;
    prevMatchingCount: number;
    sentAtMs: number;
  } | null = null;
  private stagedTotal = 0;
  private stagedAdded = 0;
  private lastEnqueueAcceptedAtMs: number | null = null;

  constructor(deps: GuestPlaylistStagerDeps) {
    this.deps = deps;
  }

  public getCooldownMs(): number {
    return this.deps.getGuestSettings()?.rateLimitPreset === "strict"
      ? STRICT_COOLDOWN_MS
      : OFF_DEBOUNCE_MS;
  }

  public markEnqueueSent(sentAtMs: number): void {
    this.lastEnqueueSentAtMs = sentAtMs;
  }

  public clearTimersForDisconnect(): void {
    if (this.stagedTimer) {
      clearTimeout(this.stagedTimer);
      this.stagedTimer = null;
    }
    if (this.stagedAckTimer) {
      clearTimeout(this.stagedAckTimer);
      this.stagedAckTimer = null;
    }
  }

  public clear(options?: { resetLastEnqueue?: boolean }): void {
    this.clearTimersForDisconnect();
    this.stagedQueue = [];
    this.stagedInFlight = null;
    this.stagedTotal = 0;
    this.stagedAdded = 0;
    if (options?.resetLastEnqueue) {
      this.lastEnqueueSentAtMs = null;
      this.lastEnqueueAcceptedAtMs = null;
    }
  }

  public stageTracks(tracks: QueueTrackMeta[]): void {
    if (
      !this.deps.isGuestActive() ||
      this.deps.getLocalRole() === "listener" ||
      tracks.length === 0
    ) {
      return;
    }

    if (this.stagedQueue.length === 0 && this.stagedInFlight === null) {
      this.stagedTotal = 0;
      this.stagedAdded = 0;
    }

    for (const track of tracks) {
      this.stagedQueue.push({ track, retries: 0 });
    }
    this.stagedTotal += tracks.length;

    if (this.stagedTotal > 1) {
      this.deps.showTransientNotice(
        `Queueing ${this.stagedTotal} songs from playlist…`,
      );
    }

    this.scheduleNext();
  }

  public scheduleNext(explicitDelayMs?: number): void {
    if (!this.deps.isGuestActive() || this.deps.getLocalRole() === "listener") {
      this.clear();
      return;
    }
    if (this.stagedInFlight !== null) {
      return;
    }
    if (this.stagedQueue.length === 0) {
      this.finishPlaylist();
      return;
    }
    if (!this.deps.isConnectionReady()) {
      return;
    }

    let delayMs: number;
    if (explicitDelayMs !== undefined) {
      delayMs = Math.max(0, explicitDelayMs);
    } else {
      const pacingMs = this.getCooldownMs() + STAGING_RATE_LIMIT_BUFFER_MS;
      const referenceMs = Math.max(
        this.lastEnqueueSentAtMs ?? -Infinity,
        this.lastEnqueueAcceptedAtMs ?? -Infinity,
      );
      delayMs = Number.isFinite(referenceMs)
        ? Math.max(0, pacingMs - (this.deps.nowMs() - referenceMs))
        : 0;
    }

    if (this.stagedTimer) {
      clearTimeout(this.stagedTimer);
      this.stagedTimer = null;
    }

    if (delayMs <= 0) {
      this.pumpNext();
      return;
    }

    this.stagedTimer = setTimeout(() => {
      this.stagedTimer = null;
      this.pumpNext();
    }, delayMs);
  }

  public pumpNext(): void {
    if (
      !this.deps.isGuestActive() ||
      this.deps.getLocalRole() === "listener" ||
      this.stagedInFlight !== null ||
      this.stagedQueue.length === 0
    ) {
      return;
    }
    if (!this.deps.isConnectionReady()) {
      return;
    }

    const next = this.stagedQueue.shift();
    if (!next) return;

    const sentAtMs = this.deps.nowMs();
    const prevMatchingCount = this.deps.countSelfTracksByVideoId(
      next.track.videoId,
    );
    this.stagedInFlight = {
      track: next.track,
      retries: next.retries,
      prevMatchingCount,
      sentAtMs,
    };
    this.lastEnqueueSentAtMs = sentAtMs;

    this.deps.sendQueueAdd(next.track);

    if (this.stagedAckTimer) {
      clearTimeout(this.stagedAckTimer);
    }
    this.stagedAckTimer = setTimeout(() => {
      this.stagedAckTimer = null;
      if (!this.stagedInFlight) return;
      this.deps.logger.warn?.("Timed out waiting for staged playlist track ack", {
        videoId: this.stagedInFlight.track.videoId,
      });
      this.stagedInFlight = null;
      this.scheduleNext();
    }, STAGING_ACK_TIMEOUT_MS);
  }

  public onRoomSnapshot(): void {
    if (this.stagedInFlight) {
      const nextCount = this.deps.countSelfTracksByVideoId(
        this.stagedInFlight.track.videoId,
      );
      if (nextCount > this.stagedInFlight.prevMatchingCount) {
        this.handleAccepted();
      } else {
        if (this.stagedAckTimer) {
          clearTimeout(this.stagedAckTimer);
          this.stagedAckTimer = null;
        }
        this.stagedQueue.unshift({
          track: this.stagedInFlight.track,
          retries: this.stagedInFlight.retries,
        });
        this.stagedInFlight = null;
        this.scheduleNext();
      }
    } else if (this.stagedQueue.length > 0) {
      this.scheduleNext();
    }
  }

  public onQueueUpdated(): void {
    if (!this.stagedInFlight) return;
    const nextCount = this.deps.countSelfTracksByVideoId(
      this.stagedInFlight.track.videoId,
    );
    if (nextCount > this.stagedInFlight.prevMatchingCount) {
      this.handleAccepted();
    } else if (nextCount < this.stagedInFlight.prevMatchingCount) {
      this.stagedInFlight.prevMatchingCount = nextCount;
    }
  }

  public onSettingsUpdated(): void {
    if (this.stagedQueue.length > 0 && !this.stagedInFlight) {
      this.scheduleNext();
    }
  }

  public handleRejected(
    reason: ActionRejectedReason,
    retryAfterMs?: number,
  ): boolean {
    if (!this.stagedInFlight) return false;

    if (this.stagedAckTimer) {
      clearTimeout(this.stagedAckTimer);
      this.stagedAckTimer = null;
    }
    const inFlight = this.stagedInFlight;
    this.stagedInFlight = null;

    if (reason === "RATE_LIMITED") {
      if (inFlight.retries < STAGING_MAX_RATE_LIMIT_RETRIES) {
        this.stagedQueue.unshift({
          track: inFlight.track,
          retries: inFlight.retries + 1,
        });
        const waitMs =
          (retryAfterMs !== undefined &&
          Number.isFinite(retryAfterMs) &&
          retryAfterMs > 0
            ? retryAfterMs
            : this.getCooldownMs()) + STAGING_RATE_LIMIT_BUFFER_MS;
        this.scheduleNext(waitMs);
        return true;
      }

      const added = this.stagedAdded;
      this.clear();
      this.deps.applyActionRejectedFeedback(reason, retryAfterMs);
      if (added > 0) {
        this.deps.showTransientNotice(
          `Added ${added} ${added === 1 ? "song" : "songs"} from playlist`,
        );
      }
      return true;
    }

    if (reason === "INVALID_TRACK") {
      if (this.stagedQueue.length === 0) {
        if (this.stagedAdded > 0) {
          this.finishPlaylist();
        } else {
          this.clear();
          this.deps.applyActionRejectedFeedback(reason, retryAfterMs);
        }
        return true;
      }
      this.scheduleNext(0);
      return true;
    }

    const added = this.stagedAdded;
    this.clear();
    this.deps.applyActionRejectedFeedback(reason, retryAfterMs);
    if (added > 0 && reason === "MAX_QUEUE_REACHED") {
      const preset = this.deps.getGuestSettings()?.rateLimitPreset ?? "off";
      this.deps.showTransientNotice(
        `Added ${added} ${added === 1 ? "song" : "songs"} from playlist (${
          preset === "strict" ? "limit reached (3/3)" : "queue limit reached"
        })`,
      );
    }
    return true;
  }

  private handleAccepted(): void {
    if (this.stagedAckTimer) {
      clearTimeout(this.stagedAckTimer);
      this.stagedAckTimer = null;
    }
    this.stagedInFlight = null;
    this.stagedAdded += 1;
    this.lastEnqueueAcceptedAtMs = this.deps.nowMs();

    if (this.deps.isRateLimited()) {
      this.deps.clearRateLimit();
    }

    if (this.stagedQueue.length === 0) {
      this.finishPlaylist();
      return;
    }

    this.deps.showTransientNotice(
      `Adding playlist (${this.stagedAdded}/${this.stagedTotal})…`,
    );
    this.scheduleNext();
  }

  private finishPlaylist(): void {
    const added = this.stagedAdded;
    this.clear();
    if (added > 0) {
      this.deps.showTransientNotice(
        `Added ${added} ${added === 1 ? "song" : "songs"} from playlist`,
      );
    }
  }
}
