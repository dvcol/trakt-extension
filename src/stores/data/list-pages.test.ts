import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, KeepAlive, ref } from 'vue';

import { useListStore } from './list.store';

import ListButtonList from '~/components/common/list/ListButtonList.vue';
import WatchlistComponent from '~/components/views/watchlist/WatchlistComponent.vue';
import listLabels from '~/i18n/en/list/list.json';
import { DefaultLists, listKey, ListType, type ListEntity } from '~/models/list.model';
import { deferred } from '~/regression/fixtures';
import { stubProfileEdits } from '~/services/trakt/profile-edits.mock';

const { watchlist, favorites, list, notify, register } = vi.hoisted(() => ({
  watchlist: vi.fn(),
  favorites: vi.fn(),
  list: vi.fn(),
  notify: vi.fn(),
  register: vi.fn(),
}));
const panelOpen = ref(false);
const user = ref('first');
const isAuthenticated = ref(true);
const activeList = ref<ListEntity>(DefaultLists.Watchlist);
const evicted = { watchlist: true };
const listChanges = ref<{ watchlist: boolean; lists: boolean; favorites: boolean }>();
const remoteEdit = () => {
  listChanges.value = { watchlist: true, lists: false, favorites: false };
};
vi.mock('~/services/trakt.service', () => ({ TraktService: { watchlist, favorites, list } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: register } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notify, message: { error: notify } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/lists.store', () => ({ useListsStoreRefs: () => ({ activeList }) }));
vi.mock('~/stores/data/activity.store', () => ({
  useActivityStore: () => ({
    evicted,
    get listChanges() {
      return listChanges.value;
    },
    getEvicted: () => ref(false),
  }),
}));
vi.mock('~/utils/i18n.utils', () => ({
  useI18n: (scope: string) => (key: string) => Object.entries(listLabels).find(([name]) => name === `${scope}__${key}`)?.[1].message ?? key,
}));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: vi.fn(), set: vi.fn() } } }));

vi.mock('~/components/common/list/ListScroll.vue', () => ({
  default: defineComponent({
    name: 'ListRows',
    props: { items: Array },
    setup: props => () => h('div', JSON.stringify(props.items)),
  }),
}));
vi.mock('~/components/common/list/ListButtons.vue', () => ({ default: () => null }));
vi.mock('~/components/common/buttons/FloatingButton.vue', () => ({ default: () => null }));
vi.mock('~/components/common/panel/use-panel-item', () => ({ usePanelItem: () => ({ onItemClick: vi.fn() }) }));
vi.mock('~/stores/app-state.store', () => ({
  useAppStateStoreRefs: () => ({ footerOpen: ref(false), panelOpen, panelDirty: ref(false) }),
}));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStore: () => ({ getImageSettings: () => ({}) }) }));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { search: () => '' } }));
vi.mock('~/stores/settings/links.store', () => ({ useLinksStore: () => ({ getLinks: () => [], getAlias: () => '' }) }));
vi.mock('~/services/router.service', () => ({}));

const movieRow = { id: 54, index: 0, key: 'movie-17', type: 'movie', meta: { ids: { movie: { trakt: 17 } }, source: { id: 54 } } } as const;
const { Watchlist, Favorites } = DefaultLists;
const custom = (id: number): ListEntity => ({ id, type: ListType.List, name: 'Movies', owner: { username: 'first' } });
function page(id: number, number = 1) {
  return {
    data: [{ id, type: 'movie', movie: { title: 'Movie', ids: { trakt: id } } }],
    pagination: { page: number, pageCount: 2 },
  };
}
const visible = () => useListStore().filteredListItems.map(item => item.id);
const tick = () => vi.advanceTimersByTimeAsync(1);

