<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";
import TrackThumbnail from "../TrackThumbnail.vue";
import { dispatchCommand, trackThumbSrc } from "../utils";
import QueueActionsMenu from "./QueueActionsMenu.vue";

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

const historyOpen = ref(true);
const queueSectionEl = ref<HTMLElement | null>(null);
const queueHeaderEl = ref<HTMLElement | null>(null);
const queueListEl = ref<HTMLElement | null>(null);
const draggedEntryId = ref<string | null>(null);
const dragOverEntryId = ref<string | null>(null);

const canAddSongs = computed(
  () => props.room.isHost || props.room.role === "dj",
);

async function scrollToActiveQueue(behavior: ScrollBehavior = "auto") {
  await nextTick();
  const container = queueSectionEl.value;
  const list = queueListEl.value;
  if (!container || !list) return;
  const isStickyHeader =
    queueHeaderEl.value?.classList.contains("lt-queue-header") ?? false;
  const headerHeight = isStickyHeader
    ? (queueHeaderEl.value?.offsetHeight ?? 0) + 4
    : 8;
  const targetTop = Math.max(0, list.offsetTop - headerHeight);
  if (typeof container.scrollTo === "function") {
    container.scrollTo({ top: targetTop, behavior });
  } else {
    container.scrollTop = targetTop;
  }
}

watch(
  () => props.room.currentTrack?.entryId,
  (nextId, prevId) => {
    if (nextId && nextId !== prevId && !historyOpen.value) {
      void scrollToActiveQueue("smooth");
    }
  },
);

onMounted(() => {
  if (props.room.history.length > 0 && props.room.queue.length > 0) {
    void scrollToActiveQueue("auto");
  }
});

async function handleAddFromHistory(videoId: string) {
  if (!canAddSongs.value || props.isAddDisabled) return;
  await dispatchCommand({ type: "addSongByUrlOrId", input: videoId });
}

function handleQueueRowClick(entryId: string) {
  if (!props.room.isHost) return;
  void dispatchCommand({ type: "jumpToTrack", target: "queue", entryId });
}

function handleHistoryRowClick(entryId: string) {
  if (!props.room.isHost) return;
  void dispatchCommand({ type: "jumpToTrack", target: "history", entryId });
}

function handleDragStart(event: DragEvent, entryId: string) {
  if (!props.room.isHost) return;
  draggedEntryId.value = entryId;
  dragOverEntryId.value = null;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", entryId);
  }
}

function handleDragOver(entryId: string) {
  if (!props.room.isHost || !draggedEntryId.value) return;
  dragOverEntryId.value = entryId;
}

function handleDragLeave(entryId: string) {
  if (dragOverEntryId.value === entryId) {
    dragOverEntryId.value = null;
  }
}

function handleDrop(event: DragEvent, targetIndex: number) {
  if (!props.room.isHost) return;
  const entryId =
    draggedEntryId.value || event.dataTransfer?.getData("text/plain") || "";
  draggedEntryId.value = null;
  dragOverEntryId.value = null;
  if (!entryId) return;
  void dispatchCommand({ type: "reorderQueue", entryId, targetIndex });
}

function handleDragEnd() {
  draggedEntryId.value = null;
  dragOverEntryId.value = null;
}
</script>

