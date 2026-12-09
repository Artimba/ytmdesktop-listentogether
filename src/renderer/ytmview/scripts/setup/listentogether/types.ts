import type protectedapimanager from "../../protectedapimanager";
import type ytmhook from "../../ytmhook";

export type LoadExactVideoParams = {
  videoId: string;
  startPosSec?: number;
  pausedForBarrier?: boolean;
};

export type SyncPlaybackParams = {
  action: "play" | "pause" | "seek";
  posSec?: number;
};

export type ListeningMode = "room" | "local";

export type SetSessionLockParams = {
  locked: boolean;
  isHost?: boolean;
  canAddSongs?: boolean;
  currentRoomVideoId?: string | null;
  listeningMode?: ListeningMode;
};

export type QuickAddTarget =
  | { kind: "track"; videoId: string }
  | { kind: "playlist"; playlistId: string };

export type ListenTogetherResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

export interface AdObserverTimers {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface SetupLogger {
  debug?(message: string, context?: Record<string, unknown>): void;
  info?(message: string, context?: Record<string, unknown>): void;
  warn?(message: string, context?: Record<string, unknown>): void;
  error?(message: string, context?: Record<string, unknown>): void;
}

export interface AdObserverOptions {
  debounceMs?: number;
  timers?: AdObserverTimers;
  logger?: SetupLogger;
  onAdStarted: () => void;
  onAdBreakEnded: () => void;
}

export interface AdObserver {
  onAdStateUpdate(adPlaying: boolean): void;
  isInAdBreak(): boolean;
  reset(): void;
}

export interface SetupListenTogetherDeps {
  listenTogetherApi?: ReturnType<typeof protectedapimanager.createOrGetAPI>;
  ytmStore?: typeof ytmhook.ytmStateStore.store;
  ytmPlayerController?: typeof ytmhook.ytmPlayerController;
  windowObj?: {
    addEventListener: Window["addEventListener"];
    removeEventListener?: Window["removeEventListener"];
    ytcfg?: unknown;
    location?: { href?: string };
  };
  documentObj?: {
    querySelector: Document["querySelector"];
    querySelectorAll: Document["querySelectorAll"];
    createElement?: Document["createElement"];
    createElementNS?: Document["createElementNS"];
    head?: { appendChild?: (node: any) => any };
    body?: any;
  };
  fetchFn?: typeof fetch;
  mediaSession?: Pick<MediaSession, "setActionHandler"> | null;
  mediaElementProto?: {
    play: (...args: any[]) => any;
  } | null;
  timers?: AdObserverTimers;
  logger?: SetupLogger;
  forwardViewLogs?: boolean;
}

export interface LockState {
  locked: boolean;
  isHost: boolean;
  canAddSongs: boolean;
  currentRoomVideoId: string | null;
  listeningMode: ListeningMode;
}

export const defaultConsoleLogger: Required<SetupLogger> = {
  debug: (message, context) => {
    if (context !== undefined) console.debug(message, context);
    else console.debug(message);
  },
  info: (message, context) => {
    if (context !== undefined) console.info(message, context);
    else console.info(message);
  },
  warn: (message, context) => {
    if (context !== undefined) console.warn(message, context);
    else console.warn(message);
  },
  error: (message, context) => {
    if (context !== undefined) console.error(message, context);
    else console.error(message);
  },
};

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "UNKNOWN_ERROR";
}
