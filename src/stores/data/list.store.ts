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

type MinimalItem = Partial<Record<ListItemTypes, { ids: Pick<TraktApiIds, 'trakt'> }>>;

type ListDictionary = Record<string, Partial<Record<ListItemTypes, Record<string, boolean>>>>;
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

  const listDictionary = reactive<ListDictionary>({});
  const saveState = async () => storage.local.set(ListStoreConstants.LocalPageSize, pageSize.value);
  const restoreState = async () => {
    const restored = await storage.local.get<number>(ListStoreConstants.LocalPageSize);
    if (restored === pageSize.value) return;
    if (restored !== undefined) pageSize.value = restored;
  };

  const updateDictionary = (list: ListEntity, item: MinimalItem, remove?: boolean) => {
    if (![ListType.List, ListType.Watchlist, ListType.Favorites].map(String).includes(list.type)) return;
    const _id = list.id.toString();

    if (!listDictionary[_id]) listDictionary[_id] = {};
    if ('movie' in item && item.movie?.ids?.trakt !== undefined) {
      if (!listDictionary[_id].movie) listDictionary[_id].movie = {};
      listDictionary[_id].movie![item.movie.ids.trakt.toString()] = !remove;
    } else if ('episode' in item && item.episode?.ids?.trakt !== undefined) {
      if (!listDictionary[_id].episode) listDictionary[_id].episode = {};
      listDictionary[_id].episode![item.episode.ids.trakt.toString()] = !remove;
    } else if ('season' in item && item.season?.ids?.trakt !== undefined) {
      if (!listDictionary[_id].season) listDictionary[_id].season = {};
      listDictionary[_id].season![item.season.ids.trakt.toString()] = !remove;
    } else if ('show' in item && item.show?.ids?.trakt !== undefined) {
      if (!listDictionary[_id].show) listDictionary[_id].show = {};
      listDictionary[_id].show![item.show.ids.trakt.toString()] = !remove;
    }
  };

  const { activeList } = useListsStoreRefs();

  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const pages = useListPages({
    activeList,
    pageSize,
    record(list, rows) {
      rows.forEach(item => {
        if (item.type !== 'person') updateDictionary(list, item);
      });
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
    clearProxy(listDictionary);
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
        filter.forEach(ids => updateDictionary(list, { [itemType]: { ids } }, remove));
      } else if (listType === ListType.Favorites) {
        await TraktService[remove ? 'remove' : 'add'].favorites({ [`${itemType}s`]: filter.map(ids => ({ ids })) });
        filter.forEach(ids => updateDictionary(list, { [itemType]: { ids } }, remove));
      } else if (listType === ListType.Collection) {
        if (remove) {
          await TraktService.remove.collection({ [`${itemType}s`]: filter.map(ids => ({ ids })) });
        } else {
          const _date = date ? new Date(date).toISOString() : undefined;
          await TraktService.add.collection({ [`${itemType}s`]: filter.map(ids => ({ collected_at: _date, ids })) });
        }
      } else if ([ListType.List, ListType.Collaboration].includes(listType)) {
        await TraktService[remove ? 'remove' : 'add'].list({ id: userId!, list_id: listId, [`${itemType}s`]: filter.map(ids => ({ ids })) });
        filter.forEach(ids => updateDictionary(list, { [itemType]: { ids } }, remove));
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

  const isItemInList = (listId: ListEntity['id'], itemType: ListItemTypes, itemId: string | number) =>
    listDictionary[listId.toString()]?.[itemType]?.[itemId.toString()];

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
