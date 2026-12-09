<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";
import AlertBannerStack from "./components/AlertBannerStack.vue";
import MembersDrawer from "./components/MembersDrawer.vue";
import NowPlayingCard from "./components/NowPlayingCard.vue";
import QueuePanel from "./components/QueuePanel.vue";
import RoomHeader from "./components/RoomHeader.vue";
import { useOverlayManager } from "./composables/useOverlayManager";
import { useRemoteClock } from "./composables/useRemoteClock";
import { dispatchCommand } from "./utils";

const props = defineProps<{
  room: ListenTogetherActiveRoomUIState;
}>();

const emit = defineEmits<{
  openSettings: [];
}>();

const songInput = ref("");
const addError = ref<string | null>(null);
const addingSong = ref(false);
const leaving = ref(false);
const shuffleFeedback = ref(false);
let shuffleFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
const nowPlayingRef = ref<InstanceType<typeof NowPlayingCard> | null>(null);

const {
  remoteElapsedSec,
  remoteProgressPct,
  hostGraceRemainingSec,
  rateLimitRemainingSec,
} = useRemoteClock(() => props.room);

const {
  invitePopoverOpen,
  openMenuPeerId,
  showAddForm,
  confirmLeave,
  leaveMenuOpen,
  queueMenuOpen,
  skipMenuOpen,
  closeAddForm,
  closeInlineOverlays,
  toggleQueueMenu,
  toggleSkipMenu,
  toggleMemberMenu,
} = useOverlayManager(
  () => props.room,
  () => {
    addError.value = null;
  },
);

defineExpose({ closeInlineOverlays });

onUnmounted(() => {
  if (shuffleFeedbackTimer) {
    clearTimeout(shuffleFeedbackTimer);
    shuffleFeedbackTimer = null;
  }
});

const isAddDisabled = computed(
  () => rateLimitRemainingSec.value > 0 || props.room.rateLimitReason !== null,
);

const addButtonLabel = computed(() => {
  if (props.room.rateLimitReason) {
    return props.room.rateLimitReason;
  }
  if (rateLimitRemainingSec.value > 0) {
    return `Wait ${rateLimitRemainingSec.value}s`;
  }
  return "Add song";
});

function openAddSongForm() {
  if (isAddDisabled.value) return;
  showAddForm.value = !showAddForm.value;
  addError.value = null;
  if (showAddForm.value) {
    void nextTick(() => {
      nowPlayingRef.value?.focusAddInput();
    });
  }
}

async function handleSubmitSong() {
  const input = songInput.value.trim();
  if (!input) {
    addError.value = "Paste a YouTube Music link first.";
    return;
  }
  addingSong.value = true;
  addError.value = null;
  try {
    const res = await dispatchCommand({ type: "addSongByUrlOrId", input });
    if (res.ok) {
      songInput.value = "";
      showAddForm.value = false;
    } else {
      addError.value = res.error;
    }
  } finally {
    addingSong.value = false;
  }
}

function handleShuffleQueue(scope: "all" | "own") {
  queueMenuOpen.value = false;
  void dispatchCommand({ type: "shuffleQueue", scope });
  shuffleFeedback.value = true;
  if (shuffleFeedbackTimer) clearTimeout(shuffleFeedbackTimer);
  shuffleFeedbackTimer = setTimeout(() => {
    shuffleFeedback.value = false;
    shuffleFeedbackTimer = null;
  }, 600);
}

async function handleLeaveClick() {
  if (leaving.value) return;
  leaving.value = true;
  leaveMenuOpen.value = false;
  try {
    await dispatchCommand({ type: "leaveRoom", endForAll: false });
  } finally {
    leaving.value = false;
  }
}

function handleEndForAllClick() {
  if (!props.room.isHost) return;
  leaveMenuOpen.value = false;
  confirmLeave.value = true;
}

async function handleConfirmHostLeave() {
  confirmLeave.value = false;
  await dispatchCommand({ type: "leaveRoom", endForAll: true });
}
</script>

<template>
  <div class="lt-room">
    <RoomHeader
      :room="room"
      :invite-popover-open="invitePopoverOpen"
      @toggle-invite-popover="invitePopoverOpen = !invitePopoverOpen"
      @close-invite-popover="invitePopoverOpen = false"
      @open-settings="emit('openSettings')"
    />

    <AlertBannerStack
      :room="room"
      :host-grace-remaining-sec="hostGraceRemainingSec"
      @leave-click="handleLeaveClick"
    />

    <NowPlayingCard
      ref="nowPlayingRef"
      :room="room"
      :remote-elapsed-sec="remoteElapsedSec"
      :remote-progress-pct="remoteProgressPct"
      :skip-menu-open="skipMenuOpen"
      :queue-menu-open="queueMenuOpen"
      :show-add-form="showAddForm"
      :song-input="songInput"
      :add-error="addError"
      :adding-song="addingSong"
      :is-add-disabled="isAddDisabled"
      :add-button-label="addButtonLabel"
      :shuffle-feedback="shuffleFeedback"
      @toggle-skip-menu="toggleSkipMenu"
      @close-skip-menu="skipMenuOpen = false"
      @toggle-queue-menu="toggleQueueMenu"
      @close-queue-menu="queueMenuOpen = false"
      @shuffle-queue="handleShuffleQueue"
      @open-add-song="openAddSongForm"
      @close-add-song="closeAddForm"
      @submit-song="handleSubmitSong"
      @update:song-input="songInput = $event"
    />

    <QueuePanel
      :room="room"
      :queue-menu-open="queueMenuOpen"
      :is-add-disabled="isAddDisabled"
      :add-button-label="addButtonLabel"
      :shuffle-feedback="shuffleFeedback"
      @toggle-queue-menu="toggleQueueMenu"
      @close-queue-menu="queueMenuOpen = false"
      @shuffle-queue="handleShuffleQueue"
      @open-add-song="openAddSongForm"
    />

    <MembersDrawer
      :room="room"
      :confirm-leave="confirmLeave"
      :leave-menu-open="leaveMenuOpen"
      :leaving="leaving"
      :open-menu-peer-id="openMenuPeerId"
      @leave-click="handleLeaveClick"
      @toggle-leave-menu="leaveMenuOpen = !leaveMenuOpen"
      @end-for-all-click="handleEndForAllClick"
      @confirm-host-leave="handleConfirmHostLeave"
      @cancel-confirm-leave="confirmLeave = false"
      @toggle-member-menu="toggleMemberMenu"
      @close-member-menu="openMenuPeerId = null"
    />
  </div>
</template>

<style scoped>
.lt-room {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
</style>
