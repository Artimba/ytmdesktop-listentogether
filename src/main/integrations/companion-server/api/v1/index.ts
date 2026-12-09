import { app, BrowserWindow, ipcMain } from "electron";
import { FastifyPluginCallback, FastifyPluginOptions } from "fastify";
import { createAuthTokenAsync, getIsTemporaryAuthCodeValidAndRemove, getTemporaryAuthCode, isAuthValidAsync, isAuthValidMiddlewareAsync } from "../../api-shared/auth";
import fastifyRateLimit from "@fastify/rate-limit";
import crypto from "crypto";
import {
  APIV1CommandRequestBody,
  APIV1CommandRequestBodyType,
  APIV1RequestCodeBody,
  APIV1RequestCodeBodyType,
  APIV1RequestTokenBody,
  APIV1RequestTokenBodyType
} from "../../api-shared/schemas";
import {
  AuthorizationDeniedError,
  AuthorizationDisabledError,
  AuthorizationInvalidError,
  AuthorizationTimeOutError,
  AuthorizationTooManyError,
  InvalidPositionError,
  InvalidQueueIndexError,
  InvalidRepeatModeError,
  InvalidChangeVideoRequestError,
  InvalidVolumeError,
  UnauthenticatedError,
  YouTubeMusicTimeOutError,
  InvalidQueueAddRequestError
} from "../../api-shared/errors";
import path from "node:path";
import Service from "../../../../services/service";
import { Constructor } from "~shared/types";
import MemoryStore from "../../../../services/memorystore";
import { MemoryStoreSchema } from "~shared/store/schema";
import ConfigStore from "../../../../services/configstore";
import { PlayerState, RepeatMode } from "~shared/playerstatestore/types";
import PlayerStateStore from "../../../../services/playerstatestore";
import ProtectedAPIManager from "../../../../services/protectedapimanager";

declare const ALL_WINDOWS_VITE_DEV_SERVER_URL: string;

export const transformPlayerState = (state: PlayerState) => {
  return {
    player: {
      trackState: state.trackState,
      videoProgress: state.videoProgress,
      volume: state.volume,
      muted: state.muted,
      adPlaying: state.adPlaying,
      queue: state.queue
        ? {
            autoplay: state.queue.autoplay,
            items: state.queue.items,
            automixItems: state.queue.automixItems,
            isGenerating: state.queue.isGenerating,
            isInfinite: state.queue.isInfinite,
            repeatMode: state.queue.repeatMode,
            selectedItemIndex: state.queue.selectedItemIndex,
            shuffleEnabled: state.queue.shuffleEnabled
          }
        : null
    },
    video: state.videoDetails
      ? {
          author: state.videoDetails.author,
          channelId: state.videoDetails.channelId,
          title: state.videoDetails.title,
          album: state.videoDetails.album,
          albumId: state.videoDetails.albumId,
          likeStatus: state.videoDetails.likeStatus,
          thumbnails: state.videoDetails.thumbnails,
          durationSeconds: state.videoDetails.durationSeconds,
          id: state.videoDetails.id,
          isLive: state.videoDetails.isLive,
          videoType: state.videoDetails.videoType,
          // API Users: In YTM the initial player response for a song may not contain filled out metadata is fetched via another requests. This indicates that is complete.
          //            For context you can refer to YTM playing a song but the player bar not displaying the information for the song yet. This is that behavior.
          metadataFilled: state.hasFullMetadata
        }
      : null,
    // Note: playlistId reflects the active queue source (including ephemeral radio IDs or null for individual Play Next tracks), not canonical playlist membership.
    playlistId: state.playlistId
  };
};

interface CompanionServerAPIv1Options extends FastifyPluginOptions {
  getService: <T extends Service>(service: Constructor<T>) => T;
}

type Playlist = {
  id: string;
  title: string;
};

const authorizationWindows: BrowserWindow[] = [];

