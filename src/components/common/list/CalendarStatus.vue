<script setup lang="ts">
import { computed } from 'vue';

import ListStatus from './ListStatus.vue';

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
const progressMessage = computed(() => {
  const direction = props.progress ?? props.failed;
  return i18n(direction === 'reload' && !props.empty ? 'updating' : 'loading');
});
const message = computed(() => {
  if (props.filtered) return i18n('filtered');
  if (props.empty) return i18n('load');
  return i18n(props.failed ?? 'load');
});
</script>

<template>
  <ListStatus
    :message="message"
    :empty="empty"
    :loading="loading"
    :progress="!!progress"
    :progress-message="progressMessage"
    :retry-label="failed && !filtered ? i18n('retry') : undefined"
    @retry="$emit('retry')"
  />
</template>
