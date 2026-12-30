<script setup lang="ts">
import { computed, type PropType, toRefs, watch } from 'vue';

import type { ButtonProps, IconProps } from 'naive-ui';

import ListButton from '~/components/common/list/ListButton.vue';
import IconList from '~/components/icons/IconList.vue';
import IconRestore from '~/components/icons/IconRestore.vue';
import { type ListScrollItem } from '~/models/list-scroll.model';
import {
  type AddOrRemoveListQuery,
  isListItemType,
  type ListEntity,
  listKey,
  listLabel,
} from '~/models/list.model';
import { useListStore } from '~/stores/data/list.store';
import { useI18n } from '~/utils/i18n.utils';

const i18n = useI18n('list', 'button', 'list');

const props = defineProps({
  item: {
    type: Object as PropType<ListScrollItem>,
    required: true,
  },
  list: {
    type: Object as PropType<ListEntity>,
    required: true,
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
  (
    e: 'onClick',
    payload: { query: AddOrRemoveListQuery; request: Promise<unknown> },
  ): void;
}>();

const { disabled, disableFetch, item, list, loading } = toRefs(props);

const {
  isListUnavailable,
  isItemListLoading,
  addToOrRemoveFromList,
  isItemInList,
  refreshList,
} = useListStore();

const target = computed(() => {
  const { type, meta } = item.value;
  if (!isListItemType(type)) return;
  const id = meta?.ids?.[type]?.trakt;
  if (!id) return;
  return { type, id };
});

const isLoading = computed(() => {
  if (loading.value) return true;
  if (!target.value) return;
  return isItemListLoading({
    listType: list.value.type,
    listId: listKey(list.value),
    itemType: target.value.type,
    itemId: target.value.id,
  });
});

const unavailable = computed(() => isListUnavailable(list.value, target.value));

const checked = computed(() => {
  if (!target.value) return false;
  return isItemInList(listKey(list.value), target.value.type, target.value.id);
});

const label = computed(() => {
  if (checked.value) return i18n('remove', 'common', 'button');
  return listLabel(list.value) ?? i18n(list.value.name, 'list');
});

const onClick = () => {
  if (disabled.value || isLoading.value || unavailable.value) return;
  if (!target.value) return;

  const query = {
    list: list.value,
    itemIds: { trakt: target.value.id },
    itemType: target.value.type,
    remove: checked.value,
  };
  const request = addToOrRemoveFromList(query);
  emit('onClick', { query, request });
};

watch(disabled, (_disabled, _previous, cleanup) => {
  if (disabled.value || disableFetch.value) return;
  if (!list.value) return;
  const request = new AbortController();
  cleanup(() => request.abort());
  return refreshList(
    { list: list.value },
    { signal: request.signal, updateState: false },
  );
});
</script>

<template>
  <ListButton
    :disabled="disabled || unavailable"
    :loading="isLoading"
    :colored="checked"
    :button-props="{
      type: 'warning',
      ...buttonProps,
      disabled: unavailable || buttonProps?.disabled,
    }"
    :icon-props="{ component: checked ? IconRestore : IconList, ...iconProps }"
    @on-click="onClick"
  >
    <span>{{ label }}</span>
  </ListButton>
</template>
