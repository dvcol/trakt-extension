<script lang="ts" setup>
import { NEmpty } from 'naive-ui';
import { computed, onActivated } from 'vue';
import { useRoute } from 'vue-router';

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
import {
  type SearchResult,
  useSearchStore,
  useSearchStoreRefs,
} from '~/stores/data/search.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useI18n } from '~/utils/i18n.utils';
import { useActiveAndDocumentVisible } from '~/utils/store.utils';

const i18n = useI18n('search');

const { footerOpen } = useAppStateStoreRefs();

const { searchResults, idle, loading, failed, pagination, pageSize, search } =
  useSearchStoreRefs();
const { fetchSearchResults, refreshSearch } = useSearchStore();

const { getImageSettings } = useExtensionSettingsStore();
const imageSettings = getImageSettings(Route.Search);

const route = useRoute();
onActivated(() => {
  // The pending selection has already started a read, even if the toolbar transition is still running.
  if (!route.meta.selectedText) return refreshSearch();
});
useActiveAndDocumentVisible({ onVisible: refreshSearch });

const list = useListScroll<SearchResult>(searchResults);

const rows = addLoadMore(list, pagination, search);
const failureMessage = computed(() => {
  if (loading.value) return i18n('retrying');
  return i18n(list.value.length ? 'incomplete' : 'load');
});

const nextPage = ({ page }: { page: number }) => {
  if (failed.value || loading.value || page < 2) return Promise.resolve(false);
  return fetchSearchResults({ page }).catch(() => false);
};
const { onScroll, onLoadMore } = useListScrollEvents(nextPage, {
  data: list,
  pagination,
  loading,
});

const { scrolled, listRef, onClick } = useBackToTop();
const { onItemClick } = usePanelItem();
</script>

<template>
  <div class="container">
    <NEmpty v-if="idle" size="large" :description="i18n('hint')" />
    <ListStatus
      v-else-if="failed"
      :message="failureMessage"
      :empty="!list.length"
      :loading="loading"
      :progress="loading"
      :retry-label="i18n('retry')"
      @retry="refreshSearch"
    />
    <ListScroll
      v-if="!idle && (!failed || list.length)"
      ref="listRef"
      hide-date
      :items="loading || failed ? list : rows"
      :pagination="pagination"
      :page-size="pageSize"
      :loading="loading"
      :backdrop="imageSettings.backdrop"
      :poster-type="imageSettings.type"
      show-played
      show-watching
      show-collected
      @on-scroll="scrolled = true"
      @on-scroll-top="scrolled = false"
      @on-scroll-bottom="onScroll"
      @onload-more="onLoadMore"
      @on-item-click="onItemClick"
    >
      <template #buttons="{ open, item, loading: itemLoading }">
        <ListButtons
          v-if="isListItemType(item?.type)"
          :disabled="!open"
          :loading="itemLoading"
          :item="item"
          :route="Route.Search"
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
