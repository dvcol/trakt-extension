import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, KeepAlive, ref } from 'vue';

import { useListStore } from './list.store';

import WatchlistComponent from '~/components/views/watchlist/WatchlistComponent.vue';
import { DefaultLists, ListType, type ListEntity } from '~/models/list.model';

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
vi.mock('~/services/trakt.service', () => ({ TraktService: { watchlist, favorites, list } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: register } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notify } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/lists.store', () => ({ useListsStoreRefs: () => ({ activeList }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted, getEvicted: () => ref(false) }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));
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
    watchlist.mockResolvedValue(page(17));
    favorites.mockResolvedValue(page(33));
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.useRealTimers();
    vi.resetAllMocks();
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

  it.each([50, 1500])('#280 retains rows and pagination through a %i ms refresh failure and accepts an empty retry', async delay => {
    expect.assertions(9);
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
    expect(notify).toHaveBeenCalledTimes(1);
    watchlist.mockResolvedValueOnce({ data: [], pagination: { page: 1, pageCount: 0 } });
    await store.fetchListItems();
    expect(visible()).toStrictEqual([]);
    expect(store.pagination.pageCount).toBe(0);
  });

  it('#280 retains the last page through timeouts and mismatched cursors', async () => {
    expect.assertions(8);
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
    expect(notify).toHaveBeenCalledTimes(1);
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

  it.each(['overlap', 'limit'])('#280 rejects %s on a subsequent page without advancing the cursor', async fault => {
    expect.assertions(3);
    const store = useListStore();
    await store.fetchListItems();
    const next = page(fault === 'overlap' ? 17 : 18, 2);
    watchlist.mockResolvedValueOnce({ ...next, pagination: { ...next.pagination, limit: fault === 'limit' ? 50 : 100 } });
    await expect(store.refreshList({ page: 2 })).resolves.toBeFalsy();
    expect(visible()).toStrictEqual([17]);
    expect(store.pagination.page).toBe(1);
  });

  it('#198 rejects a failed batch without keeping a busy flag or blocking the next mount', async () => {
    expect.assertions(6);
    const store = useListStore();
    watchlist.mockRejectedValueOnce(new Error('offline'));
    favorites.mockRejectedValueOnce(new Error('offline'));
    await expect(store.fetchAll([Watchlist, Favorites])).rejects.toThrow('offline');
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
    expect(store.isListLoading(1).value).toBeFalsy();
    expect(store.isListTypeLoading(ListType.List).value).toBeTruthy();
    first.reject(new Error('late'));
    second.resolve(page(42));
    await b;
    expect(store.isItemInList(2, 'movie', 42)).toBeTruthy();
    expect(store.isListTypeLoading(ListType.List).value).toBeFalsy();
    expect(visible()).toStrictEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
});
