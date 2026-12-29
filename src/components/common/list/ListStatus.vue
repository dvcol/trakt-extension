<script setup lang="ts">
import { NButton, NSpin } from 'naive-ui';

defineProps<{
  message: string;
  empty: boolean;
  loading: boolean;
  progress: boolean;
  retryLabel?: string;
}>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <div class="list-status" :class="{ empty }" :role="progress ? 'status' : 'alert'">
    <NSpin v-if="progress" :size="16" />
    <span>{{ message }}</span>
    <NButton
      v-if="retryLabel && !progress"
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
  top: calc(#{layout.$safe-navbar-height} + 1.5rem);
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
  background: var(--background-color);
  border-radius: 0.5rem;
  box-shadow: 0 2px 8px var(--bg-color-30);

  &.empty {
    top: 50%;
    transform: translateY(-50%);
  }
}
</style>
