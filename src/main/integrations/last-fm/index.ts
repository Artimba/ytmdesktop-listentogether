import { shell, safeStorage, ipcMain } from "electron";

import PlayerStateStore from "../../services/playerstatestore";
import MemoryStore from "../../services/memorystore";
import ConfigStore from "../../services/configstore";

import log from "electron-log";
import Integration from "../integration";
import { MemoryStoreSchema, StoreSchema } from "~shared/store/schema";
import { PlayerSignal, PlayerState, VideoDetails, VideoState } from "~shared/playerstatestore/types";
import LastFMClient from "./last-fm-client";

declare const LASTFM_API_KEY: string | null | undefined;
declare const LASTFM_API_SECRET: string | null | undefined;

export default class LastFM extends Integration {
  public name = "LastFM";
  public storeEnableProperty: Integration["storeEnableProperty"] = "integrations.lastFMEnabled";
  public override disableFlags = ["disable_last_fm"];

  private lastFMDetails: StoreSchema["lastfm"] | null = null;
  private playerStateFunction: ((state: PlayerState) => void) | null = null;
  private progressChangedFunction: ((event: { videoProgress: number; progressCapturedAtMs: number; videoId: string | null }) => void) | null = null;
  private playerSignalFunction: ((signal: PlayerSignal) => void) | null = null;
  private authListener: (() => Promise<void>) | null = null;

  private lastFMClient?: LastFMClient;

  private currentVideoId: string | null = null;
  private scrobbleTimeRequired = -1;
  private accumulatedPlaybackTime = -1;
  private hasScrobbled = false;
  private playbackStartTimestamp = 0;
  private lastPlaybackAccumulationTime = 0;
  private lastKnownVideoDetails: VideoDetails | null = null;
  private isPlaying = false;

  public onSetup() {}

  public async onEnabled() {
    const memoryStore = this.getService(MemoryStore<MemoryStoreSchema>);

    if (
      (typeof LASTFM_API_KEY === "undefined" || !LASTFM_API_KEY?.trim()) ||
      (typeof LASTFM_API_SECRET === "undefined" || !LASTFM_API_SECRET?.trim())
    ) {
      log.info("Refusing to enable LastFM Integration with reason: invalid api key or secret");
      return;
    }

    if (!memoryStore.get("safeStorageAvailable")) {
      log.info("Refusing to enable LastFM Integration with reason: safeStorage unavailable");
      return;
    }

    this.lastFMDetails = await this.getSettings();
    this.lastFMClient = new LastFMClient(LASTFM_API_KEY, LASTFM_API_SECRET, this.lastFMDetails.sessionKey ?? undefined);

    if (!this.lastFMDetails.sessionKey) {
      memoryStore.set("lastFMAuthenticationStep", 0);
    } else {
      memoryStore.set("lastFMAuthenticationStep", 2);
    }

    this.playerStateFunction = (state: PlayerState) => {
      void this.updatePlayerState(state);
    };
    this.progressChangedFunction = () => {
      void this.onProgressChanged();
    };
    this.playerSignalFunction = (signal: PlayerSignal) => this.updateFromPlayerSignal(signal);

    const playerStateStore = this.getService(PlayerStateStore);
    playerStateStore.on("state-changed", this.playerStateFunction);
    playerStateStore.on("progress-changed", this.progressChangedFunction);
    playerStateStore.on("player-signal", this.playerSignalFunction);

    this.authListener = async () => {
      const authStep = memoryStore.get("lastFMAuthenticationStep");
      if (authStep === 0) {
        memoryStore.set("lastFMAuthenticationStep", 1);

        const token = await this.lastFMClient?.getToken();
        if (!token) {
          memoryStore.set("lastFMAuthenticationStep", 0);
          return;
        }
        memoryStore.set("lastFMToken", token);
        shell.openExternal(
          `https://www.last.fm/api/auth/` + `?api_key=${encodeURIComponent(LASTFM_API_KEY)}` + `&token=${encodeURIComponent(token)}`
        );
      } else if (authStep === 1) {
        if (!this.lastFMClient) return;

        const storedToken = memoryStore.get("lastFMToken");
        if (typeof storedToken !== "string" || !storedToken) {
          memoryStore.set("lastFMAuthenticationStep", 0);
          return;
        }
        const sessionKey = await this.lastFMClient.getSession(storedToken);
        if (this.lastFMDetails) this.lastFMDetails.sessionKey = sessionKey;
        await this.saveSettings();
        memoryStore.set("lastFMAuthenticationStep", 2);
      }
    };
    ipcMain.on("lastfm:authenticate", this.authListener);
  }

  public onDisabled(): void {
    const playerStateStore = this.getService(PlayerStateStore);
    if (this.playerStateFunction) {
      playerStateStore.off("state-changed", this.playerStateFunction);
      this.playerStateFunction = null;
    }
    if (this.progressChangedFunction) {
      playerStateStore.off("progress-changed", this.progressChangedFunction);
      this.progressChangedFunction = null;
    }
    if (this.playerSignalFunction) {
      playerStateStore.off("player-signal", this.playerSignalFunction);
      this.playerSignalFunction = null;
    }
    if (this.authListener) {
      ipcMain.off?.("lastfm:authenticate", this.authListener);
      this.authListener = null;
    }

    this.currentVideoId = null;
    this.scrobbleTimeRequired = -1;
    this.accumulatedPlaybackTime = -1;
    this.hasScrobbled = false;
    this.playbackStartTimestamp = 0;
    this.lastPlaybackAccumulationTime = 0;
    this.lastKnownVideoDetails = null;
    this.isPlaying = false;
  }

