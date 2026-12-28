import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, effectScope, ref } from 'vue';
import { createMemoryHistory, createRouter as createMemoryRouter } from 'vue-router';

import { createRouter } from './create-router';
import { routeKey } from './launch';
import { routes } from './routes';

import { RouterStorageKey } from '~/models/router.model';
import { useRouterStore } from '~/stores/router.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const restorePanel = ref(true);
vi.mock('~/stores/app-state.store', () => ({
  useAppStateStoreRefs: () => ({ waitAppReady: ref(Promise.resolve(true)), startupFailure: ref(undefined) }),
}));
vi.mock('~/stores/settings/auth.store', () => ({
  useAuthSettingsStoreRefs: () => ({
    waitAuthReady: ref(Promise.resolve(true)),
    user: ref('viewer'),
    isAuthenticated: ref(true),
    recovery: ref(undefined),
  }),
}));
vi.mock('~/stores/settings/extension.store', () => ({
  useExtensionSettingsStoreRefs: () => ({ restoreRoute: ref(true), restorePanel, defaultTab: ref('calendar') }),
  useExtensionSettingsStore: () => ({ initExtensionSettingsStore: async () => {} }),
}));
vi.mock('~/components/views/calendar/CalendarComponent.vue', () => ({ default: {} }));
vi.mock('~/components/views/calendar/CalendarNavbar.vue', () => ({ default: {} }));
vi.mock('~/components/views/search/SearchComponent.vue', () => ({ default: {} }));
vi.mock('~/components/views/search/SearchNavbar.vue', () => ({ default: {} }));
vi.mock('~/components/views/panel/show/ShowPanel.vue', () => ({ default: {} }));

vi.mock('~/components/views/history/HistoryComponent.vue', () => ({ default: {} }));
vi.mock('~/components/views/history/HistoryNavbar.vue', () => ({ default: {} }));
vi.mock('~/components/views/panel/movie/MoviePanel.vue', () => ({ default: {} }));

const router = createMemoryRouter({ history: createMemoryHistory(), routes });
const key = RouterStorageKey.LastRoute;
const viewerKey = routeKey('viewer', { baseUrl: '/' });
const movie = { name: 'history-movie', params: { movieId: '99' } };
const readFailures = [
  { reason: 'rejected', read: () => Promise.reject(new Error('unavailable')) },
  { reason: 'stalled', read: () => new Promise<never>(() => {}) },
];
let pinia: Pinia;

function launch() {
  const previous = window.location.href;
  const { state } = window.history;
  window.history.replaceState(null, '', '/#/');
  const scope = effectScope();
  const abort = new AbortController();
  const app = createApp(() => null);
  const browser = scope.run(() => createRouter({ baseUrl: '/', signal: abort.signal }))!;
  app.use(browser).mount(document.createElement('div'));
  function stop() {
    if (abort.signal.aborted) return;
    abort.abort();
    app.unmount();
    scope.stop();
    window.history.replaceState(state, '', previous);
  }
  return { browser, stop };
}