<template>
  <section ref="queueSectionEl" class="lt-queue-section lt-scroll">
    <div
      v-if="room.currentTrack && room.listeningMode !== 'local'"
      ref="queueHeaderEl"
      class="lt-queue-caption-row"
    >
      <span class="lt-queue-title">UP NEXT</span>
      <span class="lt-queue-count-caption lt-tabular">
        {{
          !canAddSongs
            ? "Listeners can't add songs"
            : `${room.queue.length} ${room.queue.length === 1 ? "song" : "songs"}`
        }}
      </span>
    </div>

    <div v-else ref="queueHeaderEl" class="lt-queue-header">
      <span class="lt-queue-title">ROOM QUEUE ({{ room.queue.length }})</span>

      <div class="lt-queue-actions">
        <QueueActionsMenu
          :room="room"
          :queue-menu-open="queueMenuOpen"
          :is-add-disabled="isAddDisabled"
          :add-button-label="addButtonLabel"
          :shuffle-feedback="shuffleFeedback"
          @toggle-queue-menu="emit('toggleQueueMenu')"
          @close-queue-menu="emit('closeQueueMenu')"
          @shuffle-queue="(scope) => emit('shuffleQueue', scope)"
          @open-add-song="emit('openAddSong')"
        />
        <span v-if="!canAddSongs" class="lt-listener-hint">
          Listeners can't add songs
        </span>
      </div>
    </div>

    <div
      v-if="room.history.length > 0"
      class="lt-history-list"
      data-testid="lt-history-list"
    >
      <button
        type="button"
        class="lt-history-toggle"
        :aria-expanded="historyOpen"
        data-testid="lt-history-toggle"
        @click="historyOpen = !historyOpen"
      >
        <span class="material-symbols-outlined">
          {{ historyOpen ? "expand_more" : "chevron_right" }}
        </span>
        <span class="lt-history-caption">
          PREVIOUSLY PLAYED ({{ room.history.length }})
        </span>
      </button>
      <template v-if="historyOpen">
        <div
          v-for="track in room.history"
          :key="`hist:${track.entryId}`"
          class="lt-queue-row lt-history-row"
          :class="{ 'is-clickable': room.isHost }"
          :role="room.isHost ? 'button' : undefined"
          :tabindex="room.isHost ? 0 : undefined"
          :aria-label="
            room.isHost ? `Play '${track.title}' again` : undefined
          "
          :data-entry-id="track.entryId"
          :title="room.isHost ? `Play '${track.title}' again` : undefined"
          data-testid="lt-history-row"
          @click="handleHistoryRowClick(track.entryId)"
          @keydown.enter.self="handleHistoryRowClick(track.entryId)"
          @keydown.space.self.prevent="handleHistoryRowClick(track.entryId)"
        >
          <span class="lt-queue-index lt-history-icon">
            <span class="material-symbols-outlined">history</span>
          </span>

          <TrackThumbnail :src="trackThumbSrc(track)" size="md" />

          <div class="lt-queue-meta">
            <div class="lt-queue-track-title">
              <span class="lt-queue-title-text">{{ track.title }}</span>
            </div>
            <div class="lt-queue-track-sub-row">
              <span class="lt-queue-artist">
                {{ track.author || "Unknown artist" }}
              </span>
              <span class="lt-queue-added-by">
                {{
                  track.source === "autoplay"
                    ? "Autoplay"
                    : `by ${track.addedBy === room.selfPeerId ? "You" : track.addedByName}`
                }}
              </span>
            </div>
          </div>

          <button
            type="button"
            class="lt-icon-btn lt-history-add-btn"
            title="Add to your playlist"
            data-testid="lt-history-add-to-playlist-btn"
            @click.stop="
              dispatchCommand({
                type: 'openAddToPlaylist',
                videoId: track.videoId,
              })
            "
          >
            <span class="material-symbols-outlined">playlist_add</span>
          </button>
          <button
            v-if="canAddSongs"
            type="button"
            class="lt-icon-btn lt-history-add-btn"
            :disabled="isAddDisabled"
            title="Add to room queue"
            data-testid="lt-history-add-btn"
            @click.stop="handleAddFromHistory(track.videoId)"
          >
            <span class="material-symbols-outlined">add</span>
          </button>
        </div>
      </template>
    </div>

    <div
      v-if="room.queue.length > 0"
      ref="queueListEl"
      class="lt-queue-list"
      data-testid="lt-queue-list"
    >
      <div
        v-for="(track, index) in room.queue"
        :key="track.entryId"
        class="lt-queue-row"
        :class="{
          'is-pinned': track.pinned,
          'is-clickable': room.isHost,
          'is-dragging': draggedEntryId === track.entryId,
          'is-drag-over':
            dragOverEntryId === track.entryId &&
            draggedEntryId !== track.entryId,
        }"
        :draggable="room.isHost"
        :role="room.isHost ? 'button' : undefined"
        :tabindex="room.isHost ? 0 : undefined"
        :aria-label="room.isHost ? `Play '${track.title}'` : undefined"
        :data-entry-id="track.entryId"
        :title="
          room.isHost
            ? `Click to play '${track.title}' or drag to reorder`
            : undefined
        "
        data-testid="lt-queue-row"
        @click="handleQueueRowClick(track.entryId)"
        @keydown.enter.self="handleQueueRowClick(track.entryId)"
        @keydown.space.self.prevent="handleQueueRowClick(track.entryId)"
        @dragstart="handleDragStart($event, track.entryId)"
        @dragover.prevent="handleDragOver(track.entryId)"
        @dragleave="handleDragLeave(track.entryId)"
        @drop.prevent="handleDrop($event, index)"
        @dragend="handleDragEnd"
      >
        <span
          v-if="room.isHost"
          class="lt-drag-handle"
          title="Drag to reorder"
          data-testid="lt-drag-handle"
        >
          <span class="material-symbols-outlined">drag_indicator</span>
        </span>
        <span class="lt-queue-index lt-tabular">{{ index + 1 }}</span>

        <TrackThumbnail :src="trackThumbSrc(track)" />

        <div class="lt-queue-meta">
          <div class="lt-queue-track-title">
            <span class="lt-queue-title-text">{{ track.title }}</span>
          </div>
          <div class="lt-queue-track-sub-row">
            <span class="lt-queue-artist">
              {{ track.author || "Unknown artist" }}
            </span>
            <span class="lt-queue-added-by">
              by
              {{
                track.addedBy === room.selfPeerId ? "You" : track.addedByName
              }}
            </span>
          </div>
        </div>

        <div class="lt-queue-row-actions">
          <button
            type="button"
            class="lt-icon-btn lt-row-btn"
            title="Add to your playlist"
            data-testid="lt-add-to-playlist-btn"
            @click.stop="
              dispatchCommand({
                type: 'openAddToPlaylist',
                videoId: track.videoId,
              })
            "
          >
            <span class="material-symbols-outlined">playlist_add</span>
          </button>
          <button
            v-if="room.isHost"
            type="button"
            class="lt-icon-btn lt-row-btn lt-pin-btn"
            :class="{ 'is-pinned': track.pinned }"
            :aria-pressed="track.pinned"
            :title="
              track.pinned ? 'Unpin from play next' : 'Pin to play next'
            "
            data-testid="lt-pin-btn"
            @click.stop="
              dispatchCommand({
                type: track.pinned ? 'unpinTrack' : 'pinTrackNext',
                entryId: track.entryId,
              })
            "
          >
            <span class="material-symbols-outlined">push_pin</span>
          </button>
          <button
            v-if="
              room.isHost ||
              (room.role === 'dj' && track.addedBy === room.selfPeerId)
            "
            type="button"
            class="lt-icon-btn lt-row-btn"
            title="Remove"
            @click.stop="
              dispatchCommand({ type: 'removeTrack', entryId: track.entryId })
            "
          >
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
      </div>
    </div>

    <div v-else-if="room.autoplayNext" class="lt-autoplay-next">
      <div class="lt-autoplay-divider">
        <span>Up Next</span>
        <span class="lt-autoplay-pill">AUTOPLAY</span>
      </div>
      <div class="lt-queue-row lt-autoplay-preview">
        <TrackThumbnail :src="trackThumbSrc(room.autoplayNext)" size="md" />
        <div class="lt-queue-meta">
          <div class="lt-queue-track-title">
            <span class="lt-queue-title-text">
              {{ room.autoplayNext.title }}
            </span>
          </div>
          <div class="lt-queue-track-sub-row">
            <span class="lt-queue-artist">
              {{ room.autoplayNext.author || "Unknown artist" }}
            </span>
          </div>
        </div>
        <button
          v-if="room.isHost"
          type="button"
          class="lt-icon-btn lt-row-btn"
          title="Dismiss autoplay suggestion"
          data-testid="lt-dismiss-autoplay-btn"
          @click.stop="dispatchCommand({ type: 'dismissAutoplayNext' })"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>
    </div>

    <div v-else class="lt-queue-empty lt-muted">Queue is empty.</div>
  </section>
