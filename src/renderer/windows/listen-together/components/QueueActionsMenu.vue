<script setup lang="ts">
import { computed } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";
import { dispatchCommand } from "../utils";

const props = defineProps<{
  room: ListenTogetherActiveRoomUIState;
  queueMenuOpen: boolean;
  isAddDisabled: boolean;
  addButtonLabel: string;
  shuffleFeedback: boolean;
}>();

const emit = defineEmits<{
  toggleQueueMenu: [];
  closeQueueMenu: [];
  shuffleQueue: [scope: "all" | "own"];
  openAddSong: [];
}>();

const canAddSongs = computed(
  () => props.room.isHost || props.room.role === "dj",
);

const ownQueuedTrackCount = computed(
  () =>
    props.room.queue.filter((t) => t.addedBy === props.room.selfPeerId)
      .length,
);

function handleClearQueue() {
  emit("closeQueueMenu");
  void dispatchCommand({ type: "clearQueue" });
}
</script>

<template>
  <div
    v-if="
      (canAddSongs && ownQueuedTrackCount >= 2) ||
      (room.isHost && room.queue.length > 0)
    "
    class="lt-split-queue-wrap"
  >
    <div class="lt-split-btn">
      <button
        type="button"
        class="lt-btn lt-btn-sm lt-queue-icon-btn"
        :class="{
          'is-split-main': room.isHost,
          'is-action-flash': shuffleFeedback,
        }"
        :disabled="ownQueuedTrackCount < 2"
        :title="
          ownQueuedTrackCount >= 2
            ? 'Shuffle my songs'
            : 'Add 2+ songs to shuffle yours'
        "
        data-testid="lt-shuffle-own-btn"
        @click="emit('shuffleQueue', 'own')"
      >
        <span class="material-symbols-outlined">
          {{ shuffleFeedback ? "check" : "shuffle" }}
        </span>
      </button>
      <button
        v-if="room.isHost"
        type="button"
        class="lt-btn lt-btn-sm lt-queue-icon-btn is-split-arrow"
        title="Host queue actions"
        data-testid="lt-queue-split-btn"
        @click.stop="emit('toggleQueueMenu')"
      >
        <span class="material-symbols-outlined">expand_more</span>
      </button>
    </div>
    <div
      v-if="room.isHost && queueMenuOpen"
      class="lt-queue-menu"
      data-testid="lt-queue-menu"
    >
      <button
        v-if="room.queue.length >= 2"
        type="button"
        class="lt-menu-item"
        data-testid="lt-shuffle-queue-btn"
        @click="emit('shuffleQueue', 'all')"
      >
        Shuffle entire queue
      </button>
      <button
        v-if="room.queue.length > 0"
        type="button"
        class="lt-menu-item lt-menu-danger"
        data-testid="lt-clear-queue-btn"
        @click="handleClearQueue"
      >
        Clear queue
      </button>
    </div>
  </div>

  <button
    v-if="canAddSongs"
    type="button"
    class="lt-btn lt-btn-sm lt-queue-icon-btn"
    :disabled="isAddDisabled"
    :title="addButtonLabel"
    :aria-label="addButtonLabel"
    data-testid="lt-add-song-btn"
    @click="emit('openAddSong')"
  >
    <span class="material-symbols-outlined">add</span>
  </button>
</template>

<style scoped>
.lt-split-queue-wrap {
  position: relative;
  display: inline-flex;
}

.lt-queue-icon-btn {
  padding: 0 7px;
  min-height: 26px;
  color: #cccccc;
  border-color: #2c2c2c;
  background-color: transparent;
}

.lt-queue-icon-btn .material-symbols-outlined {
  font-size: 16px;
}

.lt-queue-icon-btn.is-split-main {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  border-right: none;
}

.lt-queue-icon-btn.is-split-arrow {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  padding: 0 4px;
}

.lt-queue-icon-btn.is-split-arrow .material-symbols-outlined {
  font-size: 14px;
}

.lt-queue-icon-btn.is-action-flash {
  color: #4caf50;
  border-color: rgba(76, 175, 80, 0.5);
  background-color: rgba(76, 175, 80, 0.14);
}

.lt-queue-menu {
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  min-width: 156px;
  background: #161616;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  padding: 4px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
  z-index: 20;
}
</style>
