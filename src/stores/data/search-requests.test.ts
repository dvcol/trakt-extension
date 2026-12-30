import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { ref } from 'vue';

import { useSearchStore } from './search.store';

import { MOVIE } from '~/regression/fixtures';
import { storage } from '~/utils/browser/browser-storage.utils';

const { search, notify } = vi.hoisted(() => ({ search: vi.fn(), notify: vi.fn() }));
const user = ref('first');
const isAuthenticated = ref(true);
vi.mock('~/services/trakt.service', () => ({ TraktService: { search } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notify } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));

const first = { data: [{ type: 'movie', movie: MOVIE }], pagination: { page: 1, pageCount: 2 } };
const second = { data: [{ type: 'movie', movie: { ...MOVIE, ids: { ...MOVIE.ids, trakt: 51 } } }], pagination: { page: 2, pageCount: 2 } };
const lastQuery = 'data.search.last';

describe('search request ownership', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    user.value = 'first';
    isAuthenticated.value = true;
    search.mockResolvedValue(first);
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
    localStorage.clear();
  });

  it.each(['', '  ', ' I ', 'it'])('#202 removes an old query on restart after a change to "%s"', async value => {
    expect.assertions(7);
    const store = useSearchStore();
    await store.initSearchStore();
    store.search = 'Moonrise';
    await vi.advanceTimersByTimeAsync(500);
    await expect(storage.local.get(lastQuery)).resolves.toMatchObject({ value: 'Moonrise' });
    store.search = value;
    expect(store.searchResults).toStrictEqual([]);
    expect(store.pagination).toStrictEqual({});
    expect(store.loading).toBeFalsy();
    expect(search).toHaveBeenCalledTimes(1);
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    const next = useSearchStore();
    await next.initSearchStore();
    expect(next.search).toBe('');
    await expect(storage.local.get(lastQuery)).resolves.toBeUndefined();
  });

  it('#202 clears after an older write finishes without clearing recent searches', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    await storage.local.set('data.search.history', ['Other']);
    await store.initSearchStore();
    const held = Promise.withResolvers<void>();
    const { set } = storage.local;
    const spy = vi.spyOn(storage.local, 'set').mockImplementationOnce(async (key, value) => {
      await held.promise;
      return set(key, value);
    });
    store.search = 'Moonrise';
    await vi.advanceTimersByTimeAsync(1);
    expect(spy).toHaveBeenCalledTimes(1);
    store.search = '';
    held.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(storage.local.get(lastQuery)).resolves.toBeUndefined();
    expect(store.history.has('Other')).toBeTruthy();
  });

  it('#202 releases the saved-query lock after a stalled preference read', async () => {
    expect.assertions(4);
    const store = useSearchStore();
    await storage.local.set(lastQuery, { value: 'Original', date: Date.now() });
    const { get } = storage.local;
    const stalled = Promise.withResolvers<never>();
    vi.spyOn(storage.local, 'get').mockImplementation(key => (key === lastQuery ? stalled.promise : get(key)));
    const startup = store.initSearchStore();
    await vi.advanceTimersByTimeAsync(3001);
    await startup;
    expect(store.search).toBe('');
    store.search = 'North';
    await vi.advanceTimersByTimeAsync(1);
    await expect(get(lastQuery)).resolves.toMatchObject({ value: 'North' });
    store.search = '';
    await vi.advanceTimersByTimeAsync(1);
    await expect(get(lastQuery)).resolves.toBeUndefined();
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('#202 restores the latest filters when a prior save is slow', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    await store.initSearchStore();
    const held = Promise.withResolvers<void>();
    const { set } = storage.local;
    const spy = vi.spyOn(storage.local, 'set').mockImplementationOnce(async (key, value) => {
      await held.promise;
      return set(key, value);
    });
    store.types = ['show'];
    await vi.advanceTimersByTimeAsync(1);
    store.types = ['movie'];
    await vi.advanceTimersByTimeAsync(1);
    expect(spy).toHaveBeenCalledTimes(1);
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    const next = useSearchStore();
    const restart = next.initSearchStore();
    held.resolve();
    await restart;
    expect(next.types).toStrictEqual(['movie']);
    expect(search).not.toHaveBeenCalled();
  });

  it('#453 keeps confirmed matches during a failed continuation and retries the same page once', async () => {
    expect.assertions(9);
    const store = useSearchStore();
    store.search = 'Moonrise';
    await store.fetchSearchResults({ limit: 10 });
    search.mockRejectedValueOnce(new Error('503'));
    await expect(store.fetchSearchResults({ page: 2, limit: 10 })).rejects.toThrow('503');
    const held = Promise.withResolvers<typeof second>();
    search.mockReturnValueOnce(held.promise);
    const retry = store.refreshSearch();
    await expect(store.refreshSearch()).resolves.toBeFalsy();
    await vi.advanceTimersByTimeAsync(500);
    expect(store.failed).toBeTruthy();
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42]);
    expect(search).toHaveBeenCalledTimes(3);
    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'Moonrise', pagination: { page: 2, limit: 10 } }),
      expect.any(AbortSignal),
    );
    held.resolve(second);
    await expect(retry).resolves.toBeTruthy();
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42, 51]);
    expect(store.failed).toBeFalsy();
  });

  type SearchStore = ReturnType<typeof useSearchStore>;
  it.each([
    {
      change: 'clear',
      invalidate: (store: SearchStore) => {
        store.search = '';
      },
    },
    {
      change: 'filter',
      invalidate: (store: SearchStore) => {
        store.types = ['person'];
      },
    },
    {
      change: 'profile',
      invalidate: () => {
        user.value = 'second';
        user.value = 'first';
      },
    },
    {
      change: 'logout',
      invalidate: () => {
        isAuthenticated.value = false;
      },
    },
    { change: 'dispose', invalidate: (store: SearchStore) => store.$dispose() },
    { change: 'explicit', invalidate: (store: SearchStore) => store.fetchSearchResults({}, '') },
  ])('#202 ignores a page released after $change', async ({ invalidate }) => {
    expect.assertions(6);
    const store = useSearchStore();
    store.search = 'Moonrise';
    await store.fetchSearchResults();
    const held = Promise.withResolvers<typeof second>();
    search.mockReturnValueOnce(held.promise);
    const pending = store.fetchSearchResults({ page: 2 });
    await vi.advanceTimersByTimeAsync(301);
    expect(store.searchResults[1]).toMatchObject({ loading: true });
    await invalidate(store);
    expect(store.loading).toBeFalsy();
    held.resolve(second);
    await expect(pending).resolves.toBeFalsy();
    await vi.advanceTimersByTimeAsync(500);
    expect(store.searchResults).toStrictEqual([]);
    expect(store.pagination).toStrictEqual({});
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([5, 500])('#275 keeps the last page usable if refreshing takes %i ms and fails', async delay => {
    expect.assertions(6);
    const store = useSearchStore();
    store.search = 'Moonrise';
    await store.fetchSearchResults();
    const held = Promise.withResolvers<typeof first>();
    search.mockReturnValueOnce(held.promise).mockResolvedValueOnce(second);
    const refresh = store.fetchSearchResults();
    await vi.advanceTimersByTimeAsync(delay);
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42]);
    held.reject(new Error('offline'));
    await expect(refresh).rejects.toThrow('offline');
    expect(store.pagination.page).toBe(1);
    await expect(store.fetchSearchResults({ page: 2 })).resolves.toBeTruthy();
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42, 51]);
    expect(search).toHaveBeenCalledTimes(3);
  });

  it('#453 retires a failed page on a filter change and drops a late failure after clearing the query', async () => {
    expect.assertions(6);
    const store = useSearchStore();
    await store.initSearchStore();
    search.mockRejectedValueOnce(new Error('offline'));
    store.search = 'Moonrise';
    await vi.advanceTimersByTimeAsync(1);
    expect(store.failed).toBeTruthy();
    const held = Promise.withResolvers<typeof first>();
    search.mockReturnValueOnce(held.promise);
    store.types = ['movie'];
    expect(store.failed).toBeFalsy();
    expect(store.loading).toBeTruthy();
    store.search = '';
    held.reject(new Error('obsolete'));
    await vi.advanceTimersByTimeAsync(500);
    expect(store.failed).toBeFalsy();
    expect(store.loading).toBeFalsy();
    expect(store.searchResults).toStrictEqual([]);
  });

  it.each([
    {
      change: 'clearing the query',
      reset: (store: SearchStore) => {
        store.search = '';
      },
    },
    {
      change: 'switching accounts',
      reset: () => {
        user.value = 'second';
      },
    },
  ])('#453 returns to an idle view after a failed search and $change', async ({ reset }) => {
    expect.assertions(5);
    const store = useSearchStore();
    store.search = 'North';
    search.mockRejectedValueOnce(new Error('offline'));
    await expect(store.fetchSearchResults()).rejects.toThrow('offline');
    expect(store.idle).toBeFalsy();
    reset(store);
    expect(store.failed).toBeFalsy();
    expect(store.idle).toBeTruthy();
    expect(store.searchResults).toStrictEqual([]);
  });

  type Pending = PromiseWithResolvers<typeof first>;
  it.each([
    { result: 'failure', finish: (held: Pending) => held.reject(new Error('obsolete')) },
    { result: 'success', finish: (held: Pending) => held.resolve(second) },
  ])('#203 keeps the final A in A, B, A after a late $result', async ({ finish }) => {
    expect.assertions(6);
    const store = useSearchStore();
    const older = Promise.withResolvers<typeof first>();
    const later = Promise.withResolvers<typeof first>();
    search.mockReturnValueOnce(older.promise).mockResolvedValueOnce(second).mockReturnValueOnce(later.promise);
    const initial = store.fetchSearchResults({}, 'North');
    await vi.advanceTimersByTimeAsync(300);
    expect(store.searchResults[0]).toMatchObject({ loading: true });
    await store.fetchSearchResults({}, 'South');
    const fresh = store.fetchSearchResults({}, 'North');
    finish(older);
    await initial;
    expect(store.loading).toBeTruthy();
    expect(store.searchResults).toStrictEqual([]);
    later.resolve(first);
    await fresh;
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42]);
    expect(store.loading).toBeFalsy();
    expect(notify).not.toHaveBeenCalled();
  });

  it('#203 releases the spinner on a stalled search and permits a retry', async () => {
    expect.assertions(4);
    search.mockReturnValueOnce(Promise.withResolvers<never>().promise);
    const store = useSearchStore();
    const failure = store.fetchSearchResults({}, 'North').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15000);
    await expect(failure).resolves.toMatchObject({ name: 'AbortError' });
    expect(store.loading).toBeFalsy();
    expect(store.searchResults).toStrictEqual([]);
    await expect(store.fetchSearchResults({}, 'North')).resolves.toBeTruthy();
  });
});
