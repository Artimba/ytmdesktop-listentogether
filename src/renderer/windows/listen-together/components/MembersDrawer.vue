<script setup lang="ts">
import { computed, ref } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";
import type { MemberStatus } from "~shared/listentogether/protocol";
import { dispatchCommand, roleLabel } from "../utils";

const props = defineProps<{
  room: ListenTogetherActiveRoomUIState;
  confirmLeave: boolean;
  leaveMenuOpen: boolean;
  leaving: boolean;
  openMenuPeerId: string | null;
}>();

const emit = defineEmits<{
  leaveClick: [];
  toggleLeaveMenu: [];
  endForAllClick: [];
  confirmHostLeave: [];
  cancelConfirmLeave: [];
  toggleMemberMenu: [peerId: string];
  closeMemberMenu: [];
}>();

const friendsOpen = ref(false);

const guestCount = computed(() => Math.max(0, props.room.members.length - 1));

function memberHasQueuedTracks(peerId: string): boolean {
  return props.room.queue.some((track) => track.addedBy === peerId);
}

function memberStatusLabel(status: MemberStatus): string | null {
  switch (status) {
    case "in-ad":
      return "In ad";
    case "unavailable":
      return "Unavailable";
    case "buffering":
      return "Buffering";
    case "catching-up":
      return "Catching up";
    case "synced":
      return null;
  }
}

function effectiveListeningMode(
  member: ListenTogetherActiveRoomUIState["members"][number],
): "room" | "local" {
  return member.peerId === props.room.selfPeerId
    ? props.room.listeningMode
    : member.listeningMode;
}

async function handleModerate(
  targetPeerId: string,
  action: "make-dj" | "make-listener" | "demote-clear" | "promote-host" | "kick",
) {
  emit("closeMemberMenu");
  await dispatchCommand({ type: "moderateMember", targetPeerId, action });
}

async function handleClearPeerTracks(targetPeerId: string) {
  emit("closeMemberMenu");
  await dispatchCommand({ type: "clearPeerTracks", targetPeerId });
}
</script>

