import { HttpError } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';

import { useListStore } from './list.store';
import { useListsStore } from './lists.store';

import { usePanelLists } from '~/components/common/panel/use-panel-lists';

import { DefaultLists, listKey, listLabel, ListType, type ListEntity } from '~/models/list.model';
import { lists as catalogResponse } from '~/models/personal-page.model';

const { lists, list, add, remove, success, error, get, set } = vi.hoisted(() => ({
  lists: vi.fn(),
  list: vi.fn(),
  add: vi.fn(),
  remove: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
}));
const user = ref('viewer');
const isAuthenticated = ref(true);
const loadLists = ref<ListEntity[]>([]);
const listChanges = ref<{ lists: boolean }>();
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStoreRefs: () => ({ loadLists, loadListsPageSize: ref(50) }) }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { lists, list, add: { list: add }, remove: { list: remove } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { message: { success, warning: vi.fn(), error }, error } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/activity.store', () => ({
  useActivityStore: () => ({
    evicted: {},
    get listChanges() {
      return listChanges.value;
    },
  }),
}));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get, set } } }));

const shared = (username: string): ListEntity => ({ id: 1234, type: ListType.Collaboration, name: 'Cinema', owner: { username } });
const north = shared('north');
const south = shared('south');
const entry = (username: string) => ({ ids: { trakt: 1234 }, name: 'Cinema', user: { username } });
const page = (trakt: number) => ({ data: [{ id: trakt + 50, type: 'movie', movie: { title: 'Title', ids: { trakt } } }] });
const action = { itemType: 'movie', itemIds: { trakt: 42 } } as const;
const accepted = { added: { movies: 1 }, not_found: {} };
const member = (target: ListEntity) => useListStore().isItemInList(listKey(target), 'movie', 42);
const visible = () => useListStore().listItems.map(row => row.id);

