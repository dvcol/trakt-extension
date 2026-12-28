<script setup lang="ts">
import { NButton, NSpin } from 'naive-ui';

import { computed } from 'vue';

import type { CalendarDirection } from '~/stores/composable/use-calendar-window';

import { useI18n } from '~/utils/i18n.utils';

const props = defineProps<{
  failed?: CalendarDirection;
  progress?: CalendarDirection;
  loading: boolean;
  empty: boolean;
  filtered?: boolean;
}>();
defineEmits<{ retry: [] }>();

const i18n = useI18n('common', 'calendar');
const message = computed(() => {
  if (props.progress)
    return i18n(props.progress === 'reload' && !props.empty ? 'updating' : 'loading');
  if (props.filtered) return i18n('filtered');
  if (props.empty) return i18n('load');
  return i18n(props.failed ?? 'load');
});
</script>

<template>
  <div class="calendar-status" :class="{ empty }" :role="progress ? 'status' : 'alert'">
    <NSpin v-if="progress" :size="16" />
    <span>{{ message }}</span>
    <NButton
      v-if="failed && !progress && !filtered"
      type="primary"
      size="small"
      :disabled="loading"
      @click="$emit('retry')"
    >
      {{ i18n('retry') }}
    </NButton>
  </div>
</template>

<style lang="scss" scoped>
@use '~/styles/layout' as layout;

.calendar-status {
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
