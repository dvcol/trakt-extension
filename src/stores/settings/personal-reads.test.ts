import { HttpError } from '@dvcol/trakt-http-client';
import { shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRouter, createMemoryHistory } from 'vue-router';

import { useAuthSettingsStore } from './auth.store';

import type { Pinia } from 'pinia';
import type { RatingItem } from '~/models/rating.model';

import PanelMovieStatistics from '~/components/common/panel/PanelMovieStatistics.vue';
import PanelShowStatistics from '~/components/common/panel/PanelShowStatistics.vue';
import ProgressComponent from '~/components/views/progress/ProgressComponent.vue';
import { FILM, deferred } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { LoadingBarService } from '~/services/loading-bar.service';
import { NotificationService } from '~/services/notification.service';
import { ProfileClients } from '~/services/trakt/profile-clients';
import { TraktService } from '~/services/trakt.service';
import { traktClientSettings } from '~/settings/trakt.api';
import { useActivityStore } from '~/stores/data/activity.store';
import { useListStore } from '~/stores/data/list.store';
import { useProgressStore } from '~/stores/data/progress.store';
import { useRatingsStore } from '~/stores/data/ratings.store';
import { useSearchStore } from '~/stores/data/search.store';
import { useShowStore } from '~/stores/data/show.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn(), message: { success: vi.fn(), error: vi.fn() } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/components/common/panel/PanelStatistics.vue', () => ({ default: { name: 'PanelStatistics', props: ['score', 'ratings'] } }));
vi.mock('~/components/common/panel/PanelTrailers.vue', () => ({ default: { name: 'PanelTrailers' } }));

