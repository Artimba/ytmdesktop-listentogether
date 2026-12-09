<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";
import { copyToClipboard, formatPasscodeDisplay, roleLabel } from "../utils";

const props = defineProps<{
  room: ListenTogetherActiveRoomUIState;
  invitePopoverOpen: boolean;
}>();

const emit = defineEmits<{
  toggleInvitePopover: [];
  closeInvitePopover: [];
  openSettings: [];
}>();

const copiedInvite = ref(false);
const copiedCode = ref(false);
let copiedInviteTimer: ReturnType<typeof setTimeout> | null = null;
let copiedCodeTimer: ReturnType<typeof setTimeout> | null = null;

onUnmounted(() => {
  if (copiedInviteTimer) clearTimeout(copiedInviteTimer);
  if (copiedCodeTimer) clearTimeout(copiedCodeTimer);
});

const formattedPasscode = computed(() =>
  props.room.passcode ? formatPasscodeDisplay(props.room.passcode) : null,
);

const statusMeta = computed(() => {
  if (props.room.listeningMode === "local") {
    return { color: "#ffb300", pulsing: false, label: "Listening Locally" };
  }
  switch (props.room.syncStatus) {
    case "synced":
      return { color: "#4caf50", pulsing: false, label: "Synced" };
    case "starting":
      return { color: "#eeeeee", pulsing: true, label: "Starting together…" };
    case "syncing":
      return { color: "#eeeeee", pulsing: true, label: "Syncing…" };
    case "paused-for-ad":
      return { color: "#eeeeee", pulsing: true, label: "Paused for ad" };
    case "reconnecting":
      return { color: "#f44336", pulsing: false, label: "Reconnecting…" };
    case "host-disconnected":
      return { color: "#f44336", pulsing: false, label: "Host disconnected" };
  }
});

const inviteReachability = computed(() => {
  switch (props.room.connectionKind) {
    case "tailcat":
    case "relay":
      return {
        kind: props.room.connectionKind,
        badge: "Online",
      };
    default:
      return {
        kind: "direct" as const,
        badge: "Local Only",
      };
  }
});

const showCodeBranch = computed(
  () =>
    !props.room.shortInviteUrl &&
    props.room.lanDiscoveryEnabled &&
    Boolean(formattedPasscode.value),
);

const invitePreview = computed(() => {
  if (props.room.shortInviteUrl) {
    return {
      caption: `Invite Code: ${props.room.shortCode ?? ""}`,
      value: props.room.shortInviteUrl,
      ariaLabel: "Shareable invite link",
      isTabular: false,
    };
  }
  if (showCodeBranch.value && formattedPasscode.value) {
    return {
      caption: "Room Code (Wi-Fi)",
      value: formattedPasscode.value,
      ariaLabel: "Room code",
      isTabular: true,
    };
  }
  if (props.room.inviteUrl) {
    return {
      caption: "Shareable Invite Link",
      value: props.room.inviteUrl,
      ariaLabel: "Shareable invite link",
      isTabular: false,
    };
  }
  return null;
});

const copyLinkLabel = computed(() => {
  if (props.room.shortInviteUrl) {
    return copiedInvite.value ? "Invite Copied" : "Copy Invite";
  }
  if (showCodeBranch.value) {
    return copiedInvite.value ? "Link Copied" : "Copy Full Link";
  }
  return copiedInvite.value ? "Link Copied" : "Copy Invite Link";
});

function selectInvitePreview(event: FocusEvent) {
  const input = event.target as HTMLInputElement | null;
  input?.select();
}

async function handleCopyInvite() {
  const urlToCopy = props.room.shortInviteUrl || props.room.inviteUrl;
  if (!urlToCopy) return;
  const ok = await copyToClipboard(urlToCopy);
  if (!ok) return;
  copiedInvite.value = true;
  if (copiedInviteTimer) clearTimeout(copiedInviteTimer);
  copiedInviteTimer = setTimeout(() => {
    copiedInvite.value = false;
    copiedInviteTimer = null;
  }, 2000);
}

async function handleCopyCode() {
  if (!formattedPasscode.value) return;
  const ok = await copyToClipboard(formattedPasscode.value);
  if (!ok) return;
  copiedCode.value = true;
  if (copiedCodeTimer) clearTimeout(copiedCodeTimer);
  copiedCodeTimer = setTimeout(() => {
    copiedCode.value = false;
    copiedCodeTimer = null;
  }, 2000);
}
</script>

