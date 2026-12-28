import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ref, watch } from 'vue';

import { useMovieStore } from './movie.store';
import { useShowStore } from './show.store';

import { MOVIE, deferred } from '~/regression/fixtures';

const { movieWatched, movieCollection, showWatched, showCollection, notice, failed } = vi.hoisted(() => ({
  movieWatched: vi.fn(),
  movieCollection: vi.fn(),
  showWatched: vi.fn(),
  showCollection: vi.fn(),
  notice: vi.fn(),
  failed: vi.fn(),
}));
const user = ref('first');
const isAuthenticated = ref(true);

vi.mock('~/services/trakt.service', () => ({
  TraktService: {
    progress: {
      movie: { watched: movieWatched, collection: movieCollection },
      show: { watched: showWatched, collection: showCollection },
    },
  },
}));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notice } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: failed, debug: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStoreRefs: () => ({ simklEnabled: ref(false) }), useSimklStore: () => ({}) }));

const date = '2026-03-01T04:05:06Z';
const firstMovie = { movie: MOVIE, last_watched_at: date, collected_at: date };
const secondMovie = { ...firstMovie, movie: { ...MOVIE, ids: { trakt: 99 } } };
const movies = [firstMovie, secondMovie];
const episodes = { seasons: [{ number: 0, episodes: [{ number: 1, completed: true, collected_at: date, last_watched_at: date }] }] };
const empty = { seasons: [] };

const filmSources = [
  {
    name: 'watched movies',
    provider: movieWatched,
    load: (force?: boolean) => useMovieStore().fetchMovieWatched(force),
    loading: () => useMovieStore().loadingWatched,
    contains: (id = 42) => !!useMovieStore().getMovieWatched(id).value,
  },
  {
    name: 'collected movies',
    provider: movieCollection,
    load: (force?: boolean) => useMovieStore().fetchMovieCollected(force),
    loading: () => useMovieStore().loadingCollected,
    contains: (id = 42) => !!useMovieStore().getMovieCollected(id).value,
  },
];

const showSources = [
  {
    name: 'watched shows',
    provider: showWatched,
    load: (force?: boolean) => useShowStore().fetchShowProgress('31', { force }),
    loading: () => useShowStore().getShowProgressLoading(31),
    contains: () => !!useShowStore().getShowWatchedProgress(31)?.seasons.length,
  },
  {
    name: 'collected shows',
    provider: showCollection,
    load: (force?: boolean) => useShowStore().fetchShowCollectionProgress('31', { force }),
    loading: () => useShowStore().getShowCollectionLoading(31),
    contains: () => !!useShowStore().getShowCollectionProgress(31)?.seasons.length,
  },
];

/** Capture both orders of completion, including the instant between the two responses. */
async function settleReads(earlier: boolean, previous: () => Promise<void>, current: () => Promise<void>, loading: () => boolean) {
  const [first, second] = earlier ? [previous, current] : [current, previous];
  await first();
  const busy = loading();
  await second();
  return busy;
}

