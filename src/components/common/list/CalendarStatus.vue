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
const message = computed(() => {
  if (props.progress)
    return i18n(props.progress === 'reload' && !props.empty ? 'updating' : 'loading');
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
    :retry-label="failed && !filtered ? i18n('retry') : undefined"
    @retry="$emit('retry')"
  />
</template>
