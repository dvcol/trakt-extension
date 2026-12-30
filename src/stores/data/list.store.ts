import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';

import type { AnyList, AnyListDateTypes, ListEntity, ListItemTypes, ListTarget, ListTypes } from '~/models/list.model';

import { ListType, isNamedList, listAddress, listKey } from '~/models/list.model';
import { PageSize } from '~/models/page-size.model';
import { Logger } from '~/services/logger.service';
import { namedListTopic } from '~/services/trakt/profile-edits';
import { useListEdits } from '~/stores/composable/use-list-edits';
import { useListPages } from '~/stores/composable/use-list-pages';
import { useProfileEdits } from '~/stores/composable/use-profile-edits';
import { useListsStoreRefs } from '~/stores/data/lists.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { useBelowThreshold, useSearchFilter } from '~/utils/store.utils';

type Membership = {
  list: ListEntity;
  limit?: number;
  entries: Set<string>;
  unresolved: Set<string>;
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

  const unavailable = reactive(new Set<string>());
  const blockActions = (list: ListEntity) => unavailable.add(listKey(list));
  const memberships = reactive(new Map<string, Membership>());
  function isListUnavailable(list: ListEntity, target?: ListTarget) {
    const key = listKey(list);
    if (unavailable.has(key)) return true;
    return !!target && !!memberships.get(key)?.unresolved.has(`${target.type}:${target.id}`);
  }
  const saveState = async () => storage.local.set(ListStoreConstants.LocalPageSize, pageSize.value);
  const restoreState = async () => {
    const restored = await storage.local.get<number>(ListStoreConstants.LocalPageSize);
    if (restored === pageSize.value) return;
    if (restored !== undefined) pageSize.value = restored;
  };

  const { activeList, lists } = useListsStoreRefs();

  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const pages = useListPages({
    activeList,
    pageSize,
    denied: forgetMembership,
    memberships,
    record({ list, limit, rows, complete, merge }) {
      if (!isNamedList(list) && list.type !== ListType.Watchlist && list.type !== ListType.Favorites) return;
      const id = listKey(list);
      // An item missing from a replacement page may have moved. Wait for a row or a complete list.
      const known = memberships.get(id);
      const wasBlocked = unavailable.delete(id);
      const unresolved = !complete && known ? known.unresolved : new Set<string>();
      if (!complete && known && (wasBlocked || !merge)) {
        known.entries.forEach(key => unresolved.add(key));
        if (wasBlocked) known.changes.forEach((_present, key) => unresolved.add(key));
      }
      const previous = wasBlocked ? undefined : known;
      const entries = merge && previous ? previous.entries : new Set<string>();
      /** A page may omit a confirmed change. An observed row or a complete read supersedes it. */
      const changes = !complete && previous ? previous.changes : new Map<string, boolean>();
      const observe = (key: string) => {
        unresolved.delete(key);
        entries.add(key);
        changes.delete(key);
      };
      rows.forEach(row => {
        if (row.type === 'movie') observe(`movie:${row.movie.ids.trakt}`);
        if (row.type === 'episode') observe(`episode:${row.episode.ids.trakt}`);
        if (row.type === 'season') observe(`season:${row.season.ids.trakt}`);
        if (row.type === 'show') observe(`show:${row.show.ids.trakt}`);
      });
      memberships.set(id, { list, limit, entries, changes, unresolved, complete });
    },
  });
  const edits = useListEdits({
    isAuthenticated,
    reconcile(list, reason) {
      if (reason === 'stale') blockActions(list);
      return pages.reconcileEdit(list, reason !== 'confirmed');
    },
    isListUnavailable,
    apply({ list, itemType, remove, targets }, { status, accepted }) {
      if (list.type === ListType.History || list.type === ListType.Collection) return;
      const key = listKey(list);
      const membership = memberships.get(key) ?? {
        list,
        entries: new Set<string>(),
        unresolved: new Set<string>(),
        changes: new Map<string, boolean>(),
        complete: false,
      };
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
  function forgetMembership(list: ListEntity) {
    blockActions(list);
    memberships.delete(listKey(list));
    edits.forget(list);
  }

  watch(
    () => lists?.value,
    (current, previous) => {
      if (!current || !previous) return;
      const available = new Set(current.map(listKey));
      const prior = new Set(previous.map(listKey));
      available.forEach(key => {
        if (!prior.has(key)) unavailable.delete(key);
      });
      previous.forEach(list => {
        if (!isNamedList(list) || available.has(listKey(list))) return;
        pages.forget(list);
        forgetMembership(list);
      });
    },
    { flush: 'sync' },
  );

  const canLoad = useBelowThreshold(threshold, pages.pagination);
  const belowThreshold = computed(() => !pages.failure.value && canLoad.value);
  const filteredListItems = useSearchFilter<AnyListDateTypes, AnyList>(pages.visible, searchList, anyListDateGetter);

  const clearState = () => {
    pages.reset();
    searchList.value = '';
    edits.reset();
    memberships.clear();
    unavailable.clear();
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

  const ready = ref(false);
  useProfileEdits(ready, key => {
    if (key === 'history') return;
    const affected = (list: ListEntity) => {
      if (isNamedList(list)) return key === namedListTopic(listAddress(list));
      return (list.type === ListType.Watchlist || list.type === ListType.Favorites) && key === list.type;
    };
    // A write can be queued even when the first membership read has failed.
    edits.markStale(affected);
    pages.refreshMemberships({ affected, stale: blockActions });
  });
  let lifetime: AbortSignal | undefined;
  let disposed = false;
  function dispose() {
    disposed = true;
    ready.value = false;
    lifetime?.removeEventListener('abort', dispose);
    pages.dispose();
    edits.dispose();
    clearState();
  }
  onScopeDispose(dispose);
  watch(
    [pageSize, activeList],
    ([size], [priorSize]) => {
      if (!ready.value) return;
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
    if (!disposed) ready.value = true;
  };

  return {
    listLoading: pages.loading,
    listFailure: pages.failure,
    viewActive: pages.viewActive,
    retryList: pages.retryList,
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
    isListUnavailable,
    isListTypeLoading,
    isItemListLoading: edits.isItemListLoading,
    addToOrRemoveFromList: edits.addToOrRemoveFromList,
  };
});

export const useListStoreRefs = () => storeToRefs(useListStore());