const account = 'first';
const key = 'settings.auth.first';
const grant = (token: string) => ({ access_token: token, refresh_token: token, expires: Date.now() + 3600000 });
const unauthorized = () => Response.json({}, { status: 401 });
const privateDenial = () => Response.json({}, { status: 401, headers: { 'X-Private-User': 'true' } });
const headers = { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Limit': '10', 'X-Pagination-Item-Count': '0' };
const statistics = (minutes: number) => {
  const values = { watched: 1, ratings: 1, collected: 0, minutes };
  return { movies: values, episodes: values, shows: { watched: 1, ratings: 1 }, ratings: { total: 2 } };
};
const page = (route = '') => (route === 'statistics' ? Response.json(statistics(0)) : Response.json([], { headers }));
function version(route: string, id: number) {
  const media = { title: 'Moon', ids: { trakt: id } };
  const time = '2026-03-01T04:05:06Z';
  const listed = { id, listed_at: time };
  const row = (item: object) => Response.json([item], { headers: { ...headers, 'X-Pagination-Item-Count': '1' } });
  if (route === 'statistics') return Response.json(statistics(id));
  if (route === 'lists' || route === 'collaborations') return row({ ids: media.ids, name: 'Stars', user: { username: account } });
  if (route === 'search') return row({ type: 'movie', movie: media });
  if (route === 'ratings') return row({ rating: id, rated_at: time, type: 'movie', movie: media });
  if (route === 'favorites') return row({ ...listed, type: 'show', show: media });
  if (route === 'collection') return row({ last_collected_at: time, show: media });
  if (route === 'items') return row({ ...listed, type: 'season', show: media, season: { number: 0, ids: media.ids } });
  return row({ ...listed, type: 'movie', movie: media });
}
const nextMorning = 12 * 60 * 60 * 1000;
const routes = [
  { name: 'watchlist', clear: () => TraktService.evict.watchlist(), read: () => TraktService.watchlist({ type: 'movies' }) },
  { name: 'favorites', clear: () => TraktService.evict.favorites(), read: () => TraktService.favorites({ type: 'shows' }) },
  { name: 'collection', clear: () => TraktService.evict.collection.show(), read: () => TraktService.collection({ type: 'shows' }) },
  { name: 'lists', clear: () => TraktService.evict.lists(), read: () => TraktService.lists(account) },
  { name: 'collaborations', clear: () => TraktService.evict.lists(), read: () => TraktService.lists(account, true) },
  { name: 'items', clear: () => TraktService.evict.list(), read: () => TraktService.list({ id: account, list_id: '42' }) },
  { name: 'ratings', clear: () => TraktService.evict.ratings(), read: () => TraktService.ratings.get({ type: 'movies' }) },
  { name: 'statistics', clear: () => TraktService.evict.stats(), read: () => TraktService.stats.user(account) },
];

describe('personal page recovery', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', account);
    await storage.sync.set(key, { trakt: grant(account) });
    await storage.sync.set('settings.auth.second', { trakt: grant('second') });
    await useAuthSettingsStore().initAuthStore();
  });
  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.mocked(NotificationService.error).mockClear();
    transport.mockReset();
    localStorage.clear();
    ErrorService.clear();
  });

  describe('#282 Up Next with the app session', () => {
    const next = (id: number) => ({
      show: { title: 'North', ids: { trakt: id + 200 } },
      progress: {
        next_episode: {
          ids: { trakt: id },
          title: 'A "special" episode',
          season: 0,
          number: 0,
          images: { screenshot: ['images.trakt.tv/pilot.jpg'] },
        },
      },
    });

    it('renews an older grant once and skips shows without an episode', async () => {
      expect.assertions(7);
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport
        .mockResolvedValueOnce(unauthorized())
        .mockResolvedValueOnce(
          Response.json([next(42), { ...next(43), progress: { next_episode: null } }, { ...next(44), progress: { next_episode: 'TBA' } }]),
        );
      const store = useProgressStore();
      await store.fetchProgress();
      expect(renew).toHaveBeenCalledExactlyOnceWith(account);
      expect(
        transport.mock.calls.map(([url]) => {
          const endpoint = new URL(String(url));
          endpoint.searchParams.sort();
          return endpoint.href;
        }),
      ).toStrictEqual(Array(2).fill('https://api.trakt.tv/sync/progress/up_next?extended=full&limit=100&page=1'));
      expect(transport.mock.calls.map(([, options]) => new Headers(options?.headers).get('authorization'))).toStrictEqual([
        'Bearer first',
        'Bearer renewed',
      ]);
      expect(store.progress).toMatchObject([
        {
          id: 42,
          title: 'A "special" episode',
          content: 'North',
          poster: 'https://images.trakt.tv/pilot.jpg',
          meta: { number: { season: 0, episode: 0 }, ids: { show: { trakt: 242 } } },
        },
      ]);
      expect(store.loading).toBeFalsy();
      expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
      expect(NotificationService.error).not.toHaveBeenCalled();
    });

    it('hands a repeated 401 to session recovery without a duplicate notification', async () => {
      expect.assertions(6);
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(unauthorized());
      const store = useProgressStore();
      await store.fetchProgress();
      expect(renew).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(store.progress).toStrictEqual([]);
      expect(store.loading).toBeFalsy();
      expect(useAuthSettingsStore().recovery).toBe('retry');
      expect(NotificationService.error).not.toHaveBeenCalled();
    });

    it('retains the last good rows on 503 and can retry', async () => {
      expect.assertions(6);
      const store = useProgressStore();
      transport
        .mockResolvedValueOnce(Response.json([next(42)]))
        .mockResolvedValueOnce(Response.json({}, { status: 503 }))
        .mockResolvedValueOnce(Response.json([next(43)]));
      await store.fetchProgress();
      await TraktService.evict.progress.upNext();
      await store.fetchProgress();
      expect(store.loading).toBeFalsy();
      expect(store.progress).toMatchObject([{ id: 42 }]);
      expect(NotificationService.error).toHaveBeenCalledTimes(1);
      expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
      await store.fetchProgress();
      expect(store.progress).toMatchObject([{ id: 43 }]);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('ignores a late failure after switching profiles with a pending placeholder', async () => {
      expect.assertions(5);
      const store = useProgressStore();
      const old = deferred<Response>();
      transport.mockReturnValueOnce(old.promise).mockResolvedValueOnce(Response.json([next(43)]));
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe = vi.fn();
          unobserve = vi.fn();
          disconnect = vi.fn();
        },
      );
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: {} }] });
      await router.push('/');
      const view = shallowMount(ProgressComponent, { global: { plugins: [pinia, router] } });
      try {
        await vi.advanceTimersByTimeAsync(300);
        expect(store.loading).toBeTruthy();
        await useAuthSettingsStore().setCurrentUser('second');
        expect(store.progress).toStrictEqual([]);
        old.reject(new TypeError('Offline'));
        await vi.advanceTimersByTimeAsync(1);
        expect(store.loading).toBeFalsy();
        expect(store.progress).toMatchObject([{ id: 43 }]);
        expect(NotificationService.error).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    });

    it.each(['0', '1'])('clears the last episode for an empty response with page count %s', async count => {
      expect.assertions(3);
      const store = useProgressStore();
      transport.mockResolvedValueOnce(Response.json([next(42)])).mockResolvedValueOnce(
        Response.json([], {
          headers: { ...headers, 'X-Pagination-Page-Count': count, 'X-Pagination-Limit': '100' },
        }),
      );
      await store.fetchProgress();
      expect(store.progress).toHaveLength(1);
      await TraktService.evict.progress.upNext();
      await store.fetchProgress();
      expect(store.progress).toStrictEqual([]);
      expect(NotificationService.error).not.toHaveBeenCalled();
    });

    it('never pairs a shared episode ID with two different shows', async () => {
      expect.assertions(2);
      const conflicting = { ...next(42), show: next(43).show };
      transport.mockResolvedValueOnce(Response.json([next(42), conflicting])).mockResolvedValueOnce(Response.json([next(43)]));
      await expect(TraktService.progress.upNext()).rejects.toThrow('Invalid Up Next response');
      await expect(TraktService.progress.upNext()).resolves.toMatchObject([{ episodeId: 43 }]);
    });

    const pageHeaders = (number: number) => ({
      'X-Pagination-Page': String(number),
      'X-Pagination-Page-Count': '2',
      'X-Pagination-Item-Count': '101',
      'X-Pagination-Limit': '100',
    });
    const firstPage = () =>
      Response.json(
        Array.from({ length: 100 }, (_, index) => next(index + 1)),
        { headers: pageHeaders(1) },
      );
    it('caches the complete set of pages for both Progress and its badge', async () => {
      expect.assertions(4);
      transport.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(Response.json([next(101)], { headers: pageHeaders(2) }));
      const rows = await TraktService.progress.upNext();
      expect(rows).toHaveLength(101);
      expect(rows.at(-1)?.episodeId).toBe(101);
      await expect(TraktService.progress.upNext()).resolves.toStrictEqual(rows);
      expect(transport.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('page'))).toStrictEqual(['1', '2']);
    });

    it.each([
      { event: 'repeated show', id: 100, page: 2 },
      { event: 'wrong page', id: 101, page: 1 },
    ])('discards the entire response on a $event', async ({ id, page: number }) => {
      expect.assertions(3);
      transport
        .mockResolvedValueOnce(firstPage())
        .mockResolvedValueOnce(Response.json([next(id)], { headers: pageHeaders(number) }))
        .mockResolvedValueOnce(Response.json([next(5)]));
      await expect(TraktService.progress.upNext()).rejects.toThrow(/Up Next/u);
      await expect(TraktService.progress.upNext()).resolves.toMatchObject([{ episodeId: 5 }]);
      expect(transport).toHaveBeenCalledTimes(3);
    });
  });

  describe.each(routes)('$name', ({ name, read, clear }) => {
    it.each(['expiry', '401'])('loads the same page after %s', async reason => {
      expect.assertions(6);
      vi.setSystemTime(Date.now() + (reason === 'expiry' ? nextMorning : 1000));
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      const users: (string | null)[] = [];
      const requests: string[] = [];
      transport.mockImplementation(async (input, init) => {
        requests.push(String(input));
        const active = new Headers(init?.headers).get('authorization');
        users.push(active);
        return active === 'Bearer first' ? unauthorized() : page(name);
      });
      const result = await read();
      expect(result).toBeDefined();
      expect(users).toStrictEqual(reason === 'expiry' ? ['Bearer renewed'] : ['Bearer first', 'Bearer renewed']);
      expect(new Set(requests).size).toBe(1);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(ErrorService.errors).toHaveLength(0);
      expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
    });

    it('can reuse the saved page offline after local expiry', async () => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(page(name));
      const response = await read();
      const renew = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('offline'));
      vi.setSystemTime(Date.now() + 3600001);
      await expect(read()).resolves.toStrictEqual(response);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(renew).not.toHaveBeenCalled();
    });

    it('respects a sign-out in another view before sending a request', async () => {
      expect.assertions(2);
      await storage.sync.remove(key);
      await expect(read()).rejects.toMatchObject({ name: 'AbortError' });
      expect(transport).not.toHaveBeenCalled();
    });

    it('uses the replacement saved in another window', async () => {
      expect.assertions(3);
      await storage.sync.set(key, { trakt: grant('other') });
      const renew = vi.spyOn(TraktService, 'renewGrant');
      transport.mockResolvedValueOnce(page(name));
      await expect(read()).resolves.toBeDefined();
      expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer other');
      expect(renew).not.toHaveBeenCalled();
    });

    it('ends a repeated rejection after one retry', async () => {
      expect.assertions(5);
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockImplementation(async () => unauthorized());
      await expect(read()).rejects.toBeInstanceOf(HttpError);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(useAuthSettingsStore().recovery).toBe('retry');
      expect(ErrorService.errors).toHaveLength(0);
    });

    it.each(['sign-out', 'timeout'])('cancels the request and its caller on %s before the server replies', async reason => {
      expect.assertions(4);
      const started = Promise.withResolvers<void>();
      const held = Promise.withResolvers<Response>();
      transport.mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      });
      const stopped = Promise.allSettled([read()]);
      await started.promise;
      try {
        if (reason === 'sign-out') await useAuthSettingsStore().setAuth();
        else await vi.advanceTimersByTimeAsync(15_000);
        expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
        await expect(stopped).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
        expect(transport).toHaveBeenCalledTimes(1);
        expect(useAuthSettingsStore().isAuthenticated).toBe(reason === 'timeout');
      } finally {
        held.resolve(page(name));
      }
    });

    it.each(['success', 'outage'])('keeps renewed data after an older %s response', async outcome => {
      expect.assertions(5);
      const held = Promise.withResolvers<Response>();
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(version(name, 2));
      const first = read();
      await vi.advanceTimersByTimeAsync(10);
      try {
        const latest = await read();
        expect(latest).toBeDefined();
        held.resolve(outcome === 'success' ? version(name, 1) : Response.json({}, { status: 503 }));
        const failure = { status: 'rejected', reason: expect.any(HttpError) };
        const success = { status: 'fulfilled', value: latest };
        await expect(Promise.allSettled([first])).resolves.toStrictEqual([outcome === 'success' ? success : failure]);
        await expect(read()).resolves.toStrictEqual(latest);
        expect(transport).toHaveBeenCalledTimes(3);
        expect(renew).toHaveBeenCalledTimes(1);
      } finally {
        held.resolve(page(name));
      }
    });

    it('refetches after a profile cache eviction', async () => {
      expect.assertions(4);
      transport.mockResolvedValueOnce(version(name, 1)).mockResolvedValueOnce(version(name, 2));
      const saved = await read();
      await expect(read()).resolves.toStrictEqual(saved);
      await clear();
      const fresh = await read();
      expect(fresh).not.toStrictEqual(saved);
      await expect(read()).resolves.toStrictEqual(fresh);
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it('never saves a malformed page as the last good response', async () => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(Response.json([{ id: 1 }], { headers })).mockResolvedValueOnce(version(name, 2));
      await expect(read()).rejects.toThrow('Invalid');
      await expect(read()).resolves.toBeDefined();
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it('does not renew during a service outage', async () => {
      expect.assertions(4);
      const renew = vi.spyOn(TraktService, 'renewGrant');
      transport.mockResolvedValueOnce(Response.json({}, { status: 503 }));
      await expect(read()).rejects.toBeInstanceOf(HttpError);
      expect(renew).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(ErrorService.errors).toHaveLength(1);
    });
  });

  it.each([
    { status: 202, body: '[]' },
    { status: 204, body: null },
    { status: 206, body: '[]' },
  ])('#275 retries an incomplete HTTP $status search without caching it', async ({ status, body }) => {
    expect.assertions(4);
    const store = useSearchStore();
    const partial = new Response(body, { status });
    transport.mockResolvedValueOnce(partial).mockResolvedValueOnce(version('search', 43));
    await expect(store.fetchSearchResults({}, 'north')).rejects.toThrow('Incomplete search response');
    await expect(store.fetchSearchResults({}, 'north')).resolves.toBeTruthy();
    expect(store.searchResults.map(row => row.id)).toStrictEqual([43]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('#210 keeps mixed search ranking and escapes literal operators exactly once', async () => {
    expect.assertions(7);
    const store = useSearchStore();
    store.types = ['show', 'movie', 'person', 'episode', 'movie'];
    const rows = [
      { type: 'show', show: { title: 'North', ids: { trakt: 82 } } },
      { type: 'movie', movie: { title: 'South', ids: { trakt: 42 } } },
      { type: 'person', person: { name: 'West', ids: { trakt: 9 } } },
    ];
    transport.mockResolvedValueOnce(Response.json(rows, { headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '2' } }));
    await store.fetchSearchResults({ page: 1, limit: 3 }, 'C++ & A/B?');
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0];
    const request = new URL(String(url));
    expect(request.pathname).toBe('/search/show,movie,person,episode');
    expect(Object.fromEntries(request.searchParams)).toStrictEqual({ query: 'C\\+\\+ \\& A\\/B\\?', page: '1', limit: '3' });
    expect(new Headers(options?.headers).has('authorization')).toBeFalsy();
    expect(options?.cache).toBe('no-store');
    expect(store.searchResults.map(row => row.id)).toStrictEqual([82, 42, 9]);
    expect(store.pagination).toMatchObject({ page: 1, pageCount: 2 });
  });

  it('#210 preserves the configured web proxy prefix and cursor without credentials', async () => {
    expect.assertions(5);
    const { corsProxy, corsPrefix } = traktClientSettings;
    try {
      traktClientSettings.corsProxy = 'https://example.invalid';
      traktClientSettings.corsPrefix = 'api-trakt';
      const store = useSearchStore();
      transport.mockResolvedValueOnce(version('search', 42));
      await store.fetchSearchResults({ page: 1, limit: 10 }, 'C++');
      const [url, options] = transport.mock.calls[0];
      const request = new URL(String(url));
      expect(request.origin).toBe('https://example.invalid');
      expect(request.pathname).toBe('/api-trakt/search/show,movie');
      expect(request.searchParams.get('query')).toBe('C\\+\\+');
      expect(new Headers(options?.headers).has('authorization')).toBeFalsy();
      expect(store.pagination).toMatchObject({ page: 1, pageCount: 1, itemCount: 1, limit: 10 });
    } finally {
      traktClientSettings.corsProxy = corsProxy;
      traktClientSettings.corsPrefix = corsPrefix;
    }
  });

  it('#201 preserves pagination and private owner denials through the configured web proxy', async () => {
    expect.assertions(6);
    const { corsProxy, corsPrefix } = traktClientSettings;
    try {
      traktClientSettings.corsProxy = 'https://example.invalid';
      traktClientSettings.corsPrefix = 'api-trakt';
      transport.mockResolvedValueOnce(version('watchlist', 7)).mockResolvedValueOnce(privateDenial());
      const pagination = { page: 1, limit: 10 };
      await expect(TraktService.watchlist({ pagination })).resolves.toMatchObject({ pagination: { ...pagination, itemCount: 1 } });
      await expect(TraktService.list({ id: 'alice', list_id: '42' })).rejects.toBeInstanceOf(HttpError);
      expect(transport.mock.calls.map(([url]) => String(url))).toStrictEqual([
        'https://example.invalid/api-trakt/sync/watchlist?page=1&limit=10',
        'https://example.invalid/api-trakt/users/alice/lists/42/items',
      ]);
      expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer first');
      expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
      expect(useAuthSettingsStore().recovery).toBeUndefined();
    } finally {
      traktClientSettings.corsProxy = corsProxy;
      traktClientSettings.corsPrefix = corsPrefix;
    }
  });

  it('#210 sends advanced search unchanged and omits the path segment when no type is selected', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    store.types = [];
    store.query = true;
    transport.mockResolvedValueOnce(version('search', 42));
    const advanced = 'title:"C++" AND (North OR South)';
    await store.fetchSearchResults({}, advanced);
    const url = new URL(String(transport.mock.calls[0][0]));
    expect(url.pathname).toBe('/search');
    expect(url.searchParams.get('query')).toBe(advanced);
    expect(url.searchParams.has('page')).toBeFalsy();
  });

  it('#210 caches a public TMDB movie lookup separately from text search', async () => {
    expect.assertions(8);
    const row = { type: 'movie', movie: { ids: { trakt: 42, tmdb: 7 } } };
    transport.mockResolvedValueOnce(Response.json([row, row])).mockResolvedValueOnce(Response.json([]));
    await expect(TraktService.lookupMovie('7')).resolves.toBe(42);
    await TraktService.evict.search();
    await expect(TraktService.lookupMovie(7)).resolves.toBe(42);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0];
    const request = new URL(String(url));
    expect(request.pathname).toBe('/search/tmdb/7');
    expect([...request.searchParams]).toStrictEqual([['type', 'movie']]);
    expect(new Headers(options?.headers).has('authorization')).toBeFalsy();
    await TraktService.evict.releases();
    await expect(TraktService.lookupMovie(7)).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    '[{"type":"movie","movie":{"ids":{"trakt":1}}},{"type":"movie","movie":{"ids":{"trakt":2}}}]',
    '[{"type":"show","show":{"ids":{"trakt":1}}}]',
    '[{"type":"movie","movie":{"ids":{"trakt":1,"tmdb":8}}}]',
    '[{"type":"movie","movie":{"ids":{"trakt":1,"tmdb":7.0000000000000001}}}]',
    '[{"type":"movie","movie":{"ids":{"trakt":1.0000000000000001}}}]',
  ])('#210 refuses to route or cache an ambiguous movie lookup %s', async body => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(new Response(body)).mockResolvedValueOnce(version('search', 42));
    await expect(TraktService.lookupMovie(7)).rejects.toThrow('Invalid movie lookup');
    await expect(TraktService.lookupMovie(7)).resolves.toBe(42);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('#275 avoids rounded media IDs and episode coordinates on a headerless page', async () => {
    expect.assertions(3);
    const store = useSearchStore();
    const body = `[
      {"type":"movie","movie":{"title":"Bad ID","ids":{"trakt":42.000000000000001}}},
      {"type":"episode","show":{"title":"North","ids":{"trakt":7}},"episode":{"season":0,"number":1.00000000000000001,"ids":{"trakt":3}}},
      {"type":"movie","movie":{"title":"Amber","ids":{"trakt":42}}}
    ]`;
    transport.mockResolvedValueOnce(new Response(body));
    await expect(store.fetchSearchResults({}, 'north')).resolves.toBeTruthy();
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42]);
    expect(store.searchResults[0].movie?.title).toBe('Amber');
  });

  it.each([
    { count: 0, first: privateDenial },
    { count: 1, first: unauthorized },
  ])('#201 preserves the viewer session on a private owner denial after $count renewals', async ({ count, first }) => {
    expect.assertions(4);
    const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport.mockResolvedValueOnce(first()).mockImplementation(async () => privateDenial());
    await expect(TraktService.list({ id: 'owner', list_id: '42' })).rejects.toMatchObject({ response: { status: 401 } });
    expect(transport).toHaveBeenCalledTimes(count + 1);
    expect(renew).toHaveBeenCalledTimes(count);
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
  });

  it('#203 never renews a profile for a rejected public search', async () => {
    expect.assertions(6);
    const store = useSearchStore();
    vi.setSystemTime(Date.now() + nextMorning);
    const renew = vi.spyOn(TraktService, 'renewGrant');
    transport.mockResolvedValueOnce(unauthorized());
    await expect(store.fetchSearchResults({}, 'north')).rejects.toBeInstanceOf(HttpError);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(new Headers(transport.mock.calls[0][1]?.headers).has('authorization')).toBeFalsy();
    expect(renew).not.toHaveBeenCalled();
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
    expect(useAuthSettingsStore().recovery).toBeUndefined();
  });

  it('#203 uses the confirmed Search cache offline until it is cleared', async () => {
    expect.assertions(5);
    const store = useSearchStore();
    transport.mockResolvedValueOnce(version('search', 42)).mockResolvedValueOnce(version('search', 43));
    await store.fetchSearchResults({}, 'north');
    store.clearState();
    vi.setSystemTime(Date.now() + nextMorning);
    await store.fetchSearchResults({}, 'north');
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42]);
    expect(transport).toHaveBeenCalledTimes(1);
    await TraktService.evict.search();
    await expect(store.fetchSearchResults({}, 'north')).resolves.toBeTruthy();
    expect(store.searchResults.map(row => row.id)).toStrictEqual([43]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'repeated page', reported: 1, total: 3 },
    { name: 'skipped page', reported: 3, total: 3 },
    { name: 'missing cursor', reported: undefined, total: undefined },
    { name: 'impossible total', reported: 2, total: 1 },
    { name: 'fractional total', reported: 2, total: 2.5 },
  ])('#275 rejects a $name without consuming the next search page', async ({ reported, total }) => {
    expect.assertions(7);
    const store = useSearchStore();
    const result = (id: number, number?: number, count?: number) =>
      Response.json([{ type: 'movie', movie: { title: 'North', ids: { trakt: id } } }], {
        headers: number
          ? { ...headers, 'X-Pagination-Page': String(number), 'X-Pagination-Page-Count': String(count), 'X-Pagination-Item-Count': '23' }
          : {},
      });
    transport
      .mockResolvedValueOnce(result(42, 1, 3))
      .mockResolvedValueOnce(result(43, reported, total))
      .mockResolvedValueOnce(result(44, 2, 3));
    store.search = 'north';
    await expect(store.fetchSearchResults()).resolves.toBeTruthy();
    await expect(store.fetchSearchResults({ page: 2 })).rejects.toThrow('Invalid search');
    expect(store.pagination.page).toBe(1);
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42]);
    await expect(store.fetchSearchResults({ page: 2 })).resolves.toBeTruthy();
    expect(store.searchResults.map(row => row.id)).toStrictEqual([42, 44]);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('#203 keeps a successful retry in the Search cache after a timeout and late success', async () => {
    expect.assertions(7);
    const store = useSearchStore();
    const held = deferred<Response>();
    const stop = TraktService.listen();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(version('search', 43));
    try {
      const first = store.fetchSearchResults({}, 'north').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15001);
      await expect(first).resolves.toMatchObject({ name: 'AbortError' });
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      expect(LoadingBarService.isLoading).toBeFalsy();
      await store.fetchSearchResults({}, 'north');
      expect(store.searchResults.map(row => row.id)).toStrictEqual([43]);
      held.resolve(version('search', 42));
      await vi.advanceTimersByTimeAsync(500);
      await store.fetchSearchResults({}, 'north');
      expect(store.searchResults.map(row => row.id)).toStrictEqual([43]);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(ErrorService.errors).toHaveLength(0);
    } finally {
      held.resolve(version('search', 42));
      stop();
    }
  });

  it('#203 ignores a superseded Search failure in the global loading and error services', async () => {
    expect.assertions(6);
    const store = useSearchStore();
    const held = deferred<Response>();
    const stop = TraktService.listen();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(version('search', 43));
    try {
      const first = store.fetchSearchResults({}, 'north');
      await vi.advanceTimersByTimeAsync(50);
      await store.fetchSearchResults({}, 'south');
      await expect(first).resolves.toBeFalsy();
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      held.resolve(Response.json({}, { status: 503 }));
      await vi.advanceTimersByTimeAsync(500);
      expect(store.searchResults.map(row => row.id)).toStrictEqual([43]);
      expect(ErrorService.errors).toHaveLength(0);
      expect(LoadingBarService.isLoading).toBeFalsy();
      expect(NotificationService.error).not.toHaveBeenCalled();
    } finally {
      held.resolve(version('search', 42));
      stop();
    }
  });

  it.each(['same view', 'profile switch', 'reopen'] as const)('#199 expires older page sizes after a confirmed refresh and %s', async phase => {
    expect.assertions(7);
    const session = useAuthSettingsStore();
    const previous = version('watchlist', 17);
    const refreshed = () => Response.json([], { headers: { ...headers, 'X-Pagination-Limit': '500' } });
    transport.mockResolvedValueOnce(previous).mockResolvedValueOnce(refreshed()).mockResolvedValueOnce(page());
    const route = () => TraktService.watchlist({ pagination: { page: 1, limit: 10 } });
    const panel = (force = false) => TraktService.watchlist({ pagination: { page: 1, limit: 500 } }, force);
    await expect(route()).resolves.toMatchObject({ data: [{ id: 17 }] });
    await expect(panel(true)).resolves.toMatchObject({ data: [] });
    const transition = {
      'same view': () => Promise.resolve(),
      'profile switch': async () => {
        await session.setCurrentUser('second');
        await session.setCurrentUser(account);
      },
      reopen: async () => {
        TraktService.changeUser(account);
        await TraktService.importAuthentication(session.auth);
      },
    };
    await transition[phase];
    await expect(panel()).resolves.toMatchObject({ data: [] });
    expect(transport).toHaveBeenCalledTimes(2);
    await expect(route()).resolves.toMatchObject({ data: [] });
    await expect(route()).resolves.toMatchObject({ data: [] });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('#199 keeps the verified list cached after an unsuccessful refresh with a different limit', async () => {
    expect.assertions(4);
    transport
      .mockResolvedValueOnce(version('watchlist', 17))
      .mockResolvedValueOnce(Response.json([], { headers: { ...headers, 'X-Pagination-Limit': '500', 'X-Pagination-Item-Count': '2' } }));
    const route = () => TraktService.watchlist({ pagination: { page: 1, limit: 10 } });
    await expect(route()).resolves.toMatchObject({ data: [{ id: 17 }] });
    await expect(TraktService.watchlist({ pagination: { page: 1, limit: 500 } }, true)).rejects.toThrow('Invalid watchlist response');
    await expect(route()).resolves.toMatchObject({ data: [{ id: 17 }] });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('#459 replaces a first read interrupted by activity eviction before the disk cache clears', async () => {
    expect.assertions(8);
    const held = Promise.withResolvers<Response>();
    const activity = useActivityStore();
    const store = useListStore();
    const before = '2026-03-01T04:05:06Z';
    const after = '2026-03-02T04:05:06Z';
    activity.activity[account] = { all: before, movies: { watchlisted_at: before } };
    const dispatched = Promise.withResolvers<void>();
    transport
      .mockImplementationOnce(() => {
        dispatched.resolve();
        return held.promise;
      })
      .mockResolvedValueOnce(Response.json({ all: after, movies: { watchlisted_at: after } }))
      .mockResolvedValueOnce(version('watchlist', 18));
    const first = store.refreshList({ limit: 10 }, { updateState: false });
    await dispatched.promise;
    expect(transport).toHaveBeenCalledTimes(1);
    const poll = activity.fetchActivity();
    await vi.advanceTimersByTimeAsync(300);
    await poll;
    held.resolve(version('watchlist', 17));
    await first;
    await vi.advanceTimersByTimeAsync(10);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(store.isItemInList('watchlist', 'movie', 17)).toBeFalsy();
    expect(store.isItemInList('watchlist', 'movie', 18)).toBeTruthy();
    expect(store.listItems).toStrictEqual([]);
    expect(NotificationService.error).not.toHaveBeenCalled();
    await expect(store.refreshList({ limit: 10 })).resolves.toBeTruthy();
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('#455 reloads the first page when a remote removal eliminates the second page', async () => {
    expect.assertions(6);
    const row = { id: 17, type: 'movie', movie: { title: 'Moon', ids: { trakt: 42 } } };
    const cursor = { ...headers, 'X-Pagination-Limit': '1', 'X-Pagination-Page-Count': '2', 'X-Pagination-Item-Count': '2' };
    transport
      .mockResolvedValueOnce(Response.json([row], { headers: cursor }))
      .mockResolvedValueOnce(Response.json([], { headers: { ...headers, 'X-Pagination-Page': '2', 'X-Pagination-Limit': '1' } }))
      .mockResolvedValueOnce(Response.json([], { headers: { ...headers, 'X-Pagination-Limit': '1' } }));
    const store = useListStore();
    await store.fetchListItems({ limit: 1 });
    await expect(store.refreshList({ page: 2, limit: 1 })).resolves.toBeFalsy();
    expect(store.listItems).toMatchObject([{ id: 17 }]);
    await expect(store.retryList()).resolves.toBeTruthy();
    expect(store.listItems).toStrictEqual([]);
    expect(store.listFailure).toBeFalsy();
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('#199 keeps an omitted item count distinct from a confirmed zero', async () => {
    expect.assertions(3);
    const item = { id: 42, type: 'movie', movie: { title: 'Moon', ids: { trakt: 1 } } };
    const partialHeaders = { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1' };
    transport.mockResolvedValueOnce(Response.json([item], { headers })).mockResolvedValueOnce(Response.json([item], { headers: partialHeaders }));
    await expect(TraktService.watchlist({})).rejects.toThrow('Invalid');
    const result = await TraktService.watchlist({});
    expect(result.pagination?.itemCount).toBeUndefined();
    expect(result.data).toMatchObject([item]);
  });

  it.each(['page', 'limit', 'duplicate', 'count'])('rejects a mismatched list %s before it reaches the cache', async mismatch => {
    expect.assertions(3);
    const item = { id: 42, type: 'movie', movie: { title: 'Moon', ids: { trakt: 1 } } };
    const pagination = {
      ...headers,
      'X-Pagination-Page-Count': mismatch === 'count' ? '1' : '2',
      'X-Pagination-Item-Count': '2',
      'X-Pagination-Page': mismatch === 'page' ? '2' : '1',
      'X-Pagination-Limit': mismatch === 'limit' ? '5' : '10',
    };
    const invalid = mismatch === 'duplicate' ? [item, item] : [item];
    transport.mockResolvedValueOnce(Response.json(invalid, { headers: pagination })).mockResolvedValueOnce(version('watchlist', 17));
    const read = () => TraktService.watchlist({ pagination: { page: 1, limit: 10 } });
    await expect(read()).rejects.toThrow('Invalid watchlist response');
    await expect(read()).resolves.toMatchObject({ data: [{ id: 17 }] });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('keeps collection membership with missing dates and a partial pagination header', async () => {
    expect.assertions(5);
    const movie = { title: 'Moon', ids: { trakt: 1 } };
    const other = { title: 'Sun', ids: { trakt: 2 } };
    const date = '2026-03-01T04:05:06Z';
    transport.mockResolvedValueOnce(
      Response.json(
        [
          { movie, collected_at: null },
          { movie: other, collected_at: date },
        ],
        { headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Item-Count': '2' } },
      ),
    );
    const read = () => TraktService.collection({ type: 'movies' });
    const result = await read();
    expect(result.data).toMatchObject([
      { id: 1, movie },
      { id: 2, movie: other, collected_at: date },
    ]);
    expect(result.pagination?.page).toBe(1);
    expect(result.pagination?.limit).toBeUndefined();
    await expect(read()).resolves.toMatchObject({
      data: [
        { id: 1, movie },
        { id: 2, movie: other, collected_at: date },
      ],
      pagination: { page: 1 },
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('keeps a show score out of the movie dictionary and cache even when their IDs match', async () => {
    expect.assertions(5);
    const scores = useRatingsStore();
    const wrong = { type: 'show', show: { ids: { trakt: 2 } }, rating: 9, rated_at: '2026-03-01T04:05:06Z' };
    transport.mockResolvedValueOnce(Response.json([wrong], { headers })).mockResolvedValueOnce(version('ratings', 2));
    await expect(scores.loadRatings('movies', '2')).rejects.toThrow('Invalid ratings response');
    expect(scores.getRatings('movies', '2')).toBeUndefined();
    expect(scores.getRatings('shows', '2')).toBeUndefined();
    await expect(scores.loadRatings('movies', '2')).resolves.toMatchObject({ type: 'movie', movie: { ids: { trakt: 2 } }, rating: 2 });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('keeps a forced refresh ahead of a delayed retry and a later outage', async () => {
    expect.assertions(5);
    const held = Promise.withResolvers<Response>();
    const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport
      .mockResolvedValueOnce(unauthorized())
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(version('watchlist', 2))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const read = (force = false) => TraktService.watchlist({ type: 'movies' }, force);
    const first = read();
    await vi.advanceTimersByTimeAsync(10);
    try {
      const current = await read(true);
      expect(current.data[0].id).toBe(2);
      held.resolve(version('watchlist', 1));
      await expect(first).resolves.toStrictEqual(current);
      await expect(read(true)).rejects.toBeInstanceOf(HttpError);
      await expect(read()).resolves.toStrictEqual(current);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      held.resolve(page());
    }
  });

  it.each([
    { path: '/sync/watchlist', load: () => TraktService.watchlist({}) },
    { path: '/sync/watchlist/episodes/added', load: () => TraktService.watchlist({ type: 'episodes', sort: 'added' }) },
    { path: '/sync/favorites', load: () => TraktService.favorites({}) },
    { path: '/sync/favorites/shows/rank', load: () => TraktService.favorites({ type: 'shows', sort: 'rank' }) },
    {
      path: '/sync/collection/shows?extended=full&limit=10&page=1',
      load: () => TraktService.collection({ type: 'shows', extended: 'full', pagination: { page: 1, limit: 10 } }),
    },
    { path: '/sync/ratings', load: () => TraktService.ratings.get({}) },
    { path: '/sync/ratings/movies', load: () => TraktService.ratings.get({ type: 'movies' }) },
    { path: '/sync/ratings/all/8', load: () => TraktService.ratings.get({ rating: 8 }) },
    {
      path: '/users/owner%20slug/lists/42/items?type=movie%2Cshow',
      load: () => TraktService.list({ id: 'owner slug', list_id: '42', type: ['movies', 'shows'] }),
    },
  ])('preserves the requested library page at $path', async ({ path, load }) => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(page());
    await expect(load()).resolves.toMatchObject({ data: [] });
    const [input, init] = transport.mock.calls[0];
    const url = new URL(String(input));
    url.searchParams.sort();
    expect(url.href).toBe(`https://api.trakt.tv${path}`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer first');
  });

  it.each(['watched', 'collection'] as const)('counts specials in %s progress', async kind => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(Response.json({ seasons: [] }));
    await expect(TraktService.progress.show[kind](42)).resolves.toStrictEqual({ seasons: [] });
    const url = new URL(String(transport.mock.calls[0][0]));
    url.searchParams.sort();
    expect(url.href).toBe(`https://api.trakt.tv/shows/42/progress/${kind}?count_specials=true&specials=true`);
  });

  it('keeps adjacent membership IDs distinct when saving and reading a list', async () => {
    expect.assertions(3);
    const body = `[
      {"id":9007199254740992,"type":"movie","movie":{"title":"First","ids":{"trakt":1}}},
      {"id":9007199254740993,"type":"movie","movie":{"title":"Second","ids":{"trakt":2}}}
    ]`;
    transport.mockResolvedValueOnce(new Response(body));
    const read = () => TraktService.list({ id: 'owner', list_id: '42' });
    const first = await read();
    expect(first.data.map(item => item.id)).toStrictEqual(['9007199254740992', '9007199254740993']);
    await expect(read()).resolves.toStrictEqual(first);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([202, 204, 206])('never caches a partial HTTP %i library response', async status => {
    expect.assertions(3);
    const response = new Response(status === 204 ? null : '[]', { status });
    transport.mockResolvedValueOnce(response).mockResolvedValueOnce(version('watchlist', 4));
    await expect(TraktService.watchlist({})).rejects.toThrow('Incomplete library response');
    await expect(TraktService.watchlist({})).resolves.toMatchObject({ data: [{ id: 4 }] });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { query: { type: 'movies', id: '42' }, path: '/movies/42/ratings' },
    { query: { type: 'shows', id: '42' }, path: '/shows/42/ratings' },
    { query: { type: 'seasons', id: '42', season: 0 }, path: '/shows/42/seasons/0/ratings' },
    { query: { type: 'episodes', id: '42', season: 0, episode: 0 }, path: '/shows/42/seasons/0/episodes/0/ratings' },
  ] as const)('keeps public $path anonymous even on rejection', async ({ query, path }) => {
    expect.assertions(5);
    const renew = vi.spyOn(TraktService, 'renewGrant');
    transport.mockResolvedValueOnce(unauthorized());
    await expect(TraktService.ratings.summary(query, false, new AbortController().signal)).rejects.toBeInstanceOf(HttpError);
    const [input, init] = transport.mock.calls[0];
    expect(String(input)).toMatch(`${path}?extended=all`);
    expect(new Headers(init?.headers).has('authorization')).toBeFalsy();
    expect(renew).not.toHaveBeenCalled();
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
  });

  describe.each([
    {
      name: 'movie collection',
      snapshot: 'collectedMovies',
      previous: 'all',
      load: (force?: boolean) => TraktService.progress.movie.collection(force),
      row: (id: number) => ({ movie: { title: 'Moon', ids: { trakt: id } } }),
    },
    {
      name: 'personal lists',
      snapshot: 'lists',
      previous: JSON.stringify({ id: account }),
      load: (force?: boolean) => TraktService.lists(account, false, force),
      row: (id: number) => ({ name: 'Stars', ids: { trakt: id }, user: { username: account } }),
    },
  ] as const)('complete $name', ({ load, row, snapshot, previous }) => {
    const part = (number: number) =>
      Response.json([row(number)], {
        headers: {
          'X-Pagination-Page': String(number),
          'X-Pagination-Page-Count': '2',
          'X-Pagination-Limit': '1',
          'X-Pagination-Item-Count': '2',
        },
      });

    it('replaces an older single-page cache with all pages together', async () => {
      expect.assertions(4);
      const old = new ProfileClients(account);
      try {
        old.setGrant(grant(account));
        const first = { data: [row(1)] };
        const legacy = {
          key: previous,
          load: async () => first,
          parse: (value: unknown) => {
            if (value && typeof value === 'object' && 'data' in value && Array.isArray(value.data)) return { data: value.data };
          },
          error: 'Unavailable catalog',
        };
        await old.snapshots[snapshot].read(legacy);
        const offline = vi.fn(async () => first);
        await old.snapshots[snapshot].read({ ...legacy, load: offline });
        expect(offline).not.toHaveBeenCalled();
      } finally {
        old.close();
      }
      transport.mockResolvedValueOnce(part(1)).mockResolvedValueOnce(part(2));
      await expect(load()).resolves.toStrictEqual([row(1), row(2)]);
      await expect(load()).resolves.toStrictEqual([row(1), row(2)]);
      expect(transport.mock.calls.map(([url]) => Object.fromEntries(new URL(String(url)).searchParams))).toStrictEqual([
        {},
        { page: '2', limit: '1' },
      ]);
    });

    it('preserves the complete snapshot if the provider repeats page one', async () => {
      expect.assertions(4);
      transport
        .mockResolvedValueOnce(Response.json([row(3)]))
        .mockResolvedValueOnce(part(1))
        .mockResolvedValueOnce(part(1));
      await expect(load()).resolves.toStrictEqual([row(3)]);
      await expect(load(true)).rejects.toThrow('Invalid catalog pagination');
      await expect(load()).resolves.toStrictEqual([row(3)]);
      expect(transport).toHaveBeenCalledTimes(3);
    });
  });

  it('keeps a retried public score in the original episode cache', async () => {
    expect.assertions(4);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    const query = { type: 'episodes' as const, id: '42', season: 0, episode: 1 };
    const load = () => TraktService.ratings.summary(query, false, new AbortController().signal);
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json({ rating: 7, votes: 1 }))
      .mockResolvedValueOnce(Response.json({ rating: 8, votes: 1 }));
    const first = load();
    try {
      await started.promise;
      query.episode = 2;
      await TraktService.evict.ratings();
      await expect(first).resolves.toMatchObject({ trakt: { rating: 7 } });
      await expect(load()).resolves.toMatchObject({ trakt: { rating: 8 } });
      query.episode = 1;
      await expect(load()).resolves.toMatchObject({ trakt: { rating: 7 } });
      expect(transport).toHaveBeenCalledTimes(3);
    } finally {
      gate.resolve(Response.json({ rating: 1, votes: 1 }));
    }
  });

  it('distinguishes lists with the same ID across owners and rejects repeats by one owner', async () => {
    expect.assertions(2);
    const entry = (slug: string) => ({ name: 'Movies', ids: { trakt: 7 }, user: { username: 'Viewer', ids: { slug } } });
    const separate = [entry('north'), entry('south')];
    transport.mockResolvedValueOnce(Response.json([entry('north'), entry('north')])).mockResolvedValueOnce(Response.json(separate));
    await expect(TraktService.lists('me', true)).rejects.toThrow('Invalid collaborations response');
    await expect(TraktService.lists('me', true)).resolves.toStrictEqual(separate);
  });

  it('limits concurrent rejected reads to one shared renewal', async () => {
    expect.assertions(4);
    transport.mockImplementation(async () => unauthorized());
    const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    const attempts = await Promise.allSettled(routes.map(({ read }) => read()));
    expect(attempts.every(attempt => attempt.status === 'rejected')).toBeTruthy();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls.length).toBeLessThanOrEqual(routes.length * 2);
    expect(useAuthSettingsStore().recovery).toBe('retry');
  });

  it('shares the renewal with concurrent progress and History reads', async () => {
    expect.assertions(4);
    vi.setSystemTime(Date.now() + nextMorning);
    const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport.mockImplementation(async input => page(String(input).endsWith('/stats') ? 'statistics' : ''));
    const results = await Promise.all([
      ...routes.map(({ read }) => read()),
      TraktService.history({ pagination: { page: 1, limit: 10 } }),
      TraktService.progress.movie.watched(),
    ]);
    expect(results).toHaveLength(10);
    expect(transport).toHaveBeenCalledTimes(10);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(ErrorService.errors).toHaveLength(0);
  });

  it('snapshots list media filters before checking the selected profile', async () => {
    expect.assertions(3);
    vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport.mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(page());
    const type: ('movies' | 'shows')[] = ['movies'];
    const pending = TraktService.list({ id: account, list_id: '42', type });
    type[0] = 'shows';
    await pending;
    const urls = transport.mock.calls.map(([url]) => String(url));
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe('https://api.trakt.tv/users/first/lists/42/items?type=movie');
    expect(urls[1]).toBe(urls[0]);
  });

  it('keeps the original rating query when a caller changes pages during the first read', async () => {
    expect.assertions(3);
    vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json([], { headers: { ...headers, 'X-Pagination-Page': '2', 'X-Pagination-Page-Count': '2' } }));
    const query = { pagination: { page: 2, limit: 10 } };
    const pending = TraktService.ratings.get(query);
    query.pagination.page = 9;
    await pending;
    const urls = transport.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls).toHaveLength(2);
    expect(urls[0].searchParams.get('page')).toBe('2');
    expect(urls[1].href).toBe(urls[0].href);
  });

  it.each(['return', 'page size', 'unconfirmed return', 'lost response on return'])(
    'reads the saved movie score after a pending edit and %s',
    async reason => {
      expect.assertions(7);
      useExtensionSettingsStore().enableRatings = true;
      const scores = useRatingsStore();
      const session = useAuthSettingsStore();
      const held = Promise.withResolvers<Response>();
      const reads: number[] = [];
      let writes = 0;
      let current = 8;
      transport.mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/sync/ratings') && init?.method === 'POST') {
          writes += 1;
          return held.promise;
        }
        if (path.includes('/sync/ratings/')) {
          const rating = new Headers(init?.headers).get('authorization') === 'Bearer first' ? current : 4;
          reads.push(rating);
          return Response.json([{ type: 'movie', movie: FILM, rating, rated_at: '2026-03-01T04:05:06Z' }], {
            headers: { ...headers, 'X-Pagination-Item-Count': '1' },
          });
        }
        if (path.endsWith('/ratings')) return Response.json({ rating: 6, votes: 3 });
        throw new Error('Unexpected request');
      });
      const wrapper = shallowMount(PanelMovieStatistics, { props: { movie: FILM } });
      const displayed = () => wrapper.getComponent({ name: 'PanelStatistics' }).props('score');
      try {
        await vi.advanceTimersByTimeAsync(500);
        expect(displayed()).toBe(8);
        const edit = scores.addRating('movies', { movies: [{ ids: FILM.ids, rating: 7 }] });
        await vi.advanceTimersByTimeAsync(10);
        if (reason !== 'page size') {
          await session.setCurrentUser('second');
        } else scores.pageSize = 50;
        await vi.advanceTimersByTimeAsync(500);
        expect([displayed(), scores.getLoading('movies')]).toStrictEqual(reason !== 'page size' ? [4, false] : [undefined, true]);
        if (reason !== 'page size') await session.setCurrentUser('first');
        await vi.advanceTimersByTimeAsync(500);
        current = 6;
        if (reason === 'lost response on return') held.reject(new TypeError('Response lost after send'));
        else held.resolve(Response.json({ added: { movies: reason === 'unconfirmed return' ? 0 : 1 }, not_found: { movies: [] } }));
        await edit;
        await vi.advanceTimersByTimeAsync(500);
        expect(displayed()).toBe(6);
        await expect(scores.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 6 });
        expect(reads).toStrictEqual(reason !== 'page size' ? [8, 4, 6] : [8, 6]);
        expect(writes).toBe(1);
        expect(NotificationService.error).not.toHaveBeenCalled();
      } finally {
        held.resolve(Response.json({}, { status: 503 }));
        wrapper.unmount();
      }
    },
  );

  describe.each(['profile switch', 'activity update'])('on %s', reason => {
    it.each(['movie', 'show', 'season', 'episode'] as const)('restarts an interrupted public %s score for the active viewer', async kind => {
      expect.assertions(5);
      useExtensionSettingsStore().enableRatings = true;
      const held = deferred<Response>();
      let reads = 0;
      transport.mockImplementation(async input => {
        const path = new URL(String(input)).pathname;
        if (path.includes('/sync/ratings/')) return page();
        if (path.endsWith('/shows/31')) return Response.json({ title: 'North', ids: { trakt: 31, slug: 'north' } });
        if (path.endsWith('/shows/31/seasons')) return Response.json([{ number: 0, ids: { trakt: 33 } }]);
        if (path.endsWith('/episodes/1')) return Response.json({ season: 0, number: 1, ids: { trakt: 42 } });
        if (path.endsWith('/ratings')) {
          reads += 1;
          return reads === 1 ? held.promise : Response.json({ rating: 6, votes: 32 });
        }
        throw new Error('Unexpected request');
      });
      const mountPanel = async () => {
        if (kind === 'movie') return shallowMount(PanelMovieStatistics, { props: { movie: FILM } });
        const store = useShowStore();
        await store.fetchShow('31');
        await store.fetchShowSeasons('31');
        await store.fetchShowEpisode('31', 0, 1);
        return shallowMount(PanelShowStatistics, {
          props: {
            mode: kind,
            show: store.getShow(31),
            season: store.getShowSeasons(31)?.[0],
            episode: store.getShowEpisode({ id: 31, season: 0, episode: 1 }),
          },
        });
      };
      const panel = await mountPanel();
      const displayed = () => {
        const ratings: RatingItem[] = panel.getComponent({ name: 'PanelStatistics' }).props('ratings');
        return ratings.find(item => item.icon === 'trakt')?.rating;
      };
      try {
        await vi.advanceTimersByTimeAsync(500);
        expect(displayed()?.loading).toBeTruthy();
        await (reason === 'profile switch' ? useAuthSettingsStore().setCurrentUser('second') : TraktService.evict.ratings());
        await vi.advanceTimersByTimeAsync(500);
        expect(displayed()?.rating).toBe(6);
        held.resolve(Response.json({ rating: 7, votes: 41 }));
        await vi.advanceTimersByTimeAsync(500);
        expect(NotificationService.error).not.toHaveBeenCalled();
        expect(displayed()).toMatchObject({ rating: 6, loading: false });
        expect(reads).toBe(2);
      } finally {
        held.resolve(Response.json({}, { status: 503 }));
        panel.unmount();
      }
    });
  });

  it('updates a mounted movie for a new viewer without refetching the public score', async () => {
    expect.assertions(5);
    useExtensionSettingsStore().enableRatings = true;
    const viewers: (string | null)[] = [];
    const aggregate: string[] = [];
    transport.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.includes('/sync/ratings/')) {
        const viewer = new Headers(init?.headers).get('authorization');
        viewers.push(viewer);
        const row = { type: 'movie', movie: FILM, rating: viewer === 'Bearer first' ? 8 : 4, rated_at: '2026-03-01T04:05:06Z' };
        return Response.json([row], { headers: { ...headers, 'X-Pagination-Item-Count': '1' } });
      }
      if (path.endsWith('/ratings')) {
        aggregate.push(path);
        return Response.json({ rating: 6, votes: 3 });
      }
      throw new Error('Unexpected request');
    });
    const wrapper = shallowMount(PanelMovieStatistics, { props: { movie: FILM } });
    const displayed = () => wrapper.getComponent({ name: 'PanelStatistics' }).props('score');
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(displayed()).toBe(8);
      await useAuthSettingsStore().setCurrentUser('second');
      await vi.advanceTimersByTimeAsync(500);
      expect(displayed()).toBe(4);
      expect(viewers).toStrictEqual(['Bearer first', 'Bearer second']);
      expect(aggregate).toHaveLength(1);
      expect(NotificationService.error).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['movie', 'episode'])('keeps the %s panel usable when its personal score is unavailable', async kind => {
    expect.assertions(10);
    useExtensionSettingsStore().enableRatings = true;
    const scores = useRatingsStore();
    const failing: string[] = [];
    transport.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path.includes('/sync/ratings/')) {
        failing.push(path);
        return Response.json({}, { status: 503 });
      }
      if (path.endsWith('/shows/31')) return Response.json({ title: 'North', ids: { trakt: 31, slug: 'north' } });
      if (path.endsWith('/shows/31/seasons')) return Response.json([{ number: 0, ids: { trakt: 33 } }]);
      if (path.endsWith('/episodes/1')) return Response.json({ season: 0, number: 1, ids: { trakt: 42 } });
      if (path.endsWith('/ratings')) return Response.json({ rating: 6, votes: 3 });
      throw new Error('Unexpected request');
    });
    const kindType = kind === 'movie' ? 'movies' : 'episodes';
    const id = kind === 'movie' ? '42' : '31-42';
    const wrapper = kind === 'movie' ? shallowMount(PanelMovieStatistics) : shallowMount(PanelShowStatistics, { props: { mode: 'episode' } });
    try {
      if (kind === 'movie') await wrapper.setProps({ movie: FILM });
      else {
        const store = useShowStore();
        await store.fetchShow('31');
        await store.fetchShowSeasons('31');
        await store.fetchShowEpisode('31', 0, 1);
        await wrapper.setProps({
          show: store.getShow(31),
          season: store.getShowSeasons(31)?.[0],
          episode: store.getShowEpisode({ id: 31, season: 0, episode: 1 }),
        });
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(failing).toHaveLength(1);
      expect(failing[0]).toContain(`/sync/ratings/${kindType}`);
      expect(NotificationService.error).toHaveBeenCalledTimes(1);
      expect(scores.getRatings(kindType, id)).toBeUndefined();
      expect(scores.getLoading(kindType)).toBeFalsy();
      const rating = { rating: 8, rated_at: '2026-03-01T04:05:06Z' };
      const movie = { ...rating, type: 'movie', movie: FILM };
      const episode = { ...rating, type: 'episode', show: { ids: { trakt: 31 } }, episode: { ids: { trakt: 42 } } };
      transport.mockResolvedValueOnce(
        Response.json([kind === 'movie' ? movie : episode], { headers: { ...headers, 'X-Pagination-Item-Count': '1' } }),
      );
      const saved = await scores.loadRatings(kindType, id);
      expect(saved?.rating).toBe(8);
      expect(wrapper.getComponent({ name: 'PanelStatistics' }).props('score')).toBe(8);
      expect(NotificationService.error).toHaveBeenCalledTimes(1);
      const replacement = { ...(kind === 'movie' ? movie : episode), rating: 3 };
      transport.mockResolvedValueOnce(Response.json([replacement], { headers: { ...headers, 'X-Pagination-Item-Count': '1' } }));
      scores.pageSize = 50;
      await vi.advanceTimersByTimeAsync(500);
      expect([wrapper.getComponent({ name: 'PanelStatistics' }).props('score'), scores.getRatings(kindType, id)?.rating]).toStrictEqual([3, 3]);
      expect(NotificationService.error).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });
});