<template>
  <footer class="lt-friends-footer">
    <div
      v-if="confirmLeave"
      class="lt-leave-confirm"
      data-testid="lt-leave-confirm"
    >
      <span class="lt-leave-confirm-text">
        Leave and end room for {{ guestCount }}
        {{ guestCount === 1 ? "friend" : "friends" }}?
      </span>
      <div class="lt-leave-confirm-actions">
        <button
          type="button"
          class="lt-btn lt-btn-primary lt-btn-sm"
          data-testid="lt-confirm-end-btn"
          @click="emit('confirmHostLeave')"
        >
          End Room
        </button>
        <button
          type="button"
          class="lt-btn lt-btn-sm"
          @click="emit('cancelConfirmLeave')"
        >
          Cancel
        </button>
      </div>
    </div>

    <div class="lt-footer-bar">
      <button
        type="button"
        class="lt-friends-toggle"
        :aria-expanded="friendsOpen"
        data-testid="lt-friends-toggle"
        @click="friendsOpen = !friendsOpen"
      >
        <span class="material-symbols-outlined">
          {{ friendsOpen ? "expand_more" : "chevron_right" }}
        </span>
        <span class="lt-friends-summary">
          Friends ({{ room.members.length }})
        </span>
      </button>

      <div class="lt-split-leave-wrap">
        <div class="lt-split-btn">
          <button
            type="button"
            class="lt-btn lt-btn-sm lt-footer-leave-btn"
            :class="{ 'is-split-main': room.isHost }"
            :disabled="leaving"
            title="Leave room"
            data-testid="lt-leave-btn"
            @click="emit('leaveClick')"
          >
            <span class="material-symbols-outlined">logout</span>
            <span>{{ leaving ? "Leaving…" : "Leave" }}</span>
          </button>
          <button
            v-if="room.isHost"
            type="button"
            class="lt-btn lt-btn-sm lt-footer-leave-btn is-split-arrow"
            title="More leave options"
            data-testid="lt-leave-split-btn"
            @click.stop="emit('toggleLeaveMenu')"
          >
            <span class="material-symbols-outlined">expand_more</span>
          </button>
        </div>
        <div
          v-if="room.isHost && leaveMenuOpen"
          class="lt-leave-menu"
          data-testid="lt-leave-menu"
        >
          <button
            type="button"
            class="lt-menu-item lt-menu-danger"
            data-testid="lt-end-for-all-btn"
            @click="emit('endForAllClick')"
          >
            End for all
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="friendsOpen"
      class="lt-friends-list lt-scroll"
      :class="{ 'has-open-menu': openMenuPeerId !== null }"
    >
      <div
        v-for="req in room.pendingFriendRequests"
        :key="req.id"
        class="lt-member-row lt-friend-req-banner"
      >
        <span class="lt-member-name">{{ req.fromDisplayName }}</span>
        <div class="lt-member-actions">
          <button
            type="button"
            class="lt-icon-btn lt-friend-accept-btn"
            title="Accept friend"
            @click="
              dispatchCommand({
                type: 'respondFriendRequest',
                requestId: req.id,
                accept: true,
              })
            "
          >
            <span class="material-symbols-outlined">check</span>
          </button>
          <button
            type="button"
            class="lt-icon-btn"
            title="Decline friend"
            @click="
              dispatchCommand({
                type: 'respondFriendRequest',
                requestId: req.id,
                accept: false,
              })
            "
          >
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
      </div>

      <div
        v-for="member in room.members"
        :key="member.peerId"
        class="lt-member-row"
      >
        <div class="lt-member-info">
          <span
            class="material-symbols-outlined lt-member-tune-icon"
            :class="
              effectiveListeningMode(member) === 'local'
                ? 'is-tuned-out'
                : 'is-tuned-in'
            "
            :title="
              effectiveListeningMode(member) === 'local'
                ? 'Tuned out (listening locally)'
                : 'Tuned in'
            "
          >
            {{
              effectiveListeningMode(member) === "local"
                ? "headphones"
                : "podcasts"
            }}
          </span>
          <span class="lt-member-name">{{ member.displayName }}</span>
          <span
            v-if="member.peerId === room.selfPeerId"
            class="lt-member-tag"
          >
            (You)
          </span>
          <span class="lt-member-tag">({{ roleLabel(member.role) }})</span>
          <span
            v-if="memberStatusLabel(member.status)"
            class="lt-member-status"
          >
            {{ memberStatusLabel(member.status) }}
          </span>
        </div>

        <div class="lt-member-actions">
          <button
            v-if="
              member.peerId !== room.selfPeerId &&
              room.friendPubKeys.includes(member.peerId)
            "
            type="button"
            class="lt-icon-btn"
            title="Remove friend"
            @click="
              dispatchCommand({
                type: 'removeFriend',
                pubKeyB64: member.peerId,
              })
            "
          >
            <span
              class="material-symbols-outlined lt-friend-badge-icon"
              title="Friend"
            >
              how_to_reg
            </span>
          </button>
          <span
            v-else-if="
              member.peerId !== room.selfPeerId &&
              room.sentFriendRequestPeerIds.includes(member.peerId)
            "
            class="lt-member-pending-chip"
          >
            Pending
          </span>
          <button
            v-else-if="member.peerId !== room.selfPeerId"
            type="button"
            class="lt-icon-btn"
            title="Add friend"
            @click="
              dispatchCommand({
                type: 'sendFriendRequest',
                targetPeerId: member.peerId,
              })
            "
          >
            <span class="material-symbols-outlined">person_add</span>
          </button>

          <button
            v-if="
              room.isHost &&
              member.peerId === room.selfPeerId &&
              memberHasQueuedTracks(member.peerId)
            "
            type="button"
            class="lt-icon-btn"
            title="Clear my songs"
            data-testid="lt-clear-own-tracks-btn"
            @click="handleClearPeerTracks(member.peerId)"
          >
            <span class="material-symbols-outlined">delete_sweep</span>
          </button>

          <div
            v-if="room.isHost && member.peerId !== room.selfPeerId"
            class="lt-member-menu-wrap"
          >
            <button
              type="button"
              class="lt-icon-btn lt-member-menu-btn"
              title="Member actions"
              @click.stop="emit('toggleMemberMenu', member.peerId)"
            >
              <span class="material-symbols-outlined">more_vert</span>
            </button>

            <div v-if="openMenuPeerId === member.peerId" class="lt-member-menu">
              <button
                v-if="member.role === 'listener'"
                type="button"
                class="lt-menu-item"
                @click="handleModerate(member.peerId, 'make-dj')"
              >
                Make DJ
              </button>
              <template v-if="member.role === 'dj'">
                <button
                  type="button"
                  class="lt-menu-item"
                  @click="handleModerate(member.peerId, 'make-listener')"
                >
                  Make Listener
                </button>
                <button
                  v-if="memberHasQueuedTracks(member.peerId)"
                  type="button"
                  class="lt-menu-item"
                  @click="handleModerate(member.peerId, 'demote-clear')"
                >
                  Make Listener &amp; Clear Queue
                </button>
              </template>
              <button
                v-if="memberHasQueuedTracks(member.peerId)"
                type="button"
                class="lt-menu-item"
                data-testid="lt-clear-member-tracks-btn"
                @click="handleClearPeerTracks(member.peerId)"
              >
                Clear Songs
              </button>
              <button
                type="button"
                class="lt-menu-item"
                @click="handleModerate(member.peerId, 'promote-host')"
              >
                Promote to Host
              </button>
              <button
                type="button"
                class="lt-menu-item lt-menu-danger"
                @click="handleModerate(member.peerId, 'kick')"
              >
                Kick
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </footer>
</template>