</template>

<style scoped>
.lt-queue-section {
  flex: 1;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.lt-queue-caption-row {
  padding: 2px 4px 6px;
  border-bottom: 1px solid #1f1f1f;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.lt-queue-count-caption {
  font-size: 11px;
  color: #777777;
}

.lt-queue-header {
  position: sticky;
  top: 0;
  z-index: 5;
  background: #181818;
  border: 1px solid #262626;
  border-radius: 10px;
  padding: 6px 10px;
  margin-bottom: 4px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.lt-queue-actions {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.lt-queue-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #969696;
}

.lt-listener-hint {
  font-size: 11px;
  color: #888888;
}

.lt-queue-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.lt-history-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-bottom: 6px;
  border-bottom: 1px solid #1d1d1d;
}

.lt-history-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  background: transparent;
  border: none;
  padding: 2px 4px;
  cursor: pointer;
  color: #707070;
  text-align: left;
}

.lt-history-toggle:hover {
  color: #aaaaaa;
}

.lt-history-toggle .material-symbols-outlined {
  font-size: 15px;
}

.lt-history-caption {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: inherit;
}

.lt-history-add-btn {
  opacity: 0;
  transition: opacity 0.15s ease;
  flex-shrink: 0;
}

.lt-history-row:hover .lt-history-add-btn,
.lt-history-add-btn:focus-visible {
  opacity: 1;
}