  private async getSettings(): Promise<StoreSchema["lastfm"]> {
    const configStore = this.getService(ConfigStore);
    const decryptedValues = configStore.get("lastfm");

    // Grab the session key from the store and decrypt it
    if (decryptedValues.sessionKey) {
      try {
        decryptedValues.sessionKey = (await safeStorage.decryptStringAsync(Buffer.from(decryptedValues.sessionKey, "hex"))).result;
      } catch (e) {
        decryptedValues.sessionKey = null;
        log.error(e);
      }
    }

    return decryptedValues;
  }

  private async saveSettings(): Promise<void> {
    const configStore = this.getService(ConfigStore);
    try {
      if (this.lastFMDetails) {
        if (this.lastFMDetails.sessionKey) {
          configStore.set("lastfm.sessionKey", (await safeStorage.encryptStringAsync(this.lastFMDetails.sessionKey)).toString("hex"));
        }
      }
    } catch (err) {
      log.error("lastfm: failed to save settings", err);
    }
  }

  private maybeUpdateScrobble(state: PlayerState): void {
    if (!state.videoDetails) return;
    if (state.videoDetails.id === this.currentVideoId) return;

    const hasFullMetadata = state.hasFullMetadata;
    if (!hasFullMetadata) {
      return;
    }

    // Track must be longer than 30 seconds
    // https://www.last.fm/api/scrobbling "When is a scrobble a scrobble?"
    if (state.videoDetails.durationSeconds < 30) {
      return;
    }

    this.currentVideoId = state.videoDetails.id;

    const configStore = this.getService(ConfigStore);

    this.lastFMDetails!.scrobblePercent = configStore.get("lastfm.scrobblePercent");
    const scrobblePercentDecimal = Math.max(50, Math.min(100, this.lastFMDetails!.scrobblePercent)) / 100;
    this.scrobbleTimeRequired = Math.min(
      // Scrobble the track if it has been played to the percent picked by the user
      Math.round(state.videoDetails.durationSeconds * scrobblePercentDecimal),
      // OR if it has been played for more than 4 minutes, scrobble maximum time: https://www.last.fm/api/scrobbling
      240
    );
    this.accumulatedPlaybackTime = -1;
    this.hasScrobbled = false;
    this.playbackStartTimestamp = new Date().getTime();
  }

  private async accumulateAndScrobble(videoDetails: VideoDetails): Promise<void> {
    if (this.accumulatedPlaybackTime === -1) {
      this.accumulatedPlaybackTime = 0;
      try {
        await this.lastFMClient?.updateNowPlaying({
          artist: videoDetails.author,
          track: videoDetails.title,
          album: videoDetails.album ?? undefined,
          duration: videoDetails.durationSeconds
        });
      } catch (err) {
        log.error("lastfm: failed to update now playing", err);
      }
    }

    if (!this.hasScrobbled && this.scrobbleTimeRequired >= 0) {
      const now = new Date().getTime();
      if (now - this.lastPlaybackAccumulationTime >= 1000) {
        this.accumulatedPlaybackTime++;
        this.lastPlaybackAccumulationTime = now;
      }

      if (this.accumulatedPlaybackTime >= this.scrobbleTimeRequired) {
        this.hasScrobbled = true;
        try {
          await this.lastFMClient?.scrobble({
            artist: videoDetails.author,
            track: videoDetails.title,
            timestamp: Math.floor(this.playbackStartTimestamp / 1000),
            album: videoDetails.album ?? undefined,
            duration: videoDetails.durationSeconds
          });
        } catch (err) {
          log.error("lastfm: failed to scrobble", err);
        }
      }
    }
  }

  private async onProgressChanged(): Promise<void> {
    if (!this.isEnabled || !this.lastFMDetails?.sessionKey) {
      return;
    }

    if (this.isPlaying && this.lastKnownVideoDetails) {
      await this.accumulateAndScrobble(this.lastKnownVideoDetails);
    }
  }

  private async updatePlayerState(state: PlayerState): Promise<void> {
    if (!this.isEnabled || !this.lastFMDetails?.sessionKey) {
      return;
    }

    this.lastKnownVideoDetails = state.videoDetails;
    this.isPlaying = state.trackState === VideoState.Playing;

    this.maybeUpdateScrobble(state);

    // Media is actively playing accumulate playback time for scrobble & update now playing if needed
    if (state.videoDetails && this.isPlaying) {
      await this.accumulateAndScrobble(state.videoDetails);
    }
  }

  private updateFromPlayerSignal(signal: PlayerSignal) {
    // NewPlayback signal is considered a fresh playback e.g. a new video or a looped video
    if (signal === PlayerSignal.NewPlayback) {
      this.currentVideoId = null;
    }
  }
}
