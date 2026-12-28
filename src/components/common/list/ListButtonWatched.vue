<script setup lang="ts">
import { computed, type PropType, toRefs, watch } from 'vue';

import type { ButtonProps, IconProps } from 'naive-ui';

import ListButton from '~/components/common/list/ListButton.vue';
import IconPlay from '~/components/icons/IconPlay.vue';
import IconRestore from '~/components/icons/IconRestore.vue';
import { type ListScrollItem } from '~/models/list-scroll.model';
import { isListItemType, ListType } from '~/models/list.model';
import { useItemPlayed } from '~/stores/composable/use-item-played';
import {
  type AddOrRemoveQuery,
  useWatchedUpdates,
} from '~/stores/composable/use-list-update';
import { useHistoryStore } from '~/stores/data/history.store';
import { useListStore } from '~/stores/data/list.store';
import { useMovieStoreRefs } from '~/stores/data/movie.store';
import { useShowStore } from '~/stores/data/show.store';
import {
  QuickActionDate,
  type QuickActionDates,
} from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';

const i18n = useI18n('list', 'watched');

const props = defineProps({
  item: {
    type: Object as PropType<ListScrollItem>,
    required: true,
  },
  historyRow: Boolean,
  dateType: {
    type: String as PropType<QuickActionDates>,
    required: false,
  },
  disabled: {
    type: Boolean,
    required: false,
  },
  loading: {
    type: Boolean,
    required: false,
  },
  disableFetch: {
    type: Boolean,
    required: false,
  },
  buttonProps: {
    type: Object as PropType<ButtonProps>,
    required: false,
  },
  iconProps: {
    type: Object as PropType<IconProps>,
    required: false,
  },
});

const emit = defineEmits<{
  (e: 'onClick', payload: { query: AddOrRemoveQuery; request: Promise<unknown> }): void;
}>();

const { disabled, disableFetch, item, dateType, loading } = toRefs(props);

const status = useItemPlayed(item);
const history = useHistoryStore();
const isViewing = computed(() => props.historyRow || !!item.value.meta?.historyRow);
const viewing = computed(() => {
  if (!isViewing.value) return;
  const play = history.viewing(item.value.id, item.value.meta?.source);
  if (!play || play.type !== item.value.type) return;
  const id = play.type === 'movie' ? play.movie.ids.trakt : play.episode.ids.trakt;
  if (id !== item.value.meta?.ids?.[play.type]?.trakt) return;
  return play;
});
const blocked = computed(
  () => isViewing.value && (!viewing.value || !history.canRemoveViewing),
);
const played = computed(() => isViewing.value || status.played.value);
const label = computed(() => {
  if (isViewing.value) return i18n('remove_viewing', 'common', 'button');
  return i18n(played.value ? 'remove_all_viewings' : 'watch', 'common', 'button');
});
const title = computed(() => {
  const date = isViewing.value
    ? viewing.value && new Date(viewing.value.watched_at).toLocaleString()
    : status.date.value;
  const action = played.value ? label.value : i18n('mark_watched', 'common', 'tooltip');
  return date ? `${action}: ${date}` : action;
});

const { isItemListLoading } = useListStore();

const isListLoading = computed(() => {
  if (!isListItemType(item.value.type)) return;
  const itemId = item.value.meta?.ids?.[item.value.type]?.trakt;
  if (!itemId) return false;
  return isItemListLoading({
    listType: ListType.History,
    itemType: item.value.type,
    itemId,
  });
});

const { loadingWatched } = useMovieStoreRefs();
const { getShowProgressLoading } = useShowStore();

const isLoading = computed(() => {
  if (loading?.value) return true;
  if (isViewing.value) return history.removing === item.value.id;
  if (isListLoading.value) return true;
  if (item.value.type === 'movie') return loadingWatched.value;
  if (!item.value?.meta?.ids?.show?.trakt) return false;
  return getShowProgressLoading(item.value?.meta?.ids?.show?.trakt);
});

const { addOrRemovePlayed, fetchWatched } = useWatchedUpdates();

const getQuery = (): AddOrRemoveQuery | undefined => {
  if (!isListItemType(item.value.type)) return;
  const trakt = item.value?.meta?.ids?.[item.value.type]?.trakt;
  if (!trakt) return;
  if (isViewing.value) {
    const play = viewing.value;
    if (!play) return;
    return {
      itemIds: { trakt },
      itemType: play.type,
      remove: true,
      viewing: play,
      showId: play.type === 'episode' ? play.show.ids.trakt : undefined,
    };
  }
  return {
    itemIds: { trakt },
    itemType: item.value.type,
    remove: played.value,
    showId: item.value?.meta?.ids?.show?.trakt,
  };
};

const onClick = (event?: MouseEvent | KeyboardEvent) => {
  if (disabled.value || (event instanceof KeyboardEvent && event.repeat)) return;
  if (
    !isListItemType(item.value.type) ||
    blocked.value ||
    isLoading.value ||
    props.buttonProps?.disabled
  )
    return;
  const query = getQuery();
  if (!query) return;

  if (!query.remove && dateType?.value === QuickActionDate.Release) {
    query.date = item.value?.meta?.released?.[item.value.type];
  }
  const request = addOrRemovePlayed(query);
  emit('onClick', { query, request });
};

watch(disabled, () => {
  if (isViewing.value || disabled.value || disableFetch.value) return;
  const query = getQuery();
  if (!query) return;
  return fetchWatched(query);
});
</script>

<template>
  <ListButton
    :disabled="disabled || blocked"
    :loading="isLoading"
    :colored="played"
    :button-props="{
      type: 'success',
      ...buttonProps,
      disabled: blocked || buttonProps?.disabled,
    }"
    :icon-props="{ component: played ? IconRestore : IconPlay, ...iconProps }"
    :title="title"
    @on-click="onClick"
  >
    <span>{{ label }}</span>
  </ListButton>
</template>