.lt-history-row {
  opacity: 0.52;
}

.lt-history-row:hover {
  opacity: 0.85;
}

.lt-history-icon {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
}

.lt-history-icon .material-symbols-outlined {
  font-size: 14px;
  color: #777777;
}

.lt-queue-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 6px;
  border-radius: 4px;
  border-left: 2px solid transparent;
  min-width: 0;
  transition: background-color 0.15s ease, opacity 0.15s ease;
}

.lt-queue-row:hover {
  background-color: #111111;
}

.lt-queue-row.is-clickable {
  cursor: pointer;
}

.lt-queue-row.is-dragging {
  opacity: 0.4;
}

.lt-queue-row.is-drag-over {
  border-top: 2px solid #f44336;
  background-color: #181818;
}

.lt-drag-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #666666;
  cursor: grab;
  flex-shrink: 0;
  margin-right: -4px;
}

.lt-drag-handle:active {
  cursor: grabbing;
}

.lt-drag-handle .material-symbols-outlined {
  font-size: 15px;
}

.lt-queue-row:hover .lt-drag-handle {
  color: #aaaaaa;
}

.lt-queue-row.is-pinned {
  border-left: 2px solid #f44336;
  background-color: rgba(244, 67, 54, 0.05);
}

.lt-queue-index {
  width: 16px;
  font-size: 11px;
  color: #969696;
  text-align: right;
  flex-shrink: 0;
}

.lt-queue-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lt-queue-track-title {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.lt-queue-title-text {
  font-size: 12px;
  font-weight: 500;
  color: #eeeeee;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-queue-track-sub-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.lt-queue-artist {
  font-size: 11px;
  color: #aaaaaa;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1;
}

.lt-queue-added-by {
  flex-shrink: 0;
  font-size: 10px;
  color: #888888;
  white-space: nowrap;
}

.lt-queue-row-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  opacity: 0.72;
  transition: opacity 0.15s ease;
}

.lt-queue-row:hover .lt-queue-row-actions,
.lt-queue-row:focus-within .lt-queue-row-actions,
.lt-queue-row.is-pinned .lt-queue-row-actions {
  opacity: 1;
}

.lt-row-btn {
  width: 24px;
  height: 24px;
}

.lt-row-btn .material-symbols-outlined {
  font-size: 16px;
}

.lt-pin-btn {
  color: #969696;
  background-color: transparent;
  border-color: transparent;
  transition:
    background-color 0.16s ease,
    border-color 0.16s ease,
    color 0.16s ease;
}

.lt-pin-btn .material-symbols-outlined {
  transform: rotate(0deg);
  transition:
    transform 0.18s ease,
    color 0.16s ease;
}

.lt-pin-btn:hover:not(.is-pinned) {
  background-color: #262626;
  border-color: #3a3a3a;
  color: #eeeeee;
}

.lt-pin-btn:hover:not(.is-pinned) .material-symbols-outlined {
  transform: rotate(22deg) scale(1.08);
}

.lt-pin-btn.is-pinned {
  background-color: rgba(244, 67, 54, 0.18);
  border-color: rgba(244, 67, 54, 0.45);
  color: #ff6b6b;
}

.lt-pin-btn.is-pinned .material-symbols-outlined {
  transform: rotate(45deg);
  font-variation-settings:
    "FILL" 1,
    "wght" 400,
    "GRAD" 0,
    "opsz" 24;
}

.lt-pin-btn.is-pinned:hover {
  background-color: rgba(244, 67, 54, 0.28);
  border-color: rgba(244, 67, 54, 0.65);
  color: #ff8a80;
}

.lt-pin-btn.is-pinned:hover .material-symbols-outlined {
  transform: rotate(28deg);
}

.lt-autoplay-next {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 2px;
}

.lt-autoplay-divider {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: #969696;
  border-top: 1px solid #212121;
  padding-top: 8px;
}

.lt-autoplay-preview {
  opacity: 0.85;
}

.lt-queue-empty {
  padding: 6px 0;
}
</style>
