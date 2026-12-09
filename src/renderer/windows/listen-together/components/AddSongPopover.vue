<script setup lang="ts">
import { ref } from "vue";

defineProps<{
  modelValue: string;
  error: string | null;
  adding: boolean;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: string];
  submit: [];
  close: [];
}>();

const inputEl = ref<HTMLInputElement | null>(null);

function focusInput() {
  inputEl.value?.focus();
}

defineExpose({ focusInput });
</script>

<template>
  <form
    class="lt-add-popover lt-add-anchor"
    data-testid="lt-add-popover"
    @submit.prevent="emit('submit')"
  >
    <div class="lt-invite-popover-header">
      <span class="lt-invite-popover-title">Add Song</span>
      <button
        type="button"
        class="lt-icon-btn"
        aria-label="Close add song dialog"
        @click="emit('close')"
      >
        <span class="material-symbols-outlined">close</span>
      </button>
    </div>
    <input
      ref="inputEl"
      :value="modelValue"
      type="text"
      class="lt-input"
      placeholder="Paste YouTube Music link…"
      @input="
        emit('update:modelValue', ($event.target as HTMLInputElement).value)
      "
      @keydown.esc.stop.prevent="emit('close')"
    />
    <div class="lt-add-form-actions">
      <button
        type="submit"
        class="lt-btn lt-btn-primary lt-btn-sm"
        :disabled="adding"
      >
        {{ adding ? "Adding…" : "Add" }}
      </button>
      <button
        type="button"
        class="lt-btn lt-btn-sm"
        @click="emit('close')"
      >
        Cancel
      </button>
    </div>
    <p v-if="error" class="lt-error-text">{{ error }}</p>
  </form>
</template>

<style scoped>
.lt-add-popover {
  position: absolute;
  top: calc(100% + 4px);
  left: 8px;
  right: 8px;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid #323232;
  border-radius: 8px;
  background-color: #111111;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.78);
}

.lt-add-form-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
</style>
