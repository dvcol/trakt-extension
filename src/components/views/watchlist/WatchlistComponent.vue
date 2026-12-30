<script lang="ts" setup>
import {
  computed,
  onActivated,
  onBeforeMount,
  onDeactivated,
  onMounted,
  ref,
  watch,
} from 'vue';

import FloatingButton from '~/components/common/buttons/FloatingButton.vue';
import { useBackToTop } from '~/components/common/buttons/use-back-to-top';
import ListButtons from '~/components/common/list/ListButtons.vue';
import ListScroll from '~/components/common/list/ListScroll.vue';
import ListStatus from '~/components/common/list/ListStatus.vue';

import {
  addLoadMore,
  useListScroll,
  useListScrollEvents,
} from '~/components/common/list/use-list-scroll';
import { usePanelItem } from '~/components/common/panel/use-panel-item';
import { type AnyList, type AnyListDateTypes, isListItemType } from '~/models/list.model';

import { Route } from '~/models/router.model';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useActivityStore } from '~/stores/data/activity.store';
import {
  anyListDateGetter,
  useListStore,
  useListStoreRefs,
} from '~/stores/data/list.store';
import { useListsStoreRefs } from '~/stores/data/lists.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import {
  QuickAction,
  useExtensionSettingsStore,
  type QuickActions,
} from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';
import { useActiveAndDocumentVisible } from '~/utils/store.utils';
import { useWatchActivated } from '~/utils/vue.utils';

const i18n = useI18n('list');

const { footerOpen, panelOpen, panelDirty } = useAppStateStoreRefs();

const {
  filteredListItems,
  listItems: confirmed,
  pagination,
  listLoading,
  listFailure,
  pageSize,
  belowThreshold,
  searchList,
} = useListStoreRefs();
const { refreshList, retryList } = useListStore();
const { activeList } = useListsStoreRefs();

const { scrolled, listRef, onClick } = useBackToTop();
const { onItemClick } = usePanelItem();

const { user, isAuthenticated } = useAuthSettingsStoreRefs();
const active = ref(false);
const reload = () => {
  if (!active.value || !isAuthenticated.value) return;
  return listFailure.value ? retryList() : refreshList();
};
const activate = () => {
  if (active.value) return;
  active.value = true;
  return reload();
};
onBeforeMount(activate);
onActivated(activate);
onDeactivated(() => {
  active.value = false;
});
// The store resets synchronously, including when a user signs out and back in during one tick.
watch(() => [user.value, isAuthenticated.value], reload);

const list = useListScroll<AnyList, AnyListDateTypes>(
  filteredListItems,
  anyListDateGetter,
);
const paginated = addLoadMore(list, pagination, searchList);
const listItems = computed(() => (listFailure.value ? list.value : paginated.value));
const failureMessage = computed(() => {
  if (listLoading.value) return i18n('retrying');
  if (listFailure.value?.changed) return i18n('changed');
  return i18n(confirmed.value.length ? 'incomplete' : 'load');
});

const nextPage = (query: { page: number }) => {
  if (listFailure.value) return Promise.resolve(false);
  return refreshList(query);
};

const { onScroll, onUpdated, onLoadMore } = useListScrollEvents(nextPage, {
  data: listItems,
  pagination,
  loading: listLoading,
  belowThreshold,
  active,
});

const { getImageSettings } = useExtensionSettingsStore();
const imageSettings = getImageSettings(Route.Watchlist);

const onButtonClick = async ({
  button,
  request,
}: {
  button: QuickActions;
  request: Promise<unknown>;
}) => {
  if (button === QuickAction.List) return;
  const owner = user.value;
  await request;
  if (owner === user.value && isAuthenticated.value) {
    await refreshList(undefined, { force: true });
  }
};

const { getEvicted } = useActivityStore();
useWatchActivated(
  watch(getEvicted(Route.Watchlist), async _evicted => {
    if (!_evicted) return;
    if (scrolled.value) return;
    await refreshList();
  }),
);

onMounted(() => {
  watch(panelOpen, async value => {
    if (!value && panelDirty.value) await reload();
  });
  watch(activeList, () => onClick());
});

useActiveAndDocumentVisible({
  onVisible: reload,
});
</script>

<template>
  <div class="container">
    <ListStatus
      v-if="listFailure"
      :message="failureMessage"
      :empty="!list.length"
      :loading="listLoading"
      :progress="listLoading"
      :retry-label="i18n('retry')"
      @retry="retryList"
    />
    <ListScroll
      v-if="!listFailure || list.length"
      ref="listRef"
      hide-date
      :items="listItems"
      :loading="listLoading"
      :pagination="pagination"
      :page-size="pageSize"
      :backdrop="imageSettings.backdrop"
      :poster-type="imageSettings.type"
      show-played
      show-watching
      show-collected
      @on-scroll="scrolled = true"
      @on-scroll-top="scrolled = false"
      @on-scroll-bottom="onScroll"
      @on-updated="onUpdated"
      @onload-more="onLoadMore"
      @on-item-click="onItemClick"
    >
      <template #buttons="{ open, item, loading: itemLoading }">
        <ListButtons
          v-if="isListItemType(item?.type)"
          :disabled="!open"
          :loading="itemLoading"
          :item="item"
          :route="Route.Watchlist"
          @on-click="onButtonClick"
        />
      </template>
    </ListScroll>
    <FloatingButton
      :show="!footerOpen && scrolled && list.length > 0"
      @on-click="onClick"
    >
      {{ i18n('back_to_top', 'common', 'button') }}
    </FloatingButton>
  </div>
</template>

<style lang="scss" scoped>
.container {
  width: 100%;
  height: 100%;
}
</style>
