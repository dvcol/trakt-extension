<script lang="ts" setup>
import { onActivated, onBeforeMount, onDeactivated, ref, watch } from 'vue';

import FloatingButton from '~/components/common/buttons/FloatingButton.vue';
import { useBackToTop } from '~/components/common/buttons/use-back-to-top';
import ListButtons from '~/components/common/list/ListButtons.vue';
import ListScroll from '~/components/common/list/ListScroll.vue';
import {
  addLoadMore,
  useListScroll,
  useListScrollEvents,
} from '~/components/common/list/use-list-scroll';
import { usePanelItem } from '~/components/common/panel/use-panel-item';
import { isListItemType } from '~/models/list.model';
import { Route } from '~/models/router.model';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { useActivityStore } from '~/stores/data/activity.store';
import { useHistoryStore, useHistoryStoreRefs } from '~/stores/data/history.store';
import { useWatchingStoreRefs } from '~/stores/data/watching.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';
import { useActiveAndDocumentVisible } from '~/utils/store.utils';

const { footerOpen, panelOpen, panelDirty } = useAppStateStoreRefs();

const { filteredHistory, pagination, loading, pageSize, belowThreshold, searchHistory } =
  useHistoryStoreRefs();
const { refreshHistory } = useHistoryStore();
const { isWatching } = useWatchingStoreRefs();

const i18n = useI18n('history');

const { user, isAuthenticated } = useAuthSettingsStoreRefs();
const active = ref(false);
const reload = () => {
  if (active.value && isAuthenticated.value) return refreshHistory();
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
watch([user, isAuthenticated], reload, { flush: 'sync' });

const list = useListScroll(filteredHistory, 'watched_at');

const history = addLoadMore(list, pagination, searchHistory);

const { scrolled, listRef, onClick } = useBackToTop();
const { onItemClick } = usePanelItem();

const { onScroll, onUpdated, onLoadMore } = useListScrollEvents(refreshHistory, {
  data: history,
  pagination,
  loading,
  belowThreshold,
  active,
});

const { getImageSettings } = useExtensionSettingsStore();
const imageSettings = getImageSettings(Route.History);

const activity = useActivityStore();
watch([() => activity.historyRevision, () => activity.evicted.history, scrolled], () => {
  if (activity.evicted.history && (!scrolled.value || !history.value.length))
    return reload();
});
watch(panelOpen, open => {
  if (!open && panelDirty.value) return reload();
});
watch(isWatching, () => {
  if (!panelOpen.value) return reload();
});

useActiveAndDocumentVisible({ onVisible: reload });
</script>

<template>
  <div class="container">
    <ListScroll
      ref="listRef"
      :items="history"
      :loading="loading"
      :pagination="pagination"
      :page-size="pageSize"
      :backdrop="imageSettings.backdrop"
      :poster-type="imageSettings.type"
      show-watching
      show-collected
      show-tag-loader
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
          :route="Route.History"
        />
      </template>
    </ListScroll>
    <FloatingButton :show="!footerOpen && scrolled" @on-click="onClick">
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
