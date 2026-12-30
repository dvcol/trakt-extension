<script setup lang="ts">
import { NButton, NSpin } from 'naive-ui';

defineProps<{
  message: string;
  empty: boolean;
  loading: boolean;
  progress: boolean;
  progressMessage: string;
  retryLabel?: string;
}>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <div class="list-status" :class="{ empty }" :role="progress ? 'status' : 'alert'">
    <div class="message">
      <span v-if="!progress || retryLabel" :aria-hidden="progress">
        {{ message }}
      </span>
      <span class="progress" :aria-hidden="!progress">
        <NSpin :size="16" />
        {{ progressMessage }}
      </span>
    </div>
    <NButton
      v-if="retryLabel"
      type="primary"
      size="small"
      :disabled="loading"
      @click="$emit('retry')"
    >
      {{ retryLabel }}
    </NButton>
  </div>
</template>

<style lang="scss" scoped>
@use '~/styles/layout' as layout;

.list-status {
  position: absolute;

  // The Search field can keep the drawer open after scrolling to the last row.
  top: calc(#{layout.$safe-header-open-drawer-height} + 1.5rem);
  inset-inline: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  box-sizing: border-box;
  width: fit-content;
  max-width: calc(100% - 1rem);
  margin-inline: auto;
  padding: 0.5rem 0.75rem;
  font-size: 0.875rem;
  line-height: 1.4;
  background: var(--color-background);
  border-radius: 0.5rem;
  box-shadow: 0 2px 8px var(--bg-color-30);

  &.empty {
    top: 50%;
    transform: translateY(-50%);
  }
}

.message {
  display: grid;

  > span {
    grid-area: 1 / 1;
  }

  // Size the card for both messages so a second click cannot hit a row underneath.
  > span[aria-hidden='true'] {
    visibility: hidden;
  }
}

.progress {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
</style>
