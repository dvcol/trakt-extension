import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRatingsStore } from './ratings.store';

import { deferred } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { transport, failure } = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return { transport: request, failure: vi.fn() };
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const examples = [
  { type: 'movies', query: { id: 81 }, path: '/movies/81/ratings' },
  { type: 'shows', query: { id: 81 }, path: '/shows/81/ratings' },
  { type: 'seasons', query: { id: 81, season: 0 }, path: '/shows/81/seasons/0/ratings' },
  { type: 'episodes', query: { id: 81, season: 0, episode: 0 }, path: '/shows/81/seasons/0/episodes/0/ratings' },
] as const;

const score = (rating: number) => ({ trakt: { rating, votes: 123 } });
/** Node 26 uses Promise.withResolvers to parse JSON. Supply a browser-like body for the legacy case. */
function legacyResponse(body: object, status = 200) {
  const reply = Response.json(body, { status });
  reply.clone = () => legacyResponse(body, status);
  reply.json = async () => structuredClone(body);
  return reply;
}
function response(value: number) {
  return Response.json(score(value).trakt);
}
const paths = () => transport.mock.calls.map(([url]) => new URL(String(url)).pathname);

describe('public ratings', () => {
  let pinia: Pinia;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected HTTP request'));
    await storage.sync.set('settings.last-user', 'first');
    await storage.sync.set('settings.auth.first', { trakt: { access_token: 'first', refresh_token: 'first', expires: Date.now() + 3600000 } });
    await useAuthSettingsStore().initAuthStore();
  });

  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    transport.mockReset();
    failure.mockClear();
    localStorage.clear();
    ErrorService.clear();
  });

  describe.each([true, false])('#253 browser with Promise.withResolvers available = %s', supported => {
    beforeEach(() => {
      if (supported) return;
      class BrowserPromise extends Promise<unknown> {}
      Object.defineProperty(BrowserPromise, 'withResolvers', { value: undefined });
      vi.stubGlobal('Promise', BrowserPromise);
    });

    it.each(examples)('reads $type score, reports failure and permits a retry', async ({ type, query, path }) => {
      expect.assertions(10);
      const store = useRatingsStore();
      const loading: boolean[] = [];
      transport.mockImplementation(async () => {
        loading.push(store.getLoading(type, query));
        if (loading.length === 2) return supported ? Response.json({}, { status: 503 }) : legacyResponse({}, 503);
        const value = loading.length === 1 ? 7 : 9;
        return supported ? response(value) : legacyResponse(score(value).trakt);
      });
      expect(typeof Promise.withResolvers).toBe(supported ? 'function' : 'undefined');
      const first = store.fetchRating(type, query, true);
      expect(store.getLoading(type, query)).toBeTruthy();
      await first;
      expect(store.getRating(type, query)?.trakt.rating).toBe(7);
      await expect(store.fetchRating(type, query, true)).rejects.toBeInstanceOf(Error);
      expect(store.getLoading(type, query)).toBeFalsy();
      expect(store.getRating(type, query)?.trakt.rating).toBe(7);
      await store.fetchRating(type, query, true);
      expect(store.getRating(type, query)?.trakt.rating).toBe(9);
      expect(loading).toStrictEqual([true, true, true]);
      expect(paths()).toStrictEqual([path, path, path]);
      expect([failure.mock.calls.length, store.getLoading(type, query)]).toStrictEqual([1, false]);
    });
  });

  it('#254 lets separate movie IDs finish in reverse order', async () => {
    expect.assertions(7);
    const store = useRatingsStore();
    const held = deferred<Response>();
    const first = { id: 81 };
    const second = { id: 82 };
    transport.mockImplementation(async url => (String(url).includes('/81/') ? held.promise : response(9)));
    const firstRead = store.fetchRating('movies', first, true);
    const secondRead = store.fetchRating('movies', second, true);
    try {
      expect(store.getLoading('shows', first)).toBeFalsy();
      await secondRead;
      expect(store.getRating('movies', second)).toMatchObject(score(9));
      expect(store.getLoading('movies', first)).toBeTruthy();
      expect(store.getLoading('movies', second)).toBeFalsy();
      held.resolve(response(7));
      await firstRead;
      expect(store.getRating('movies', first)).toMatchObject(score(7));
      expect(store.getLoading('movies', first)).toBeFalsy();
      expect(paths().sort()).toStrictEqual(['/movies/81/ratings', '/movies/82/ratings']);
    } finally {
      held.resolve(response(0));
    }
  });

  it('distinguishes all media types sharing the same identifier and keeps zero coordinates', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const entries = [
      ...examples,
      { type: 'episodes', query: { id: 81, season: 1, episode: 0 }, path: '/shows/81/seasons/1/episodes/0/ratings' },
    ] as const;
    transport.mockImplementation(async url => response(entries.findIndex(({ path }) => path === new URL(String(url)).pathname) + 1));
    const tasks = entries.map(({ type, query }) => store.fetchRating(type, query, true));
    expect(entries.every(({ type, query }) => store.getLoading(type, query))).toBeTruthy();
    await Promise.all(tasks);
    expect(paths().sort()).toStrictEqual(entries.map(({ path }) => path).sort());
    expect(entries.map(({ type, query }) => store.getRating(type, query)?.trakt.rating)).toStrictEqual([1, 2, 3, 4, 5]);
    expect(entries.some(({ type, query }) => store.getLoading(type, query))).toBeFalsy();
  });

  it('captures coordinates and shares identical requests despite irrelevant props and ID spelling', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const query = { id: 81, season: 0, episode: 2 };
    transport.mockResolvedValueOnce(response(7));
    const first = store.fetchRating('seasons', query, true);
    query.season = 3;
    const second = store.fetchRating('seasons', { id: '81', season: 0 });
    expect(store.getLoading('seasons', query)).toBeFalsy();
    await Promise.all([first, second]);
    expect(paths()).toStrictEqual(['/shows/81/seasons/0/ratings']);
    expect(store.getRating('seasons', { id: 81, season: 0 })?.trakt.rating).toBe(7);
    expect(store.getRating('seasons', query)).toBeUndefined();
  });

  it('returns a shared failure to every caller without losing an unrelated success', async () => {
    expect.assertions(6);
    const store = useRatingsStore();
    const movie = { id: 81 };
    const show = { id: '81' };
    const held = deferred<Response>();
    transport.mockImplementation(async url => (String(url).includes('/movies/') ? held.promise : response(7)));
    const both = Promise.allSettled([store.fetchRating('movies', movie, true), store.fetchRating('movies', movie)]);
    await store.fetchRating('shows', show, true);
    held.resolve(Response.json({}, { status: 503 }));
    expect((await both).map(result => result.status)).toStrictEqual(['rejected', 'rejected']);
    expect(store.getRating('shows', movie)?.trakt.rating).toBe(7);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(failure).toHaveBeenCalledTimes(1);
    transport.mockResolvedValueOnce(response(9));
    await store.fetchRating('movies', movie, true);
    expect(store.getRating('movies', movie)?.trakt.rating).toBe(9);
    expect(ErrorService.dictionaries.ratings).toStrictEqual({});
  });

  it.each(['success', 'failure'])('queues a single force refresh behind a cacheable read on %s', async outcome => {
    expect.assertions(6);
    const store = useRatingsStore();
    const query = { id: 81 };
    const held = deferred<Response>();
    const fresh = deferred<Response>();
    transport.mockReturnValueOnce(held.promise).mockReturnValueOnce(fresh.promise);
    const first = Promise.allSettled([store.fetchRating('movies', query)]);
    const force = Promise.all([
      store.fetchRating('movies', query, true),
      store.fetchRating('movies', query, true),
      store.fetchRating('movies', query),
    ]);
    await vi.advanceTimersByTimeAsync(10);
    expect(transport).toHaveBeenCalledTimes(1);
    held.resolve(outcome === 'success' ? response(7) : Response.json({}, { status: 503 }));
    expect((await first)[0].status).toBe(outcome === 'success' ? 'fulfilled' : 'rejected');
    await vi.advanceTimersByTimeAsync(10);
    expect(paths()).toStrictEqual(['/movies/81/ratings', '/movies/81/ratings']);
    expect(store.getLoading('movies', query)).toBeTruthy();
    fresh.resolve(response(9));
    await force;
    expect(store.getRating('movies', query)).toStrictEqual(score(9));
    expect(store.getLoading('movies', query)).toBeFalsy();
  });

  describe.each(examples)('$type snapshot', ({ type, query, path }) => {
    it.each(['clearState', '$dispose'] as const)('cancels the request and queued refresh on %s', async close => {
      expect.assertions(8);
      const store = useRatingsStore();
      const held = deferred<Response>();
      transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(response(9));
      const tasks = Promise.all([store.fetchRating(type, query), store.fetchRating(type, query, true)]);
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getLoading(type, query)).toBeTruthy();
      store[close]();
      await expect(tasks).resolves.toStrictEqual([undefined, undefined]);
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(store.getRating(type, query)).toBeUndefined();
      expect([store.getLoading(type, query), failure.mock.calls.length]).toStrictEqual([false, 0]);
      const active = useRatingsStore();
      await active.fetchRating(type, query, true);
      held.resolve(response(7));
      await vi.advanceTimersByTimeAsync(50);
      await active.fetchRating(type, query);
      expect(active.getRating(type, query)).toStrictEqual(score(9));
      expect(paths()).toStrictEqual([path, path]);
    });

    it('never restores a late response from cache after a timeout and retry', async () => {
      expect.assertions(7);
      const store = useRatingsStore();
      const held = deferred<Response>();
      transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(response(9));
      const waiting = Promise.allSettled([store.fetchRating(type, query, true)]);
      await vi.advanceTimersByTimeAsync(15001);
      expect((await waiting)[0].status).toBe('rejected');
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      expect(store.getLoading(type, query)).toBeFalsy();
      await store.fetchRating(type, query, true);
      expect(store.getRating(type, query)).toStrictEqual(score(9));
      held.resolve(response(7));
      await vi.advanceTimersByTimeAsync(50);
      await store.fetchRating(type, query);
      expect(store.getRating(type, query)).toStrictEqual(score(9));
      expect(paths()).toStrictEqual([path, path]);
      expect(failure).toHaveBeenCalledTimes(1);
    });

    it('does not renew the signed-in user for a public 401', async () => {
      expect.assertions(5);
      const store = useRatingsStore();
      const session = useAuthSettingsStore();
      const renew = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('Unexpected renewal'));
      transport.mockResolvedValueOnce(Response.json({}, { status: 401 }));
      await expect(store.fetchRating(type, query)).rejects.toBeInstanceOf(Error);
      expect(paths()).toStrictEqual([path]);
      expect(new Headers(transport.mock.calls[0][1]?.headers).has('authorization')).toBeFalsy();
      expect(renew).not.toHaveBeenCalled();
      expect([session.isAuthenticated, session.recovery]).toStrictEqual([true, undefined]);
    });

    it('expires a confirmed result when ratings activity changes', async () => {
      expect.assertions(3);
      const store = useRatingsStore();
      transport.mockResolvedValueOnce(response(7)).mockResolvedValueOnce(response(9));
      await store.fetchRating(type, query);
      expect(store.getRating(type, query)).toStrictEqual(score(7));
      await TraktService.evict.ratings();
      await store.fetchRating(type, query);
      expect(store.getRating(type, query)).toStrictEqual(score(9));
      expect(paths()).toStrictEqual([path, path]);
    });

    it('expires an unfinished result when ratings activity changes', async () => {
      expect.assertions(4);
      const store = useRatingsStore();
      const held = deferred<Response>();
      transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(response(9));
      const first = store.fetchRating(type, query);
      await vi.advanceTimersByTimeAsync(10);
      await TraktService.evict.ratings();
      await first;
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      await store.fetchRating(type, query);
      held.resolve(response(7));
      await vi.advanceTimersByTimeAsync(50);
      expect(store.getRating(type, query)).toStrictEqual(score(9));
      expect(paths()).toStrictEqual([path, path]);
      expect(failure).not.toHaveBeenCalled();
    });

    it('shares one durable result across numeric and string IDs', async () => {
      expect.assertions(3);
      const store = useRatingsStore();
      transport.mockResolvedValueOnce(response(7)).mockResolvedValueOnce(response(9));
      await store.fetchRating(type, query);
      expect(store.getRating(type, query)).toStrictEqual(score(7));
      await store.fetchRating(type, { ...query, id: '81' }, true);
      store.clearState();
      await store.fetchRating(type, query);
      expect(store.getRating(type, query)).toStrictEqual(score(9));
      expect(paths()).toStrictEqual([path, path]);
    });
  });

  it.each([
    { name: 'service unavailable', body: {}, status: 503 },
    { name: 'missing Trakt score', body: { trakt: null }, status: 200 },
    { name: 'out-of-range score', body: { rating: 11, votes: 1 }, status: 200 },
    { name: 'negative votes', body: { rating: 7, votes: -1 }, status: 200 },
    { name: 'only third-party data', body: { imdb: { rating: 9 } }, status: 200 },
  ])('retains the last good snapshot on $name', async ({ body, status }) => {
    expect.assertions(4);
    const store = useRatingsStore();
    const query = { id: 81 };
    transport.mockResolvedValueOnce(response(7)).mockResolvedValueOnce(Response.json(body, { status }));
    await store.fetchRating('movies', query);
    await expect(store.fetchRating('movies', query, true)).rejects.toBeInstanceOf(Error);
    expect(store.getRating('movies', query)).toStrictEqual(score(7));
    store.clearState();
    await store.fetchRating('movies', query);
    expect(store.getRating('movies', query)).toStrictEqual(score(7));
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('keeps percentages and zero scores and drops missing providers', async () => {
    expect.assertions(1);
    const store = useRatingsStore();
    const query = { id: 81 };
    transport.mockResolvedValueOnce(
      Response.json({
        ...score(0),
        imdb: { rating: 99 },
        tvdb: null,
        mal: { rating: null },
        rotten_tomatoes: { rating: 90 },
        metascore: { rating: 93, votes: null },
        tmdb: { rating: 11 },
        letterboxd: score(6).trakt,
      }),
    );
    await store.fetchRating('movies', query);
    expect(store.getRating('movies', query)).toStrictEqual({
      ...score(0),
      rotten_tomatoes: { rating: 90 },
      metascore: { rating: 93, votes: undefined },
      letterboxd: score(6).trakt,
    });
  });

  it.each(['before', 'during'])('allows public reads when another view rotates the saved grant %s a request', async timing => {
    expect.assertions(5);
    const store = useRatingsStore();
    const update = () =>
      storage.sync.set('settings.auth.first', {
        trakt: { access_token: 'replacement', refresh_token: 'replacement', expires: Date.now() + 3600_000 },
      });
    const renew = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('Unexpected renewal'));
    await (timing === 'before' ? update() : Promise.resolve());
    transport
      .mockImplementationOnce(async () => {
        if (timing === 'during') await update();
        return response(7);
      })
      .mockResolvedValueOnce(response(9));
    const query = { id: 81 };
    await store.fetchRating('movies', query);
    expect(store.getRating('movies', query)).toStrictEqual(score(7));
    store.clearState();
    await store.fetchRating('movies', query);
    expect(store.getRating('movies', query)).toStrictEqual(score(9));
    expect(transport).toHaveBeenCalledTimes(2);
    expect(renew).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });

  it('stops after one retry if another activity update interrupts the same read', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const held = deferred<Response>();
    transport.mockReturnValue(held.promise);
    const query = { id: 81 };
    const task = store.fetchRating('movies', query);
    await vi.advanceTimersByTimeAsync(10);
    await TraktService.evict.ratings();
    await vi.advanceTimersByTimeAsync(50);
    expect(transport).toHaveBeenCalledTimes(2);
    await TraktService.evict.ratings();
    await task;
    held.resolve(response(7));
    await vi.advanceTimersByTimeAsync(50);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(store.getLoading('movies', query)).toBeFalsy();
    expect(store.getRating('movies', query)).toBeUndefined();
  });

  it('can fetch a public score after local token expiration without requiring renewal', async () => {
    expect.assertions(3);
    const store = useRatingsStore();
    const renew = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('Authentication offline'));
    transport.mockResolvedValueOnce(response(9));
    vi.setSystemTime(Date.now() + 3600001);
    await store.fetchRating('movies', { id: 81 });
    expect(store.getRating('movies', { id: 81 })).toStrictEqual(score(9));
    expect(renew).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('keeps the initiating view when another Pinia becomes active before dispatch', async () => {
    expect.assertions(2);
    const store = useRatingsStore();
    transport.mockResolvedValueOnce(response(9));
    const query = { id: 81 };
    const task = store.fetchRating('movies', query);
    const other = createPinia();
    setActivePinia(other);
    try {
      await task;
      expect(store.getRating('movies', query)).toStrictEqual(score(9));
      expect(failure).not.toHaveBeenCalled();
    } finally {
      setActivePinia(pinia);
      disposePinia(other);
    }
  });

  it.each(['switch', 'sign-out'])('detaches requests on profile %s including queued force', async reason => {
    expect.assertions(5);
    const store = useRatingsStore();
    const session = useAuthSettingsStore();
    await storage.sync.set('settings.auth.second', { trakt: { access_token: 'second', refresh_token: 'second', expires: Date.now() + 3600000 } });
    const held = deferred<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(Response.json({ user: { username: 'second' } }));
    const query = { id: 81 };
    const task = Promise.all([store.fetchRating('movies', query), store.fetchRating('movies', query, true)]);
    await vi.advanceTimersByTimeAsync(10);
    await (reason === 'switch' ? session.setCurrentUser('second') : session.setAuth());
    await task;
    held.resolve(response(7));
    await vi.advanceTimersByTimeAsync(50);
    expect(failure).not.toHaveBeenCalled();
    const expected = reason === 'switch' ? ['/movies/81/ratings', '/users/settings'] : ['/movies/81/ratings'];
    expect(paths()).toStrictEqual(expected);
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
    expect(store.getLoading('movies', query)).toBeFalsy();
    expect(store.getRating('movies', query)).toBeUndefined();
  });

  it('permits public reads without using a signed-in profile cache', async () => {
    expect.assertions(3);
    const store = useRatingsStore();
    const query = { id: 81 };
    transport.mockResolvedValueOnce(response(7)).mockResolvedValueOnce(response(9));
    await store.fetchRating('movies', query);
    expect(store.getRating('movies', query)).toStrictEqual(score(7));
    store.clearState();
    TraktService.changeUser('');
    await store.fetchRating('movies', query);
    expect(store.getRating('movies', query)).toStrictEqual(score(9));
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