<style scoped>
.lt-friends-footer {
  border-top: 1px solid #212121;
  background-color: #000000;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
}

.lt-leave-confirm {
  margin: 8px 10px 4px;
  background-color: #111111;
  border: 1px solid #f44336;
  border-radius: 6px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.lt-leave-confirm-text {
  font-size: 12px;
  color: #eeeeee;
}

.lt-leave-confirm-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.lt-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-right: 8px;
}

.lt-friends-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  padding: 8px 10px;
  background: transparent;
  border: none;
  color: #bbbbbb;
  font-family: "Work Sans", sans-serif;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}

.lt-friends-toggle:hover {
  background-color: #111111;
  color: #eeeeee;
}

.lt-friends-summary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-split-leave-wrap {
  position: relative;
  flex-shrink: 0;
}

.lt-footer-leave-btn.is-split-main {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  border-right: none;
}

.lt-footer-leave-btn.is-split-arrow {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  padding: 0 5px;
}

.lt-leave-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 4px);
  min-width: 130px;
  background: #161616;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  padding: 4px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
  z-index: 20;
}

.lt-footer-leave-btn {
  color: #bbbbbb;
  border-color: #2c2c2c;
  background-color: transparent;
  flex-shrink: 0;
}

.lt-footer-leave-btn .material-symbols-outlined {
  font-size: 14px;
}

.lt-footer-leave-btn:hover:not(:disabled) {
  color: #f44336;
  border-color: #f44336;
  background-color: rgba(244, 67, 54, 0.1);
}

.lt-friends-list {
  max-height: 180px;
  border-top: 1px solid #212121;
  padding: 4px 8px 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lt-member-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 4px;
  border-radius: 4px;
  min-width: 0;
}

.lt-member-row:hover {
  background-color: #111111;
}

.lt-member-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.lt-friend-badge-icon {
  font-size: 16px;
  color: #81c784;
  padding: 0 4px;
}

.lt-friend-accept-btn {
  color: #81c784;
}

.lt-member-pending-chip {
  font-size: 10px;
  color: #ffb74d;
  padding: 1px 6px;
  border-radius: 999px;
  background-color: rgba(255, 183, 77, 0.14);
}

.lt-member-tune-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  font-size: 16px;
  flex-shrink: 0;
}

.lt-member-tune-icon.is-tuned-in {
  color: #4caf50;
  background-color: rgba(76, 175, 80, 0.14);
}

.lt-member-tune-icon.is-tuned-out {
  color: #ffb300;
  background-color: rgba(255, 179, 0, 0.16);
}

.lt-member-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 6px;
  row-gap: 2px;
  min-width: 0;
  flex: 1;
  line-height: 18px;
}

.lt-member-name {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: #eeeeee;
  min-width: 0;
  word-break: break-word;
}

.lt-member-tag {
  font-size: 11px;
  line-height: 18px;
  color: #969696;
  white-space: nowrap;
}

.lt-member-status {
  font-size: 10px;
  line-height: 14px;
  color: #bbbbbb;
  background-color: #212121;
  padding: 1px 5px;
  border-radius: 3px;
  align-self: center;
}

.lt-member-menu-wrap {
  position: relative;
  flex-shrink: 0;
}

.lt-member-menu-btn {
  width: 24px;
  height: 24px;
}

.lt-friends-list.has-open-menu {
  overflow: visible;
  z-index: 25;
}

.lt-member-menu {
  position: absolute;
  right: 0;
  bottom: 26px;
  z-index: 30;
  min-width: 168px;
  max-width: calc(100vw - 24px);
  background-color: #111111;
  border: 1px solid #323232;
  border-radius: 6px;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
</style>
