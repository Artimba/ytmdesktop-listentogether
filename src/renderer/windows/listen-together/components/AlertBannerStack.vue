<script setup lang="ts">
import { computed } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";
import { dispatchCommand, formatDuration } from "../utils";

const props = defineProps<{
  room: ListenTogetherActiveRoomUIState;
  hostGraceRemainingSec: number | null;
}>();

const emit = defineEmits<{
  leaveClick: [];
}>();

const canAddSongs = computed(
  () => props.room.isHost || props.room.role === "dj",
);

const selfMember = computed(
  () =>
    props.room.members.find((m) => m.peerId === props.room.selfPeerId) ?? null,
);

const selfInAd = computed(() => selfMember.value?.status === "in-ad");

const hostDisplayName = computed(
  () =>
    props.room.members.find((m) => m.role === "admin")?.displayName ?? "Host",
);

const waitingAdNames = computed(() => {
  const names =
    props.room.anchor?.waitingOnAds.map((w) => w.displayName).filter(Boolean) ??
    [];
  return names.join(", ");
});

const localSubjectLabel = computed(() => {
  if (props.room.localTrack) {
    return props.room.localTrack.author
      ? `${props.room.localTrack.title} — ${props.room.localTrack.author}`
      : props.room.localTrack.title;
  }
  if (props.room.localPlaylist) {
    return props.room.localPlaylist.title;
  }
  return "Playing your own music";
});

type AlertBanner = {
  kind:
    | "audio-blocked"
    | "reconnecting"
    | "host-disconnected"
    | "paused-for-ad"
    | "ad-catchup"
    | "minority-unavailable"
    | "clicked-candidate"
    | "notice";
  icon: string;
  text: string;
  subtext?: string;
  danger?: boolean;
};

const alertBanner = computed<AlertBanner | null>(() => {
  if (props.room.audioBlocked && props.room.listeningMode !== "local") {
    return {
      kind: "audio-blocked",
      icon: "volume_off",
      text: "Audio paused — click Enable Audio to start",
      danger: true,
    };
  }
  if (props.room.syncStatus === "reconnecting") {
    return {
      kind: "reconnecting",
      icon: "wifi_off",
      text: "Connection lost — reconnecting…",
      danger: true,
    };
  }
  if (props.room.syncStatus === "host-disconnected") {
    return {
      kind: "host-disconnected",
      icon: "person_off",
      text: `Host disconnected — waiting for ${hostDisplayName.value}…`,
      subtext:
        props.hostGraceRemainingSec != null && props.hostGraceRemainingSec > 0
          ? `${formatDuration(props.hostGraceRemainingSec)} remaining before room closes`
          : undefined,
      danger: true,
    };
  }
  if (
    props.room.listeningMode !== "local" &&
    (props.room.syncStatus === "paused-for-ad" || props.room.anchor?.pausedForAd)
  ) {
    if (selfInAd.value) {
      return {
        kind: "paused-for-ad",
        icon: "hourglass_top",
        text: "Ad playing — friends are paused for you",
      };
    }
    return {
      kind: "paused-for-ad",
      icon: "hourglass_top",
      text: waitingAdNames.value
        ? `Waiting for ${waitingAdNames.value}'s ad…`
        : "Waiting for friend's ad…",
      subtext: "Music resumes automatically",
    };
  }
  if (props.room.listeningMode !== "local" && selfInAd.value) {
    if (
      props.room.syncStatus === "starting" ||
      selfMember.value?.status === "catching-up" ||
      props.room.anchor?.desiredState === "LOADING_BARRIER"
    ) {
      return {
        kind: "ad-catchup",
        icon: "hourglass_top",
        text: "Playing ad — you'll jump to the room's track next",
      };
    }
    return {
      kind: "paused-for-ad",
      icon: "hourglass_top",
      text: "Room kept playing — you'll jump back in after your ad",
    };
  }
  if (
    props.room.listeningMode !== "local" &&
    props.room.minorityUnavailable
  ) {
    return {
      kind: "minority-unavailable",
      icon: "block",
      text: "This track isn't available for you — waiting for next song",
    };
  }
  if (
    props.room.listeningMode !== "local" &&
    props.room.clickedCandidate &&
    canAddSongs.value
  ) {
    return {
      kind: "clicked-candidate",
      icon: "playlist_add",
      text: `Add '${props.room.clickedCandidate.title}' to Room Queue?`,
    };
  }
  if (props.room.noticeBanner) {
    return {
      kind: "notice",
      icon: "info",
      text: props.room.noticeBanner,
    };
  }
  return null;
});
</script>

