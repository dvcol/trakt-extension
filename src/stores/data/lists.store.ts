import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';

import type { ListEntity } from '~/models/list.model';

import type { ErrorDictionary } from '~/utils/retry.utils';

import IconCheckedList from '~/components/icons/IconCheckedList.vue';
import IconGrid from '~/components/icons/IconGrid.vue';
import IconHeart from '~/components/icons/IconHeart.vue';
import IconList from '~/components/icons/IconList.vue';
import { DefaultLists, ListType, isNamedList, listKey } from '~/models/list.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { ErrorCount } from '~/utils/retry.utils';
import { clearProxy } from '~/utils/vue.utils';

const DefaultList: ListEntity[] = Object.values(DefaultLists);

const ListsStoreConstants = {
  Store: 'data.lists',
} as const;

export const useListsStore = defineStore(ListsStoreConstants.Store, () => {
  const loading = ref(false);
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  let revision = 0;
  let restored: string | undefined;
  let initialized = false;
  let resetting = false;

  const lists = ref<ListEntity[]>(DefaultList);
  const activeList = ref<ListEntity>(DefaultLists.Watchlist);

  const listsErrors = reactive<ErrorDictionary>({});
  ErrorService.registerDictionary('lists', listsErrors);

  const clearState = () => {
    revision += 1;
    loading.value = false;
    restored = undefined;
    resetting = true;
    lists.value = DefaultList;
    activeList.value = DefaultLists.Watchlist;
    clearProxy(listsErrors);
    resetting = false;
  };

  watch([user, isAuthenticated], clearState, { flush: 'sync' });
  onScopeDispose(clearState);

  /** Apply each catalog on arrival so an unrelated slow lookup cannot delay revocation. */
  async function discover(type: typeof ListType.List | typeof ListType.Collaboration, version: number) {
    const shared = type === ListType.Collaboration;
    const entries = shared ? await TraktService.lists('me', true, true) : await TraktService.lists('me');
    if (version !== revision) return;
    const next = entries.map(({ name, ids, user: owner }) => ({ type, name, id: ids.trakt, owner }));
    const others = lists.value.filter(list => list.type === (shared ? ListType.List : ListType.Collaboration));
    lists.value = shared ? [...DefaultList, ...others, ...next] : [...DefaultList, ...next, ...others];
    const selection = restored ?? listKey(activeList.value);
    const match = next.find(list => listKey(list) === selection);
    if (match) {
      restored = undefined;
      if (listKey(activeList.value) !== selection || activeList.value.name !== match.name) activeList.value = match;
    } else if (activeList.value.type === type) {
      activeList.value = DefaultLists.Watchlist;
    }
  }

  const fetchLists = async () => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch lists, user is not authenticated');
      return;
    }
    if (loading.value) return;
    const viewer = user.value;
    const version = revision;
    loading.value = true;
    try {
      const [personals, collaborations] = await Promise.allSettled([discover(ListType.List, version), discover(ListType.Collaboration, version)]);
      if (version !== revision) return;
      if (personals.status === 'rejected') throw personals.reason;
      if (collaborations.status === 'rejected') throw collaborations.reason;
      restored = undefined;
      delete listsErrors[viewer];
    } catch (e) {
      if (version !== revision) return;
      Logger.error('Failed to fetch lists');
      NotificationService.error('Failed to fetch lists', e);
      listsErrors[viewer] = ErrorCount.fromDictionary(listsErrors, viewer, e);
    } finally {
      if (version === revision) loading.value = false;
    }
  };

  const getIcon = (list: ListEntity) => {
    switch (list.type) {
      case ListType.Collection:
        return IconGrid;
      case ListType.Watchlist:
        return IconCheckedList;
      case ListType.Favorites:
        return IconHeart;
      case ListType.Collaboration:
        return IconList;
      default:
        return IconList;
    }
  };

  const myLists = computed(() =>
    lists.value.filter(list => isNamedList(list) || list.type === ListType.Watchlist || list.type === ListType.Favorites),
  );

  /** Persist a preference only. Older, unscoped catalogs cannot prove access to a shared list. */
  watch(
    activeList,
    list => {
      if (!initialized || resetting || !isAuthenticated.value) return;
      restored = undefined;
      storage.local
        .set(ListsStoreConstants.Store, { viewer: user.value, selected: listKey(list) })
        .catch(() => Logger.warn('Unable to save the selected list'));
    },
    { flush: 'sync' },
  );

  const initListsStore = async (signal?: AbortSignal) => {
    const viewer = user.value;
    const version = revision;
    const preference = await storage.local
      .get<{ viewer?: string; selected?: string; activeList?: ListEntity }>(ListsStoreConstants.Store)
      .catch(() => {
        Logger.warn('Unable to restore the selected list');
        return undefined;
      });
    if (signal?.aborted) return;
    if (version !== revision) {
      initialized = true;
      return;
    }
    if (preference?.viewer === viewer) restored = preference.selected;
    else if (preference?.activeList) restored = DefaultList.find(list => list.id === preference.activeList?.id)?.id.toString();
    const builtin = DefaultList.find(list => listKey(list) === restored);
    if (builtin) activeList.value = builtin;
    initialized = true;
  };

  return { listsLoading: loading, lists, myLists, activeList, fetchLists, clearState, initListsStore, getIcon };
});

export const useListsStoreRefs = () => storeToRefs(useListsStore());
