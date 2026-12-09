<script setup lang="ts">
import { computed, ref } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";
import TrackThumbnail from "../TrackThumbnail.vue";
import { dispatchCommand, formatDuration, trackThumbSrc } from "../utils";
import AddSongPopover from "./AddSongPopover.vue";
import QueueActionsMenu from "./QueueActionsMenu.vue";

const props = defineProps<{
  room: ListenTogetherActiveRoomUIState;
  remoteElapsedSec: number;
  remoteProgressPct: number;
  skipMenuOpen: boolean;
  queueMenuOpen: boolean;
  showAddForm: boolean;
  songInput: string;
  addError: string | null;
  addingSong: boolean;
  isAddDisabled: boolean;
  addButtonLabel: string;
  shuffleFeedback: boolean;
}>();

const emit = defineEmits<{
  toggleSkipMenu: [];
  closeSkipMenu: [];
  toggleQueueMenu: [];
  closeQueueMenu: [];
  shuffleQueue: [scope: "all" | "own"];
  openAddSong: [];
  closeAddSong: [];
  submitSong: [];
  "update:songInput": [value: string];
}>();

const addPopoverRef = ref<InstanceType<typeof AddSongPopover> | null>(null);

function focusAddInput() {
  addPopoverRef.value?.focusInput();
}

defineExpose({ focusAddInput });

const canAddSongs = computed(
  () => props.room.isHost || props.room.role === "dj",
);

const isPlaying = computed(
  () => props.room.anchor?.desiredState === "PLAYING",
);

const selfVotedSkip = computed(() =>
  props.room.skipVotes.includes(props.room.selfPeerId),
);

const showVoteSkip = computed(
  () =>
    Boolean(props.room.currentTrack) &&
    props.room.settings.voteSkipMode !== "off" &&
    props.room.skipVotesRequired > 0,
);

function handleToggleTuneMode() {
  if (props.room.listeningMode === "local") {
    void dispatchCommand({ type: "tuneBackIn" });
  } else {
    void dispatchCommand({ type: "tuneOut" });
  }
}

function handleForceSkip() {
  emit("closeSkipMenu");
  void dispatchCommand({ type: "hostTransport", action: "skip" });
}
</script>

