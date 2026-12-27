import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

import { deferred, expectedOutcome, MOVIE } from './fixtures';

import type { Pinia } from 'pinia';

import { DefaultLists, ListType } from '~/models/list.model';
import { useListStore } from '~/stores/data/list.store';
import { useSearchStore } from '~/stores/data/search.store';

const { watchlist, list, add, search, success } = vi.hoisted(() => ({
  watchlist: vi.fn(),
  list: vi.fn(),
  add: vi.fn(),
  search: vi.fn(),
  success: vi.fn(),
}));
vi.mock('~/services/trakt.service', () => ({ TraktService: { watchlist, list, add: { watchlist: add }, search } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn(), message: { success } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user: ref('viewer'), isAuthenticated: ref(true) }) }));
vi.mock('~/stores/data/lists.store', () => ({ useListsStoreRefs: () => ({ activeList: ref(DefaultLists.Watchlist) }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

const OWNER = { name: 'Owner', username: 'owner', ids: { slug: 'owner' }, private: false, vip: false, vip_ep: false };
const SHARED = { id: 1234, type: ListType.Collaboration, name: 'Shared', owner: OWNER };
const PAGE = { data: [{ id: 17, type: 'movie', movie: MOVIE }], pagination: { page: 1, pageCount: 1 } };

describe('lists and search', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    watchlist.mockResolvedValue(PAGE);
    list.mockResolvedValue(PAGE);
    search.mockResolvedValue(PAGE);
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
    localStorage.clear();
  });

  it('#197 ignores a delayed page after clearing the active account', async () => {
    expect.assertions(2);
    const store = useListStore();
    const held = deferred<typeof PAGE>();
    watchlist.mockReturnValueOnce(held.promise);
    const original = store.fetchListItems();
    store.clearState();
    held.resolve(PAGE);
    await original;
    expect(store.listLoading).toBeFalsy();
    expect(store.listItems.map(row => row.id)).toStrictEqual(expectedOutcome({ baseline: [17], target: [] }));
  });

  it('#197 switches to a different list during a pending load', async () => {
    expect.assertions(2);
    const store = useListStore();
    const held = deferred<typeof PAGE>();
    watchlist.mockReturnValueOnce(held.promise);
    list.mockResolvedValueOnce({ ...PAGE, data: [{ ...PAGE.data[0], id: 33 }] });
    const original = store.fetchListItems();
    const replacement = store.fetchListItems({ list: SHARED });
    held.resolve(PAGE);
    await Promise.all([original, replacement]);
    expect(store.listLoading).toBeFalsy();
    expect({ reads: list.mock.calls.length, rows: store.listItems.map(row => row.id) }).toStrictEqual(
      expectedOutcome({
        baseline: { reads: 0, rows: [17] },
        target: { reads: 1, rows: [33] },
      }),
    );
  });

  it('#198 allows another list fetch when prefetch failed', async () => {
    expect.assertions(2);
    const store = useListStore();
    watchlist.mockRejectedValueOnce(new Error('offline'));
    await expect(store.fetchAll([DefaultLists.Watchlist])).rejects.toThrow('offline');
    await store.fetchListItems();
    expect({ reads: watchlist.mock.calls.length, busy: store.listLoading }).toStrictEqual(
      expectedOutcome({
        baseline: { reads: 1, busy: true },
        target: { reads: 2, busy: false },
      }),
    );
  });

  it('#199 reconciles membership with an authoritative empty watchlist', async () => {
    expect.assertions(3);
    const store = useListStore();
    await store.fetchListItems();
    expect(store.isItemInList('watchlist', 'movie', 42)).toBeTruthy();
    watchlist.mockResolvedValueOnce({ ...PAGE, data: [] });
    await store.fetchListItems({}, { force: true });
    expect(store.listItems).toHaveLength(0);
    expect(Boolean(store.isItemInList('watchlist', 'movie', 42))).toBe(expectedOutcome({ baseline: true, target: false }));
  });

  it.each([true, false])('#200 reports per-movie success with Trakt acceptance set to %s', async accepted => {
    expect.assertions(2);
    const store = useListStore();
    add.mockResolvedValueOnce({
      added: { movies: Number(accepted) },
      existing: { movies: 0 },
      not_found: { movies: accepted ? [] : [{ ids: { trakt: 42 } }] },
    });
    await store.addToOrRemoveFromList({ list: DefaultLists.Watchlist, itemType: 'movie', itemIds: { trakt: 42 } });
    expect(add).toHaveBeenCalledTimes(1);
    expect({ notices: success.mock.calls.length, member: Boolean(store.isItemInList('watchlist', 'movie', 42)) }).toStrictEqual(
      expectedOutcome({
        baseline: { notices: 1, member: true },
        target: { notices: Number(accepted), member: accepted },
      }),
    );
  });

  it('#201 addresses a collaborative list by its owner', async () => {
    expect.assertions(2);
    await useListStore().fetchListItems({ list: SHARED });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0][0]).toMatchObject({ id: expectedOutcome({ baseline: 'viewer', target: 'owner' }), list_id: '1234' });
  });

  it('#202 removes completed results when the search input is cleared', async () => {
    expect.assertions(2);
    const store = useSearchStore();
    await store.initSearchStore();
    store.search = 'Moonrise';
    await vi.advanceTimersByTimeAsync(1);
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42]);
    store.search = '';
    await nextTick();
    expect(store.searchResults.map(row => row.id)).toStrictEqual(expectedOutcome({ baseline: [42], target: [] }));
  });

  it('#202 ignores results arriving after clearing the search', async () => {
    expect.assertions(2);
    const store = useSearchStore();
    const held = deferred<typeof PAGE>();
    search.mockReturnValueOnce(held.promise);
    const first = store.fetchSearchResults({}, 'Moonrise');
    await store.fetchSearchResults({}, '');
    held.resolve(PAGE);
    await first;
    expect(search).toHaveBeenCalledTimes(1);
    expect(store.searchResults.map(row => row.id)).toStrictEqual(expectedOutcome({ baseline: [42], target: [] }));
  });

  it('#203 keeps the newest search when a slower query inserts placeholders', async () => {
    expect.assertions(2);
    const store = useSearchStore();
    const held = deferred<typeof PAGE>();
    search.mockReturnValueOnce(held.promise);
    const original = store.fetchSearchResults({}, 'earlier');
    await store.fetchSearchResults({}, 'Moonrise');
    const before = store.searchResults.map(row => row.id);
    await vi.advanceTimersByTimeAsync(300);
    held.resolve({ ...PAGE, data: [] });
    await original;
    expect(before).toStrictEqual([42]);
    expect(store.searchResults.slice(0, 2).map(row => row.id)).toStrictEqual(expectedOutcome({ baseline: [-1, -2], target: [42] }));
  });
});
