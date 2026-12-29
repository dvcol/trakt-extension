import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRatingsStore } from './ratings.store';

import { inspectRequest, MOVIE } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { TraktService } from '~/services/trakt.service';
import { traktClientSettings } from '~/settings/trakt.api';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { transport, success, failure, warning } = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return { transport: request, success: vi.fn(), failure: vi.fn(), warning: vi.fn() };
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success, warning } } }));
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
      'X-Pagination-Limit': String(Math.max(data.length, 1)),
      'X-Pagination-Item-Count': String(data.length * total),
    },
  });
}
const calls = () => transport.mock.calls.map(([url, init]) => inspectRequest(url, init));
const methods = () => calls().map(request => request.method);
const ids = { ...MOVIE.ids, tvdb: 44, tvrage: 88 };
const movie = { ids, rating: 7 as const };
const other = { ids: { ...ids, trakt: 19 }, rating: 4 as const };
const blank = { movies: [] };
const remove = { deleted: { movies: 1 }, not_found: blank };

describe('rating edit outcomes', () => {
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
    warning.mockClear();
    success.mockClear();
    localStorage.clear();
    ErrorService.clear();
  });

  it.each(examples)('preserves $type identity and removes only a confirmed score', async ({ type, kind, key }) => {
    expect.assertions(9);
    const store = useRatingsStore();
    const query = { [type]: [movie] };
    const accepted = { [type]: 1 };
    const notFound = { [type]: [] };
    transport
      .mockResolvedValueOnce(Response.json({ added: accepted, not_found: notFound }))
      .mockResolvedValueOnce(Response.json({ deleted: accepted, not_found: notFound }))
      .mockResolvedValueOnce(response([]));
    await store.addRating(type, query, 31);
    const expected = { ...row(42, 7, kind), rated_at: new Date().toISOString() };
    expect(store.getRatings(type, key)).toStrictEqual(expected);
    // The shared rate limiter spaces consecutive writes in the v2 configuration.
    const deletion = store.removeRating(type, query, 31);
    await vi.advanceTimersByTimeAsync(1500);
    await deletion;
    expect(store.getRatings(type, key)).toBeUndefined();
    expect(success).toHaveBeenCalledTimes(2);
    expect(failure).not.toHaveBeenCalled();
    const submitted = calls()[1];
    expect(submitted.url).toContain('/sync/ratings/remove');
    await expect(submitted.json()).resolves.toStrictEqual({ [type]: [{ ids }] });
    await expect(store.loadRatings(type, key)).resolves.toBeUndefined();
    expect(methods()).toStrictEqual(['POST', 'POST', 'GET']);
    expect(store.getLoading(type)).toBeFalsy();
  });

  it.each(['add', 'remove'])('keeps a rejected item while applying the confirmed part of a mixed %s', async operation => {
    expect.assertions(6);
    const store = useRatingsStore();
    const missing = { movies: [{ ids: other.ids }] };
    transport
      .mockResolvedValueOnce(response([row(), row(19, 3), row(10, 5)]))
      .mockResolvedValueOnce(Response.json({ [operation === 'add' ? 'added' : 'deleted']: { movies: 1 }, not_found: missing }));
    await store.loadRatings('movies', '42');
    const edit = operation === 'add' ? store.addRating : store.removeRating;
    await expect(edit('movies', { movies: [other, movie] })).rejects.toStrictEqual(missing);
    expect(store.getRatings('movies', '42')?.rating).toBe(operation === 'add' ? 7 : undefined);
    expect(store.getRatings('movies', '19')?.rating).toBe(3);
    expect(store.getRatings('movies', '10')?.rating).toBe(5);
    expect([success.mock.calls.length, failure.mock.calls.length]).toStrictEqual([0, 1]);
    expect(methods()).toStrictEqual(['GET', 'POST']);
  });

  it.each([
    { reason: 'opposite operation', reply: { ...remove, added: { movies: 1 } } },
    { reason: 'high count', reply: { ...remove, deleted: { movies: 2 } } },
    { reason: 'unexplained zero', reply: { ...remove, deleted: { movies: 0 } } },
    { reason: 'missing count', reply: { not_found: blank } },
    { reason: 'wrong media', reply: { ...remove, deleted: { shows: 1 } } },
    { reason: 'wrong identifier', reply: { ...remove, not_found: { movies: [other] } } },
    { reason: 'conflicting outcomes', reply: { ...remove, not_found: { movies: [movie] } } },
    { reason: 'missing rejected items', reply: { deleted: { movies: 1 } } },
    { reason: 'string count', reply: { ...remove, deleted: { movies: '1' } } },
    { reason: 'empty body', reply: null },
  ])('looks up an uncertain removal without replay on $reason', async ({ reply }) => {
    expect.assertions(6);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport
      .mockResolvedValueOnce(response([row()]))
      .mockResolvedValueOnce(reply ? Response.json(reply) : new Response(null))
      .mockReturnValueOnce(held.promise);
    await store.loadRatings('movies', '42');
    const task = store.removeRating('movies', { movies: [movie] });
    await vi.advanceTimersByTimeAsync(100);
    try {
      expect(store.getRatings('movies', '42')?.rating).toBe(8);
      expect(store.getLoading('movies')).toBeTruthy();
      held.resolve(response([row(42, 5)]));
      await task;
      expect(store.getRatings('movies', '42')?.rating).toBe(5);
      expect(success).not.toHaveBeenCalled();
      expect([warning.mock.calls, failure.mock.calls]).toStrictEqual([[['rating_unconfirmed']], []]);
      expect(methods()).toStrictEqual(['GET', 'POST', 'GET']);
    } finally {
      held.resolve(response([]));
    }
  });

  it.each(['add', 'remove'])('checks the saved score after a lost %s response', async action => {
    expect.assertions(4);
    const store = useRatingsStore();
    transport
      .mockResolvedValueOnce(response([row()]))
      .mockRejectedValueOnce(new TypeError('Connection dropped after dispatch'))
      .mockResolvedValueOnce(response(action === 'add' ? [row(42, 6)] : []));
    await store.loadRatings('movies', '42');
    const edit = action === 'add' ? store.addRating : store.removeRating;
    await edit('movies', { movies: [movie] });
    const result = await store.loadRatings('movies', '42');
    expect(result?.rating).toBe(action === 'add' ? 6 : undefined);
    expect(success).not.toHaveBeenCalled();
    expect([warning.mock.calls, failure.mock.calls]).toStrictEqual([[['rating_unconfirmed']], []]);
    expect(methods()).toStrictEqual(['GET', 'POST', 'GET']);
  });

  it('does not trust an empty revalidation page that reports items', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const incomplete = Response.json([], {
      headers: {
        'X-Pagination-Page': '1',
        'X-Pagination-Page-Count': '1',
        'X-Pagination-Limit': '500',
        'X-Pagination-Item-Count': '1',
      },
    });
    transport
      .mockResolvedValueOnce(response([row()]))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(incomplete)
      .mockResolvedValueOnce(response([row(42, 5)]));
    await store.loadRatings('movies', '42');
    await store.removeRating('movies', { movies: [movie] });
    expect(store.getRatings('movies', '42')?.rating).toBe(8);
    await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 5 });
    expect(success).not.toHaveBeenCalled();
    expect(methods()).toStrictEqual(['GET', 'POST', 'GET', 'GET']);
  });

  it('uses the post-edit page count for a title waiting on an insertion', async () => {
    expect.assertions(3);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport
      .mockResolvedValueOnce(response([row()], 1, 2))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(response([row(19, 4)], 1, 3))
      .mockResolvedValueOnce(response([row()], 2, 3))
      .mockResolvedValueOnce(response([row(27, 9)], 3, 3));
    await store.loadRatings('movies', '42');
    const write = store.addRating('movies', { movies: [other] });
    const waiting = store.loadRatings('movies', '27');
    held.resolve(Response.json({ added: { movies: 1 }, not_found: blank }));
    await write;
    await expect(waiting).resolves.toMatchObject({ rating: 9 });
    expect(methods()).toStrictEqual(['GET', 'POST', 'GET', 'GET', 'GET']);
    expect(failure).not.toHaveBeenCalled();
  });

  it.each(['before', 'after'])('preserves the returning viewer’s scores when an uncertain edit finishes %s the current page', async timing => {
    expect.assertions(6);
    const store = useRatingsStore();
    const session = useAuthSettingsStore();
    const write = Promise.withResolvers<Response>();
    const current = Promise.withResolvers<Response>();
    const seen = response([row(), row(19, 5)]);
    const uncertain = Response.json({ added: { movies: 0 }, not_found: blank });
    transport
      .mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(current.promise)
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const edit = store.addRating('movies', { movies: [movie] });
    await vi.advanceTimersByTimeAsync(10);
    try {
      await session.setCurrentUser('second');
      await session.setCurrentUser('first');
      const read = store.loadRatings('movies', '19');
      await vi.advanceTimersByTimeAsync(10);
      if (timing === 'after') {
        current.resolve(seen);
        await read;
      }
      write.resolve(uncertain);
      await edit;
      current.resolve(seen);
      await expect(read).resolves.toMatchObject({ rating: 5 });
      await vi.advanceTimersByTimeAsync(20);
      await expect(store.loadRatings('movies', '42')).rejects.toBeInstanceOf(Error);
      expect(store.getRatings('movies', '42')?.rating).toBe(8);
      expect(store.getRatings('movies', '19')?.rating).toBe(5);
      expect(success).not.toHaveBeenCalled();
      expect(methods()).toStrictEqual(['POST', 'GET', 'GET']);
    } finally {
      write.resolve(uncertain);
      current.resolve(seen);
    }
  });

  it.each(['repeated page', 'repeated row', 'missing limit', 'changed total', 'changed limit', 'empty last page'] as const)(
    'keeps the previous score after a %s in verification',
    async reason => {
      expect.assertions(4);
      const store = useRatingsStore();
      const partial = (data: object[], page: number, count: number, limit?: number) =>
        Response.json(data, {
          headers: {
            'X-Pagination-Page': String(page),
            'X-Pagination-Page-Count': '2',
            'X-Pagination-Item-Count': String(count),
            ...(limit === undefined ? {} : { 'X-Pagination-Limit': String(limit) }),
          },
        });
      const same = row(19, 5);
      const otherTitle = row(55, 3);
      const pages = {
        'repeated page': [response([same], 1, 2), response([same], 2, 2)],
        'repeated row': [response([same, same])],
        'missing limit': [partial([], 1, 2)],
        'changed total': [partial([same], 1, 2), partial([otherTitle], 2, 3)],
        'changed limit': [partial([same], 1, 2, 1), partial([otherTitle], 2, 3, 2)],
        'empty last page': [partial([same], 1, 2), partial([], 2, 2)],
      };
      transport.mockResolvedValueOnce(response([row()])).mockResolvedValueOnce(Response.json({}));
      pages[reason].forEach(page => transport.mockResolvedValueOnce(page));
      transport.mockResolvedValueOnce(response([row(42, 6)]));
      await store.loadRatings('movies', '42');
      await store.removeRating('movies', { movies: [movie] });
      expect(store.getRatings('movies', '42')?.rating).toBe(8);
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 6 });
      expect(success).not.toHaveBeenCalled();
      expect(methods().filter(method => method === 'POST')).toHaveLength(1);
    },
  );

  it.each(['before', 'after'])('lets a returning viewer finish a lookup joined %s the previous edit resolves', async timing => {
    expect.assertions(6);
    const store = useRatingsStore();
    const session = useAuthSettingsStore();
    const write = Promise.withResolvers<Response>();
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    transport
      .mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(response([row(42, 6)]));
    const edit = store.addRating('movies', { movies: [movie] });
    await vi.advanceTimersByTimeAsync(10);
    try {
      await session.setCurrentUser('second');
      await session.setCurrentUser('first');
      const firstTitle = store.loadRatings('movies', '27');
      const earlier = timing === 'before' ? store.loadRatings('movies', '19') : undefined;
      await vi.advanceTimersByTimeAsync(10);
      write.resolve(Response.json({}));
      await edit;
      const read = earlier ?? store.loadRatings('movies', '19');
      first.resolve(response([row(27)], 1, 2));
      await vi.advanceTimersByTimeAsync(20);
      second.resolve(response([row(19, 5)], 2, 2));
      await expect(firstTitle).resolves.toMatchObject({ rating: 8 });
      await expect(read).resolves.toMatchObject({ rating: 5 });
      await vi.advanceTimersByTimeAsync(20);
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 6 });
      expect(store.getRatings('movies', '19')?.rating).toBe(5);
      expect(failure).not.toHaveBeenCalled();
      expect(methods()).toStrictEqual(['POST', 'GET', 'GET', 'GET']);
    } finally {
      write.resolve(Response.json({}));
      first.resolve(response([]));
      second.resolve(response([]));
    }
  });

  it('keeps the previous score on failed revalidation and retries only the read', async () => {
    expect.assertions(6);
    const store = useRatingsStore();
    transport
      .mockResolvedValueOnce(response([row()]))
      .mockResolvedValueOnce(Response.json({ added: {}, not_found: {} }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(response([]));
    await store.loadRatings('movies', '42');
    await store.addRating('movies', { movies: [movie] });
    expect(store.getRatings('movies', '42')?.rating).toBe(8);
    expect(store.getLoading('movies')).toBeFalsy();
    expect(success).not.toHaveBeenCalled();
    await expect(store.loadRatings('movies', '42')).resolves.toBeUndefined();
    expect(store.getRatings('movies', '42')).toBeUndefined();
    expect(methods()).toStrictEqual(['GET', 'POST', 'GET', 'GET']);
  });

  it('restarts from page one when the preceding removal moves the next title forward', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const write = Promise.withResolvers<Response>();
    transport
      .mockResolvedValueOnce(response([row()], 1, 2))
      .mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(response([row(19, 4)]));
    await store.loadRatings('movies', '42');
    const changing = store.removeRating('movies', { movies: [movie] });
    const waiting = store.loadRatings('movies', '19');
    write.resolve(Response.json(remove));
    await changing;
    await expect(waiting).resolves.toMatchObject({ rating: 4 });
    expect(store.getRatings('movies', '42')).toBeUndefined();
    expect(new URL(calls()[2].url).searchParams.get('page')).toBe('1');
    expect(methods()).toStrictEqual(['GET', 'POST', 'GET']);
  });

  it('keeps the next viewer separate when an authoritative read finishes late', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const read = Promise.withResolvers<Response>();
    transport
      .mockResolvedValueOnce(Response.json({ deleted: {}, not_found: blank }))
      .mockReturnValueOnce(read.promise)
      .mockResolvedValueOnce(response([row(42, 5)]));
    const changing = store.removeRating('movies', { movies: [movie] });
    await vi.advanceTimersByTimeAsync(100);
    try {
      await useAuthSettingsStore().setCurrentUser('second');
      await changing;
      await expect(store.loadRatings('movies', '42')).resolves.toMatchObject({ rating: 5 });
      read.resolve(response([row()]));
      await vi.advanceTimersByTimeAsync(100);
      expect(store.getRatings('movies', '42')?.rating).toBe(5);
      expect(success).not.toHaveBeenCalled();
      expect(methods()).toStrictEqual(['POST', 'GET', 'GET']);
    } finally {
      read.resolve(response([]));
    }
  });

  it.each([
    { reason: 'duplicates', request: { movies: [movie, movie] } },
    { reason: 'other media', request: { movies: [movie], shows: [other] } },
    { reason: 'missing target', request: { movies: [] } },
    { reason: 'invalid identifier', request: { movies: [{ ...movie, ids: { ...ids, trakt: 0 } }] } },
    { reason: 'bad date', request: { movies: [{ ...movie, rated_at: 'not a date' }] } },
  ])('refuses to submit $reason', async ({ request }) => {
    expect.assertions(3);
    const store = useRatingsStore();
    await expect(store.addRating('movies', request)).rejects.toBeInstanceOf(Error);
    expect(transport).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'rounded count', status: 200, body: '{"deleted":{"movies":1.00000000000000001},"not_found":{"movies":[]}}' },
    { reason: 'rounded rejected ID', status: 200, body: '{"deleted":{"movies":0},"not_found":{"movies":[{"ids":{"trakt":42.00000000000000001}}]}}' },
    { reason: 'pending removal', status: 202, body: JSON.stringify(remove) },
    { reason: 'partial removal', status: 206, body: JSON.stringify(remove) },
  ])('checks Trakt before applying a $reason', async ({ status, body }) => {
    expect.assertions(4);
    const store = useRatingsStore();
    transport.mockResolvedValueOnce(new Response(body, { status })).mockResolvedValueOnce(response([row(42, 4)]));
    await store.removeRating('movies', { movies: [movie] });
    expect(methods()).toStrictEqual(['POST', 'GET']);
    expect(success).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith('rating_unconfirmed');
    expect(store.getRatings('movies', '42')?.rating).toBe(4);
  });

  it('refuses to submit after sign-out in another tab', async () => {
    expect.assertions(3);
    await storage.sync.remove('settings.auth.first');
    transport.mockResolvedValueOnce(Response.json(remove));
    const [result] = await Promise.allSettled([useRatingsStore().removeRating('movies', { movies: [movie] })]);
    expect(methods()).toStrictEqual([]);
    expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    expect(success).not.toHaveBeenCalled();
  });

  it('rechecks the saved score when a dispatched removal never settles', async () => {
    expect.assertions(5);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(response([row(42, 4)]));
    const task = store.removeRating('movies', { movies: [movie] });
    await vi.advanceTimersByTimeAsync(15_100);
    try {
      expect(methods()).toStrictEqual(['POST', 'GET']);
      expect(store.getLoading('movies')).toBeFalsy();
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
    } finally {
      held.resolve(Response.json(remove));
      await task;
    }
    expect(store.getRatings('movies', '42')?.rating).toBe(4);
    expect(success).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429])('keeps the previous rating on HTTP %i without a retry', async status => {
    expect.assertions(5);
    const store = useRatingsStore();
    const refresh = vi.spyOn(TraktService, 'renewGrant');
    transport.mockResolvedValueOnce(response([row()])).mockResolvedValueOnce(Response.json({}, { status }));
    await store.loadRatings('movies', '42');
    await expect(store.removeRating('movies', { movies: [movie] })).rejects.toMatchObject({ response: { status } });
    expect(refresh).not.toHaveBeenCalled();
    expect(methods()).toStrictEqual(['GET', 'POST']);
    expect(store.getRatings('movies', '42')?.rating).toBe(8);
    expect(success).not.toHaveBeenCalled();
  });

  it.each([408, 503])('reconciles an uncertain HTTP %i with one read', async status => {
    expect.assertions(4);
    const store = useRatingsStore();
    transport.mockResolvedValueOnce(Response.json({}, { status })).mockResolvedValueOnce(response([row(42, 4)]));
    await store.addRating('movies', { movies: [movie] });
    expect(methods()).toStrictEqual(['POST', 'GET']);
    expect(store.getRatings('movies', '42')?.rating).toBe(4);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(success).not.toHaveBeenCalled();
  });

  it('stops a queued rating edit when the saved grant changes during the quota wait', async () => {
    expect.assertions(5);
    const store = useRatingsStore();
    transport
      .mockResolvedValueOnce(Response.json({ added: { movies: 1 }, not_found: blank }, { status: 201 }))
      .mockResolvedValueOnce(Response.json(remove));
    await store.addRating('movies', { movies: [movie] });
    const pending = Promise.allSettled([store.removeRating('movies', { movies: [movie] })]);
    await vi.advanceTimersByTimeAsync(20);
    expect(methods()).toStrictEqual(['POST']);
    await storage.sync.set('settings.auth.first', { trakt: { access_token: 'changed', refresh_token: 'changed', expires: Date.now() + 3600000 } });
    await vi.advanceTimersByTimeAsync(1500);
    await expect(pending).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(methods()).toStrictEqual(['POST']);
    expect(store.getRatings('movies', '42')?.rating).toBe(7);
    expect(success).toHaveBeenCalledTimes(1);
  });

  it('drops the previous viewer’s queued write after an account switch', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    transport.mockResolvedValueOnce(Response.json({ added: { movies: 1 }, not_found: blank }, { status: 201 }));
    await store.addRating('movies', { movies: [movie] });
    const pending = store.removeRating('movies', { movies: [movie] });
    await vi.advanceTimersByTimeAsync(20);
    await useAuthSettingsStore().setCurrentUser('second');
    await vi.advanceTimersByTimeAsync(1500);
    await pending;
    expect(methods()).toStrictEqual(['POST']);
    expect(store.getRatings('movies', '42')).toBeUndefined();
    expect(success).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
  });

  it('reconciles a stalled response body and ignores the late confirmation', async () => {
    expect.assertions(5);
    const store = useRatingsStore();
    const held = Promise.withResolvers<string>();
    const pending = Response.json(remove);
    const reading = vi.spyOn(pending, 'text').mockReturnValueOnce(held.promise);
    transport.mockResolvedValueOnce(pending).mockResolvedValueOnce(response([row(42, 4)]));
    const edit = store.removeRating('movies', { movies: [movie] });
    await vi.advanceTimersByTimeAsync(15_100);
    expect(reading).toHaveBeenCalledTimes(1);
    expect(methods()).toStrictEqual(['POST', 'GET']);
    expect(store.getLoading('movies')).toBeFalsy();
    held.resolve(JSON.stringify(remove));
    await edit;
    expect(store.getRatings('movies', '42')?.rating).toBe(4);
    expect(success).not.toHaveBeenCalled();
  });

  it('sends one immutable addition through the configured PWA proxy', async () => {
    expect.assertions(7);
    const store = useRatingsStore();
    const { corsProxy, corsPrefix } = traktClientSettings;
    const input = { movies: [{ ...movie, ids: { ...ids }, extra: 'unselected' }] };
    transport.mockResolvedValueOnce(Response.json({ added: { movies: 1 }, not_found: blank }, { status: 201 }));
    try {
      traktClientSettings.corsProxy = 'https://proxy.invalid';
      traktClientSettings.corsPrefix = 'api-trakt';
      const edit = store.addRating('movies', input);
      input.movies[0].ids.trakt = 99;
      await edit;
    } finally {
      traktClientSettings.corsProxy = corsProxy;
      traktClientSettings.corsPrefix = corsPrefix;
    }
    const [post] = calls();
    expect(post.url).toBe('https://proxy.invalid/api-trakt/sync/ratings');
    expect(post.redirect).toBe('error');
    expect(post.cache).toBe('no-store');
    expect(post.headers.get('authorization')).toBe('Bearer first');
    await expect(post.json()).resolves.toStrictEqual({ movies: [movie] });
    expect(store.getRatings('movies', '42')?.rating).toBe(7);
    expect(success).toHaveBeenCalledTimes(1);
  });

  it('does not publish an in-flight score after sign-out in another view', async () => {
    expect.assertions(4);
    const store = useRatingsStore();
    const held = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(held.promise);
    const task = Promise.allSettled([store.addRating('movies', { movies: [movie] })]);
    await vi.advanceTimersByTimeAsync(10);
    expect(methods()).toStrictEqual(['POST']);
    await storage.sync.remove('settings.auth.first');
    held.resolve(Response.json({ added: { movies: 1 }, not_found: blank }, { status: 201 }));
    await task;
    expect(success).not.toHaveBeenCalled();
    expect(store.getRatings('movies', '42')).toBeUndefined();
    expect(methods()).toStrictEqual(['POST']);
  });

  it('only submits the selected show even when the object includes nested ratings', async () => {
    expect.assertions(2);
    const input = { shows: [{ ...movie, seasons: [{ number: 1, rating: 1 }] }] };
    transport.mockResolvedValueOnce(Response.json({ added: { shows: 1 }, not_found: { shows: [] } }, { status: 201 }));
    await useRatingsStore().addRating('shows', input);
    await expect(calls()[0].json()).resolves.toStrictEqual({ shows: [movie] });
    expect(success).toHaveBeenCalledTimes(1);
  });
});
