import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';

import type { Pinia } from 'pinia';

import { deferred } from '~/regression/fixtures';

import { ErrorService } from '~/services/error.service';
import { NotificationService } from '~/services/notification.service';
import { ProfileClients } from '~/services/trakt/profile-clients';
import { TraktService } from '~/services/trakt.service';
import { useActivityStore } from '~/stores/data/activity.store';
import { useMovieStore } from '~/stores/data/movie.store';
import { useShowStore } from '~/stores/data/show.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));

const account = 'first';
const key = 'settings.auth.first';
const day = 86400000;
const grant = (token: string) => ({ access_token: token, refresh_token: token, expires: Date.now() + 7 * day });
describe('personal progress responses', () => {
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

  const movie = { title: 'North', ids: { trakt: 42 } };
  const date = '2026-03-08T01:58:00-08:00';
  const films = [{ movie, collected_at: date, last_watched_at: date }];
  const episodes = { seasons: [{ number: 0, episodes: [{ number: 0, completed: true, collected_at: date }] }] };
  const movieErrors: { name: string; body: unknown }[] = [
    { name: 'duplicate movie', body: [films[0], films[0]] },
    { name: 'wrong media', body: [{ show: movie }] },
    { name: 'partial response', body: [films[0], { movie: { ids: {} } }] },
    { name: 'unexpected container', body: { movies: [] } },
  ];
  const [season] = episodes.seasons;
  const [episode] = season.episodes;
  const conflicting = { ...episode, completed: false };
  const showErrors: { name: string; body: unknown }[] = [
    { name: 'duplicate season', body: { seasons: [{ ...season, episodes: [conflicting] }, season] } },
    { name: 'duplicate episode', body: { seasons: [{ ...season, episodes: [conflicting, episode] }] } },
    { name: 'missing completion', body: { seasons: [{ ...season, episodes: [{ number: 0 }] }] } },
    { name: 'string completion', body: { seasons: [{ ...season, episodes: [{ ...episode, completed: 'false' }] }] } },
  ];
  const cases = [
    {
      name: 'watch movie',
      evict: TraktService.evict.progress.movie,
      load: (force?: boolean) => useMovieStore().fetchMovieWatched(force),
      present: () => !!useMovieStore().getMovieWatched(42).value,
      clear: () => useMovieStore().clearProgressState(),
      data: films,
      empty: [],
      invalid: movieErrors,
    },
    {
      name: 'collect movie',
      evict: TraktService.evict.collection.movie,
      load: (force?: boolean) => useMovieStore().fetchMovieCollected(force),
      present: () => !!useMovieStore().getMovieCollected(42).value,
      clear: () => useMovieStore().clearProgressState(),
      data: films,
      empty: [],
      invalid: movieErrors,
    },
    {
      name: 'watch show',
      evict: TraktService.evict.progress.show,
      load: (force?: boolean) => useShowStore().fetchShowProgress('31', { force }),
      present: () => !!useShowStore().getShowWatchedProgress(31)?.seasons[0]?.episodes[0]?.completed,
      clear: () => useShowStore().clearProgressState(),
      data: episodes,
      empty: { seasons: [] },
      invalid: showErrors,
    },
    {
      name: 'collect show',
      evict: TraktService.evict.collection.show,
      load: (force?: boolean) => useShowStore().fetchShowCollectionProgress('31', { force }),
      present: () => !!useShowStore().getShowCollectionProgress(31)?.seasons[0]?.episodes[0]?.completed,
      clear: () => useShowStore().clearProgressState(),
      data: episodes,
      empty: { seasons: [] },
      invalid: showErrors,
    },
  ];
  it('clears both collections when both change during one poll', async () => {
    expect.assertions(5);
    const activity = useActivityStore();
    const changes = (stamp: string) => ({ all: stamp, movies: { collected_at: stamp }, episodes: { collected_at: stamp } });
    activity.activity[account] = changes('2026-03-01T04:05:06Z');
    vi.spyOn(TraktService, 'activity').mockResolvedValueOnce(changes('2026-03-02T04:05:06Z'));
    transport
      .mockResolvedValueOnce(Response.json(films))
      .mockResolvedValueOnce(Response.json(episodes))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({ seasons: [] }));
    const store = useMovieStore();
    const shows = useShowStore();
    await store.fetchMovieCollected();
    await shows.fetchShowCollectionProgress('31');
    expect(store.getMovieCollected(42).value).toBeTruthy();
    expect(shows.getShowCollectionProgress(31)?.seasons).toHaveLength(1);
    const applied = activity.fetchActivity();
    await vi.advanceTimersByTimeAsync(500);
    await applied;
    await store.fetchMovieCollected();
    await shows.fetchShowCollectionProgress('31');
    expect(store.getMovieCollected(42).value).toBeUndefined();
    expect(shows.getShowCollectionProgress(31)?.seasons).toHaveLength(0);
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('honors a shorter retention requested while reading a two-day-old snapshot', async () => {
    expect.assertions(3);
    const shows = useShowStore();
    transport.mockResolvedValueOnce(Response.json(episodes)).mockResolvedValueOnce(Response.json({ seasons: [] }));
    await shows.fetchShowProgress('31');
    expect(shows.getShowWatchedProgress(31)?.seasons).toHaveLength(1);
    vi.setSystemTime(new Date(Date.now() + day * 2));
    await Promise.all([shows.fetchShowProgress('31'), shows.fetchShowProgress('31', { retention: day })]);
    expect(shows.getShowWatchedProgress(31)?.seasons).toHaveLength(0);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not turn a failed forced refresh into an ordinary cache hit', async () => {
    expect.assertions(4);
    const store = useShowStore();
    store.initShowStore();
    const gate = deferred<Response>();
    transport
      .mockResolvedValueOnce(Response.json(episodes))
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce(Response.json({ seasons: [] }));
    await store.fetchShowProgress('31');
    const forced = store.fetchShowProgress('31', { force: true }).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(50);
    const ordinary = store.fetchShowProgress('31', { retention: day }).catch((cause: unknown) => cause);
    gate.reject(new Error('offline'));
    const [first, second] = await Promise.all([forced, ordinary]);
    expect(first).toMatchObject({ message: 'offline' });
    expect(second).toBe(first);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(500);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(store.getShowWatchedProgress(31)?.seasons).toHaveLength(0);
  });

  it('ignores a malformed body invalidated in a different window', async () => {
    expect.assertions(3);
    const other = new ProfileClients(account);
    try {
      await other.trakt.importAuthentication(grant(account));
      const gate = deferred<Response>();
      transport.mockReturnValueOnce(gate.promise);
      const store = useMovieStore();
      const request = store.fetchMovieWatched();
      await vi.advanceTimersByTimeAsync(50);
      await other.snapshots.watchedMovies.clear();
      gate.resolve(Response.json([...films, ...films]));
      await expect(request).resolves.toBeUndefined();
      expect(NotificationService.error).not.toHaveBeenCalled();
      expect(store.loadingWatched).toBeFalsy();
    } finally {
      other.close();
    }
  });

  describe.each(cases)('progress $name', ({ load, present, clear, data, empty, invalid, evict }) => {
    it.each([
      { name: 'success', finish: (hold: ReturnType<typeof deferred<Response>>) => hold.resolve(Response.json(data)) },
      { name: 'failure', finish: (hold: ReturnType<typeof deferred<Response>>) => hold.reject(new Error('superseded')) },
    ])('ignores a late $name after eviction', async ({ finish }) => {
      expect.assertions(4);
      const gate = deferred<Response>();
      transport.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(Response.json(empty));
      const first = load();
      await vi.advanceTimersByTimeAsync(50);
      await evict();
      finish(gate);
      await expect(first).resolves.toBeUndefined();
      expect(NotificationService.error).not.toHaveBeenCalled();
      expect(present()).toBeFalsy();
      await load();
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it('serves a new ordinary read before the invalidated response arrives', async () => {
      expect.assertions(5);
      const gate = deferred<Response>();
      transport.mockResolvedValueOnce(Response.json(data)).mockReturnValueOnce(gate.promise).mockResolvedValueOnce(Response.json(empty));
      await load();
      expect(present()).toBeTruthy();
      const pending = load(true);
      await vi.advanceTimersByTimeAsync(50);
      await evict();
      await load();
      expect(transport).toHaveBeenCalledTimes(3);
      expect(present()).toBeFalsy();
      await pending;
      gate.resolve(Response.json(data));
      await vi.advanceTimersByTimeAsync(1);
      expect(NotificationService.error).not.toHaveBeenCalled();
      expect(present()).toBeFalsy();
    });

    it('delivers a queued forced read across invalidation', async () => {
      expect.assertions(3);
      const gate = deferred<Response>();
      transport.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(Response.json(data));
      const first = load();
      await vi.advanceTimersByTimeAsync(50);
      await evict();
      const last = load(true);
      gate.resolve(Response.json(empty));
      await Promise.all([first, last]);
      expect(present()).toBeTruthy();
      expect(NotificationService.error).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it('retries a stale request after deadline, retaining newer result when reopening', async () => {
      expect.assertions(5);
      const hold = deferred<Response>();
      transport.mockReturnValueOnce(hold.promise).mockResolvedValueOnce(Response.json(empty));
      const first = load().catch((error: Error) => error.name);
      await vi.advanceTimersByTimeAsync(15010);
      await expect(first).resolves.toBe('AbortError');
      await load();
      expect(present()).toBeFalsy();
      hold.resolve(Response.json(data));
      await vi.advanceTimersByTimeAsync(500);
      expect(present()).toBeFalsy();
      await load();
      expect(present()).toBeFalsy();
      expect(transport).toHaveBeenCalledTimes(2);
    });
    it.each(invalid)('#276 keeps confirmed progress after $name on a forced refresh', async ({ body }) => {
      expect.assertions(5);
      transport.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(body));
      await load();
      expect(present()).toBeTruthy();
      await expect(load(true)).rejects.toThrow(/Invalid (movie|show) .+ progress/);
      expect(present()).toBeTruthy();
      clear();
      await load();
      expect(present()).toBeTruthy();
      expect(transport).toHaveBeenCalledTimes(2);
    });
    it('keeps the good cache on rejection', async () => {
      expect.assertions(4);
      transport.mockResolvedValueOnce(Response.json(data)).mockRejectedValueOnce(new Error('offline'));
      await load();
      expect(present()).toBeTruthy();
      await expect(load(true)).rejects.toThrow('offline');
      expect(present()).toBeTruthy();
      clear();
      await load();
      expect(present()).toBeTruthy();
    });
    it('evicts a confirmed snapshot after a mutation', async () => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(empty));
      await load();
      expect(present()).toBeTruthy();
      await evict();
      await load();
      expect(present()).toBeFalsy();
      expect(transport).toHaveBeenCalledTimes(2);
    });
    it('coalesces reads and emits only the latest data from the forced retry', async () => {
      expect.assertions(3);
      const gate = deferred<Response>();
      transport.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(Response.json(empty));
      const first = load();
      const last = load(true);
      await vi.advanceTimersByTimeAsync(10);
      gate.resolve(Response.json(data));
      await Promise.all([first, last]);
      expect(present()).toBeFalsy();
      await load();
      expect(present()).toBeFalsy();
      expect(transport).toHaveBeenCalledTimes(2);
    });
  });
});
