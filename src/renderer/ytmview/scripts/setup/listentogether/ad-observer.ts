import {
  defaultConsoleLogger,
  type AdObserver,
  type AdObserverOptions,
} from "./types";

export const AD_END_DEBOUNCE_MS = 750;

/**
 * Tracks `adPlaying` transitions with a 750 ms `true -> false` debounce so multi-ad pods
 * cancel the pending completion timer when a second ad begins.
 */
export function createAdObserver(options: AdObserverOptions): AdObserver {
  const debounceMs = options.debounceMs ?? AD_END_DEBOUNCE_MS;
  const timers = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const logger = options.logger ?? defaultConsoleLogger;

  let latestAdPlaying = false;
  let inAdBreak = false;
  let endTimer: ReturnType<typeof setTimeout> | null = null;

  function clearEndTimer(): void {
    if (endTimer !== null) {
      timers.clearTimeout(endTimer);
      endTimer = null;
    }
  }

  return {
    onAdStateUpdate(adPlaying: boolean): void {
      const normalized = Boolean(adPlaying);
      latestAdPlaying = normalized;

      if (normalized) {
        if (endTimer !== null) {
          clearEndTimer();
          logger.debug?.(
            "[ListenTogether][YTMView] Cancelled ad-end debounce timer for subsequent ad",
            { debounceMs },
          );
        }
        if (!inAdBreak) {
          inAdBreak = true;
          logger.info?.("[ListenTogether][YTMView] Ad break started");
          options.onAdStarted();
        }
        return;
      }

      if (inAdBreak && endTimer === null) {
        logger.debug?.(
          "[ListenTogether][YTMView] Started ad-end debounce timer",
          { debounceMs },
        );
        endTimer = timers.setTimeout(() => {
          endTimer = null;
          if (latestAdPlaying) return;
          inAdBreak = false;
          logger.info?.(
            "[ListenTogether][YTMView] Ad break ended after debounce",
            { debounceMs },
          );
          options.onAdBreakEnded();
        }, debounceMs);
      }
    },

    isInAdBreak(): boolean {
      return inAdBreak;
    },

    reset(): void {
      clearEndTimer();
      latestAdPlaying = false;
      inAdBreak = false;
    },
  };
}