describe('#201 shared list ownership', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    user.value = 'viewer';
    isAuthenticated.value = true;
    loadLists.value = [];
    listChanges.value = undefined;
    lists.mockImplementation((_viewer: string, collaboration?: boolean) =>
      Promise.resolve(collaboration ? [entry('north'), entry('south')] : [entry(user.value)]),
    );
    set.mockResolvedValue(undefined);
    list.mockResolvedValue(page(42));
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.resetAllMocks();
  });

  it('uses the owner on reads and writes while the viewer discovers both roles', async () => {
    expect.assertions(9);
    const catalog = useListsStore();
    await catalog.fetchLists();
    const store = useListStore();
    const custom = catalog.myLists.filter(item => item.id === 1234);
    expect(custom.map(listLabel)).toStrictEqual(['Cinema', 'Cinema (@north)', 'Cinema (@south)']);
    expect(lists).toHaveBeenCalledWith('me', true, true);
    list.mockResolvedValueOnce(page(88)).mockResolvedValueOnce(page(42)).mockResolvedValueOnce(page(92));
    await store.fetchAll(custom);
    expect(list.mock.calls.map(([input]) => input.id)).toStrictEqual(['viewer', 'north', 'south']);
    expect(custom.map(member)).toStrictEqual([false, true, false]);
    remove.mockResolvedValueOnce({ deleted: { movies: 1 }, not_found: {} });
    add.mockResolvedValueOnce(accepted);
    await store.addToOrRemoveFromList({ ...action, list: north, remove: true });
    await store.addToOrRemoveFromList({ ...action, list: south });
    expect(remove).toHaveBeenCalledWith({ id: 'north', list_id: '1234', movies: [{ ids: action.itemIds }] }, expect.any(Function));
    expect(add).toHaveBeenCalledWith({ id: 'south', list_id: '1234', movies: [{ ids: action.itemIds }] }, expect.any(Function));
    expect(custom.map(member)).toStrictEqual([false, false, true]);
    expect(user.value).toBe('viewer');
    expect(success).toHaveBeenCalledTimes(2);
  });

  it('loads the configured panel membership after discovery and keeps the owner slug through an edit', async () => {
    expect.assertions(6);
    const catalog = useListsStore();
    const scope = effectScope();
    const owner = 'Alice Smith';
    loadLists.value = [shared(owner)];
    scope.run(() => usePanelLists());
    expect(list).not.toHaveBeenCalled();
    const payload = catalogResponse.parse({ data: [{ ...entry(owner), user: { username: owner, ids: { slug: 'alice-smith' } } }] });
    lists.mockResolvedValueOnce([]).mockResolvedValueOnce(payload.data);
    try {
      await catalog.fetchLists();
      const selected = catalog.myLists.find(item => item.type === ListType.Collaboration);
      if (!selected) throw new Error('Missing collaboration');
      await vi.waitFor(() => {
        if (!member(selected)) throw new Error('Membership still pending');
      });
      expect(member(selected)).toBeTruthy();
      expect(list).toHaveBeenCalledWith({ id: 'alice-smith', list_id: '1234', pagination: { page: 1, limit: 50 } }, true, expect.any(AbortSignal));
      expect(listLabel(selected)).toBe('Cinema (@Alice Smith)');
      remove.mockResolvedValueOnce({ deleted: { movies: 1 }, not_found: {} });
      await useListStore().addToOrRemoveFromList({ ...action, list: selected, remove: true });
      expect(remove).toHaveBeenCalledWith({ id: 'alice-smith', list_id: '1234', movies: [{ ids: action.itemIds }] }, expect.any(Function));
      expect({ member: member(selected) }).toStrictEqual({ member: false });
    } finally {
      scope.stop();
    }
  });

  it('applies successful collaboration discovery even if personal lists are offline', async () => {
    expect.assertions(4);
    const catalog = useListsStore();
    const store = useListStore();
    await catalog.fetchLists();
    catalog.activeList = north;
    await store.fetchListItems();
    lists.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([entry('south')]);
    await catalog.fetchLists();
    expect(catalog.myLists.filter(item => item.id === 1234).map(item => item.owner?.username)).toStrictEqual(['viewer', 'south']);
    expect(visible()).toStrictEqual([]);
    expect(member(north)).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('does not drop an edit for a different owner with the same title and list ID', async () => {
    expect.assertions(3);
    const store = useListStore();
    const held = Promise.withResolvers<unknown>();
    add.mockReturnValueOnce(held.promise).mockResolvedValueOnce(accepted);
    const first = store.addToOrRemoveFromList({ ...action, list: north });
    await store.addToOrRemoveFromList({ ...action, list: south });
    expect(add).toHaveBeenCalledTimes(2);
    expect([member(north), member(south)]).toStrictEqual([undefined, true]);
    held.resolve(accepted);
    await first;
    expect([member(north), member(south)]).toStrictEqual([true, true]);
  });

  it.each([401, 403, 404])('clears only the inaccessible owner after a %s response', async status => {
    expect.assertions(10);
    const store = useListStore();
    store.viewActive = true;
    await store.fetchAll([south]);
    await store.fetchListItems({ list: north });
    expect(visible()).toStrictEqual([92]);
    list.mockRejectedValueOnce(new HttpError(new Response(null, { status, headers: { 'X-Private-User': 'true' } })));
    await expect(store.refreshList({ list: north })).resolves.toBeFalsy();
    expect(visible()).toStrictEqual([]);
    expect([member(north), member(south)]).toStrictEqual([undefined, true]);
    expect(store.listLoading).toBeFalsy();
    expect(store.isListUnavailable(north)).toBeTruthy();
    expect(store.listFailure?.page).toBe(1);
    expect(error).not.toHaveBeenCalled();
    await store.addToOrRemoveFromList({ ...action, list: north });
    expect(add).not.toHaveBeenCalled();
    await store.refreshList({ list: north });
    expect(store.isListUnavailable(north)).toBeFalsy();
  });

  it('#461 shows one inline retry when a background read loses access to the selected collaboration', async () => {
    expect.assertions(3);
    const store = useListStore();
    store.viewActive = true;
    await store.fetchListItems({ list: north });
    list.mockRejectedValueOnce(new HttpError(new Response(null, { status: 403 })));
    await store.refreshList({ list: north, limit: 500 }, { updateState: false });
    expect(visible()).toStrictEqual([]);
    expect(store.listFailure?.page).toBe(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('#459 refreshes only known owners and forgets access denied on a remote change', async () => {
    expect.assertions(5);
    const catalog = useListsStore();
    await catalog.fetchLists();
    const store = useListStore();
    await store.fetchAll([north, south]);
    list.mockRejectedValueOnce(new HttpError(new Response(null, { status: 403 })));
    listChanges.value = { lists: true };
    await vi.waitUntil(() => store.isListUnavailable(north));
    expect(store.isListUnavailable(north)).toBeTruthy();
    expect(list.mock.calls.map(([input]) => input.id)).toStrictEqual(['north', 'south', 'north', 'south']);
    expect([member(north), member(south)]).toStrictEqual([undefined, true]);
    expect(store.isListUnavailable(south)).toBeFalsy();
    expect(store.listFailure).toBeUndefined();
  });

  it('keeps the same list on a transient failure and never substitutes another owner', async () => {
    expect.assertions(6);
    const store = useListStore();
    await store.fetchListItems({ list: north });
    list.mockRejectedValue(new Error('offline'));
    await store.refreshList({ list: north });
    expect(visible()).toStrictEqual([92]);
    await store.refreshList({ list: south });
    expect(visible()).toStrictEqual([]);
    expect([member(north), member(south)]).toStrictEqual([true, undefined]);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'south', list_id: '1234' }), true, expect.any(AbortSignal));
    expect(store.listFailure?.page).toBe(1);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('forgets revoked access even when a pending reply arrives after discovery', async () => {
    expect.assertions(7);
    const catalog = useListsStore();
    const store = useListStore();
    await catalog.fetchLists();
    catalog.activeList = north;
    await store.fetchListItems();
    const held = Promise.withResolvers<unknown>();
    add.mockReturnValueOnce(held.promise);
    const pending = store.addToOrRemoveFromList({ ...action, list: north });
    const canSubmit = add.mock.calls[0][1];
    expect(canSubmit()).toBeTruthy();
    const personal = Promise.withResolvers<unknown>();
    lists.mockReturnValueOnce(personal.promise).mockResolvedValueOnce([entry('south')]);
    const refreshing = catalog.fetchLists();
    await vi.waitFor(() => {
      if (canSubmit()) throw new Error('Pending edit was not cancelled');
    });
    expect(canSubmit()).toBeFalsy();
    personal.resolve([]);
    await refreshing;
    held.resolve(accepted);
    await pending;
    expect(catalog.activeList).toStrictEqual(DefaultLists.Watchlist);
    expect(visible()).toStrictEqual([]);
    expect(member(north)).toBeUndefined();
    expect(success).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('does not let a late discovery from another viewer replace the current catalog', async () => {
    expect.assertions(3);
    const catalog = useListsStore();
    const held = Promise.withResolvers<unknown>();
    lists.mockResolvedValueOnce([]).mockReturnValueOnce(held.promise);
    const pending = catalog.fetchLists();
    user.value = 'other';
    await catalog.fetchLists();
    held.resolve([entry('gone')]);
    await pending;
    expect(catalog.myLists.filter(item => item.id === 1234).map(item => item.owner?.username)).toStrictEqual(['other', 'north', 'south']);
    expect(catalog.listsLoading).toBeFalsy();
    expect(error).not.toHaveBeenCalled();
  });

  it('restores a preference only after the viewer has access and never persists the catalog', async () => {
    expect.assertions(4);
    get.mockResolvedValueOnce({ viewer: 'viewer', selected: listKey(south) });
    const catalog = useListsStore();
    await catalog.initListsStore();
    expect(catalog.activeList).toStrictEqual(DefaultLists.Watchlist);
    await catalog.fetchLists();
    expect(catalog.activeList).toStrictEqual(south);
    expect(set).toHaveBeenCalledWith('data.lists', { viewer: 'viewer', selected: listKey(south) });
    isAuthenticated.value = false;
    expect(catalog.activeList).toStrictEqual(DefaultLists.Watchlist);
  });

  it.each([
    { activeList: north, lists: [north] },
    { viewer: 'other', selected: listKey(north) },
  ])('does not restore a foreign catalog %j', async saved => {
    expect.assertions(2);
    get.mockResolvedValueOnce(saved);
    const catalog = useListsStore();
    await catalog.initListsStore();
    expect(catalog.lists).not.toContainEqual(north);
    await catalog.fetchLists();
    expect(catalog.activeList).toStrictEqual(DefaultLists.Watchlist);
  });

  it('rejects a shared list without an owner before calling Trakt', async () => {
    expect.assertions(4);
    const store = useListStore();
    const invalid = { ...north, owner: undefined };
    await expect(store.refreshList({ list: invalid })).resolves.toBeFalsy();
    await expect(store.addToOrRemoveFromList({ ...action, list: invalid })).resolves.toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });
});
