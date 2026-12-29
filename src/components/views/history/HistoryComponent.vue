<script lang="ts" setup>
import { computed, onActivated, onBeforeMount, onDeactivated, ref, watch } from 'vue';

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
import { isListItemType } from '~/models/list.model';
import { Route } from '~/models/router.model';
import { useAppStateStoreRefs } from '~/stores/app-state.store';
import { usePlaybackRefresh } from '~/stores/composable/use-playback-refresh';
import { useActivityStore } from '~/stores/data/activity.store';
import { useHistoryStore, useHistoryStoreRefs } from '~/stores/data/history.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';

const { footerOpen, panelOpen, panelDirty } = useAppStateStoreRefs();

const {
  history: plays,
  filteredHistory,
  pagination,
  loading,
  failed,
  pageSize,
  belowThreshold,
  searchHistory,
} = useHistoryStoreRefs();
const { refreshHistory, retryHistory } = useHistoryStore();

const i18n = useI18n('history');

const { user, isAuthenticated } = useAuthSettingsStoreRefs();
const active = ref(false);
const reload = () => {
  if (!active.value || !isAuthenticated.value) return;
  return failed.value ? retryHistory() : refreshHistory();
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

const paginated = addLoadMore(list, pagination, searchHistory);
// The retry action owns the failed page. Hide pagination controls and completion labels until it succeeds.
const history = computed(() => (failed.value ? list.value : paginated.value));
const failureMessage = computed(() => {
  if (loading.value) return i18n('retrying');
  return i18n(plays.value.length ? 'incomplete' : 'load');
});

const { scrolled, listRef, onClick } = useBackToTop();
const { onItemClick } = usePanelItem();

const nextPage = async (query: { page: number }) =>
  !failed.value && refreshHistory(query);
const { onScroll, onUpdated, onLoadMore } = useListScrollEvents(nextPage, {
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
usePlaybackRefresh({ refresh: reload, scrolled, panelOpen });
</script>

<template>
  <div class="container">
    <ListStatus
      v-if="failed"
      :message="failureMessage"
      :empty="!history.length"
      :loading="loading"
      :progress="loading"
      :retry-label="i18n('retry')"
      @retry="retryHistory"
    />
    <ListScroll
      v-if="!failed || history.length"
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
  position: relative;
  width: 100%;
  height: 100%;
}
</style>