<template>
  <header class="lt-room-header">
    <div class="lt-header-top">
      <div class="lt-status-group">
        <span
          class="lt-status-dot"
          :class="{ 'lt-dot-pulsing': statusMeta.pulsing }"
          :style="{ backgroundColor: statusMeta.color }"
          :title="statusMeta.label"
        />
        <span
          v-if="room.listeningMode === 'local' || room.syncStatus !== 'synced'"
          class="lt-status-label"
          data-testid="lt-status-label"
        >
          {{ statusMeta.label }}
        </span>
        <span
          v-if="room.roomName"
          class="lt-room-name"
          data-testid="lt-room-name"
          :title="room.roomName"
        >
          {{ room.roomName }}
        </span>
        <span class="lt-role-badge">{{ roleLabel(room.role) }}</span>
      </div>

      <div class="lt-header-actions">
        <div
          v-if="room.isHost && room.inviteUrl"
          class="lt-invite-anchor"
        >
          <button
            type="button"
            class="lt-btn lt-btn-sm lt-invite-trigger"
            :class="{ 'lt-active-pill': invitePopoverOpen }"
            data-testid="lt-invite-btn"
            title="Invite friends"
            @click.stop="emit('toggleInvitePopover')"
          >
            <span class="material-symbols-outlined">person_add</span>
            <span>Invite</span>
          </button>
        </div>

        <button
          v-if="room.isHost"
          type="button"
          class="lt-icon-btn lt-room-settings-btn"
          data-testid="lt-settings-btn"
          title="Room settings"
          @click="emit('openSettings')"
        >
          <span class="material-symbols-outlined">tune</span>
        </button>
      </div>
    </div>

    <div
      v-if="invitePopoverOpen && room.isHost"
      class="lt-invite-popover lt-invite-anchor"
      data-testid="lt-invite-popover"
      @click.stop
    >
      <div class="lt-invite-popover-header">
        <span class="lt-invite-popover-title">Invite Friends</span>
        <button
          type="button"
          class="lt-icon-btn lt-popover-close"
          title="Close invite popover"
          @click="emit('closeInvitePopover')"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>

      <div
        class="lt-invite-reachability"
        :class="`is-${inviteReachability.kind}`"
        data-testid="lt-invite-reachability"
      >
        <span class="lt-reachability-dot" />
        <span>{{ inviteReachability.badge }}</span>
      </div>

      <div
        v-if="invitePreview"
        class="lt-invite-link-section"
      >
        <span class="lt-code-caption">{{ invitePreview.caption }}</span>
        <input
          type="text"
          readonly
          class="lt-invite-link-preview"
          :class="{ 'lt-tabular': invitePreview.isTabular }"
          data-testid="lt-invite-link-preview"
          :aria-label="invitePreview.ariaLabel"
          :value="invitePreview.value"
          @focus="selectInvitePreview"
        />
        <button
          v-if="showCodeBranch"
          type="button"
          class="lt-btn lt-btn-primary lt-btn-block lt-invite-link-btn"
          :class="{ 'lt-copied': copiedCode }"
          data-testid="lt-copy-invite-code-btn"
          @click="handleCopyCode"
        >
          <span class="material-symbols-outlined">
            {{ copiedCode ? "check" : "content_copy" }}
          </span>
          <span>{{ copiedCode ? "Code Copied" : "Copy Code" }}</span>
        </button>
        <button
          v-if="room.shortInviteUrl || room.inviteUrl"
          type="button"
          :class="[
            showCodeBranch
              ? 'lt-btn lt-btn-sm lt-btn-block'
              : 'lt-btn lt-btn-primary lt-btn-block lt-invite-link-btn',
            { 'lt-copied': copiedInvite },
          ]"
          data-testid="lt-copy-invite-link-btn"
          @click="handleCopyInvite"
        >
          <span class="material-symbols-outlined">
            {{ copiedInvite ? "check" : "link" }}
          </span>
          <span>{{ copyLinkLabel }}</span>
        </button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.lt-room-header {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid #212121;
  background-color: #000000;
  flex-shrink: 0;
}

.lt-header-top {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.lt-status-group {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.lt-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.lt-status-label {
  font-size: 12px;
  font-weight: 600;
  color: #eeeeee;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lt-room-name {
  font-size: 12px;
  font-weight: 600;
  color: #f1f1f1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lt-role-badge {
  font-size: 11px;
  color: #bbbbbb;
  background-color: #212121;
  padding: 2px 6px;
  border-radius: 4px;
  white-space: nowrap;
  flex-shrink: 0;
}

.lt-header-actions {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.lt-invite-anchor {
  position: relative;
}

.lt-invite-trigger .material-symbols-outlined {
  font-size: 15px;
}

.lt-active-pill {
  background-color: #323232;
  border-color: #555555;
  color: #ffffff;
}

.lt-invite-popover {
  position: absolute;
  top: 44px;
  left: 8px;
  right: 8px;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px;
  border: 1px solid #323232;
  border-radius: 8px;
  background-color: #111111;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.78);
}

.lt-popover-close {
  width: 22px;
  height: 22px;
}

.lt-invite-reachability {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid #2e2e2e;
  background-color: #181818;
  color: #d0d0d0;
}

.lt-reachability-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background-color: #ffb300;
  flex-shrink: 0;
}

.lt-invite-reachability.is-tailcat,
.lt-invite-reachability.is-relay {
  border-color: rgba(76, 175, 80, 0.35);
  background-color: rgba(76, 175, 80, 0.1);
  color: #a5d6a7;
}

.lt-invite-reachability.is-tailcat .lt-reachability-dot,
.lt-invite-reachability.is-relay .lt-reachability-dot {
  background-color: #4caf50;
}

.lt-invite-link-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.lt-code-caption {
  font-size: 11px;
  color: #969696;
}

.lt-invite-link-preview {
  width: 100%;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 5px;
  border: 1px solid #262626;
  background-color: #080808;
  color: #bbbbbb;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  text-overflow: ellipsis;
  outline: none;
  user-select: text;
}

.lt-invite-link-preview:focus {
  border-color: #444444;
  color: #eeeeee;
}

.lt-invite-link-btn .material-symbols-outlined {
  font-size: 16px;
}

.lt-copied {
  border-color: #4caf50 !important;
  color: #4caf50 !important;
  background-color: rgba(76, 175, 80, 0.12) !important;
}
</style>