<template>
  <section
    class="lt-now-playing"
    :class="{ 'is-tuned-out': room.listeningMode === 'local' }"
    data-testid="lt-now-playing"
  >
    <template v-if="room.currentTrack">
      <Transition name="lt-tune-fade" mode="out-in">
        <div
          v-if="room.listeningMode === 'local'"
          key="tuned-out"
          class="lt-np-tuned-out-wash"
        >
          <div class="lt-tuned-out-head">
            <span class="lt-tuned-out-badge">Tuned out</span>
            <span
              class="lt-tuned-out-timer lt-tabular"
              data-testid="lt-remote-timer"
            >
              {{ formatDuration(remoteElapsedSec) }} /
              {{ formatDuration(room.currentTrack.durationSec) }}
            </span>
          </div>
          <div class="lt-tuned-out-song">
            {{ room.currentTrack.title }} —
            {{ room.currentTrack.author || "Unknown artist" }}
          </div>
          <div class="lt-tuned-out-attr">
            <span
              v-if="room.currentTrack.source === 'autoplay'"
              class="lt-autoplay-pill"
            >
              AUTOPLAY
            </span>
            <span v-else>
              {{
                room.currentTrack.addedBy === room.selfPeerId
                  ? "Added by You"
                  : `Added by ${room.currentTrack.addedByName}`
              }}
            </span>
          </div>
          <div
            v-if="room.queue[0] || room.autoplayNext"
            class="lt-tuned-out-next"
          >
            Up next: {{ (room.queue[0] ?? room.autoplayNext)?.title }}
          </div>
          <button
            type="button"
            class="lt-btn lt-btn-primary lt-btn-sm lt-tuned-out-cta"
            data-testid="lt-tune-back-in-btn"
            @click="dispatchCommand({ type: 'tuneBackIn' })"
          >
            <span class="material-symbols-outlined">podcasts</span>
            <span>Tune In</span>
          </button>
        </div>

        <div v-else key="tuned-in">
          <div class="lt-np-main">
            <TrackThumbnail
              :src="trackThumbSrc(room.currentTrack)"
              size="lg"
            />

            <div class="lt-np-meta">
              <div class="lt-np-title">{{ room.currentTrack.title }}</div>
              <div class="lt-np-artist">
                <span>{{ room.currentTrack.author || "Unknown artist" }}</span>
                <span class="lt-tabular">
                  • {{ formatDuration(room.currentTrack.durationSec) }}
                </span>
              </div>
              <div class="lt-np-attribution">
                <template v-if="room.currentTrack.source === 'autoplay'">
                  <span class="lt-autoplay-pill">AUTOPLAY</span>
                </template>
                <span v-else class="lt-np-attr-text">
                  {{
                    room.currentTrack.addedBy === room.selfPeerId
                      ? "Queued by You"
                      : `Queued by ${room.currentTrack.addedByName}`
                  }}
                </span>
              </div>
            </div>

            <button
              type="button"
              class="lt-icon-btn"
              title="Add to your playlist"
              data-testid="lt-np-add-to-playlist-btn"
              @click="
                dispatchCommand({
                  type: 'openAddToPlaylist',
                  videoId: room.currentTrack.videoId,
                })
              "
            >
              <span class="material-symbols-outlined">playlist_add</span>
            </button>
          </div>

          <div class="lt-np-progress-row">
            <div class="lt-np-progress-track">
              <div
                class="lt-np-progress-fill"
                :style="{ width: `${remoteProgressPct}%` }"
              />
            </div>
            <span class="lt-np-timer lt-tabular" data-testid="lt-remote-timer">
              {{ formatDuration(remoteElapsedSec) }} /
              {{ formatDuration(room.currentTrack.durationSec) }}
            </span>
          </div>

          <div class="lt-unified-bar" data-testid="lt-unified-bar">
            <div class="lt-unified-left">
              <button
                v-if="room.isHost"
                type="button"
                class="lt-icon-btn lt-unified-play-btn"
                :title="isPlaying ? 'Pause' : 'Play'"
                @click="
                  dispatchCommand({
                    type: 'hostTransport',
                    action: isPlaying ? 'pause' : 'play',
                  })
                "
              >
                <span class="material-symbols-outlined">
                  {{ isPlaying ? "pause" : "play_arrow" }}
                </span>
              </button>

              <div v-if="showVoteSkip" class="lt-split-skip-wrap">
                <div class="lt-split-btn">
                  <button
                    type="button"
                    class="lt-btn lt-btn-sm lt-vote-skip-btn"
                    :class="{
                      'is-voted': selfVotedSkip,
                      'is-split-main': room.isHost,
                    }"
                    :aria-pressed="selfVotedSkip"
                    :title="
                      selfVotedSkip
                        ? 'Remove your skip vote'
                        : 'Vote to skip this song'
                    "
                    data-testid="lt-vote-skip-btn"
                    @click="dispatchCommand({ type: 'voteSkip' })"
                  >
                    <span class="material-symbols-outlined">how_to_vote</span>
                    <span class="lt-tabular">
                      {{ room.skipVotes.length }}/{{ room.skipVotesRequired }}
                    </span>
                  </button>
                  <button
                    v-if="room.isHost"
                    type="button"
                    class="lt-btn lt-btn-sm lt-vote-skip-btn is-split-arrow lt-skip-split-arrow"
                    title="Skip options"
                    data-testid="lt-skip-split-btn"
                    @click.stop="emit('toggleSkipMenu')"
                  >
                    <span class="material-symbols-outlined">expand_more</span>
                  </button>
                </div>
                <div
                  v-if="room.isHost && skipMenuOpen"
                  class="lt-skip-menu"
                  data-testid="lt-skip-menu"
                >
                  <button
                    type="button"
                    class="lt-menu-item lt-menu-danger"
                    data-testid="lt-force-skip-btn"
                    @click="handleForceSkip"
                  >
                    <span class="material-symbols-outlined">skip_next</span>
                    <span>Force skip</span>
                  </button>
                </div>
              </div>
              <button
                v-else-if="room.isHost"
                type="button"
                class="lt-icon-btn"
                title="Force skip"
                data-testid="lt-force-skip-btn"
                @click="
                  dispatchCommand({ type: 'hostTransport', action: 'skip' })
                "
              >
                <span class="material-symbols-outlined">skip_next</span>
              </button>
            </div>

            <div class="lt-unified-right">
              <button
                type="button"
                class="lt-btn lt-btn-sm lt-tune-pill"
                title="Listen locally without leaving the room"
                data-testid="lt-tune-toggle-btn"
                @click="handleToggleTuneMode"
              >
                <span class="material-symbols-outlined">headphones</span>
                <span>Tune out</span>
              </button>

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
            </div>
          </div>
        </div>
      </Transition>
    </template>

    <div v-else class="lt-np-empty">
      <div class="lt-np-empty-title">Nothing playing right now</div>
      <div class="lt-muted">
        {{
          canAddSongs
            ? "Add a song below or play music in YTM to queue it."
            : "Waiting for a song to be queued."
        }}
      </div>
    </div>

    <AddSongPopover
      v-if="showAddForm && canAddSongs"
      ref="addPopoverRef"
      :model-value="songInput"
      :error="addError"
      :adding="addingSong"
      @update:model-value="(val) => emit('update:songInput', val)"
      @submit="emit('submitSong')"
      @close="emit('closeAddSong')"
    />
  </section>