describe('personal progress', () => {
  let pinia: Pinia;
  let lifetime: AbortController;
  beforeEach(async () => {
    vi.useFakeTimers();
    user.value = 'first';
    isAuthenticated.value = true;
    pinia = createPinia();
    setActivePinia(pinia);
    lifetime = new AbortController();
    await useMovieStore().initMovieStore(lifetime.signal);
    useShowStore().initShowStore(lifetime.signal);
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.resetAllMocks();
    vi.useRealTimers();
    localStorage.clear();
  });

  describe.each([
    ...filmSources.map(source => ({ ...source, full: movies, none: [] })),
    ...showSources.map(source => ({ ...source, full: episodes, none: empty })),
  ])('#232 $name', ({ load, provider, full, none, contains, loading }) => {
    const success = (gate: ReturnType<typeof deferred<unknown>>) => gate.resolve(full);
    const failure = (gate: ReturnType<typeof deferred<unknown>>) => gate.reject(new Error('old profile'));
    it.each([
      { result: 'success', early: true, finish: success },
      { result: 'failure', early: true, finish: failure },
      { result: 'success', early: false, finish: success },
      { result: 'failure', early: false, finish: failure },
    ])('ignores a previous $result with early completion set to $early', async ({ finish, early }) => {
      expect.assertions(8);
      const first = deferred<unknown>();
      const second = deferred<unknown>();
      provider.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const previous = load();
      const signal = provider.mock.calls[0].at(-1);
      user.value = 'second';
      const current = load();
      expect(signal.aborted).toBeTruthy();
      expect(provider).toHaveBeenCalledTimes(2);
      expect(loading()).toBeTruthy();
      const busy = await settleReads(
        early,
        async () => {
          finish(first);
          await previous;
        },
        async () => {
          second.resolve(none);
          await current;
        },
        loading,
      );
      expect(busy).toBe(early);
      expect(loading()).toBeFalsy();
      expect(contains()).toBeFalsy();
      expect(notice).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'sign out',
        leave: () => {
          isAuthenticated.value = false;
        },
      },
      {
        name: 'select A again',
        leave: () => {
          user.value = 'second';
          user.value = 'first';
        },
      },
      {
        name: 'clear progress',
        leave: () => {
          useMovieStore().clearProgressState();
          useShowStore().clearProgressState();
        },
      },
      { name: 'abort startup', leave: () => lifetime.abort() },
    ])('drops prior snapshots and reads synchronously on $name', async ({ leave }) => {
      expect.assertions(6);
      const pending = deferred<unknown>();
      provider.mockResolvedValueOnce(full).mockReturnValueOnce(pending.promise);
      await load();
      expect(contains()).toBeTruthy();
      const read = load();
      leave();
      expect(contains()).toBeFalsy();
      expect(loading()).toBeFalsy();
      expect(provider.mock.calls[1].at(-1).aborted).toBeTruthy();
      await read;
      pending.resolve(full);
      await vi.advanceTimersByTimeAsync(1);
      expect(contains()).toBeFalsy();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('coalesces reads and performs one forced refresh after a pending page', async () => {
      expect.assertions(5);
      const gate = deferred<unknown>();
      provider.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(none);
      const tasks = [load(), load(), load(true), load(true)];
      expect(provider).toHaveBeenCalledTimes(1);
      gate.resolve(full);
      await Promise.all(tasks);
      expect(provider).toHaveBeenCalledTimes(2);
      const options = provider.mock.calls[1].at(-2);
      expect(typeof options === 'object' ? options.force : options).toBeTruthy();
      expect(contains()).toBeFalsy();
      expect(loading()).toBeFalsy();
    });

    it('releases the loading indicator on timeout and drops late data', async () => {
      expect.assertions(4);
      const gate = deferred<unknown>();
      provider.mockReturnValueOnce(gate.promise);
      const request = load().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15000);
      await expect(request).resolves.toMatchObject({ name: 'AbortError' });
      expect(loading()).toBeFalsy();
      expect(provider.mock.calls[0].at(-1).aborted).toBeTruthy();
      gate.resolve(full);
      await vi.advanceTimersByTimeAsync(1);
      expect(contains()).toBeFalsy();
    });

    it('retries once when the connection recovers before the offline failure arrives', async () => {
      expect.assertions(4);
      const gate = deferred<unknown>();
      provider.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(full);
      const request = load();
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
      gate.reject(new Error('offline'));
      await request;
      expect(provider).toHaveBeenCalledTimes(2);
      expect(contains()).toBeTruthy();
      expect(loading()).toBeFalsy();
      expect(notice).not.toHaveBeenCalled();
    });

    it('does not repeat a successful read on reconnect', async () => {
      expect.assertions(2);
      const gate = deferred<unknown>();
      provider.mockReturnValueOnce(gate.promise);
      const request = load();
      window.dispatchEvent(new Event('online'));
      gate.resolve(full);
      await request;
      expect(provider).toHaveBeenCalledTimes(1);
      expect(contains()).toBeTruthy();
    });

    it('forgets a failed retry on selection change', async () => {
      expect.assertions(2);
      provider.mockRejectedValueOnce(new Error('offline'));
      await expect(load()).rejects.toThrow('offline');
      user.value = 'second';
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1);
      expect(provider).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(filmSources)('#233 $name', ({ provider, load, contains }) => {
    it('publishes the whole snapshot before shrinking it and accepting an empty reply', async () => {
      expect.assertions(3);
      const states: boolean[][] = [];
      const stop = watch(
        () => [contains(), contains(99)],
        next => states.push(next),
        { flush: 'sync' },
      );
      try {
        provider.mockResolvedValueOnce(movies).mockResolvedValueOnce([secondMovie]).mockResolvedValueOnce([]);
        await load();
        expect(states).toStrictEqual([[true, true]]);
        await load();
        expect(states.at(-1)).toStrictEqual([false, true]);
        await load();
        expect(states).toStrictEqual([
          [true, true],
          [false, true],
          [false, false],
        ]);
      } finally {
        stop();
      }
    });

    it('keeps confirmed progress during failure and retries once online without a reload', async () => {
      expect.assertions(7);
      const gate = deferred<unknown>();
      provider.mockResolvedValueOnce(movies).mockReturnValueOnce(gate.promise).mockResolvedValueOnce([secondMovie]);
      await load();
      const refresh = load(true);
      expect(contains()).toBeTruthy();
      gate.reject(new Error('offline'));
      await expect(refresh).rejects.toThrow('offline');
      expect(contains()).toBeTruthy();
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1);
      expect(contains()).toBeFalsy();
      expect(contains(99)).toBeTruthy();
      expect(provider.mock.calls[2][0]).toBeTruthy();
      window.dispatchEvent(new Event('online'));
      expect(provider).toHaveBeenCalledTimes(3);
    });
  });
});
