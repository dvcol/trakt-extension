import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { ContextMenusHooks } from './context-menu-hooks.model';
import { ContextMenuId } from './context-menu.model';

import { RouterStorageKey } from '~/models/router.model';
import { searchHistoryKey } from '~/services/search-history';
import { useSearchStore } from '~/stores/data/search.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { send, openPopup, search } = vi.hoisted(() => ({ send: vi.fn(), openPopup: vi.fn(), search: vi.fn() }));
const user = ref('first');
const isAuthenticated = ref(true);
vi.mock('@dvcol/web-extension-utils/chrome/action', () => ({ openPopup }));
vi.mock('~/utils/browser/browser-message.utils', () => ({ sendMessage: send }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { search } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));

const selection = (selectionText?: string) =>
  ContextMenusHooks[ContextMenuId.AddToSearchHistory]({
    menuItemId: ContextMenuId.AddToSearchHistory,
    editable: false,
    pageUrl: 'https://example.test/',
    selectionText,
  });
const lastRoute = { name: 'calendar', query: { day: '2026-07-14' } };

describe('add selected text to recent searches', () => {
  let pinia: Pinia;

  beforeEach(async () => {
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
    user.value = 'first';
    isAuthenticated.value = true;
    await storage.local.set(RouterStorageKey.LastRoute, lastRoute);
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('#229 handles rapid selections before any view opens and keeps the route intact', async () => {
    expect.assertions(7);
    await selection('  One ');
    await Promise.all([selection('Two'), selection('Three'), selection(' ONE ')]);
    const expected = ['ONE', 'Three', 'Two'];
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(expected);
    const store = useSearchStore();
    await store.initSearchStore();
    expect([...store.history]).toStrictEqual(expected);
    expect(store.search).toBe('');
    await expect(storage.local.get(RouterStorageKey.LastRoute)).resolves.toStrictEqual(lastRoute);
    expect(send).not.toHaveBeenCalled();
    expect(openPopup).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '   ', ' x ', 'it'])('#229 leaves history and navigation untouched for "%s"', async text => {
    expect.assertions(3);
    const save = vi.spyOn(storage.local, 'set');
    await selection(text);
    expect(save).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(openPopup).not.toHaveBeenCalled();
  });

  it('#229 keeps the newest hundred distinct selections', async () => {
    expect.assertions(3);
    await storage.local.set(
      searchHistoryKey,
      Array.from({ length: 100 }, (_, i) => `Title ${i}`),
    );
    await selection('latest');
    const saved = await storage.local.get<string[]>(searchHistoryKey);
    expect(saved).toHaveLength(100);
    expect(saved?.[0]).toBe('latest');
    expect(saved?.at(-1)).toBe('Title 98');
  });

  it('#229 notifies both open stores without disturbing a short draft or executing Search', async () => {
    expect.assertions(6);
    const store = useSearchStore();
    const second = createPinia();
    try {
      const other = useSearchStore(second);
      await Promise.all([store.initSearchStore(), other.initSearchStore()]);
      store.search = 'it';
      await selection('Moonrise');
      await vi.advanceTimersByTimeAsync(1);
      expect([...store.history]).toStrictEqual(['Moonrise']);
      expect(other.history).toStrictEqual(store.history);
      expect(store.search).toBe('it');
      expect(search).not.toHaveBeenCalled();
      await storage.local.remove(searchHistoryKey);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.history.size).toBe(0);
      expect(other.history.size).toBe(0);
    } finally {
      disposePinia(second);
    }
  });

  it('#229 ignores an old restoration after an addition during startup', async () => {
    expect.assertions(2);
    const store = useSearchStore();
    const held = Promise.withResolvers<unknown>();
    const { get } = storage.local;
    vi.spyOn(storage.local, 'get').mockImplementation(key => (key === 'data.search.last' ? held.promise : get(key)));
    const startup = store.initSearchStore();
    await vi.advanceTimersByTimeAsync(30);
    await selection('Moonrise');
    await vi.advanceTimersByTimeAsync(5);
    expect([...store.history]).toStrictEqual(['Moonrise']);
    held.resolve(undefined);
    await startup;
    expect([...store.history]).toStrictEqual(['Moonrise']);
  });

  it('#229 keeps a newer notification ahead of an earlier slow read', async () => {
    expect.assertions(2);
    const store = useSearchStore();
    await store.initSearchStore();
    const held = Promise.withResolvers<string[]>();
    vi.spyOn(storage.local, 'get').mockReturnValueOnce(held.promise);
    await storage.local.set(searchHistoryKey, ['First']);
    await storage.local.set(searchHistoryKey, ['Second', 'First']);
    await vi.advanceTimersByTimeAsync(5);
    expect([...store.history]).toStrictEqual(['Second', 'First']);
    held.resolve(['First']);
    await vi.advanceTimersByTimeAsync(5);
    expect([...store.history]).toStrictEqual(['Second', 'First']);
  });

  it('#229 keeps recent searches when an update fails and accepts a retry', async () => {
    expect.assertions(4);
    const failure = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await selection('First');
    vi.spyOn(storage.local, 'get').mockRejectedValueOnce(new Error('offline'));
    await selection('Second');
    expect(failure).toHaveBeenCalledExactlyOnceWith('Failed to add selected text to search history');
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['First']);
    await selection('Second');
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['Second', 'First']);
    expect(send).not.toHaveBeenCalled();
  });

  it('#229 cancels an older read even if the original profile returns', async () => {
    expect.assertions(2);
    const store = useSearchStore();
    await store.initSearchStore();
    const held = Promise.withResolvers<string[]>();
    vi.spyOn(storage.local, 'get').mockReturnValueOnce(held.promise);
    await storage.local.set(searchHistoryKey, ['First']);
    user.value = 'second';
    user.value = 'first';
    held.resolve(['First']);
    await vi.advanceTimersByTimeAsync(5);
    expect(store.history.size).toBe(0);
    await selection('Second');
    await vi.advanceTimersByTimeAsync(5);
    expect([...store.history]).toStrictEqual(['Second', 'First']);
  });

  it('#229 stops listening on abort and dispose', async () => {
    expect.assertions(3);
    const owner = new AbortController();
    const store = useSearchStore();
    await store.initSearchStore(owner.signal);
    await selection('First');
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(['First']);
    owner.abort();
    await selection('Second');
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(['First']);
    store.$dispose();
    const get = vi.spyOn(storage.local, 'get');
    await storage.local.set(searchHistoryKey, []);
    expect(get).not.toHaveBeenCalled();
  });

  it('#229 rechecks durable titles on a cross-tab event and ignores other local preferences', async () => {
    expect.assertions(4);
    const store = useSearchStore();
    await store.initSearchStore();
    const key = 'trakt-local-storage';
    const get = vi.spyOn(storage.local, 'get');
    const remote = (value: Record<string, unknown>) => {
      const oldValue = localStorage.getItem(key);
      const newValue = JSON.stringify(value);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage, oldValue, newValue }));
    };
    remote({ density: 2 });
    expect(get).not.toHaveBeenCalled();
    remote({ density: 2, [searchHistoryKey]: ['First', 'FIRST', 'Second'] });
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(['First', 'Second']);
    remote({ density: 3, [searchHistoryKey]: ['First', 'FIRST', 'Second'] });
    expect(get).toHaveBeenCalledTimes(1);
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    await vi.advanceTimersByTimeAsync(1);
    expect(store.history.size).toBe(0);
  });

  it('#229 keeps the current history if an event read stalls and recovers on the next change', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    await store.initSearchStore();
    await selection('First');
    await vi.advanceTimersByTimeAsync(1);
    const stall = Promise.withResolvers<string[]>();
    vi.spyOn(storage.local, 'get').mockReturnValueOnce(stall.promise);
    await storage.local.set(searchHistoryKey, ['Second', 'First']);
    await vi.advanceTimersByTimeAsync(3100);
    expect([...store.history]).toStrictEqual(['First']);
    await selection('Third');
    await vi.advanceTimersByTimeAsync(5);
    expect([...store.history]).toStrictEqual(['Third', 'Second', 'First']);
    stall.resolve(['First']);
    await vi.advanceTimersByTimeAsync(5);
    expect([...store.history]).toStrictEqual(['Third', 'Second', 'First']);
  });

  it.each([
    {
      name: 'profile switch',
      reset: () => {
        user.value = 'second';
      },
    },
    {
      name: 'return to the same profile',
      reset: () => {
        user.value = 'second';
        user.value = 'first';
      },
    },
    {
      name: 'logout',
      reset: () => {
        isAuthenticated.value = false;
      },
    },
    { name: 'clear state', reset: () => useSearchStore().clearState() },
  ])('#271 never republishes a cancelled local save on $name', async ({ reset }) => {
    expect.assertions(3);
    const store = useSearchStore();
    await store.initSearchStore();
    const held = Promise.withResolvers<void>();
    const { set } = storage.local;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (key, value) => {
      await held.promise;
      await set(key, value);
    });
    const saved = store.addToHistory('Moonrise');
    await vi.advanceTimersByTimeAsync(1);
    expect(storage.local.set).toHaveBeenCalledWith(searchHistoryKey, ['Moonrise']);
    reset();
    held.resolve();
    await expect(saved).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.history.size).toBe(0);
  });

  it('#229 gives a later removal priority over a late acknowledgement', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    await store.initSearchStore();
    const held = Promise.withResolvers<void>();
    const { set } = storage.local;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (key, value) => {
      await set(key, value);
      await held.promise;
    });
    const saved = store.addToHistory('First');
    await vi.advanceTimersByTimeAsync(1);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(['First']);
    await storage.local.remove(searchHistoryKey);
    await vi.advanceTimersByTimeAsync(1);
    held.resolve();
    await saved;
    expect(store.history.size).toBe(0);
    await expect(storage.local.get(searchHistoryKey)).resolves.toBeUndefined();
  });

  it.each([
    { name: 'unchanged profile', change: () => undefined, expected: ['Second', 'First'] },
    {
      name: 'profile switch',
      change: () => {
        user.value = 'second';
      },
      expected: ['First'],
    },
    { name: 'cleared store', change: () => useSearchStore().clearState(), expected: [] },
  ])('#229 handles a queued notification before the current save with $name', async ({ change, expected }) => {
    expect.assertions(4);
    const queued: (() => void)[] = [];
    const { listen, set } = storage.local;
    vi.spyOn(storage.local, 'listen').mockImplementation(listener =>
      listen(changes => {
        if (Object.hasOwn(changes, searchHistoryKey)) queued.push(() => listener(changes));
        else listener(changes);
      }),
    );
    const store = useSearchStore();
    await store.initSearchStore();
    await selection('First');
    expect(queued).toHaveLength(1);
    const held = Promise.withResolvers<void>();
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (key, value) => {
      await held.promise;
      await set(key, value);
    });
    const saving = store.addToHistory('Second');
    await vi.advanceTimersByTimeAsync(1);
    queued.shift()?.();
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(['First']);
    change();
    held.resolve();
    await saving;
    expect(queued).toHaveLength(1);
    queued.shift()?.();
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(expected);
  });

  it('#229 keeps a confirmed selection visible when a later local write fails', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    await store.initSearchStore();
    const held = Promise.withResolvers<string[]>();
    const { get } = storage.local;
    let reads = 0;
    vi.spyOn(storage.local, 'get').mockImplementation(key => {
      if (key === searchHistoryKey) reads += 1;
      return key === searchHistoryKey && reads === 2 ? held.promise : get(key);
    });
    await selection('First');
    expect(reads).toBe(2);
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(new Error('quota'));
    await expect(store.addToHistory('Second')).resolves.toBeUndefined();
    held.resolve(['First']);
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(['First']);
  });

  it.each([
    { name: 'reordered', initial: ['Second', 'First'], next: () => selection('First'), interim: ['First', 'Second'] },
    { name: 'removed', initial: ['Second'], next: () => storage.local.remove(searchHistoryKey), interim: [] },
  ])('#229 accepts a later selection after a silent save and $name titles', async ({ initial, next, interim }) => {
    expect.assertions(4);
    await storage.local.set(searchHistoryKey, initial);
    const { listen } = storage.local;
    vi.spyOn(storage.local, 'listen').mockImplementation(listener =>
      listen(changes => {
        const change = changes[searchHistoryKey];
        if (change && JSON.stringify(change.oldValue) !== JSON.stringify(change.newValue)) listener(changes);
      }),
    );
    const store = useSearchStore();
    await store.initSearchStore();
    await store.addToHistory('Second');
    expect([...store.history]).toStrictEqual(initial);
    await next();
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(interim);
    await selection('Second');
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(initial);
    await expect(storage.local.get(searchHistoryKey)).resolves.toStrictEqual(initial);
  });

  it('#271 ignores the web notification when a repeated title finishes after clearing the view', async () => {
    expect.assertions(3);
    await selection('First');
    const store = useSearchStore();
    await store.initSearchStore();
    const held = Promise.withResolvers<void>();
    const { set } = storage.local;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (key, value) => {
      await held.promise;
      await set(key, value);
    });
    const pending = store.addToHistory('First');
    await vi.advanceTimersByTimeAsync(1);
    expect([...store.history]).toStrictEqual(['First']);
    store.clearState();
    held.resolve();
    await expect(pending).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.history.size).toBe(0);
  });
});
