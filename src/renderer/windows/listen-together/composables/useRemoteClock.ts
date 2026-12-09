import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";

/**
 * Tracks a synchronized wall-clock ticker for remote track progress,
 * host-disconnect grace countdowns, and rate-limit cooldowns.
 */
export function useRemoteClock(
  getRoom: () => ListenTogetherActiveRoomUIState,
) {
  const nowWallMs = ref(Date.now());
  let timer: ReturnType<typeof setInterval> | null = null;

  onMounted(() => {
    timer = setInterval(() => {
      nowWallMs.value = Date.now();
    }, 500);
  });

  onUnmounted(() => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  });

  watch(
    () => {
      const room = getRoom();
      return [
        room.remotePositionSec,
        room.remotePositionCapturedAtMs,
        room.remotePositionAdvancing,
        room.hostGraceDeadlineMs,
        room.rateLimitUntilMs,
      ] as const;
    },
    () => {
      nowWallMs.value = Date.now();
    },
  );

  const remoteElapsedSec = computed(() => {
    const room = getRoom();
    const track = room.currentTrack;
    if (!track) return 0;
    const base = room.remotePositionSec ?? 0;
    const deltaSec = room.remotePositionAdvancing
      ? Math.max(0, (nowWallMs.value - room.remotePositionCapturedAtMs) / 1000)
      : 0;
    return Math.max(0, Math.min(track.durationSec, base + deltaSec));
  });

  const remoteProgressPct = computed(() => {
    const dur = getRoom().currentTrack?.durationSec ?? 0;
    if (dur <= 0) return 0;
    return Math.max(0, Math.min(100, (remoteElapsedSec.value / dur) * 100));
  });

  const hostGraceRemainingSec = computed<number | null>(() => {
    const room = getRoom();
    if (typeof room.hostGraceDeadlineMs === "number") {
      const remainingMs = Math.max(0, room.hostGraceDeadlineMs - nowWallMs.value);
      return Math.ceil(remainingMs / 1000);
    }
    return null;
  });

  const rateLimitRemainingSec = computed<number>(() => {
    const room = getRoom();
    if (typeof room.rateLimitUntilMs === "number") {
      const remainingMs = Math.max(0, room.rateLimitUntilMs - nowWallMs.value);
      return Math.ceil(remainingMs / 1000);
    }
    return 0;
  });

  return {
    nowWallMs,
    remoteElapsedSec,
    remoteProgressPct,
    hostGraceRemainingSec,
    rateLimitRemainingSec,
  };
}
