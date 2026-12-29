import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ref } from 'vue';

import { useAuthSettingsStore } from './auth.store';

import { deferred } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { traktClientSettings } from '~/settings/trakt.api';
import { useMovieStore } from '~/stores/data/movie.store';
import { usePersonStore } from '~/stores/data/person.store';
import { useShowStore } from '~/stores/data/show.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
const simklEnabled = ref(false);
const simklMovie = vi.fn<() => Promise<void>>();
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({ fetchMovie: simklMovie }), useSimklStoreRefs: () => ({ simklEnabled }) }));

const account = 'first';
const key = 'settings.auth.first';
function grant(token: string) {
  const created = Date.now();
  return {
    access_token: token,
    refresh_token: token,
    created,
    expires: created + 3600000,
    created_at: created / 1000,
    expires_in: 3600,
    token_type: 'bearer',
    scope: 'public',
  };
}
describe('media details', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', account);
    await storage.sync.set('settings.auth.second', { trakt: grant('second') });
    await storage.sync.set(key, { trakt: grant(account) });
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
    simklEnabled.value = false;
    simklMovie.mockReset();
    transport.mockReset();
    localStorage.clear();
    ErrorService.clear();
  });

  const movie = { title: 'Moon', ids: { trakt: 42, slug: 'moon' }, released: '2009-06-12' };
  const person = { name: 'Sam', ids: { trakt: 45, slug: 'sam' } };
  const pilot = { number: 0, season: 0, ids: { trakt: 7 }, title: null };
  const special = { number: 0, ids: { trakt: 8 } };
  const seasons = () => TraktService.show.seasons(42);
  const episodes = () => TraktService.show.season(42, 0);
  const episode = () => TraktService.show.episode({ id: 42, season: 0, episode: 0 });
  const title = () => TraktService.movie(42);

  it.each([
    { name: 'movie ID', read: title, response: { ...movie, ids: { trakt: 43 } } },
    { name: 'person ID', read: () => TraktService.person(42), response: person },
    { name: 'show slug', read: () => TraktService.show.summary('north'), response: movie },
    { name: 'season number', read: seasons, response: [special, { ...special, ids: { trakt: 9 } }] },
    { name: 'season ID', read: seasons, response: [special, { ...special, number: 1 }] },
    { name: 'episode number', read: episodes, response: [pilot, { ...pilot, ids: { trakt: 8 } }] },
    { name: 'episode ID', read: episodes, response: [pilot, { ...pilot, number: 1 }] },
    { name: 'episode season', read: episodes, response: [{ ...pilot, season: 1 }] },
    { name: 'episode position', read: episode, response: { ...pilot, number: 1 } },
  ])('rejects a conflicting $name before publishing the response', async ({ response, read }) => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(Response.json(response));
    const [outcome] = await Promise.allSettled([read()]);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe('rejected');
  });

  it('does not replace a confirmed movie with another title during a forced refresh', async () => {
    expect.assertions(4);
    transport.mockResolvedValueOnce(Response.json(movie)).mockResolvedValueOnce(Response.json({ ...movie, ids: { trakt: 13 } }));
    await expect(title()).resolves.toMatchObject(movie);
    const [refreshed] = await Promise.allSettled([TraktService.movie(42, true)]);
    await expect(title()).resolves.toMatchObject(movie);
    expect(refreshed.status).toBe('rejected');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not let a delayed movie response restore an evicted entry', async () => {
    expect.assertions(3);
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(movie));
    const result = Promise.allSettled([title()]);
    await started.promise;
    try {
      await TraktService.evict.movies();
    } finally {
      gate.resolve(Response.json({ ...movie, title: 'Old' }));
    }
    const [outcome] = await result;
    await expect(title()).resolves.toMatchObject(movie);
    expect(outcome.status).toBe('rejected');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  const resources = [
    { path: '/movies/42', read: title, response: movie, clear: () => TraktService.evict.movies() },
    { path: '/people/sam/', read: () => TraktService.person('sam'), response: person, clear: () => TraktService.evict.people() },
    { path: '/shows/moon', read: () => TraktService.show.summary('moon'), response: movie, clear: () => TraktService.evict.shows() },
    { path: '/shows/42/seasons', read: seasons, response: [special], clear: () => TraktService.evict.seasons() },
    { path: '/shows/42/seasons/0', read: episodes, response: [pilot], clear: () => TraktService.evict.seasons() },
    { path: '/shows/42/seasons/0/episodes/0', read: episode, response: pilot, clear: () => TraktService.evict.episodes() },
  ];

  it.each(resources)('loads $path from the public proxy and reuses a validated snapshot', async ({ path, read, response }) => {
    expect.assertions(6);
    const { corsProxy, corsPrefix } = traktClientSettings;
    transport.mockResolvedValueOnce(Response.json(response));
    try {
      traktClientSettings.corsProxy = 'https://proxy.invalid';
      traktClientSettings.corsPrefix = 'api-trakt';
      const first = await read();
      await expect(read()).resolves.toStrictEqual(first);
    } finally {
      traktClientSettings.corsProxy = corsProxy;
      traktClientSettings.corsPrefix = corsPrefix;
    }
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0];
    expect(String(url)).toBe(`https://proxy.invalid/api-trakt${path}?extended=full`);
    expect(options).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
    expect(new Headers(options?.headers).has('authorization')).toBeFalsy();
    expect(options?.signal).toBeDefined();
  });

  it.each(resources)('drops a pending $path body on eviction and reloads', async ({ read, response, clear }) => {
    expect.assertions(4);
    const started = deferred<void>();
    const gate = deferred<string>();
    const delayed = Response.json(response);
    vi.spyOn(delayed, 'text').mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    transport.mockResolvedValueOnce(delayed).mockResolvedValueOnce(Response.json(response));
    const pending = Promise.allSettled([read()]);
    await started.promise;
    try {
      await clear();
      await expect(pending).resolves.toMatchObject([{ status: 'rejected' }]);
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
    } finally {
      gate.resolve(JSON.stringify(response));
    }
    await expect(read()).resolves.toBeDefined();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'empty slug', read: () => TraktService.person(' ') },
    { name: 'negative movie ID', read: () => TraktService.movie(-1) },
    { name: 'unsafe show ID', read: () => TraktService.show.summary('9007199254740993') },
    { name: 'negative season', read: () => TraktService.show.season(42, -1) },
    { name: 'fractional episode', read: () => TraktService.show.episode({ id: 42, season: 0, episode: 0.1 }) },
  ])('stops a request for an invalid $name before dispatch', async ({ read }) => {
    expect.assertions(2);
    await expect(read()).rejects.toBeInstanceOf(TypeError);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'media ID', read: title, raw: '{"title":"Moon","ids":{"trakt":42.000000000000001}}' },
    { name: 'episode number', read: episode, raw: '{"ids":{"trakt":78},"season":0,"number":1e-500}' },
  ])('preserves a malformed $name until validation', async ({ read, raw }) => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(new Response(raw));
    await expect(read()).rejects.toThrow('Invalid Trakt');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('updates future releases on the next local day without discarding unrelated details', async () => {
    expect.assertions(5);
    vi.setSystemTime(new Date(2026, 11, 27, 23, 55));
    const tomorrow = { ...movie, released: '2026-12-28' };
    transport.mockResolvedValueOnce(Response.json(tomorrow)).mockResolvedValueOnce(Response.json(person)).mockResolvedValueOnce(Response.json(movie));
    await expect(title()).resolves.toMatchObject(tomorrow);
    await expect(TraktService.person(45)).resolves.toMatchObject(person);
    vi.setSystemTime(new Date(2026, 11, 28, 0, 5));
    await expect(title()).resolves.toMatchObject(movie);
    await expect(TraktService.person(45)).resolves.toMatchObject(person);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('releases a stalled movie and allows a forced retry', async () => {
    expect.assertions(4);
    const started = deferred<void>();
    const gate = deferred<string>();
    const stalled = Response.json(movie);
    vi.spyOn(stalled, 'text').mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    transport.mockResolvedValueOnce(stalled).mockResolvedValueOnce(Response.json(movie));
    const store = useMovieStore();
    const waiting = Promise.allSettled([store.fetchMovie(42)]);
    await started.promise;
    try {
      await vi.advanceTimersByTimeAsync(15001);
      expect(store.getMovieLoading(42).value).toBeFalsy();
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      await store.fetchMovie(42, true);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(store.getMovie(42).value).toMatchObject(movie);
    } finally {
      gate.resolve(JSON.stringify(movie));
      await waiting;
    }
  });

  it.each([
    {
      name: 'season',
      load: () => useShowStore().fetchShowSeasonEpisodes('42', 0, true),
      loading: () => useShowStore().getSeasonEpisodesLoading(42, 0),
      read: () => useShowStore().getShowSeasonEpisodes(42, 0),
      response: [pilot],
    },
    {
      name: 'episode',
      load: () => useShowStore().fetchShowEpisode('42', 0, 0, true),
      loading: () => useShowStore().getEpisodesLoading(42, 0, 0),
      read: () => useShowStore().getShowEpisode({ id: 42, season: 0, episode: 0 }),
      response: pilot,
    },
  ])('keeps the replacement $name request active across a reset', async ({ load, loading, read, response }) => {
    expect.assertions(5);
    const started = deferred<void>();
    const old = deferred<Response>();
    const fresh = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return old.promise;
      })
      .mockReturnValueOnce(fresh.promise);
    const original = Promise.allSettled([load()]);
    await started.promise;
    useShowStore().clearState();
    const replacement = load();
    old.resolve(new Response(null, { status: 503 }));
    try {
      await expect(original).resolves.toMatchObject([{ status: 'fulfilled' }]);
      expect(loading()).toBeTruthy();
      expect(NotificationService.error).not.toHaveBeenCalled();
    } finally {
      fresh.resolve(Response.json(response));
      await replacement;
    }
    expect(loading()).toBeFalsy();
    expect(read()).toStrictEqual(response);
  });

  it('discards a late person response after switching accounts', async () => {
    expect.assertions(5);
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(person));
    const store = usePersonStore();
    const previous = store.fetchPerson('sam');
    await started.promise;
    await useAuthSettingsStore().setCurrentUser('second');
    expect(store.getPersonLoading('sam').value).toBeFalsy();
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
    gate.resolve(Response.json({ ...person, name: 'Old name' }));
    await previous;
    expect(store.getPerson('sam').value).toBeUndefined();
    await store.fetchPerson('sam');
    expect(store.getPerson('sam').value).toMatchObject(person);
    expect(NotificationService.error).not.toHaveBeenCalled();
  });

  it('shares an ordinary read and honors a forced refresh queued during it', async () => {
    expect.assertions(3);
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(movie));
    const store = useShowStore();
    const first = store.fetchShow('42');
    await started.promise;
    const second = store.fetchShow('42');
    const refresh = store.fetchShow('42', true);
    gate.resolve(Response.json({ ...movie, title: 'Old title' }));
    await Promise.all([first, second, refresh]);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(store.getShow(42)).toMatchObject(movie);
    expect(store.getShowLoading(42)).toBeFalsy();
  });

  it('keeps confirmed Trakt details when optional Simkl enrichment fails', async () => {
    expect.assertions(4);
    simklEnabled.value = true;
    simklMovie.mockRejectedValueOnce(new Error('Simkl offline'));
    transport.mockResolvedValueOnce(Response.json({ ...movie, ids: { ...movie.ids, imdb: 'tt1182345' } }));
    const store = useMovieStore();
    await store.fetchMovie(42, true);
    expect(store.getMovieLoading(42).value).toBeFalsy();
    expect(store.getMovie(42).value).toMatchObject(movie);
    expect(simklMovie).toHaveBeenCalledWith('tt1182345', true);
    expect(NotificationService.error).not.toHaveBeenCalled();
  });

  it.each([false, true])('does not refill an evicted movie from a queued read with force=%s', async force => {
    expect.assertions(5);
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(movie));
    const store = useMovieStore();
    const first = store.fetchMovie(42);
    await started.promise;
    const queued = store.fetchMovie(42, force);
    try {
      await TraktService.evict.movies();
      await Promise.all([first, queued]);
      expect(store.getMovie(42).value).toBeUndefined();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(NotificationService.error).not.toHaveBeenCalled();
    } finally {
      gate.resolve(Response.json({ ...movie, title: 'Old title' }));
    }
    await store.fetchMovie(42);
    expect(store.getMovie(42).value).toMatchObject(movie);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('serves a new movie read after eviction before the old response arrives', async () => {
    expect.assertions(3);
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(movie));
    const store = useMovieStore();
    const first = store.fetchMovie(42);
    await started.promise;
    try {
      await TraktService.evict.movies();
      await store.fetchMovie(42);
      expect(store.getMovie(42).value).toMatchObject(movie);
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve(Response.json({ ...movie, title: 'Old title' }));
      await first;
    }
    expect(store.getMovie(42).value).toMatchObject(movie);
  });
});
