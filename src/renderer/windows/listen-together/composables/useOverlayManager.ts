import { onMounted, onUnmounted, ref, watch } from "vue";
import type { ListenTogetherActiveRoomUIState } from "~shared/listentogether/ipc";

/**
 * Manages mutually exclusive inline popovers/menus and outside-click / Escape dismissal
 * for the active Listen Together room view.
 */
export function useOverlayManager(
  getRoom: () => ListenTogetherActiveRoomUIState,
  onAddFormClosed?: () => void,
) {
  const invitePopoverOpen = ref(false);
  const openMenuPeerId = ref<string | null>(null);
  const showAddForm = ref(false);
  const confirmLeave = ref(false);
  const leaveMenuOpen = ref(false);
  const queueMenuOpen = ref(false);
  const skipMenuOpen = ref(false);

  function closeAddForm() {
    if (!showAddForm.value) return;
    showAddForm.value = false;
    onAddFormClosed?.();
  }

  watch(
    () => getRoom().isHost,
    (isHost) => {
      if (!isHost) {
        confirmLeave.value = false;
        invitePopoverOpen.value = false;
        openMenuPeerId.value = null;
      }
    },
  );

  watch(
    () => getRoom().role,
    (role) => {
      if (role === "listener") {
        closeAddForm();
      }
    },
  );

  watch(
    () => getRoom().members,
    (members) => {
      if (
        openMenuPeerId.value &&
        !members.some((m) => m.peerId === openMenuPeerId.value)
      ) {
        openMenuPeerId.value = null;
      }
    },
  );

  function closeInlineOverlays(): boolean {
    if (invitePopoverOpen.value) {
      invitePopoverOpen.value = false;
      return true;
    }
    if (openMenuPeerId.value !== null) {
      openMenuPeerId.value = null;
      return true;
    }
    if (showAddForm.value) {
      closeAddForm();
      return true;
    }
    if (confirmLeave.value) {
      confirmLeave.value = false;
      return true;
    }
    if (leaveMenuOpen.value) {
      leaveMenuOpen.value = false;
      return true;
    }
    if (queueMenuOpen.value) {
      queueMenuOpen.value = false;
      return true;
    }
    if (skipMenuOpen.value) {
      skipMenuOpen.value = false;
      return true;
    }
    return false;
  }

  function handleDocumentClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    if (invitePopoverOpen.value && !target?.closest(".lt-invite-anchor")) {
      invitePopoverOpen.value = false;
    }
    if (openMenuPeerId.value && !target?.closest(".lt-member-menu-wrap")) {
      openMenuPeerId.value = null;
    }
    if (leaveMenuOpen.value && !target?.closest(".lt-split-leave-wrap")) {
      leaveMenuOpen.value = false;
    }
    if (queueMenuOpen.value && !target?.closest(".lt-split-queue-wrap")) {
      queueMenuOpen.value = false;
    }
    if (skipMenuOpen.value && !target?.closest(".lt-split-skip-wrap")) {
      skipMenuOpen.value = false;
    }
    if (
      showAddForm.value &&
      !target?.closest(".lt-add-anchor") &&
      !target?.closest('[data-testid="lt-add-song-btn"]')
    ) {
      closeAddForm();
    }
  }

  function toggleQueueMenu() {
    queueMenuOpen.value = !queueMenuOpen.value;
    if (queueMenuOpen.value) {
      skipMenuOpen.value = false;
    }
  }

  function toggleSkipMenu() {
    skipMenuOpen.value = !skipMenuOpen.value;
    if (skipMenuOpen.value) {
      queueMenuOpen.value = false;
    }
  }

  function toggleMemberMenu(peerId: string) {
    openMenuPeerId.value = openMenuPeerId.value === peerId ? null : peerId;
  }

  onMounted(() => {
    document.addEventListener("click", handleDocumentClick);
  });

  onUnmounted(() => {
    document.removeEventListener("click", handleDocumentClick);
  });

  return {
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
  };
}
