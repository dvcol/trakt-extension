import { TraktRatingType } from '@dvcol/trakt-http-client/models';
import { shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ref } from 'vue';

import { deferred, expectedOutcome, FILM, MOVIE, requestProfile } from './fixtures';

import type { Pinia } from 'pinia';

import PanelMovieStatistics from '~/components/common/panel/PanelMovieStatistics.vue';
import { TraktService } from '~/services/trakt.service';
import { useRatingsStore } from '~/stores/data/ratings.store';
import { useWatchingStore } from '~/stores/data/watching.store';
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
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({ getMovie: () => ref(), getMovieLoading: () => ref(false) }) }));
vi.mock('~/components/common/panel/PanelStatistics.vue', () => ({ default: { name: 'PanelStatistics' } }));
vi.mock('~/components/common/panel/PanelTrailers.vue', () => ({ default: { name: 'PanelTrailers' } }));

const TYPE = TraktRatingType.Movies;
const RATING = { type: 'movie', movie: MOVIE, rating: 8, rated_at: '2026-03-01T04:05:06Z' };
const HEADERS = { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Limit': '1', 'X-Pagination-Item-Count': '1' };

/** Exercise the HTTP client's response and error conversion without sending a real request. */
describe('trakt HTTP responses', () => {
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
    success.mockClear();
    localStorage.clear();
  });

  it.each([false, true])('#236 handles an HTTP 409 with override set to %s', async override => {
    expect.assertions(2);
    vi.spyOn(TraktService.checkin, 'watching').mockResolvedValue(undefined);
    transport
      .mockResolvedValueOnce(Response.json({ expires_at: '2026-12-27T13:00:00Z' }, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ movie: MOVIE }, { status: 201 }));
    const pending = useWatchingStore()
      .checkin({ movie: MOVIE }, override)
      .then(
        () => 'done',
        (error: unknown) => {
          if (!(error instanceof Error)) throw error;
          return error.name;
        },
      );
    await vi.advanceTimersByTimeAsync(3000);
    const outcome = await pending;
    const methods = transport.mock.calls.map(([url, options]) => (url instanceof Request ? url.method : options?.method));
    expect(methods).toStrictEqual(expectedOutcome({ baseline: ['POST'], target: override ? ['POST', 'DELETE', 'POST'] : ['POST'] }));
    expect({ outcome, notice: failure.mock.calls[0]?.[0] }).toStrictEqual(
      expectedOutcome({
        baseline: { outcome: 'TraktApiResponseError', notice: 'checkin_failed' },
        target: { outcome: 'done', notice: override ? undefined : 'checkin_in_progress' },
      }),
    );
  });

  it('#239 loads the selected profile’s own personal ratings', async () => {
    expect.assertions(2);
    const ratings = useRatingsStore();
    transport.mockResolvedValueOnce(Response.json([RATING], { headers: HEADERS })).mockResolvedValueOnce(Response.json([], { headers: HEADERS }));
    const first = await ratings.loadRatings(TYPE, '42');
    expect(first?.rating).toBe(8);
    await useAuthSettingsStore().setCurrentUser('second');
    const second = await ratings.loadRatings(TYPE, '42');
    expect({ profiles: transport.mock.calls.map(requestProfile), score: second?.rating }).toStrictEqual(
      expectedOutcome({
        baseline: { profiles: ['first'], score: 8 },
        target: { profiles: ['first', 'second'], score: undefined },
      }),
    );
  });

  it.each([
    { kind: 'missing', headers: {}, pages: [1], target: [1] },
    { kind: 'complete', headers: HEADERS, pages: [1], target: [1] },
    {
      kind: 'repeated',
      headers: { ...HEADERS, 'X-Pagination-Page-Count': '2', 'X-Pagination-Item-Count': '2' },
      pages: [1, 2, 2, 2],
      target: [1, 2],
    },
  ])('#240 stops paginating on $kind page metadata', async ({ headers, pages, target }) => {
    expect.assertions(2);
    transport.mockImplementation(async () => Response.json([RATING], { headers }));
    const read = TraktService.ratings.get;
    const requested: number[] = [];
    const cutoff = new Error('Repeated cursor beyond test limit');
    vi.spyOn(TraktService.ratings, 'get').mockImplementation(async query => {
      requested.push(query.pagination?.page ?? 1);
      if (requested.length > 3) throw cutoff;
      return read(query);
    });
    const result = await useRatingsStore()
      .loadRatings(TYPE, '99')
      .catch((error: unknown) => {
        if (error !== cutoff) throw error;
        return undefined;
      });
    expect(result).toBeUndefined();
    expect(requested).toStrictEqual(expectedOutcome({ baseline: pages, target }));
  });

  it.each(['concurrent', 'sequential'])('#240 finishes both %s lookups when the titles are on separate pages', async timing => {
    expect.assertions(2);
    const ratings = useRatingsStore();
    const held = deferred<Response>();
    const headers = { ...HEADERS, 'X-Pagination-Page-Count': '2', 'X-Pagination-Item-Count': '2' };
    const next = { ...RATING, rating: 9, movie: { ...MOVIE, ids: { ...MOVIE.ids, trakt: 99 } } };
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(Response.json([next], { headers: { ...headers, 'X-Pagination-Page': '2' } }));
    const first = ratings.loadRatings(TYPE, '42');
    const pending = timing === 'concurrent' ? ratings.loadRatings(TYPE, '99') : undefined;
    held.resolve(Response.json([RATING], { headers }));
    const previous = await first;
    const second = await (pending ?? ratings.loadRatings(TYPE, '99'));
    expect(previous?.rating).toBe(8);
    const complete = { requests: 2, score: 9 };
    expect({ requests: transport.mock.calls.length, score: second?.rating }).toStrictEqual(
      expectedOutcome({ baseline: timing === 'concurrent' ? { requests: 1, score: undefined } : complete, target: complete }),
    );
  });

  it('#241 preserves the movie identity when creating a rating locally', async () => {
    expect.assertions(2);
    const ratings = useRatingsStore();
    transport.mockResolvedValueOnce(Response.json({ added: { movies: 1 }, not_found: { movies: [] } }));
    await ratings.addRating(TYPE, { movies: [{ ids: MOVIE.ids, rating: 8 }] });
    const score = ratings.getRatings(TYPE, '42');
    expect(score?.rating).toBe(8);
    expect(score?.movie?.ids.trakt).toBe(expectedOutcome({ baseline: undefined, target: 42 }));
  });

  it('rejects a rating addition that Trakt reports as not found', async () => {
    expect.assertions(3);
    const ratings = useRatingsStore();
    const missing = { movies: [MOVIE] };
    transport.mockResolvedValueOnce(Response.json({ added: { movies: 0 }, not_found: missing }));
    await expect(ratings.addRating(TYPE, { movies: [{ ids: MOVIE.ids, rating: 8 }] })).rejects.toStrictEqual(missing);
    expect(success).not.toHaveBeenCalled();
    expect(ratings.getRatings(TYPE, '42')).toBeUndefined();
  });

  it.each([true, false])('#241 reconciles a rating removal with confirmed deletion set to %s', async deleted => {
    expect.assertions(3);
    const ratings = useRatingsStore();
    transport
      .mockResolvedValueOnce(Response.json([RATING], { headers: HEADERS }))
      .mockResolvedValueOnce(Response.json({ deleted: { movies: Number(deleted) }, not_found: { movies: deleted ? [] : [MOVIE] } }));
    const previous = await ratings.loadRatings(TYPE, '42');
    expect(previous?.rating).toBe(8);
    const remove = vi.spyOn(ratings, 'removeRating');
    const wrapper = shallowMount(PanelMovieStatistics, { props: { movie: FILM } });
    try {
      wrapper.getComponent({ name: 'PanelStatistics' }).vm.$emit('onScoreEdit', 0);
      await remove.mock.results[0].value;
    } finally {
      wrapper.unmount();
    }
    const next = ratings.getRatings(TYPE, '42');
    expect(transport).toHaveBeenCalledTimes(2);
    expect({ score: next?.rating, success: success.mock.calls.length }).toStrictEqual(
      expectedOutcome({
        baseline: { score: 0, success: 1 },
        target: { score: deleted ? undefined : 8, success: Number(deleted) },
      }),
    );
  });
});
