<script setup lang="ts">
import { computed } from 'vue';

import type { ButtonProps, IconProps } from 'naive-ui';

import type { ListScrollItem } from '~/models/list-scroll.model';

import ListButton from '~/components/common/list/ListButton.vue';
import IconCancel from '~/components/icons/IconCancel.vue';
import IconConfirmCircle from '~/components/icons/IconConfirmCircle.vue';
import { listCheckinQuery, viewingMatch } from '~/models/watching.model';
import { Logger } from '~/services/logger.service';
import { type CheckinQuery, useCancelWatching } from '~/stores/composable/use-watching';
import { useWatchingStoreRefs } from '~/stores/data/watching.store';
import { useI18n } from '~/utils/i18n.utils';

const { disabled, item } = defineProps<{
  disabled?: boolean;
  loading?: boolean;
  item?: ListScrollItem;
  buttonProps?: ButtonProps;
  iconProps?: IconProps;
}>();

const emit = defineEmits<{
  (e: 'onClick', payload: { query: CheckinQuery; request: Promise<unknown> }): void;
}>();

const i18n = useI18n('list', 'button', 'checkin');

const { watching: active, loading: watchLoading, stale } = useWatchingStoreRefs();
const media = computed(() => listCheckinQuery(item));
const match = computed(() => viewingMatch(active.value, media.value));
const watching = computed(() => match.value === 'current');

const { cancel, checkin } = useCancelWatching();
const onClick = async () => {
  const query = media.value;
  if (
    disabled ||
    watchLoading.value ||
    stale.value ||
    !query ||
    match.value === 'conflict'
  )
    return;
  try {
    let request: Promise<unknown>;
    if (watching.value) request = cancel(query);
    else request = checkin(query);
    emit('onClick', { query, request });
    await request;
  } catch (error) {
    Logger.error('Failed to checkin', { query, error });
  }
};
</script>

<template>
  <ListButton
    v-if="match !== 'conflict'"
    :disabled="disabled"
    :loading="loading || watchLoading"
    :colored="watching"
    :button-props="{
      type: 'error',
      ...buttonProps,
      disabled: disabled || stale || watchLoading || buttonProps?.disabled,
    }"
    :icon-props="{ component: watching ? IconCancel : IconConfirmCircle, ...iconProps }"
    @on-click="onClick"
  >
    <span>{{ i18n(watching ? 'cancel' : 'checkin', 'common', 'button') }}</span>
  </ListButton>
</template>
