import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';

import type { AnyList, AnyListDateTypes, ListEntity, ListItemTypes, ListTypes } from '~/models/list.model';

import { ListType } from '~/models/list.model';
import { PageSize } from '~/models/page-size.model';
import { Logger } from '~/services/logger.service';
import { useListEdits } from '~/stores/composable/use-list-edits';
import { useListPages } from '~/stores/composable/use-list-pages';
import { useListsStoreRefs } from '~/stores/data/lists.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { useBelowThreshold, useSearchFilter } from '~/utils/store.utils';

type Membership = {
  entries: Set<string>;
  changes: Map<string, boolean>;
  complete: boolean;
};
const ListStoreConstants = {
  Store: 'data.list',
  LocalPageSize: 'data.list.page-size',
} as const;

export const anyListDateGetter = (item: AnyList) => {
  if (!item) return;
  if ('listed_at' in item) return item.listed_at;
  if ('last_collected_at' in item) return item.last_collected_at;
  if ('collected_at' in item) return item.collected_at;
};

export const useListStore = defineStore(ListStoreConstants.Store, () => {
  const pageSize = ref(PageSize.p100);

  const searchList = ref('');
  const threshold = ref(4);

  const memberships = reactive(new Map<string, Membership>());
  const saveState = async () => storage.local.set(ListStoreConstants.LocalPageSize, pageSize.value);
  const restoreState = async () => {
    const restored = await storage.local.get<number>(ListStoreConstants.LocalPageSize);
    if (restored === pageSize.value) return;
    if (restored !== undefined) pageSize.value = restored;
  };

  const { activeList } = useListsStoreRefs();

  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const pages = useListPages({
    activeList,
    pageSize,
    record({ list, rows, complete, merge }) {
      if (list.type !== ListType.List && list.type !== ListType.Watchlist && list.type !== ListType.Favorites) return;
      const id = String(list.id);
      const previous = memberships.get(id);
      const entries = merge && previous ? previous.entries : new Set<string>();
      /** A page may omit a confirmed change. An observed row or a complete read supersedes it. */
      const changes = !complete && previous ? previous.changes : new Map<string, boolean>();
      const observe = (key: string) => {
        entries.add(key);
        changes.delete(key);
      };
      rows.forEach(row => {
        if (row.type === 'movie') observe(`movie:${row.movie.ids.trakt}`);
        if (row.type === 'episode') observe(`episode:${row.episode.ids.trakt}`);
        if (row.type === 'season') observe(`season:${row.season.ids.trakt}`);
        if (row.type === 'show') observe(`show:${row.show.ids.trakt}`);
      });
      memberships.set(id, { entries, changes, complete });
    },
  });
  const edits = useListEdits({
    isAuthenticated,
    reconcile: pages.reconcileEdit,
    apply({ list, itemType, remove, targets }, { status, accepted }) {
      if (list.type === ListType.History || list.type === ListType.Collection || list.type === ListType.Collaboration) return;
      const key = String(list.id);
      const membership = memberships.get(key) ?? { entries: new Set<string>(), changes: new Map<string, boolean>(), complete: false };
      if (status === 'unknown') {
        membership.complete = false;
        targets.forEach(ids => {
          const id = `${itemType}:${ids.trakt}`;
          membership.entries.delete(id);
          membership.changes.delete(id);
        });
      }
      accepted.forEach(ids => {
        const id = `${itemType}:${ids.trakt}`;
        membership.entries.delete(id);
        membership.changes.set(id, !remove);
      });
      memberships.set(key, membership);
    },
  });
  const canLoad = useBelowThreshold(threshold, pages.pagination);
  const belowThreshold = computed(() => !pages.failed.value && canLoad.value);
  const filteredListItems = useSearchFilter<AnyListDateTypes, AnyList>(pages.visible, searchList, anyListDateGetter);

  const clearState = () => {
    pages.reset();
    searchList.value = '';
    edits.reset();
    memberships.clear();
  };

  watch([user, isAuthenticated], clearState, { flush: 'sync' });

  /** An incomplete list cannot establish absence for an unseen media ID. */
  const isItemInList = (listId: ListEntity['id'], itemType: ListItemTypes, itemId: string | number) => {
    const membership = memberships.get(String(listId));
    if (!membership) return;
    const id = `${itemType}:${itemId}`;
    if (membership.entries.has(id)) return true;
    return membership.changes.get(id) ?? (membership.complete ? false : undefined);
  };

  const isListTypeLoading = (listType: ListTypes) => computed(() => pages.readingType(listType) || edits.writingType(listType));

  let ready = false;
  let lifetime: AbortSignal | undefined;
  let disposed = false;
  function dispose() {
    disposed = true;
    ready = false;
    lifetime?.removeEventListener('abort', dispose);
    pages.dispose();
    edits.dispose();
    clearState();
  }
  onScopeDispose(dispose);
  watch(
    [pageSize, activeList],
    ([size], [priorSize]) => {
      if (!ready) return;
      searchList.value = '';
      if (size !== priorSize) saveState().catch(error => Logger.error('Failed to save list page size', error));
      return pages.refreshList();
    },
    { flush: 'sync' },
  );

  const initListStore = async (signal?: AbortSignal) => {
    if (disposed || signal?.aborted) return;
    lifetime?.removeEventListener('abort', dispose);
    lifetime = signal;
    lifetime?.addEventListener('abort', dispose, { once: true });
    await restoreState();
    if (!disposed) ready = true;
  };

  return {
    listLoading: pages.loading,
    listItems: pages.rows,
    pagination: pages.pagination,
    pageSize,
    searchList,
    clearState,
    belowThreshold,
    loadingPlaceholder: pages.placeholders,
    fetchListItems: pages.fetchListItems,
    fetchAll: pages.fetchAll,
    refreshList: pages.refreshList,
    filteredListItems,
    initListStore,
    isListLoading: pages.isListLoading,
    isItemInList,
    isListTypeLoading,
    isItemListLoading: edits.isItemListLoading,
    addToOrRemoveFromList: edits.addToOrRemoveFromList,
  };
});

export const useListStoreRefs = () => storeToRefs(useListStore());