<template>
  <Transition name="lt-tune-fade">
    <section
      v-if="room.listeningMode === 'local'"
      class="lt-local-bar"
      data-testid="lt-local-bar"
    >
      <div class="lt-local-top">
        <span class="material-symbols-outlined lt-local-icon">headphones</span>
        <div class="lt-local-copy">
          <div class="lt-local-title">Listening Locally</div>
          <div class="lt-local-subject">{{ localSubjectLabel }}</div>
        </div>
      </div>
    </section>
  </Transition>

  <div
    v-if="alertBanner"
    class="lt-alert-slot"
    :class="{ 'lt-alert-danger': alertBanner.danger }"
  >
    <div class="lt-alert-row">
      <span class="material-symbols-outlined lt-alert-icon">
        {{ alertBanner.icon }}
      </span>
      <div class="lt-alert-copy">
        <div class="lt-alert-text">{{ alertBanner.text }}</div>
        <div v-if="alertBanner.subtext" class="lt-alert-sub">
          {{ alertBanner.subtext }}
        </div>
      </div>
      <button
        v-if="alertBanner.kind === 'notice'"
        type="button"
        class="lt-icon-btn lt-alert-close"
        title="Dismiss"
        @click="dispatchCommand({ type: 'dismissNotice' })"
      >
        <span class="material-symbols-outlined">close</span>
      </button>
    </div>

    <div
      v-if="
        alertBanner.kind === 'audio-blocked' ||
        alertBanner.kind === 'reconnecting' ||
        alertBanner.kind === 'host-disconnected' ||
        (alertBanner.kind === 'paused-for-ad' && !selfInAd && room.isHost) ||
        alertBanner.kind === 'clicked-candidate'
      "
      class="lt-alert-actions"
    >
      <button
        v-if="alertBanner.kind === 'audio-blocked'"
        type="button"
        class="lt-btn lt-btn-primary lt-btn-sm"
        @click="dispatchCommand({ type: 'enableAudio' })"
      >
        Enable Audio
      </button>

      <template v-if="alertBanner.kind === 'reconnecting'">
        <button
          type="button"
          class="lt-btn lt-btn-sm"
          @click="dispatchCommand({ type: 'reconnectNow' })"
        >
          Retry Now
        </button>
        <button
          type="button"
          class="lt-btn lt-btn-sm"
          @click="emit('leaveClick')"
        >
          Leave
        </button>
      </template>

      <button
        v-if="alertBanner.kind === 'host-disconnected'"
        type="button"
        class="lt-btn lt-btn-sm"
        @click="emit('leaveClick')"
      >
        Leave
      </button>

      <button
        v-if="alertBanner.kind === 'paused-for-ad' && !selfInAd && room.isHost"
        type="button"
        class="lt-btn lt-btn-sm"
        @click="dispatchCommand({ type: 'forceResumeFromAd' })"
      >
        Skip Wait
      </button>

      <template v-if="alertBanner.kind === 'clicked-candidate'">
        <button
          type="button"
          class="lt-btn lt-btn-primary lt-btn-sm"
          @click="dispatchCommand({ type: 'acceptClickedCandidate' })"
        >
          + Queue
        </button>
        <button
          type="button"
          class="lt-btn lt-btn-sm"
          @click="dispatchCommand({ type: 'dismissClickedCandidate' })"
        >
          Dismiss
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.lt-local-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid #2a2210;
  background-color: #161209;
  border-left: 3px solid #ffb300;
  flex-shrink: 0;
}

.lt-local-top {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.lt-local-icon {
  color: #ffb300;
  margin-top: 1px;
}

.lt-local-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lt-local-title {
  font-size: 12px;
  font-weight: 600;
  color: #ffd54f;
}

.lt-local-subject {
  font-size: 12px;
  font-weight: 500;
  color: #eeeeee;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-tune-fade-enter-active,
.lt-tune-fade-leave-active {
  transition: opacity 0.22s ease, transform 0.22s ease;
}

.lt-tune-fade-enter-from,
.lt-tune-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

.lt-alert-slot {
  border-bottom: 1px solid #212121;
  background-color: #212121;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}

.lt-alert-danger {
  border-left: 3px solid #f44336;
  background-color: #111111;
}

.lt-alert-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.lt-alert-icon {
  color: #bbbbbb;
  margin-top: 1px;
}

.lt-alert-danger .lt-alert-icon {
  color: #f44336;
}

.lt-alert-copy {
  flex: 1;
  min-width: 0;
}

.lt-alert-text {
  font-size: 12px;
  font-weight: 500;
  color: #eeeeee;
  word-break: break-word;
}

.lt-alert-sub {
  font-size: 11px;
  color: #969696;
}

.lt-alert-close {
  width: 22px;
  height: 22px;
}

.lt-alert-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
</style>