const CompanionServerAPIv1: FastifyPluginCallback<CompanionServerAPIv1Options> = async (fastify, options) => {
  const sendCommand = (commandRequest: APIV1CommandRequestBodyType) => {
    const playerStateStore = options.getService(PlayerStateStore);
    const protectedApiManager = options.getService(ProtectedAPIManager);
    const remoteControlApi = protectedApiManager.createOrGetAPI("RemoteControl");

    switch (commandRequest.command) {
      case "playPause": {
        remoteControlApi.postMessage("execute", "playPause");
        break;
      }

      case "play": {
        remoteControlApi.postMessage("execute", "play");
        break;
      }

      case "pause": {
        remoteControlApi.postMessage("execute", "pause");
        break;
      }

      case "volumeUp": {
        remoteControlApi.postMessage("execute", "volumeUp");
        break;
      }

      case "volumeDown": {
        remoteControlApi.postMessage("execute", "volumeDown");
        break;
      }

      case "setVolume": {
        const volume = commandRequest.data;
        // Check if Volume is a finite number between 0 and 100
        if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
          throw new InvalidVolumeError(volume);
        }

        remoteControlApi.postMessage("execute", "setVolume", volume);
        break;
      }

      case "mute": {
        remoteControlApi.postMessage("execute", "mute");
        break;
      }

      case "unmute": {
        remoteControlApi.postMessage("execute", "unmute");
        break;
      }

      case "seekTo": {
        const position = commandRequest.data;
        if (!Number.isFinite(position) || position < 0) {
          throw new InvalidPositionError(position);
        }
        const videoDetails = playerStateStore.getState().videoDetails;
        if (videoDetails && position > videoDetails.durationSeconds) {
          throw new InvalidPositionError(position);
        }
        remoteControlApi.postMessage("execute", "seekTo", position);
        break;
      }

      case "changeVideo": {
        const videoId = commandRequest.data.videoId;
        const playlistId = commandRequest.data.playlistId;
        if (videoId == null && playlistId == null) {
          throw new InvalidChangeVideoRequestError();
        }
        remoteControlApi.postMessage("execute", "navigate", {
          watchEndpoint: {
            videoId: videoId,
            playlistId: playlistId
          }
        });
        break;
      }

      case "next": {
        remoteControlApi.postMessage("execute", "next");
        break;
      }

      case "previous": {
        remoteControlApi.postMessage("execute", "previous");
        break;
      }

      case "repeatMode": {
        const repeatMode = commandRequest.data;
        switch (repeatMode) {
          case RepeatMode.None: {
            remoteControlApi.postMessage("execute", "repeatMode", "NONE");
            break;
          }
          case RepeatMode.All: {
            remoteControlApi.postMessage("execute", "repeatMode", "ALL");
            break;
          }
          case RepeatMode.One: {
            remoteControlApi.postMessage("execute", "repeatMode", "ONE");
            break;
          }
          default: {
            throw new InvalidRepeatModeError(repeatMode);
          }
        }
        break;
      }

      case "shuffle": {
        remoteControlApi.postMessage("execute", "shuffle");
        break;
      }

      case "playQueueIndex": {
        const index = commandRequest.data;
        if (!Number.isFinite(index) || index < 0) {
          throw new InvalidQueueIndexError(index);
        }
        const state = playerStateStore.getState();

        if (state.queue && index > state.queue.items.length + state.queue.automixItems.length - 1) {
          throw new InvalidQueueIndexError(index);
        }

        remoteControlApi.postMessage("execute", "playQueueIndex", index);
        break;
      }

      case "toggleLike": {
        remoteControlApi.postMessage("execute", "toggleLike");
        break;
      }

      case "toggleDislike": {
        remoteControlApi.postMessage("execute", "toggleDislike");
        break;
      }

      case "queueAdd": {
        const videoId = commandRequest.data.videoId;
        const playlistId = commandRequest.data.playlistId;
        if (videoId == null && playlistId == null) {
          throw new InvalidQueueAddRequestError();
        } else if (videoId != null && playlistId != null) {
          throw new InvalidQueueAddRequestError();
        }

        const index = commandRequest.data.index;
        if (!Number.isFinite(index) || index < 0) {
          throw new InvalidQueueIndexError(index);
        }
        const state = playerStateStore.getState();
        if (state.queue && index > state.queue.items.length) {
          throw new InvalidQueueIndexError(index);
        }

        remoteControlApi.postMessage("execute", "queueAdd", {
          videoId: videoId,
          playlistId: playlistId,
          index
        });
        break;
      }

      case "queueRemove": {
        const index = commandRequest.data;
        if (!Number.isFinite(index) || index < 0) {
          throw new InvalidQueueIndexError(index);
        }
        const state = playerStateStore.getState();

        if (state.queue && index > state.queue.items.length - 1) {
          throw new InvalidQueueIndexError(index);
        }

        remoteControlApi.postMessage("execute", "queueRemove", index);
        break;
      }

      case "queueMove": {
        const fromIndex = commandRequest.data.fromIndex;
        const toIndex = commandRequest.data.toIndex;
        if (!Number.isFinite(fromIndex) || fromIndex < 0) {
          throw new InvalidQueueIndexError(fromIndex);
        }
        if (!Number.isFinite(toIndex) || toIndex < 0) {
          throw new InvalidQueueIndexError(toIndex);
        }
        const state = playerStateStore.getState();

        if (state.queue && fromIndex > state.queue.items.length - 1) {
          throw new InvalidQueueIndexError(fromIndex);
        }

        if (state.queue && toIndex > state.queue.items.length - 1) {
          throw new InvalidQueueIndexError(toIndex);
        }

        remoteControlApi.postMessage("execute", "queueMove", {
          fromIndex,
          toIndex
        });
        break;
      }
    }
  };

  await fastify.register(fastifyRateLimit, {
    global: true,
    max: 100,
    timeWindow: 1000 * 60
  });

  fastify.post<{ Body: APIV1RequestCodeBodyType }>(
    "/auth/requestcode",
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: 1000 * 60
        }
      },
      schema: {
        body: APIV1RequestCodeBody
      }
    },
    async (request, response) => {
      const memoryStore = options.getService(MemoryStore<MemoryStoreSchema>);
      const companionServerAuthWindowEnabled = memoryStore.get("companionServerAuthWindowEnabled") ?? false;

      // API Users: The user has companion server authorization disabled, show a feedback error accordingly
      if (!companionServerAuthWindowEnabled) {
        throw new AuthorizationDisabledError();
      }

      const code = await getTemporaryAuthCode(request.body.appId, request.body.appVersion, request.body.appName);
      if (code) {
        response.send({
          code
        });
      } else {
        throw new AuthorizationTimeOutError();
      }
    }
  );

  fastify.post<{ Body: APIV1RequestTokenBodyType }>(
    "/auth/request",
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: 1000 * 60
        }
      },
      schema: {
        body: APIV1RequestTokenBody
      }
    },
    async (request, response) => {
      const memoryStore = options.getService(MemoryStore<MemoryStoreSchema>);
      const companionServerAuthWindowEnabled = memoryStore.get("companionServerAuthWindowEnabled") ?? false;

      // There's too many authorization windows open and we have to reject this request for now (this is unlikely to occur but this prevents malicious use of spamming auth windows)
      // API Users: Show a friendly feedback that too many applications are trying to authorize at the same time
      if (authorizationWindows.length >= 5) {
        throw new AuthorizationTooManyError();
      }

      // API Users: The user has companion server authorization disabled, show a feedback error accordingly
      if (!companionServerAuthWindowEnabled) {
        throw new AuthorizationDisabledError();
      }

      // API Users: Make sure you /requestcode above
      const authData = getIsTemporaryAuthCodeValidAndRemove(request.body.appId, request.body.code);
      if (!authData) {
        throw new AuthorizationInvalidError();
      }

      const requestId = crypto.randomUUID();
      const initChannel = `companionAuthorization:init:${requestId}`;

      let authorizationWindowClosed = false;

      // Create the authorization browser window.
      const authorizationWindow = new BrowserWindow({
        width: 640,
        height: 480,
        minimizable: false,
        maximizable: false,
        resizable: false,
        frame: false,
        titleBarStyle: "hidden",
        titleBarOverlay: {
          color: "#000000",
          symbolColor: "#BBBBBB",
          height: 36
        },
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          preload: path.join(__dirname, `../preload/windows/authorize-companion/preload.cjs`),
          additionalArguments: [requestId]
        }
      });

      ipcMain.handle(initChannel, event => {
        if (
          authorizationWindow.isDestroyed() ||
          event.sender !== authorizationWindow.webContents ||
          (authorizationWindow.webContents.mainFrame && event.senderFrame !== authorizationWindow.webContents.mainFrame)
        ) {
          throw new Error("Unauthorized");
        }
        return {
          appName: authData.appName,
          code: request.body.code
        };
      });

      authorizationWindows.push(authorizationWindow);

      try {
        authorizationWindow.loadURL(
          app.isPackaged ? "ytmd-app://authorize-companion" : ALL_WINDOWS_VITE_DEV_SERVER_URL + "/windows/authorize-companion/index.html"
        );
        authorizationWindow.show();
        authorizationWindow.flashFrame(true);

        authorizationWindow.webContents.setWindowOpenHandler(() => {
          return {
            action: "deny"
          };
        });

        authorizationWindow.webContents.on("will-navigate", event => {
          if (!app.isPackaged) if (event.url.startsWith("http://localhost")) return;

          event.preventDefault();
        });

        // Open the DevTools.
        if (!app.isPackaged) {
          authorizationWindow.webContents.openDevTools({
            mode: "detach"
          });
        }

        let promiseResolve: (value: boolean | PromiseLike<boolean>) => void;
        let promiseInterval: string | number | NodeJS.Timeout;

        const resultListener = (event: Electron.IpcMainEvent, authorized: boolean) => {
          if (event.sender !== authorizationWindow.webContents) return;

          clearInterval(promiseInterval);
          promiseResolve(authorized);
        };

        const closeListener = (event: Electron.IpcMainEvent | null) => {
          if (event && event.sender !== authorizationWindow.webContents) return;

          clearInterval(promiseInterval);
          promiseResolve(false);
        };

        const startTime = Date.now();
        const authorized = await new Promise<boolean>(resolve => {
          promiseResolve = resolve;
          promiseInterval = setInterval(() => {
            if (request.socket.destroyed) {
              clearInterval(promiseInterval);
              resolve(false);
            }

            if (Date.now() - startTime > 30 * 1000) {
              clearInterval(promiseInterval);
              resolve(false);
            }
          }, 250);

          ipcMain.once(`companionAuthorization:result:${requestId}`, resultListener);
          ipcMain.once(`companionWindow:close:${requestId}`, closeListener);
          authorizationWindow.once("closed", () => {
            authorizationWindowClosed = true;
            ipcMain.removeHandler(initChannel);
            closeListener(null);
          });
        });

        if (!authorizationWindowClosed) {
          authorizationWindow.removeAllListeners();
          authorizationWindow.close();
        }
        ipcMain.removeListener(`companionAuthorization:result:${requestId}`, resultListener);
        ipcMain.removeListener(`companionWindow:close:${requestId}`, closeListener);

        if (authorized) {
          const token = await createAuthTokenAsync(options.getService(ConfigStore), authData.appId, authData.appVersion, authData.appName);

          response.send({
            token
          });
          memoryStore.set("companionServerAuthWindowEnabled", false);
        } else {
          throw new AuthorizationDeniedError();
        }
      } finally {
        ipcMain.removeHandler(initChannel);
        const index = authorizationWindows.indexOf(authorizationWindow);
        if (index > -1) {
          authorizationWindows.splice(index, 1);
        }
      }
    }
  );

  fastify.get(
    "/playlists",
    {
      config: {
        // This endpoint sends a real API request to YTM which allows to fetch playlists.
        // API users: Please cache playlists, they are unlikely to change often. A websocket event will be emitted if a playlist is created or deleted
        rateLimit: {
          hook: "preHandler",
          max: 1,
          timeWindow: 1000 * 30,
          keyGenerator: request => {
            return request.authId || request.ip;
          }
        }
      },
      preHandler: async (request, response) => {
        return await isAuthValidMiddlewareAsync(options.getService(ConfigStore), request, response);
      }
    },
    async (request, response) => {
      const remoteControlApi = options.getService(ProtectedAPIManager).createOrGetAPI("RemoteControl");
      try {
        const getPlaylistsRes = await remoteControlApi.invokeMessage("getPlaylists");
        response.send(getPlaylistsRes[0]);
      } catch {
        throw new YouTubeMusicTimeOutError();
      }
    }
  );

  fastify.get(
    "/state",
    {
      config: {
        // API users: Please utilize the realtime websocket to get the state. Request this endpoint as necessary, such as initial state fetching.
        rateLimit: {
          hook: "preHandler",
          max: 1,
          timeWindow: 1000 * 5,
          keyGenerator: request => {
            return request.authId || request.ip;
          }
        }
      },
      preHandler: async (request, response) => {
        return await isAuthValidMiddlewareAsync(options.getService(ConfigStore), request, response);
      }
    },
    (request, response) => {
      const playerStateStore = options.getService(PlayerStateStore);
      response.send(transformPlayerState(playerStateStore.getState()));
    }
  );

  fastify.post<{ Body: APIV1CommandRequestBodyType }>(
    "/command",
    {
      config: {
        rateLimit: {
          hook: "preHandler",
          max: 2,
          timeWindow: 1000 * 1,
          keyGenerator: request => {
            return request.authId || request.ip;
          }
        }
      },
      schema: {
        body: APIV1CommandRequestBody
      },
      preHandler: async (request, response) => {
        return await isAuthValidMiddlewareAsync(options.getService(ConfigStore), request, response);
      }
    },
    (request, response) => {
      sendCommand(request.body);
      response.code(204).send();
    }
  );

  const playerStateStore = options.getService(PlayerStateStore);

  fastify.io.of("/api/v1/realtime").use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    const [validSession, tokenId] = await isAuthValidAsync(options.getService(ConfigStore), token);
    if (validSession) {
      socket.data.tokenId = tokenId;
      next();
    } else {
      next(new UnauthenticatedError());
    }
  });
  const stateStoreListener = (state: PlayerState) => {
    fastify.io.of("/api/v1/realtime").emit("state-update", transformPlayerState(state));
  };
  playerStateStore.on("state-changed", stateStoreListener);

  const progressChangedListener = () => {
    fastify.io.of("/api/v1/realtime").emit("state-update", transformPlayerState(playerStateStore.getState()));
  };
  playerStateStore.on("progress-changed", progressChangedListener);

  const createPlaylistObservedListener = (playlist: Playlist) => {
    fastify.io.of("/api/v1/realtime").emit("playlist-created", playlist);
  };
  playerStateStore.on("playlist-created", createPlaylistObservedListener);

  const deletePlaylistObservedListener = (playlistId: string) => {
    fastify.io.of("/api/v1/realtime").emit("playlist-deleted", playlistId);
  };
  playerStateStore.on("playlist-deleted", deletePlaylistObservedListener);

  fastify.addHook("onClose", () => {
    // This should normally close on its own but we'll make sure it's closed out
    fastify.io.close();
    playerStateStore.off("state-changed", stateStoreListener);
    playerStateStore.off("progress-changed", progressChangedListener);
    playerStateStore.off("playlist-created", createPlaylistObservedListener);
    playerStateStore.off("playlist-deleted", deletePlaylistObservedListener);
  });
};

export default CompanionServerAPIv1;
