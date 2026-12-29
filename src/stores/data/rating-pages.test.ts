import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRatingsStore } from './ratings.store';

import { MOVIE } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { transport, success, failure } = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return { transport: request, success: vi.fn(), failure: vi.fn() };
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const examples = [
  { type: 'movies', kind: 'movie', key: '42' },
  { type: 'shows', kind: 'show', key: '42' },
  { type: 'seasons', kind: 'season', key: '31-42' },
  { type: 'episodes', kind: 'episode', key: '31-42' },
] as const;
function row(id = 42, rating = 8, type = 'movie') {
  const show = type === 'episode' || type === 'season' ? { show: { ids: { trakt: 31 } } } : {};
  return { type, rating, rated_at: '2026-03-01T04:05:06Z', [type]: { ids: { trakt: id } }, ...show };
}
function response(data: object[], page = 1, total = 1) {
  return Response.json(data, {
    headers: {
      'X-Pagination-Page': String(page),
      'X-Pagination-Page-Count': String(total),
      'X-Pagination-Limit': '1',
      'X-Pagination-Item-Count': String(total),
    },
  });
}
const requests = () => transport.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('page'));

describe('personal rating pages', () => {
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
    await storage.sync.set('settings.auth.second', { trakt: { access_token: 'second', refresh_token: 'second', expires: Date.now() + 3600000 } });
    await storage.sync.set('settings.auth.third', { trakt: { access_token: 'third', refresh_token: 'third', expires: Date.now() + 3600000 } });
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
    success.mockClear();
    localStorage.clear();
    ErrorService.clear();
  });

  it.each(examples)('loads independent $type ratings and last pages for three viewers', async ({ type, key, kind }) => {
    expect.assertions(7);
    const store = useRatingsStore();
    const session = useAuthSettingsStore();
    transport
      .mockResolvedValueOnce(response([row(42, 8, kind)]))
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([row(42, 3, kind)]));
    await expect(store.loadRatings(type, key)).resolves.toMatchObject({ rating: 8 });
    await session.setCurrentUser('second');
    expect(store.getRatings(type, key)).toBeUndefined();
    await expect(store.loadRatings(type, key)).resolves.toBeUndefined();
    await session.setCurrentUser('third');
    await expect(store.loadRatings(type, key)).resolves.toMatchObject({ rating: 3 });
    await session.setCurrentUser('first');
    expect(store.getRatings(type, key)).toBeUndefined();
    await expect(store.loadRatings(type, key)).resolves.toMatchObject({ rating: 8 });
    expect(requests()).toStrictEqual(['1', '1', '1']);
  });

  it.each(['switch', 'clear', 'sign-out', 'dispose', 'page size'])('cancels a held page and releases both lookups on %s', async reason => {
    expect.assertions(6);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise);
    const waiters = Promise.all([store.loadRatings('movies', '42'), store.loadRatings('movies', '13')]);
    await vi.advanceTimersByTimeAsync(10);
    try {
      expect(store.getLoading('movies')).toBeTruthy();
      if (reason === 'switch') await useAuthSettingsStore().setCurrentUser('second');
      else if (reason === 'sign-out') await useAuthSettingsStore().setAuth();
      else if (reason === 'dispose') store.$dispose();
      else if (reason === 'page size') store.pageSize = 10;
      else store.clearState();
      await expect(waiters).resolves.toStrictEqual([undefined, undefined]);
      expect(store.getLoading('movies')).toBeFalsy();
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      held.resolve(response([row()]));
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getRatings('movies', '42')).toBeUndefined();
      expect(failure).not.toHaveBeenCalled();
    } finally {
      held.resolve(response([]));
    }
  });

  it.each(['resolved', 'rejected'])('ignores a %s edit for the previous profile', async outcome => {
    expect.assertions(6);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(response([row(42, 4)]));
    const edit = store.addRating('movies', { movies: [{ ids: MOVIE.ids, rating: 7 }] });
    await vi.advanceTimersByTimeAsync(10);
    try {
      await useAuthSettingsStore().setCurrentUser('second');
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 4 });
      held.resolve(outcome === 'resolved' ? Response.json({ added: { movies: 1 }, not_found: { movies: [] } }) : Response.json({}, { status: 503 }));
      await edit;
      expect(store.getRatings('movies', '42')?.rating).toBe(4);
      store.clearState();
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 4 });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(success).not.toHaveBeenCalled();
      expect(failure).not.toHaveBeenCalled();
    } finally {
      held.resolve(response([]));
    }
  });

  it('shares each page with waiting titles and retries only a failed page', async () => {
    expect.assertions(7);
    const store = useRatingsStore();
    const find = (id: string) => store.loadRatings('movies', id);
    transport
      .mockResolvedValueOnce(response([row()], 1, 3))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(response([row(17, 4)], 2, 3))
      .mockResolvedValueOnce(response([], 3, 3));
    const first = await Promise.allSettled([find('17'), find('42'), find('99')]);
    expect(first.map(item => item.status)).toStrictEqual(['rejected', 'fulfilled', 'rejected']);
    expect(store.getRatings('movies', '42')?.rating).toBe(8);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(requests()).toStrictEqual(['1', '2']);
    const next = await Promise.all([find('17'), find('99')]);
    expect(next[0]?.rating).toBe(4);
    expect(next[1]).toBeUndefined();
    expect(requests()).toStrictEqual(['1', '2', '2', '3']);
  });

  it('stops without pagination at the service boundary', async () => {
    expect.assertions(3);
    const service = vi.spyOn(TraktService.ratings, 'get').mockResolvedValue({ data: [] });
    const store = useRatingsStore();
    await expect(store.loadRatings('movies', '42')).resolves.toBeUndefined();
    await expect(store.loadRatings('movies', '99')).resolves.toBeUndefined();
    expect(service).toHaveBeenCalledTimes(1);
  });

  it('discards repeated cursors and accepts a corrected response without clearing good pages', async () => {
    expect.assertions(6);
    const store = useRatingsStore();
    transport
      .mockResolvedValueOnce(response([row()], 1, 2))
      .mockResolvedValueOnce(response([row(42, 2)], 1, 2))
      .mockResolvedValueOnce(response([row(13, 9)], 2, 2));
    await expect(store.loadRatings('movies', '13')).rejects.toThrow('Invalid ratings response');
    expect(store.getRatings('movies', '42')?.rating).toBe(8);
    expect(store.getLoading('movies')).toBeFalsy();
    await expect(store.loadRatings('movies', '13')).resolves.toMatchObject({ rating: 9 });
    expect(requests()).toStrictEqual(['1', '2', '2']);
    expect(failure).toHaveBeenCalledTimes(1);
  });

  it('returns to an updated score after an edit finishes under a different profile', async () => {
    expect.assertions(6);
    const store = useRatingsStore();
    const session = useAuthSettingsStore();
    const held = Promise.withResolvers<Response>();
    transport
      .mockResolvedValueOnce(response([row()]))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(response([row(42, 4)]))
      .mockResolvedValueOnce(response([row(42, 7)]));
    await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 8 });
    const edit = store.addRating('movies', { movies: [{ ids: MOVIE.ids, rating: 7 }] });
    await vi.advanceTimersByTimeAsync(10);
    try {
      await session.setCurrentUser('second');
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 4 });
      held.resolve(Response.json({ added: { movies: 1 }, not_found: { movies: [] } }));
      await edit;
      store.clearState();
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 4 });
      await session.setCurrentUser('first');
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 7 });
      expect(transport).toHaveBeenCalledTimes(4);
      expect(success).not.toHaveBeenCalled();
    } finally {
      held.resolve(response([]));
    }
  });

  it.each(['confirmed', 'rejected', 'uncertain', 'missing'] as const)(
    'keeps show scores and requests intact after a %s late movie edit',
    async outcome => {
      expect.assertions(7);
      const store = useRatingsStore();
      const session = useAuthSettingsStore();
      const write = Promise.withResolvers<Response>();
      const show = Promise.withResolvers<Response>();
      transport
        .mockReturnValueOnce(write.promise)
        .mockResolvedValueOnce(response([row(12, 4, 'show')], 1, 2))
        .mockReturnValueOnce(show.promise);
      const edit = store.addRating('movies', { movies: [{ ids: MOVIE.ids, rating: 7 }] });
      await vi.advanceTimersByTimeAsync(10);
      try {
        await session.setCurrentUser('second');
        await session.setCurrentUser('first');
        const moviePage = store.pageLifetime('movies');
        await expect(store.loadRatings('shows', '12')).resolves.toMatchObject({ rating: 4 });
        const lookUp = store.loadRatings('shows', '42');
        await vi.advanceTimersByTimeAsync(10);
        const responses = {
          confirmed: Response.json({ added: { movies: 1 }, not_found: { movies: [] } }),
          rejected: Response.json({}, { status: 422 }),
          uncertain: Response.json({}, { status: 503 }),
          missing: Response.json({ added: { movies: 0 }, not_found: { movies: [MOVIE] } }),
        };
        write.resolve(responses[outcome]);
        await edit;
        expect(moviePage.aborted).toBe(outcome === 'confirmed' || outcome === 'uncertain');
        expect(store.getRatings('shows', '12')?.rating).toBe(4);
        expect(store.getLoading('shows')).toBeTruthy();
        show.resolve(response([row(42, 5, 'show')], 2, 2));
        await expect(lookUp).resolves.toMatchObject({ rating: 5 });
        store.clearState();
        await expect(store.loadRatings('shows', '42')).resolves.toMatchObject({ rating: 5 });
        expect(transport).toHaveBeenCalledTimes(3);
      } finally {
        write.resolve(Response.json({}, { status: 503 }));
        show.resolve(response([]));
      }
    },
  );

  it.each(examples)('discards an in-flight $type page during full cache eviction', async ({ type, key, kind }) => {
    expect.assertions(5);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(response([row(42, 4, kind)]));
    const reading = Promise.allSettled([store.loadRatings(type, key)]);
    await vi.advanceTimersByTimeAsync(10);
    try {
      await TraktService.evict.trakt();
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      held.resolve(response([row(42, 8, kind)]));
      expect((await reading)[0].status).toBe('rejected');
      expect(store.getRatings(type, key)).toBeUndefined();
      store.clearState();
      await expect(store.loadRatings(type, key)).resolves.toMatchObject({ rating: 4 });
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      held.resolve(response([]));
    }
  });

  it.each(['add', 'remove'])('ignores a rejected %s while a returning viewer reads a different movie', async action => {
    expect.assertions(4);
    const store = useRatingsStore();
    const session = useAuthSettingsStore();
    const write = Promise.withResolvers<Response>();
    const current = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(write.promise).mockReturnValueOnce(current.promise);
    const request = action === 'add' ? store.addRating : store.removeRating;
    const edit = request('movies', { movies: [{ ids: MOVIE.ids, rating: 7 }] });
    await vi.advanceTimersByTimeAsync(10);
    try {
      await session.setCurrentUser('second');
      await session.setCurrentUser('first');
      const read = Promise.allSettled([store.loadRatings('movies', '19')]);
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getLoading('movies')).toBeTruthy();
      write.resolve(Response.json({ [action === 'add' ? 'added' : 'deleted']: { movies: 0 }, not_found: { movies: [MOVIE] } }));
      await edit;
      current.resolve(response([row(19, 5)]));
      await expect(read).resolves.toMatchObject([{ status: 'fulfilled', value: { rating: 5 } }]);
      expect(failure).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      write.resolve(Response.json({}, { status: 503 }));
      current.resolve(response([]));
    }
  });

  it('detaches an unrelated title waiting behind a pending edit on switch', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise);
    const edit = store.addRating('movies', { movies: [{ ids: MOVIE.ids, rating: 7 }] });
    const waiting = store.loadRatings('movies', '19');
    await vi.advanceTimersByTimeAsync(10);
    try {
      expect(store.getLoading('movies')).toBeTruthy();
      await useAuthSettingsStore().setCurrentUser('second');
      await expect(waiting).resolves.toBeUndefined();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(store.getLoading('movies')).toBeFalsy();
    } finally {
      held.resolve(response([]));
      await edit;
    }
  });

  it('looks up another title even after the outstanding edit failed', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(response([row(19, 5)]));
    const edit = store.addRating('movies', { movies: [{ ids: MOVIE.ids, rating: 7 }] });
    const waiting = store.loadRatings('movies', '19');
    held.resolve(Response.json({}, { status: 422 }));
    await expect(edit).rejects.toBeInstanceOf(Error);
    await expect(waiting).resolves.toMatchObject({ rating: 5 });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(failure).toHaveBeenCalledTimes(1);
  });

  it('finishes a stable 1001-title feed with 50 rows per page', async () => {
    expect.assertions(3);
    const store = useRatingsStore();
    store.pageSize = 50;
    transport.mockImplementation(async url => {
      const page = Number(new URL(String(url)).searchParams.get('page'));
      const start = (page - 1) * 50 + 1;
      const data = Array.from({ length: page === 21 ? 1 : 50 }, (_, index) => row(start + index));
      return Response.json(data, {
        headers: {
          'X-Pagination-Page': String(page),
          'X-Pagination-Page-Count': '21',
          'X-Pagination-Limit': '50',
          'X-Pagination-Item-Count': '1001',
        },
      });
    });
    await expect(store.loadRatings('movies', '1001')).resolves.toMatchObject({ rating: 8 });
    expect(transport).toHaveBeenCalledTimes(21);
    expect(store.getLoading('movies')).toBeFalsy();
  });

  it('tracks the active public movie request separately from its personal score', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise);
    const query = { id: 5 };
    const request = store.fetchRating('movies', query);
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(store.getLoading('movies', query)).toBeTruthy();
      expect(store.getLoading('movies')).toBeFalsy();
      expect(store.getLoading('shows', query)).toBeFalsy();
    } finally {
      held.resolve(Response.json({ rating: 8, votes: 100 }));
      await request;
    }
    expect(store.getLoading('movies', query)).toBeFalsy();
  });
  it('bounds a continuously extending feed and resumes at the next page on an explicit lookup', async () => {
    expect.assertions(5);
    const store = useRatingsStore();
    transport.mockImplementation(async url => {
      const page = Number(new URL(String(url)).searchParams.get('page'));
      if (page > 3) throw new Error('test guard reached');
      return response([row(page)], page, page + 1);
    });
    await expect(store.loadRatings('movies', '3')).rejects.toThrow('before the last page');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(store.getLoading('movies')).toBeFalsy();
    await expect(store.loadRatings('movies', '3')).resolves.toMatchObject({ rating: 8 });
    expect(transport).toHaveBeenCalledTimes(3);
  });
});