describe('list reads', () => {
  let pinia: Pinia;
  beforeEach(() => {
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
    activeList.value = Watchlist;
    panelOpen.value = false;
    user.value = 'first';
    isAuthenticated.value = true;
    evicted.watchlist = true;
    listChanges.value = undefined;
    watchlist.mockResolvedValue(page(17));
    favorites.mockResolvedValue(page(33));
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it.each([undefined, { page: 1, pageCount: 0 }, { page: 1, pageCount: 1 }])(
    '#199 clears membership on complete empty results with %j',
    async pagination => {
      expect.assertions(7);
      const store = useListStore();
      await store.fetchListItems();
      await store.fetchAll([Favorites]);
      expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
      watchlist.mockResolvedValueOnce({ data: [], pagination });
      await store.fetchListItems({}, { force: true });
      expect(visible()).toStrictEqual([]);
      expect({ member: store.isItemInList(Watchlist.id, 'movie', 17) }).toStrictEqual({ member: false });
      expect(store.isItemInList(Favorites.id, 'movie', 33)).toBeTruthy();
      watchlist.mockResolvedValueOnce({ data: page(23).data });
      await store.fetchListItems({}, { force: true });
      expect(visible()).toStrictEqual([23]);
      expect(store.isItemInList(Watchlist.id, 'movie', 23)).toBeTruthy();
      user.value = 'second';
      expect(store.isItemInList(Watchlist.id, 'movie', 23)).toBeUndefined();
    },
  );

  it('#199 waits for a verified last page before confirming absence after rows move', async () => {
    expect.assertions(10);
    const store = useListStore();
    const member = (id: number) => store.isItemInList(Watchlist.id, 'movie', id);
    watchlist
      .mockResolvedValueOnce({ data: [...page(41).data, ...page(42).data] })
      .mockResolvedValueOnce(page(43))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page(41, 2));
    await store.fetchListItems();
    expect(member(42)).toBeTruthy();
    await store.fetchListItems({}, { force: true });
    expect(visible()).toStrictEqual([43]);
    expect(member(42)).toBeUndefined();
    expect(member(43)).toBeTruthy();
    await store.refreshList({ page: 2 });
    expect(visible()).toStrictEqual([43]);
    expect(member(41)).toBeUndefined();
    await store.fetchListItems({ page: 2 });
    expect(visible()).toStrictEqual([43, 41]);
    expect(member(41)).toBeTruthy();
    expect(member(43)).toBeTruthy();
    expect({ member: member(42) }).toStrictEqual({ member: false });
  });

  it('#199 indexes the selected media type independently of the row and parent IDs', async () => {
    expect.assertions(5);
    const store = useListStore();
    const show = { ids: { trakt: 40 } };
    watchlist.mockResolvedValueOnce({
      data: [
        { type: 'episode', id: 41, episode: { ids: { trakt: 43 } }, show },
        { type: 'season', id: 42, season: { ids: { trakt: 44 } }, show },
        { type: 'person', id: 100, person: { ids: { trakt: 43 } } },
      ],
    });
    await store.fetchListItems();
    expect(store.isItemInList(Watchlist.id, 'episode', 43)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'season', '44')).toBeTruthy();
    expect({ member: store.isItemInList(Watchlist.id, 'show', 40) }).toStrictEqual({ member: false });
    expect({ member: store.isItemInList(Watchlist.id, 'movie', 43) }).toStrictEqual({ member: false });
    expect({ member: store.isItemInList(Watchlist.id, 'episode', 41) }).toStrictEqual({ member: false });
  });

  it.each(['partial', 'complete'] as const)('#199 discards an older %s panel after a confirmed refresh', async coverage => {
    expect.assertions(4);
    const store = useListStore();
    const stale = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ data: page(42).data });
    const old = store.fetchAll([Watchlist], { limit: 500 });
    await store.fetchListItems({}, { force: true });
    stale.resolve(coverage === 'complete' ? { data: page(17).data } : page(17));
    await old;
    expect(visible()).toStrictEqual([42]);
    expect({ member: store.isItemInList(Watchlist.id, 'movie', 17) }).toStrictEqual({ member: false });
    expect(store.isItemInList(Watchlist.id, 'movie', 42)).toBeTruthy();
    expect(store.isListLoading(Watchlist.id).value).toBeFalsy();
  });

  it('#199 keeps confirmed membership while offline or after a truncated response', async () => {
    expect.assertions(6);
    const store = useListStore();
    watchlist
      .mockResolvedValueOnce({ data: page(17).data })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ data: [], pagination: { page: 1, pageCount: 1, itemCount: 1 } });
    await store.fetchListItems();
    await expect(store.refreshList({}, { force: true })).resolves.toBeFalsy();
    expect(visible()).toStrictEqual([17]);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
    await expect(store.refreshList({}, { force: true })).resolves.toBeFalsy();
    expect(visible()).toStrictEqual([17]);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
  });

  it('#199 cannot infer absence from an isolated last page in a panel', async () => {
    expect.assertions(3);
    const store = useListStore();
    watchlist.mockResolvedValueOnce(page(24, 2));
    await store.fetchAll([Watchlist], { page: 2 });
    expect(store.isItemInList(Watchlist.id, 'movie', 24)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeUndefined();
    expect(visible()).toStrictEqual([]);
  });

  it('#199 keeps the visible list and action in sync when a panel confirms an external removal', async () => {
    expect.assertions(7);
    const store = useListStore();
    const wrapper = mount(ListButtonList, { props: { item: movieRow, list: Watchlist, disableFetch: true } });
    try {
      await store.fetchListItems();
      expect(wrapper.text()).toBe('remove');
      watchlist.mockResolvedValueOnce({ data: [], pagination: { page: 1, pageCount: 0 } });
      await store.fetchAll([Watchlist], { limit: 500 }, true);
      expect(visible()).toStrictEqual([]);
      expect(wrapper.text()).toBe('Watchlist');
      expect({ member: store.isItemInList(Watchlist.id, 'movie', 17) }).toStrictEqual({ member: false });
      await expect(store.fetchListItems({ page: 2 })).resolves.toBeFalsy();
      expect(watchlist).toHaveBeenCalledTimes(2);
      expect(store.pagination.pageCount).toBe(0);
    } finally {
      wrapper.unmount();
    }
  });

  it('#459 updates mounted Search actions once per edit without visiting Watchlist', async () => {
    expect.assertions(8);
    const store = useListStore();
    const wrapper = mount(ListButtonList, { props: { item: movieRow, list: Watchlist } });
    const second = mount(ListButtonList, { props: { item: movieRow, list: Watchlist } });
    try {
      await store.fetchListItems();
      await store.fetchAll([Favorites]);
      expect([wrapper.text(), second.text()]).toStrictEqual(['remove', 'remove']);
      watchlist.mockResolvedValueOnce({ data: [] });
      remoteEdit();
      await tick();
      expect([wrapper.text(), second.text()]).toStrictEqual(['Watchlist', 'Watchlist']);
      expect(visible()).toStrictEqual([]);
      watchlist.mockResolvedValueOnce({ data: page(17).data });
      remoteEdit();
      await tick();
      expect([wrapper.text(), second.text(), visible()]).toStrictEqual(['remove', 'remove', [17]]);
      expect(watchlist).toHaveBeenCalledTimes(3);
      expect(favorites).toHaveBeenCalledTimes(1);
      expect(list).not.toHaveBeenCalled();
      expect(store.isItemInList(Favorites.id, 'movie', 33)).toBeTruthy();
    } finally {
      wrapper.unmount();
      second.unmount();
    }
  });

  it('#459 retires the first read if Trakt changes before it settles', async () => {
    expect.assertions(6);
    const store = useListStore();
    const held = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(held.promise).mockResolvedValueOnce({ data: [] });
    const initial = store.refreshList(undefined, { force: true });
    remoteEdit();
    await tick();
    expect(watchlist).toHaveBeenCalledTimes(2);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeFalsy();
    held.resolve(page(17));
    await initial;
    await tick();
    expect(visible()).toStrictEqual([]);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeFalsy();
    expect(store.listLoading).toBeFalsy();
    expect(notify).not.toHaveBeenCalled();
  });

  it('#459 never joins a stale first page to the new last page when the count stays unchanged', async () => {
    expect.assertions(5);
    const store = useListStore();
    await store.fetchListItems();
    watchlist.mockResolvedValueOnce(page(18)).mockResolvedValueOnce(page(19, 2));
    remoteEdit();
    await tick();
    await store.fetchListItems({ page: 2 });
    expect(visible()).toStrictEqual([18, 19]);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeFalsy();
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 19)).toBeTruthy();
    expect(watchlist).toHaveBeenCalledTimes(3);
  });

  it.each(['selected', 'panel'])('#459 keeps the wider panel request after a %s read', async source => {
    expect.assertions(3);
    const store = useListStore();
    await store.fetchListItems({}, { updateState: source === 'selected' });
    const held = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(held.promise).mockResolvedValueOnce({ data: page(18).data });
    const panel = store.fetchAll([Watchlist], { limit: 500 });
    remoteEdit();
    await tick();
    held.resolve(page(17));
    await panel;
    expect(watchlist).toHaveBeenLastCalledWith({ pagination: { page: 1, limit: 500 } }, true, expect.any(AbortSignal));
    expect(watchlist).toHaveBeenCalledTimes(3);
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeTruthy();
  });

  it('#459 keeps a confirmed panel item through an incomplete refresh and restarts the shorter cursor', async () => {
    expect.assertions(7);
    const store = useListStore();
    await store.fetchListItems();
    watchlist.mockResolvedValueOnce({ data: page(18).data });
    await store.fetchAll([Watchlist], { limit: 500 });
    watchlist.mockResolvedValueOnce(page(20)).mockResolvedValueOnce(page(20)).mockResolvedValueOnce(page(21, 2));
    remoteEdit();
    await tick();
    expect(watchlist).toHaveBeenLastCalledWith({ pagination: { page: 1, limit: 500 } }, true, expect.any(AbortSignal));
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 20)).toBeTruthy();
    await store.fetchListItems({ page: 2 });
    expect(watchlist).toHaveBeenLastCalledWith({ pagination: { page: 1, limit: 100 } }, true, expect.any(AbortSignal));
    expect(visible()).toStrictEqual([20]);
    await store.fetchListItems({ page: 2 });
    expect(visible()).toStrictEqual([20, 21]);
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeFalsy();
  });

  it('#459 replaces a forced membership check twice and isolates a late result across profiles', async () => {
    expect.assertions(9);
    const store = useListStore();
    await store.fetchAll([Watchlist], { limit: 500 });
    const first = Promise.withResolvers<unknown>();
    const last = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ data: [] }).mockReturnValueOnce(last.promise);
    remoteEdit();
    await tick();
    expect(watchlist).toHaveBeenLastCalledWith({ pagination: { page: 1, limit: 500 } }, true, expect.any(AbortSignal));
    remoteEdit();
    await tick();
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeFalsy();
    first.resolve({ data: page(17).data });
    await tick();
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeFalsy();
    remoteEdit();
    await tick();
    user.value = 'second';
    last.resolve({ data: page(17).data });
    await tick();
    remoteEdit();
    await tick();
    expect(watchlist).toHaveBeenCalledTimes(4);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeUndefined();
    expect(visible()).toStrictEqual([]);
    expect(store.listFailure).toBeUndefined();
    expect(store.listLoading).toBeFalsy();
    expect(notify).not.toHaveBeenCalled();
  });

  it('#459 keeps confirmed membership on an offline read and never replaces an unrelated selection', async () => {
    expect.assertions(6);
    const store = useListStore();
    await store.fetchAll([Watchlist]);
    await store.fetchListItems({ list: Favorites });
    watchlist.mockRejectedValueOnce(new Error('offline'));
    remoteEdit();
    await tick();
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
    expect(store.listFailure).toBeUndefined();
    watchlist.mockResolvedValueOnce(page(18));
    remoteEdit();
    await tick();
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeTruthy();
    expect(visible()).toStrictEqual([33]);
    expect(favorites).toHaveBeenCalledTimes(1);
  });

  it.each([1, 2])('#199 uses a complete panel snapshot while visible page %i is pending', async number => {
    expect.assertions(6);
    const store = useListStore();
    await store.fetchListItems();
    const stale = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ data: page(33).data, pagination: { page: 1, pageCount: 1 } });
    const earlier = store.fetchListItems({ page: number });
    await store.fetchAll([Watchlist], { limit: 500 });
    expect(visible()).toStrictEqual([33]);
    expect(store.listLoading).toBeFalsy();
    stale.resolve(page(17, number));
    await earlier;
    expect(visible()).toStrictEqual([33]);
    expect(store.pagination.pageCount).toBe(1);
    expect(store.isItemInList(Watchlist.id, 'movie', 33)).toBeTruthy();
    expect({ member: store.isItemInList(Watchlist.id, 'movie', 17) }).toStrictEqual({ member: false });
  });

  it('#199 preserves visible page two membership through a partial panel lookup', async () => {
    expect.assertions(7);
    const store = useListStore();
    const partial = (id: number, number: number) => ({ ...page(id, number), pagination: { page: number, pageCount: 3 } });
    watchlist
      .mockResolvedValueOnce(partial(16, 1))
      .mockResolvedValueOnce(partial(17, 2))
      .mockResolvedValueOnce(page(18))
      .mockResolvedValueOnce(partial(19, 3));
    await store.fetchListItems({}, { force: true });
    await store.fetchListItems({ page: 2 });
    await store.fetchAll([Watchlist], { limit: 500 });
    expect(visible()).toStrictEqual([16, 17]);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeTruthy();
    await store.fetchListItems({ page: 3 });
    expect(visible()).toStrictEqual([16, 17, 19]);
    expect(watchlist.mock.calls[2][1]).toBeTruthy();
    expect(watchlist.mock.calls[3][1]).toBeTruthy();
    expect({ member: store.isItemInList(Watchlist.id, 'movie', 18) }).toStrictEqual({ member: false });
  });

  it.each(['same view', 'reselected'] as const)('#199 bypasses an older page size on %s after a panel refresh', async path => {
    expect.assertions(5);
    const store = useListStore();
    const cached = { data: page(17).data };
    const latest = { data: [], pagination: { page: 1, pageCount: 0 } };
    watchlist
      .mockResolvedValueOnce(cached)
      .mockResolvedValueOnce(latest)
      .mockImplementationOnce((_query: unknown, force: boolean) => Promise.resolve(force ? latest : cached));
    await store.fetchListItems();
    expect(visible()).toStrictEqual([17]);
    await store.fetchAll([Watchlist], { limit: 500 }, true);
    expect(visible()).toStrictEqual([]);
    const intermediate = { 'same view': () => Promise.resolve(), reselected: () => store.fetchListItems({ list: Favorites }) };
    await intermediate[path]();
    await store.fetchListItems();
    expect(watchlist.mock.calls[2][1]).toBeTruthy();
    expect(visible()).toStrictEqual([]);
    expect({ member: store.isItemInList(Watchlist.id, 'movie', 17) }).toStrictEqual({ member: false });
  });

  it('#199 keeps newer partial evidence when a complete route read resolves last', async () => {
    expect.assertions(6);
    const store = useListStore();
    const stale = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page(33));
    const earlier = store.fetchListItems();
    await store.fetchAll([Watchlist], { limit: 500 }, true);
    expect(store.isItemInList(Watchlist.id, 'movie', 33)).toBeTruthy();
    stale.resolve({ data: page(17).data });
    await earlier;
    expect(visible()).toStrictEqual([17]);
    expect(store.isItemInList(Watchlist.id, 'movie', 33)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 44)).toBeUndefined();
    expect(store.listLoading).toBeFalsy();
  });

  it.each(['return', 'same user', 'new user'] as const)('#197 reloads the active route on %s and clears buffered rows under a panel', async phase => {
    expect.assertions(5);
    const store = useListStore();
    await store.initListStore();
    const wrapper = mount(defineComponent(() => () => h(KeepAlive, () => h(WatchlistComponent))));
    try {
      await tick();
      expect(wrapper.text()).toContain('17');
      panelOpen.value = true;
      await tick();
      watchlist.mockResolvedValueOnce(page(33));
      isAuthenticated.value = false;
      const change = {
        'new user': () => {
          user.value = 'second';
        },
        'same user': () => {
          user.value = 'first';
        },
        return: () => {
          user.value = 'second';
          user.value = 'first';
          isAuthenticated.value = true;
        },
      };
      change[phase]();
      expect(visible()).toStrictEqual([]);
      await tick();
      expect(wrapper.text()).not.toContain('17');
      isAuthenticated.value = true;
      await tick();
      expect(watchlist).toHaveBeenCalledTimes(2);
      expect(visible()).toStrictEqual([33]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['resolve', 'reject'] as const)('#197 ignores a late %s after selecting the original list again', async settle => {
    expect.assertions(7);
    const store = useListStore();
    await store.initListStore();
    const old = Promise.withResolvers<unknown>();
    const latest = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    const first = store.fetchListItems();
    activeList.value = Favorites;
    await tick();
    expect(visible()).toStrictEqual([33]);
    activeList.value = Watchlist;
    expect(visible()).toStrictEqual([]);
    old[settle](page(1));
    await first;
    expect(store.listLoading).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 1)).toBeUndefined();
    latest.resolve(page(2));
    await tick();
    expect(visible()).toStrictEqual([2]);
    expect(store.listLoading).toBeFalsy();
    expect(notify).not.toHaveBeenCalled();
  });

  it('#197 lets a replacement finish before the abandoned list and coalesces identical requests', async () => {
    expect.assertions(6);
    const store = useListStore();
    const old = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(old.promise);
    const first = store.fetchListItems();
    const duplicate = store.fetchListItems();
    await store.fetchListItems({ list: Favorites });
    expect(watchlist).toHaveBeenCalledTimes(1);
    expect(visible()).toStrictEqual([33]);
    expect(store.listLoading).toBeFalsy();
    old.resolve(page(3));
    await Promise.all([first, duplicate]);
    expect(visible()).toStrictEqual([33]);
    expect(store.pagination.page).toBe(1);
    expect(store.isItemInList(Watchlist.id, 'movie', 3)).toBeUndefined();
  });

  it.each(['clear', 'switch', 'logout', 'dispose', 'shutdown'] as const)('#197 drops a stalled page and prefetch on %s', async reason => {
    expect.assertions(8);
    const store = useListStore();
    const lifetime = new AbortController();
    await store.initListStore(lifetime.signal);
    await store.fetchListItems();
    const stale = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(stale.promise);
    favorites.mockReturnValueOnce(stale.promise);
    const next = store.fetchListItems({ page: 2 });
    const prefetch = store.fetchAll([Favorites]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(visible()[0]).toBe(17);
    expect(visible().length).toBeGreaterThan(1);
    const reset = {
      clear: () => store.clearState(),
      switch: () => {
        user.value = 'second';
        user.value = 'first';
      },
      logout: () => {
        isAuthenticated.value = false;
        isAuthenticated.value = true;
      },
      dispose: () => store.$dispose(),
      shutdown: () => lifetime.abort(),
    };
    reset[reason]();
    await Promise.all([next, prefetch]);
    stale.resolve(page(71, 2));
    await tick();
    expect(store.listItems).toStrictEqual([]);
    expect(store.pagination).toStrictEqual({});
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeUndefined();
    expect(store.isItemInList(Watchlist.id, 'movie', 71)).toBeUndefined();
    expect(store.isItemInList(Favorites.id, 'movie', 71)).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it('#461 reports a hidden activity failure and dismisses it when the list is reactivated', async () => {
    expect.assertions(5);
    const shown = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (shown.value ? h(WatchlistComponent) : h('div')) }) });
    try {
      await tick();
      shown.value = false;
      await tick();
      const destroy = vi.fn();
      notify.mockReturnValueOnce({ destroy });
      const error = new Error('offline');
      watchlist.mockRejectedValueOnce(error);
      remoteEdit();
      await tick();
      expect(notify).toHaveBeenCalledExactlyOnceWith('Couldn’t load the list.');
      expect(destroy).not.toHaveBeenCalled();
      shown.value = true;
      await tick();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(useListStore().listFailure).toBeUndefined();
      expect(visible()).toStrictEqual([17]);
    } finally {
      wrapper.unmount();
    }
  });

  it('#455 keeps the first failure visible until a retry confirms an empty list', async () => {
    expect.assertions(8);
    watchlist.mockRejectedValueOnce(new Error('503'));
    const wrapper = mount(WatchlistComponent);
    try {
      await vi.advanceTimersByTimeAsync(6000);
      expect(wrapper.get('[role="alert"]').text()).toContain('Couldn’t load the list.');
      expect(notify).not.toHaveBeenCalled();
      expect(wrapper.findComponent({ name: 'ListRows' }).exists()).toBeFalsy();
      const retry = wrapper.get('button');
      expect(retry.text()).toBe('Try again');
      const held = Promise.withResolvers<unknown>();
      watchlist.mockReturnValueOnce(held.promise);
      await retry.trigger('click');
      await retry.trigger('click');
      await vi.advanceTimersByTimeAsync(1500);
      expect(wrapper.get('[role="status"]').text()).toContain('Retrying list…');
      expect(watchlist).toHaveBeenCalledTimes(2);
      held.resolve({ data: [], pagination: { page: 1, pageCount: 0 } });
      await tick();
      expect(wrapper.find('button').exists()).toBeFalsy();
      expect(wrapper.getComponent({ name: 'ListRows' }).props('items')).toStrictEqual([]);
    } finally {
      wrapper.unmount();
    }
  });

  it('#455 ignores a forced panel read that began before the list changed', async () => {
    expect.assertions(6);
    const store = useListStore();
    await store.fetchListItems();
    const held = Promise.withResolvers<unknown>();
    watchlist
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(page(17, 2))
      .mockResolvedValueOnce({ data: page(33).data });
    const panel = store.fetchAll([Watchlist], {}, true);
    await expect(store.refreshList({ page: 2 })).resolves.toBeFalsy();
    const retry = store.retryList();
    await tick();
    held.resolve(page(17));
    await panel;
    await expect(retry).resolves.toBeTruthy();
    expect(watchlist).toHaveBeenCalledTimes(4);
    expect(watchlist).toHaveBeenLastCalledWith({ pagination: { page: 1, limit: 100 } }, true, expect.any(AbortSignal));
    expect(visible()).toStrictEqual([33]);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeFalsy();
  });

  it('#455 explains an incomplete list even when the filter hides all confirmed entries', async () => {
    expect.assertions(3);
    const wrapper = mount(WatchlistComponent);
    try {
      await tick();
      const store = useListStore();
      watchlist.mockRejectedValueOnce(new Error('offline'));
      await store.refreshList({ page: 2 });
      store.searchList = 'Unrelated';
      await tick();
      expect(visible()).toStrictEqual([]);
      expect(wrapper.get('[role="alert"]').text()).toContain('This list may be incomplete.');
      expect(wrapper.get('button').text()).toBe('Try again');
    } finally {
      wrapper.unmount();
    }
  });

  it('#455 keeps confirmed rows and retries a failed continuation without reading on scroll', async () => {
    expect.assertions(10);
    const wrapper = mount(WatchlistComponent);
    try {
      await tick();
      const rows = wrapper.getComponent({ name: 'ListRows' });
      watchlist.mockRejectedValueOnce(new Error('offline'));
      rows.vm.$emit('onloadMore');
      await tick();
      expect(wrapper.get('[role="alert"]').text()).toContain('This list may be incomplete.');
      rows.vm.$emit('onScrollBottom', { scrollTo: vi.fn() });
      rows.vm.$emit('onloadMore');
      await tick();
      expect(watchlist).toHaveBeenCalledTimes(2);
      const held = Promise.withResolvers<unknown>();
      watchlist.mockReturnValueOnce(held.promise);
      const retry = wrapper.get('button');
      await retry.trigger('click');
      await vi.advanceTimersByTimeAsync(1500);
      expect(wrapper.get('[role=status] button').element).toBe(retry.element);
      expect(retry.element.disabled).toBeTruthy();
      expect(visible()).toStrictEqual([17]);
      expect(watchlist).toHaveBeenCalledTimes(3);
      expect(watchlist).toHaveBeenLastCalledWith({ pagination: { page: 2, limit: 100 } }, true, expect.any(AbortSignal));
      held.resolve(page(18, 2));
      await tick();
      expect(visible()).toStrictEqual([17, 18]);
      expect(useListStore().pagination.page).toBe(2);
      expect(wrapper.find('button').exists()).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    {
      change: 'list',
      select: () => {
        activeList.value = Favorites;
      },
    },
    {
      change: 'account',
      select: () => {
        user.value = 'second';
      },
    },
  ])('#455 retires the retry after switching $change', async ({ select }) => {
    expect.assertions(4);
    const store = useListStore();
    await store.initListStore();
    watchlist.mockRejectedValueOnce(new Error('offline'));
    await store.refreshList();
    expect(store.listFailure).toBeTruthy();
    select();
    await tick();
    expect(store.listFailure).toBeFalsy();
    await expect(store.retryList()).resolves.toBeFalsy();
    expect(watchlist).toHaveBeenCalledTimes(1);
  });

  it.each([50, 1500])('#280 retains rows and pagination through a %i ms refresh failure and accepts an empty retry', async delay => {
    expect.assertions(10);
    const store = useListStore();
    await store.fetchListItems();
    const held = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(held.promise);
    const refresh = store.refreshList({}, { force: true });
    await vi.advanceTimersByTimeAsync(delay);
    expect(visible()).toStrictEqual([17]);
    held.reject(new Error('offline'));
    await expect(refresh).resolves.toBeFalsy();
    expect(visible()).toStrictEqual([17]);
    expect(store.pagination.page).toBe(1);
    expect(store.listLoading).toBeFalsy();
    expect(store.belowThreshold).toBeFalsy();
    expect(store.listFailure?.page).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    watchlist.mockResolvedValueOnce({ data: [], pagination: { page: 1, pageCount: 0 } });
    await store.fetchListItems();
    expect(visible()).toStrictEqual([]);
    expect(store.pagination.pageCount).toBe(0);
  });

  it('#280 retains the last page through timeouts and mismatched cursors', async () => {
    expect.assertions(9);
    const store = useListStore();
    await store.fetchListItems();
    const held = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(held.promise).mockResolvedValueOnce(page(18)).mockResolvedValueOnce(page(19, 2));
    const next = store.refreshList({ page: 2 });
    await vi.advanceTimersByTimeAsync(15001);
    await expect(next).resolves.toBeFalsy();
    expect(visible()).toStrictEqual([17]);
    await expect(store.refreshList({ page: 2 })).resolves.toBeFalsy();
    expect(store.pagination.page).toBe(1);
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeUndefined();
    expect(store.listFailure).toStrictEqual({ page: 2, changed: true });
    await store.fetchListItems({ page: 2 });
    held.resolve(page(20, 2));
    await tick();
    expect(visible()).toStrictEqual([17, 19]);
    expect(store.pagination.page).toBe(2);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it.each(['success first', 'failure first'] as const)('#198 retains successful siblings and allows foreground retry with %s', async order => {
    expect.assertions(9);
    const store = useListStore();
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(first.promise);
    favorites.mockReturnValueOnce(second.promise);
    const prefetch = store.fetchAll([Watchlist, Favorites]).catch((error: unknown) => error);
    expect(store.listLoading).toBeFalsy();
    expect(store.isListLoading(Favorites.id).value).toBeTruthy();
    const deliver = () => second.resolve(page(33));
    const steps = { 'success first': [deliver, tick], 'failure first': [tick, deliver] };
    const [beforeFailure, afterRetry] = steps[order];
    await beforeFailure();
    await tick();
    first.reject(new Error('offline'));
    await expect(prefetch).resolves.toStrictEqual(new Error('offline'));
    expect(store.listLoading).toBeFalsy();
    await store.fetchListItems();
    await afterRetry();
    await tick();
    expect(store.isListLoading(Favorites.id).value).toBeFalsy();
    expect(store.isItemInList(Favorites.id, 'movie', 33)).toBeTruthy();
    expect(visible()).toStrictEqual([17]);
    expect(store.listLoading).toBeFalsy();
    expect(notify).toHaveBeenCalledExactlyOnceWith('Couldn’t check list membership.', expect.any(Error));
  });

  it.each(['earlier', 'later'] as const)('#198 lets the %s panel release its shared read independently', async phase => {
    expect.assertions(4);
    const store = useListStore();
    const held = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(held.promise);
    const earlier = new AbortController();
    const later = new AbortController();
    const first = store.fetchAll([Watchlist], { signal: earlier.signal });
    const second = store.fetchAll([Watchlist], { signal: later.signal });
    const closing = { earlier, later };
    closing[phase].abort();
    await tick();
    expect(watchlist).toHaveBeenCalledTimes(1);
    expect(store.isListLoading(Watchlist.id).value).toBeTruthy();
    held.resolve(page(43));
    await Promise.all([first, second]);
    expect(store.isItemInList(Watchlist.id, 'movie', 43)).toBeTruthy();
    expect(store.isListLoading(Watchlist.id).value).toBeFalsy();
  });

  it.each(['original', 'forced'] as const)('#198 lets the other panel finish a forced refresh after closing the %s subscriber', async closed => {
    expect.assertions(5);
    const store = useListStore();
    const original = new AbortController();
    const forced = new AbortController();
    const cached = Promise.withResolvers<unknown>();
    const latest = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(cached.promise).mockReturnValueOnce(latest.promise);
    const first = store.fetchAll([Watchlist], { signal: original.signal });
    const second = store.fetchAll([Watchlist], { signal: forced.signal }, true);
    const panels = { original, forced };
    panels[closed].abort();
    cached.resolve(page(44));
    await tick();
    expect(store.isListLoading(Watchlist.id).value).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 44)).toBeUndefined();
    latest.resolve(page(45));
    await Promise.all([first, second]);
    expect(watchlist).toHaveBeenCalledTimes(2);
    expect(store.isItemInList(Watchlist.id, 'movie', 45)).toBeTruthy();
    expect(store.isListLoading(Watchlist.id).value).toBeFalsy();
  });

  it.each(['foreground', 'panel'] as const)('#198 keeps different page sizes independent with %s first', async phase => {
    expect.assertions(4);
    const store = useListStore();
    const held = Promise.withResolvers<unknown>();
    watchlist.mockReturnValueOnce(held.promise).mockResolvedValueOnce(page(18));
    const foreground = () => store.fetchListItems();
    const panel = () => store.fetchAll([Watchlist], { limit: 500 });
    const [early, late] = phase === 'foreground' ? [foreground, panel] : [panel, foreground];
    const first = early();
    const second = late();
    held.resolve(page(43));
    await Promise.all([first, second]);
    expect(watchlist).toHaveBeenCalledTimes(2);
    expect(visible()).toStrictEqual(phase === 'foreground' ? [43] : [18]);
    expect(store.isItemInList(Watchlist.id, 'movie', 43)).toBeTruthy();
    expect(store.isItemInList(Watchlist.id, 'movie', 18)).toBeTruthy();
  });

  it.each([
    { fault: 'overlap', next: page(17, 2) },
    { fault: 'limit', next: { ...page(18, 2), pagination: { page: 2, pageCount: 2, limit: 50 } } },
    { fault: 'changed count', next: { ...page(18, 2), pagination: { page: 2, pageCount: 3 } } },
  ])('#280 rejects $fault on a subsequent page and #455 retries from page one', async ({ next }) => {
    expect.assertions(8);
    const store = useListStore();
    await store.fetchListItems();
    watchlist.mockResolvedValueOnce(next).mockResolvedValueOnce({ data: page(99).data });
    await expect(store.refreshList({ page: 2 })).resolves.toBeFalsy();
    expect(visible()).toStrictEqual([17]);
    expect(store.pagination.page).toBe(1);
    expect(store.listFailure?.changed).toBeTruthy();
    await expect(store.retryList()).resolves.toBeTruthy();
    expect(watchlist).toHaveBeenLastCalledWith({ pagination: { page: 1, limit: 100 } }, true, expect.any(AbortSignal));
    expect(visible()).toStrictEqual([99]);
    expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeFalsy();
  });

  it('#198 rejects a failed batch without keeping a busy flag or blocking the next mount', async () => {
    expect.assertions(7);
    const store = useListStore();
    watchlist.mockRejectedValueOnce(new Error('offline'));
    favorites.mockRejectedValueOnce(new Error('offline'));
    await expect(store.fetchAll([Watchlist, Favorites])).rejects.toThrow('offline');
    expect(store.listFailure).toBeFalsy();
    expect(store.listLoading).toBeFalsy();
    expect(store.isListTypeLoading(ListType.Favorites).value).toBeFalsy();
    expect(evicted.watchlist).toBeTruthy();
    await store.fetchListItems();
    expect(visible()).toStrictEqual([17]);
    expect(watchlist).toHaveBeenCalledTimes(2);
  });

  it('#198 releases a closed panel without clearing another list of the same type', async () => {
    expect.assertions(6);
    const store = useListStore();
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    const panel = new AbortController();
    list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const a = store.fetchAll([custom(1)], { signal: panel.signal });
    const b = store.fetchAll([custom(2)]);
    panel.abort();
    await a;
    expect(store.isListLoading(listKey(custom(1))).value).toBeFalsy();
    expect(store.isListTypeLoading(ListType.List).value).toBeTruthy();
    first.reject(new Error('late'));
    second.resolve(page(42));
    await b;
    expect(store.isItemInList(listKey(custom(2)), 'movie', 42)).toBeTruthy();
    expect(store.isListTypeLoading(ListType.List).value).toBeFalsy();
    expect(visible()).toStrictEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
  describe('#484 edits in other views', () => {
    let peer: ReturnType<typeof stubProfileEdits>;
    beforeEach(async () => {
      peer = stubProfileEdits();
      await useListStore().initListStore();
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('blocks stale actions and refreshes only the edited list with its original width', async () => {
      expect.assertions(9);
      const store = useListStore();
      await store.fetchListItems({ limit: 50 });
      await store.fetchAll([Favorites]);
      const updated = deferred<{ data: never[] }>();
      watchlist.mockReturnValueOnce(updated.promise);
      peer.publish('watchlist');
      expect(store.isListUnavailable(Watchlist)).toBeTruthy();
      expect(store.isListUnavailable(Favorites)).toBeFalsy();
      expect(visible()).toStrictEqual([17]);
      expect(watchlist).toHaveBeenCalledTimes(2);
      expect(watchlist.mock.calls[1][0]).toStrictEqual(watchlist.mock.calls[0][0]);
      expect(watchlist.mock.calls[1][1]).toBeTruthy();
      updated.resolve({ data: [] });
      await tick();
      expect(visible()).toStrictEqual([]);
      expect(store.isListUnavailable(Watchlist)).toBeFalsy();
      expect(favorites).toHaveBeenCalledTimes(1);
    });

    it('retains the last good rows with retry and no destructive actions after a failed read', async () => {
      expect.assertions(6);
      const store = useListStore();
      await store.fetchListItems();
      watchlist.mockRejectedValueOnce(new Error('offline'));
      peer.publish('watchlist');
      await tick();
      expect(store.listFailure).toBeDefined();
      expect(visible()).toStrictEqual([17]);
      expect(store.isListUnavailable(Watchlist)).toBeTruthy();
      watchlist.mockResolvedValueOnce({ data: [] });
      await expect(store.retryList()).resolves.toBeTruthy();
      expect(store.isListUnavailable(Watchlist)).toBeFalsy();
      expect(visible()).toStrictEqual([]);
    });

    it('disables the rendered Remove action until a peer change is confirmed', async () => {
      expect.assertions(4);
      const store = useListStore();
      const wrapper = mount(ListButtonList, { props: { item: movieRow, list: Watchlist, disableFetch: true } });
      const held = deferred<{ data: never[] }>();
      try {
        await store.fetchListItems();
        expect(wrapper.text()).toBe('remove');
        watchlist.mockReturnValueOnce(held.promise);
        peer.publish('watchlist');
        await tick();
        expect(wrapper.get('button').element.disabled).toBeTruthy();
        held.resolve({ data: [] });
        await tick();
        expect(wrapper.text()).toBe('Watchlist');
        expect(wrapper.get('button').element.disabled).toBeFalsy();
      } finally {
        held.resolve({ data: [] });
        wrapper.unmount();
      }
    });

    it('replaces stale visible rows when a wider panel refresh is still partial', async () => {
      expect.assertions(6);
      const store = useListStore();
      await store.fetchListItems();
      await store.fetchAll([Watchlist], { limit: 500 });
      watchlist.mockResolvedValue(page(20));
      peer.publish('watchlist');
      await tick();
      expect(visible()).toStrictEqual([20]);
      expect(store.isListUnavailable(Watchlist)).toBeFalsy();
      expect(store.isItemInList(Watchlist.id, 'movie', 20)).toBeTruthy();
      expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeUndefined();
      watchlist.mockRejectedValue(new Error('offline'));
      peer.publish('watchlist');
      await tick();
      expect(store.listFailure).toBeDefined();
      expect(store.isListUnavailable(Watchlist)).toBeTruthy();
    });

    it.each(['later page', 'complete absence'] as const)('#486 waits for %s before offering an edit', async resolution => {
      expect.assertions(7);
      const store = useListStore();
      const wrapper = mount(ListButtonList, { props: { item: movieRow, list: Watchlist, disableFetch: true } });
      try {
        await store.fetchListItems();
        expect(wrapper.text()).toBe('remove');
        watchlist.mockResolvedValueOnce(page(20));
        peer.publish('watchlist');
        await tick();
        expect(wrapper.get('button').element.disabled).toBeTruthy();
        expect(store.isListUnavailable(Watchlist, { type: 'movie', id: 20 })).toBeFalsy();
        expect(store.isListUnavailable(Watchlist, { type: 'show', id: 17 })).toBeFalsy();
        const outcomes = {
          'later page': { result: page(17, 2), query: { page: 2 }, label: 'remove' },
          'complete absence': { result: { data: [] }, query: { page: 1 }, label: 'Watchlist' },
        };
        const expected = outcomes[resolution];
        watchlist.mockResolvedValueOnce(expected.result);
        await store.fetchListItems(expected.query);
        await tick();
        expect(wrapper.get('button').element.disabled).toBeFalsy();
        expect(wrapper.text()).toBe(expected.label);
        expect(watchlist).toHaveBeenCalledTimes(3);
      } finally {
        wrapper.unmount();
      }
    });

    it('#486 stops offering edits again if a later page is lost on a partial reload', async () => {
      expect.assertions(5);
      const store = useListStore();
      await store.fetchListItems();
      watchlist.mockResolvedValueOnce(page(20)).mockResolvedValueOnce(page(17, 2)).mockResolvedValueOnce(page(20));
      peer.publish('watchlist');
      await tick();
      const target = { type: 'movie', id: '17' } as const;
      expect(store.isListUnavailable(Watchlist, target)).toBeTruthy();
      await store.fetchListItems({ page: 2 });
      expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeTruthy();
      expect(store.isListUnavailable(Watchlist, target)).toBeFalsy();
      await store.fetchListItems();
      expect(store.isItemInList(Watchlist.id, 'movie', 17)).toBeUndefined();
      expect(store.isListUnavailable(Watchlist, target)).toBeTruthy();
    });

    it('rechecks only the named owner even when two lists have the same ID', async () => {
      expect.assertions(5);
      const mine = custom(9);
      const shared = { ...mine, type: ListType.Collaboration, owner: { username: 'other' } };
      const store = useListStore();
      list.mockResolvedValue({ data: page(17).data });
      await store.fetchAll([mine, shared], { limit: 500 });
      list.mockResolvedValueOnce({ data: [] });
      peer.publish('["other","9"]');
      await tick();
      expect(list).toHaveBeenCalledTimes(3);
      expect(list.mock.calls[2][0]).toMatchObject({ id: 'other', list_id: '9', pagination: { limit: 500 } });
      expect(store.isItemInList(listKey(mine), 'movie', 17)).toBeTruthy();
      expect(store.isItemInList(listKey(shared), 'movie', 17)).toBeFalsy();
      expect(visible()).toStrictEqual([]);
    });
  });
});