describe('saved destinations', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
  });

  afterEach(() => {
    disposePinia(pinia);
    setActivePinia(undefined);
    vi.restoreAllMocks();
    vi.useRealTimers();
    restorePanel.value = true;
    localStorage.clear();
  });

  it.each([
    ['/history/movie/42', '/history/movie/99'],
    ['/calendar/person/19', '/calendar/person/20'],
    ['/history/show/20/season/0', '/history/show/20/season/1'],
    ['/history/show/20/season/0/episode/0', '/history/show/20/season/0/episode/1'],
    ['/search?search=first', '/search?search=C%2B%2B'],
    ['/search?search=first', '/search?search='],
    ['/search?search=first', '/search'],
  ])('#227 restores %s followed by %s once across remounts', async (first, latest) => {
    expect.assertions(2);
    const write = vi.spyOn(storage.local, 'set');
    const store = useRouterStore();
    await store.setLastRoute(router.resolve(first));
    await store.setLastRoute(router.resolve(latest));
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    const restored = useRouterStore();
    const saved = await restored.restoreLastRoute();
    expect(router.resolve(saved ?? '/').fullPath).toBe(latest);
    await restored.setLastRoute(router.resolve(latest));
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('keeps only panel coordinates and search text and ignores login', async () => {
    expect.assertions(2);
    const store = useRouterStore();
    const path = '/search/show/20/season/0/episode/0?search=Title&force=true&code=temporary&redirect=other#extra';
    await store.setLastRoute(router.resolve(path));
    await store.setLastRoute(router.resolve('/login?redirect=/history'));
    const expected = { name: 'search-episode', params: { showId: '20', seasonNumber: '0', episodeNumber: '0' }, query: { search: 'Title' } };
    await expect(storage.local.get(key)).resolves.toStrictEqual(expected);
    await expect(store.restoreLastRoute()).resolves.toStrictEqual(expected);
  });

  it('orders writes even when the previous view is still saving', async () => {
    expect.assertions(4);
    const store = useRouterStore();
    const write = storage.local.set.bind(storage.local);
    const first = Promise.withResolvers<void>();
    const pending = vi.spyOn(storage.local, 'set').mockImplementationOnce(async (name, value) => {
      await first.promise;
      return write(name, value);
    });
    const slow = store.setLastRoute(router.resolve('/history/movie/42'));
    await vi.advanceTimersByTimeAsync(1);
    const second = createPinia();
    try {
      const replacement = useRouterStore(second);
      const latest = replacement.setLastRoute(router.resolve('/history/movie/99'));
      const read = replacement.restoreLastRoute();
      await vi.advanceTimersByTimeAsync(1);
      expect(pending).toHaveBeenCalledTimes(1);
      first.resolve();
      await Promise.all([slow, latest]);
      expect(pending).toHaveBeenCalledTimes(2);
      await expect(read).resolves.toStrictEqual({ name: 'history-movie', params: { movieId: '99' } });
      await expect(storage.local.get(key)).resolves.toStrictEqual({ name: 'history-movie', params: { movieId: '99' } });
    } finally {
      first.resolve();
      disposePinia(second);
    }
  });

  it('retries the same destination after a failed save', async () => {
    expect.assertions(2);
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(new Error('unavailable'));
    const store = useRouterStore();
    const target = router.resolve('/history/movie/42');
    await expect(store.setLastRoute(target)).rejects.toThrow('unavailable');
    await store.setLastRoute(target);
    await expect(store.restoreLastRoute()).resolves.toStrictEqual({ name: 'history-movie', params: { movieId: '42' } });
  });

  it('releases the route lock after a stalled read and ignores its late answer', async () => {
    expect.assertions(3);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pending = Promise.withResolvers<{ name: string }>();
    vi.spyOn(storage.local, 'get').mockReturnValueOnce(pending.promise);
    const store = useRouterStore();
    const restoring = store.restoreLastRoute();
    await vi.advanceTimersByTimeAsync(3001);
    await expect(restoring).resolves.toBeUndefined();
    await store.setLastRoute(router.resolve('/search'));
    pending.resolve({ name: 'history' });
    await vi.advanceTimersByTimeAsync(1);
    expect(store.lastRoute).toStrictEqual({ name: 'search' });
    expect(warn).toHaveBeenCalledExactlyOnceWith('Could not read the last route.');
  });

  it.each([
    { name: 'login', query: { redirect: '/history' } },
    { name: 'unknown' },
    { name: 'calendar-other' },
    { name: 'calendar-movie-more' },
    { name: 'calendar-episode', params: { showId: '2', episodeNumber: '0' } },
    { name: 'calendar-movie', params: { movieId: ['9'] } },
    { name: 'calendar-movie', params: { movieId: '0' } },
    { name: 'calendar-movie', params: { movieId: '../other' } },
    { name: 'calendar-season', params: { showId: '2', seasonNumber: '-1' } },
    { name: 'calendar-season', params: { showId: '2', seasonNumber: '9007199254740993' } },
  ])('ignores a non-restorable location $name with $params', async value => {
    expect.assertions(1);
    await storage.local.set(key, value);
    await expect(useRouterStore().restoreLastRoute()).resolves.toBeUndefined();
  });

  it.each([
    { panels: false, expected: '/search?search=Title' },
    { panels: true, expected: '/search/show/28/season/0/episode/9?search=Title' },
  ])('restores a legacy destination with panel restoration set to $panels', async ({ panels, expected }) => {
    expect.assertions(3);
    restorePanel.value = panels;
    await storage.local.set(viewerKey, {
      name: 'search-episode',
      fullPath: '/settings',
      path: '/settings',
      meta: { base: 'settings' },
      params: { showId: '28', seasonNumber: '0', episodeNumber: '9', ignored: 'more' },
      query: { search: 'Title', force: 'true', code: 'temporary' },
    });
    const save = vi.spyOn(storage.local, 'set');
    const { browser, stop } = launch();
    try {
      await browser.isReady();
      await vi.advanceTimersByTimeAsync(1);
      expect(browser.currentRoute.value.fullPath).toBe(expected);
      expect(window.location.hash).toBe(`#${expected}`);
      expect(save).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('skips unchanged episode coordinates returned in a different property order', async () => {
    expect.assertions(1);
    await storage.local.set(key, { name: 'history-episode', params: { episodeNumber: '1', seasonNumber: '2', showId: '20' } });
    const save = vi.spyOn(storage.local, 'set');
    await useRouterStore().setLastRoute(router.resolve('/history/show/20/season/2/episode/1'));
    expect(save).not.toHaveBeenCalled();
  });

  it('commits accepted navigation after the view closes during a queued save', async () => {
    expect.assertions(3);
    const { browser, stop } = launch();
    const held = Promise.withResolvers<void>();
    try {
      await browser.isReady();
      await vi.advanceTimersByTimeAsync(1);
      const write = storage.local.set.bind(storage.local);
      const save = vi.spyOn(storage.local, 'set').mockImplementationOnce(async (name, value) => {
        await held.promise;
        return write(name, value);
      });
      await browser.push('/history/movie/42');
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledExactlyOnceWith(viewerKey, { name: 'history-movie', params: { movieId: '42' } });
      await browser.push('/history/movie/99');
      expect(browser.currentRoute.value.fullPath).toBe('/history/movie/99');
      stop();
      disposePinia(pinia);
      pinia = createPinia();
      setActivePinia(pinia);
      held.resolve();
      await expect(useRouterStore().restoreLastRoute(undefined, viewerKey)).resolves.toStrictEqual(movie);
    } finally {
      held.resolve();
      stop();
    }
  });

  it.each(readFailures)('keeps an explicit destination after a $reason comparison read', async ({ read }) => {
    expect.assertions(1);
    await storage.local.set(key, { name: 'calendar' });
    vi.spyOn(storage.local, 'get').mockImplementationOnce(read);
    const saving = useRouterStore().setLastRoute(router.resolve('/history/movie/99'));
    await vi.advanceTimersByTimeAsync(3100);
    await saving;
    await expect(storage.local.get(key)).resolves.toStrictEqual(movie);
  });

  it.each(readFailures)('does not save the fallback over a $reason startup read', async ({ read }) => {
    expect.assertions(3);
    await storage.local.set(viewerKey, movie);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(storage.local, 'get').mockImplementationOnce(read);
    const save = vi.spyOn(storage.local, 'set');
    const { browser, stop } = launch();
    try {
      await vi.advanceTimersByTimeAsync(3100);
      await browser.isReady();
      expect(browser.currentRoute.value.fullPath).toBe('/calendar');
      await expect(storage.local.get(viewerKey)).resolves.toStrictEqual(movie);
      expect(save).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});