</template>

<style scoped>
.lt-now-playing {
  position: relative;
  padding: 10px 12px;
  border-bottom: 1px solid #212121;
  background-color: #000000;
  flex-shrink: 0;
  transition: background-color 0.25s ease;
}

.lt-now-playing.is-tuned-out {
  background-color: #161209;
}

.lt-np-tuned-out-wash {
  background: linear-gradient(
    135deg,
    rgba(255, 179, 0, 0.16),
    rgba(22, 18, 9, 0.92)
  );
  border-radius: 6px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
}

.lt-tuned-out-attr {
  font-size: 11px;
  color: #cbb888;
}

.lt-tuned-out-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.lt-tuned-out-badge {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: #ffd54f;
}

.lt-tuned-out-timer {
  font-size: 11px;
  color: #e0c98d;
}

.lt-tuned-out-song {
  font-size: 12px;
  font-weight: 600;
  color: #ffffff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-tuned-out-next {
  font-size: 11px;
  color: #cbb888;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-tuned-out-cta {
  align-self: flex-start;
  margin-top: 2px;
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

.lt-np-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.lt-np-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lt-np-title {
  font-size: 13px;
  font-weight: 600;
  color: #eeeeee;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-np-artist {
  font-size: 12px;
  color: #bbbbbb;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-np-attribution {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 2px;
}

.lt-np-attr-text {
  font-size: 11px;
  color: #969696;
  min-width: 0;
  word-break: break-word;
}

.lt-unified-bar {
  margin-top: 8px;
  padding: 4px 6px;
  border-radius: 999px;
  background: #181818;
  border: 1px solid #262626;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.lt-unified-left,
.lt-unified-right {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-shrink: 0;
}

.lt-unified-play-btn {
  width: 26px;
  height: 26px;
  border-radius: 999px;
  background: #242424;
  color: #eeeeee;
}

.lt-unified-play-btn .material-symbols-outlined {
  font-size: 16px;
}

.lt-split-skip-wrap {
  position: relative;
  display: inline-flex;
}

.lt-vote-skip-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  min-height: 24px;
  border-radius: 999px;
  font-size: 11px;
  color: #cccccc;
  border-color: #2c2c2c;
  background-color: transparent;
}

.lt-vote-skip-btn .material-symbols-outlined {
  font-size: 14px;
}

.lt-vote-skip-btn.is-split-main {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  border-right: none;
}

.lt-vote-skip-btn.is-split-arrow {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  padding: 0 3px;
}

.lt-skip-split-arrow .material-symbols-outlined {
  font-size: 14px;
  color: #ff8a80;
}

.lt-skip-menu {
  position: absolute;
  left: 0;
  top: calc(100% + 4px);
  min-width: 132px;
  background: #161616;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  padding: 4px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
  z-index: 20;
}

.lt-skip-menu .lt-menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
}

.lt-skip-menu .material-symbols-outlined {
  font-size: 15px;
}

.lt-vote-skip-btn.is-voted {
  color: #ff8a80;
  border-color: rgba(244, 67, 54, 0.55);
  background-color: rgba(244, 67, 54, 0.16);
}

.lt-tune-pill {
  min-height: 24px;
  padding: 0 7px;
  gap: 3px;
  border-radius: 999px;
  font-size: 10.5px;
  color: #cccccc;
  border-color: #2c2c2c;
  background-color: transparent;
}

.lt-tune-pill .material-symbols-outlined {
  font-size: 13px;
}

.lt-unified-bar :deep(.lt-queue-icon-btn) {
  min-height: 24px;
  padding: 0 5px;
  border-radius: 999px;
}

.lt-unified-bar :deep(.lt-queue-icon-btn.is-split-main) {
  border-radius: 999px 0 0 999px;
}

.lt-unified-bar :deep(.lt-queue-icon-btn.is-split-arrow) {
  border-radius: 0 999px 999px 0;
  padding: 0 3px;
}

@media (max-width: 280px) {
  .lt-unified-bar {
    flex-wrap: wrap;
    border-radius: 16px;
  }
}

.lt-np-progress-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.lt-np-progress-track {
  flex: 1;
  height: 3px;
  border-radius: 999px;
  background-color: #242424;
  overflow: hidden;
  min-width: 0;
}

.lt-np-progress-fill {
  height: 100%;
  background-color: #f44336;
  transition: width 0.35s linear;
}

.lt-np-timer {
  font-size: 11px;
  color: #bbbbbb;
  white-space: nowrap;
  flex-shrink: 0;
}

.lt-np-empty {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lt-np-empty-title {
  font-size: 13px;
  font-weight: 500;
  color: #bbbbbb;
}
</style>
