import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';

import type { TraktApiIds } from '@dvcol/trakt-http-client/models';

import type { AddOrRemoveListQuery, AnyList, AnyListDateTypes, ListEntity, ListItemTypes, ListTypes } from '~/models/list.model';

import { ListType } from '~/models/list.model';
import { PageSize } from '~/models/page-size.model';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useListPages } from '~/stores/composable/use-list-pages';
import { useListsStoreRefs } from '~/stores/data/lists.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { useI18n } from '~/utils/i18n.utils';
import { useBelowThreshold, useSearchFilter } from '~/utils/store.utils';
import { clearProxy } from '~/utils/vue.utils';

type Membership = {
  entries: Map<string, boolean>;
  complete: boolean;
};
type ListTypeLoading = Partial<Record<ListTypes, boolean>>;
type ListDictionaryItemLoading = Partial<Record<ListTypes, Partial<Record<ListItemTypes, Record<string, boolean>>>>>;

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

  const typeLoading = reactive<ListTypeLoading>({});
  const typeItemLoading = reactive<ListDictionaryItemLoading>({});

  const searchList = ref('');
  const threshold = ref(4);

  const memberships = reactive(new Map<string, Membership>());
  const saveState = async () => storage.local.set(ListStoreConstants.LocalPageSize, pageSize.value);
  const restoreState = async () => {
    const restored = await storage.local.get<number>(ListStoreConstants.LocalPageSize);
    if (restored === pageSize.value) return;
    if (restored !== undefined) pageSize.value = restored;
  };

  /** A confirmed edit only changes the targeted media identity. */
  function updateMembership({ list, itemType, itemIds, remove }: AddOrRemoveListQuery) {
    if (list.type === ListType.Collaboration) return;
    const id = String(list.id);
    const membership = memberships.get(id) ?? { entries: new Map<string, boolean>(), complete: false };
    const targets = Array.isArray(itemIds) ? itemIds : [itemIds];
    targets.forEach(ids => membership.entries.set(`${itemType}:${ids.trakt}`, !remove));
    memberships.set(id, membership);
  }

  const { activeList } = useListsStoreRefs();

  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const pages = useListPages({
    activeList,
    pageSize,
    record({ list, rows, complete, merge }) {
      if (list.type !== ListType.List && list.type !== ListType.Watchlist && list.type !== ListType.Favorites) return;
      const id = String(list.id);
      const previous = memberships.get(id);
      const entries = merge && previous ? previous.entries : new Map<string, boolean>();
      rows.forEach(row => {
        if (row.type === 'movie') entries.set(`movie:${row.movie.ids.trakt}`, true);
        if (row.type === 'episode') entries.set(`episode:${row.episode.ids.trakt}`, true);
        if (row.type === 'season') entries.set(`season:${row.season.ids.trakt}`, true);
        if (row.type === 'show') entries.set(`show:${row.show.ids.trakt}`, true);
      });
      memberships.set(id, { entries, complete });
    },
  });
  const canLoad = useBelowThreshold(threshold, pages.pagination);
  const belowThreshold = computed(() => !pages.failed.value && canLoad.value);
  const filteredListItems = useSearchFilter<AnyListDateTypes, AnyList>(pages.visible, searchList, anyListDateGetter);

  const clearState = () => {
    pages.reset();
    searchList.value = '';
    clearProxy(typeLoading);
    clearProxy(typeItemLoading);
    memberships.clear();
  };

  watch([user, isAuthenticated], clearState, { flush: 'sync' });
  const i18n = useI18n('common', 'notification');

  const setItemListLoading = ({
    listType,
    itemType,
    itemId,
    loading: _loading,
  }: {
    listType: ListTypes;
    itemType: ListItemTypes;
    itemId: Pick<TraktApiIds, 'trakt'>;
    loading: boolean;
  }) => {
    if (!typeItemLoading[listType]) typeItemLoading[listType] = {};
    if (!typeItemLoading[listType]![itemType]) typeItemLoading[listType]![itemType] = {};
    typeItemLoading[listType][itemType][itemId.trakt.toString()] = _loading;
  };

  const addToOrRemoveFromList = async ({ list, itemType, itemIds, date, remove }: AddOrRemoveListQuery) => {
    const listId = list.id?.toString();
    const listType = list.type;
    const userId = list.owner?.username;
    const _itemIds = Array.isArray(itemIds) ? itemIds : [itemIds];

    if (!listType) throw new Error('List type is missing');
    if (listType === ListType.List || listType === ListType.Collaboration) {
      if (listId === undefined) throw new Error('List ID is missing');
      if (userId === undefined) throw new Error('User ID is missing');
    }

    if (!isAuthenticated.value) {
      Logger.error('Cannot adding item to list, user is not authenticated');
      return;
    }

    const filter = _itemIds.filter(id => {
      if (typeItemLoading[listType]?.[itemType]?.[id.trakt.toString()]) {
        Logger.warn('Already adding item to list', id);
        return false;
      }
      return true;
    });
    if (!filter.length) return;

    filter.forEach(id => setItemListLoading({ listType, itemType, itemId: id, loading: true }));
    typeLoading[listType] = true;

    try {
      if (listType === ListType.History) {
        if (remove) {
          await TraktService.remove.history({ [`${itemType}s`]: filter.map(ids => ({ ids })) });
        } else {
          const _date = date ? new Date(date).toISOString() : undefined;
          await TraktService.add.history({ [`${itemType}s`]: filter.map(ids => ({ watched_at: _date, ids })) });
        }
      } else if (listType === ListType.Watchlist) {
        await TraktService[remove ? 'remove' : 'add'].watchlist({ [`${itemType}s`]: filter.map(ids => ({ ids })) });
        updateMembership({ list, itemType, itemIds: filter, remove });
      } else if (listType === ListType.Favorites) {
        await TraktService[remove ? 'remove' : 'add'].favorites({ [`${itemType}s`]: filter.map(ids => ({ ids })) });
        updateMembership({ list, itemType, itemIds: filter, remove });
      } else if (listType === ListType.Collection) {
        if (remove) {
          await TraktService.remove.collection({ [`${itemType}s`]: filter.map(ids => ({ ids })) });
        } else {
          const _date = date ? new Date(date).toISOString() : undefined;
          await TraktService.add.collection({ [`${itemType}s`]: filter.map(ids => ({ collected_at: _date, ids })) });
        }
      } else if ([ListType.List, ListType.Collaboration].includes(listType)) {
        await TraktService[remove ? 'remove' : 'add'].list({ id: userId!, list_id: listId, [`${itemType}s`]: filter.map(ids => ({ ids })) });
        updateMembership({ list, itemType, itemIds: filter, remove });
      } else {
        Logger.error(`Unknown list type ${listType}.`);
      }
      NotificationService.message.success(
        [
          i18n(itemType, 'common', 'media', 'type'),
          i18n(remove ? 'removed_from' : 'added_to'),
          i18n(list.type, 'common', 'list').toLowerCase(),
          list.type === ListType.List ? `'${list.name}'` : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
    } catch (e) {
      Logger.error('Failed to add item to list');
      NotificationService.error(
        `Failed to add item to ${i18n(list.type, 'common', 'list').toLowerCase()}${list.type === ListType.List ? ` '${list.name}'` : ''}`,
        e,
      );
      throw e;
    } finally {
      filter.forEach(id => setItemListLoading({ listType, itemType, itemId: id, loading: false }));
      typeLoading[listType] = false;
    }
  };

  /** An incomplete list cannot establish absence for an unseen media ID. */
  const isItemInList = (listId: ListEntity['id'], itemType: ListItemTypes, itemId: string | number) => {
    const membership = memberships.get(String(listId));
    return membership?.entries.get(`${itemType}:${itemId}`) ?? (membership?.complete ? false : undefined);
  };

  const isItemListLoading = ({ listType, itemType, itemId }: { listType: ListTypes; itemType: ListItemTypes; itemId: string | number }) =>
    typeItemLoading[listType]?.[itemType]?.[itemId];

  const isListTypeLoading = (listType: ListTypes) => computed(() => pages.readingType(listType) || typeLoading[listType] === true);

  let ready = false;
  let lifetime: AbortSignal | undefined;
  let disposed = false;
  function dispose() {
    disposed = true;
    ready = false;
    lifetime?.removeEventListener('abort', dispose);
    pages.dispose();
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
    isItemListLoading,
    addToOrRemoveFromList,
    setItemListLoading,
  };
});

export const useListStoreRefs = () => storeToRefs(useListStore());
