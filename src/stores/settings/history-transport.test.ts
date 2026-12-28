import { TraktApiResponseError } from '@dvcol/trakt-http-client/models';
import { HttpError } from '@dvcol/trakt-v2';
import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';

import type { Pinia } from 'pinia';

import { MOVIE, deferred } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { ProfileClients } from '~/services/trakt/profile-clients';
import { TraktService } from '~/services/trakt.service';
import { useHistoryStore } from '~/stores/data/history.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({}) }));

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
describe('history transport and cache', () => {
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
    transport.mockReset();
    localStorage.clear();
    ErrorService.clear();
  });

  const play = (id: number) => ({ id, type: 'movie', movie: MOVIE, watched_at: '2026-03-01T04:05:06Z' });
  const page = (number: number, id: number, limit = 100) =>
    Response.json([play(id)], {
      headers: {
        'X-Pagination-Page': String(number),
        'X-Pagination-Page-Count': '3',
        'X-Pagination-Limit': String(limit),
        'X-Pagination-Item-Count': '234',
      },
    });
  /** Build raw JSON so JavaScript never rounds the test IDs before the client sees them. */
  function exactPage(tokens: string[], pageNumber = 1, type: 'movie' | 'episode' = 'movie') {
    const episodePlay = {
      id: 1,
      type,
      watched_at: play(1).watched_at,
      show: { title: 'North', ids: { trakt: 31 } },
      episode: { title: 'Pilot', season: 0, number: 0, ids: { trakt: 42 } },
    };
    const row = type === 'movie' ? play(1) : episodePlay;
    const items = tokens.map(token => JSON.stringify(row).replace('"id":1', `"id":${token}`));
    return new Response(`[${items.join(',')}]`, { headers: page(pageNumber, 1).headers });
  }

  it.each(['movie', 'episode'] as const)('#192 keeps adjacent 64-bit %s play IDs across pages, overlap and reload', async type => {
    expect.assertions(7);
    const store = useHistoryStore();
    const earlier = '9007199254740992';
    const later = '9007199254740993';
    const maximum = '9223372036854775807';
    transport.mockResolvedValueOnce(exactPage([earlier, later], 1, type)).mockResolvedValueOnce(exactPage([later, maximum], 2, type));
    await store.fetchHistory();
    expect(store.history.map(row => row.id)).toStrictEqual([earlier, later]);
    const latest = type === 'movie' ? store.getMovieHistory(42) : store.getEpisodeHistory(42);
    expect(latest.value?.id).toBe(later);
    await store.fetchHistory({ page: 2 });
    expect(store.history.map(row => row.id)).toStrictEqual([earlier, later, maximum]);
    expect(latest.value?.id).toBe(maximum);
    await store.fetchHistory();
    expect(store.history.map(row => row.id)).toStrictEqual([earlier, later]);
    await store.fetchHistory({ page: 2 });
    expect(store.history.map(row => row.id)).toStrictEqual([earlier, later, maximum]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { tokens: ['9', '10'], expected: [9, 10], latest: 10 },
    { tokens: ['"9007199254740991"', '9007199254740992'], expected: [Number.MAX_SAFE_INTEGER, '9007199254740992'], latest: '9007199254740992' },
    { tokens: ['"10000000000000000"', '9999999999999999'], expected: ['10000000000000000', '9999999999999999'], latest: '10000000000000000' },
  ])('normalizes numeric and quoted IDs and compares exact ties for $tokens', async ({ tokens, expected, latest }) => {
    expect.assertions(2);
    const store = useHistoryStore();
    transport.mockResolvedValueOnce(exactPage(tokens));
    await store.fetchHistory();
    expect(store.history.map(row => row.id)).toStrictEqual(expected);
    expect(store.getMovieHistory(42).value?.id).toBe(latest);
  });

  it.each(['0', '-1', '1.5', '1e3', '1.0000000000000001', '9223372036854775808', '"0001"', '"1 "', '"0"', '"-1"', 'null', '"9007199254740993.0"'])(
    'rejects noncanonical or out-of-range ID %s before persisting the page',
    async token => {
      expect.assertions(3);
      const query = { pagination: { limit: 100 } };
      transport.mockResolvedValueOnce(exactPage([token])).mockResolvedValueOnce(page(1, 7));
      await expect(TraktService.history(query)).rejects.toThrow('Unexpected History page');
      expect((await TraktService.history(query)).data[0].id).toBe(7);
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['501', '9007199254740993'])('identifies repeated record %s in either wire representation', async token => {
    expect.assertions(1);
    transport.mockResolvedValueOnce(exactPage([token, JSON.stringify(token)]));
    await expect(TraktService.history({})).rejects.toThrow('Unexpected History page');
  });

  it.each(['42.0000000000000001', '4.2e1', '9007199254740993'])('rejects a rounded or unsafe media ID %s before caching', async id => {
    expect.assertions(3);
    const query = { pagination: { limit: 100 } };
    const invalid = JSON.stringify([play(1)]).replace('"trakt":42', `"trakt":${id}`);
    transport.mockResolvedValueOnce(new Response(invalid, { headers: page(1, 1).headers })).mockResolvedValueOnce(page(1, 7));
    await expect(TraktService.history(query)).rejects.toThrow('Unexpected History page');
    expect((await TraktService.history(query)).data[0].id).toBe(7);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('refetches a rounded legacy snapshot before exposing a play ID', async () => {
    expect.assertions(4);
    const query = { pagination: { limit: 100 } };
    const exact = '9007199254740993';
    transport.mockResolvedValueOnce(page(1, 7)).mockResolvedValueOnce(exactPage([exact]));
    await TraktService.history(query);
    const saved = await storage.local.getAll<Record<string, { value: { data: unknown[] } }>>('^trakt-profile');
    const entries = Object.entries(saved).filter(([name]) => name.includes('history:production:'));
    expect(entries).toHaveLength(1);
    const [name, entry] = entries[0];
    const rounded = { ...entry, value: { ...entry.value, data: [play(Number(exact))] } };
    await storage.local.set(name, rounded);
    expect((await TraktService.history(query)).data[0].id).toBe(exact);
    expect((await TraktService.history(query)).data[0].id).toBe(exact);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'success', finish: (gate: ReturnType<typeof deferred<Response>>) => gate.resolve(page(1, 1)) },
    { name: 'failure', finish: (gate: ReturnType<typeof deferred<Response>>) => gate.reject(new Error('stale')) },
  ])('keeps the newer cached page after a late $name', async ({ finish }) => {
    expect.assertions(5);
    const store = useHistoryStore();
    const held = deferred<Response>();
    const stop = TraktService.listen();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(page(1, 2)).mockResolvedValueOnce(page(1, 3));
    try {
      const previous = store.fetchHistory();
      await vi.advanceTimersByTimeAsync(20);
      expect(transport).toHaveBeenCalledTimes(1);
      await store.setHistoryRange({ first: '2026-03-01', last: '2026-03-02' });
      await store.setHistoryRange();
      finish(held);
      await previous;
      await vi.advanceTimersByTimeAsync(500);
      expect(store.history.map(v => v.id)).toStrictEqual([3]);
      expect(ErrorService.errors).toHaveLength(0);
      await store.fetchHistory();
      expect(store.history.map(v => v.id)).toStrictEqual([3]);
      expect(transport).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it('discards an old body that finishes parsing after the replacement request', async () => {
    expect.assertions(3);
    const store = useHistoryStore();
    const body = deferred<string>();
    const first = page(1, 1);
    const text = vi.spyOn(first, 'text').mockReturnValueOnce(body.promise);
    transport.mockResolvedValueOnce(first).mockResolvedValueOnce(page(1, 2)).mockResolvedValueOnce(page(1, 3));
    const previous = store.fetchHistory();
    await vi.advanceTimersByTimeAsync(150);
    expect(text).toHaveBeenCalledTimes(1);
    await store.setHistoryRange({ first: '2026-03-01', last: '2026-03-02' });
    await store.setHistoryRange();
    body.resolve(JSON.stringify([play(1)]));
    await previous;
    await vi.advanceTimersByTimeAsync(100);
    await store.fetchHistory();
    expect(store.history.map(v => v.id)).toStrictEqual([3]);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each([
    { name: 'page number', bad: () => page(1, 1) },
    { name: 'page size', bad: () => page(2, 2, 50) },
    { name: 'non-array body', bad: () => Response.json({ error: 'invalid' }, { headers: page(2, 2).headers }) },
    { name: 'malformed play', bad: () => Response.json([{ id: 2, type: 'movie' }], { headers: page(2, 2).headers }) },
  ])('does not cache a wrong $name and restores paging on retry', async ({ bad }) => {
    expect.assertions(6);
    const store = useHistoryStore();
    transport.mockResolvedValueOnce(page(1, 1)).mockResolvedValueOnce(bad()).mockResolvedValueOnce(page(2, 2));
    await store.fetchHistory();
    await expect(store.fetchHistory({ page: 2 })).rejects.toThrow('Unexpected History page');
    expect(store.history.map(v => v.id)).toStrictEqual([1]);
    expect(store.pagination.page).toBe(1);
    await store.fetchHistory({ page: 2 });
    expect(store.history.map(v => v.id)).toStrictEqual([1, 2]);
    await store.fetchHistory();
    await store.fetchHistory({ page: 2 });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(store.history.map(v => v.id)).toStrictEqual([1, 2]);
  });

  it('keeps the index usable after a malformed first response', async () => {
    expect.assertions(2);
    const store = useHistoryStore();
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid' }, { headers: page(1, 1).headers })).mockResolvedValueOnce(page(1, 2));
    await store.refreshHistory();
    expect(store.history).toStrictEqual([]);
    await store.fetchHistory();
    expect(store.getMovieHistory(42).value?.id).toBe(2);
  });

  it.each([false, true])('keeps the most recently requested page across two readers, newer finishes first = %s', async newerFirst => {
    expect.assertions(4);
    const other = new ProfileClients(account);
    await other.trakt.importAuthentication(grant(account));
    const query = { pagination: { limit: 100 } };
    const earlier = deferred<Response>();
    const later = deferred<void>();
    try {
      transport.mockReturnValueOnce(earlier.promise);
      const previous = TraktService.history(query);
      await vi.advanceTimersByTimeAsync(30);
      const loaded = other.history.read(query, {
        load: async () => {
          await later.promise;
          return { data: [play(2)], pagination: { page: 1, pageCount: 3, limit: 100, itemCount: 234 } };
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      const releaseEarlier = () => earlier.resolve(page(1, 1));
      const releaseLater = () => later.resolve();
      const [first, second] = newerFirst ? [releaseLater, releaseEarlier] : [releaseEarlier, releaseLater];
      first();
      await vi.advanceTimersByTimeAsync(200);
      second();
      const original = await previous;
      expect(original.data[0].id).toBe(newerFirst ? 2 : 1);
      const latest = await loaded;
      expect(latest.data[0].id).toBe(2);
      const cached = await TraktService.history(query);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(cached.data[0].id).toBe(2);
    } finally {
      other.close();
    }
  });

  it.each(['trakt', 'history'] as const)('does not republish a pending page after clearing %s', async area => {
    expect.assertions(3);
    const store = useHistoryStore();
    const held = deferred<Response>();
    transport.mockReturnValueOnce(held.promise).mockResolvedValueOnce(page(1, 2));
    const previous = store.fetchHistory();
    await vi.advanceTimersByTimeAsync(50);
    await TraktService.evict[area]();
    held.resolve(page(1, 1));
    await previous;
    expect(store.history).toStrictEqual([]);
    await store.fetchHistory();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(store.history[0].id).toBe(2);
  });

  it.each([
    { name: 'clear', replace: () => TraktService.evict.history(), expected: [] },
    { name: 'refresh', replace: () => TraktService.history({ pagination: { limit: 100 } }, true), expected: [2] },
  ])('checks the page again after a $name during final account validation', async ({ replace, expected }) => {
    expect.assertions(3);
    const store = useHistoryStore();
    transport.mockResolvedValueOnce(page(1, 1)).mockResolvedValueOnce(page(1, 2));
    await store.fetchHistory();
    store.clearState();
    const held = deferred<void>();
    let checks = 0;
    const { get } = storage.sync;
    vi.spyOn(storage.sync, 'get').mockImplementation(async <Stored>(name: string) => {
      const result = await get<Stored>(name);
      if (name === key) checks += 1;
      if (name === key && checks === 2) await held.promise;
      return result;
    });
    const previous = store.fetchHistory();
    await vi.advanceTimersByTimeAsync(50);
    expect(checks).toBe(2);
    const eviction = replace();
    await vi.advanceTimersByTimeAsync(20);
    held.resolve();
    await eviction;
    await previous;
    expect(store.history.map(row => row.id)).toStrictEqual(expected);
    await store.fetchHistory();
    expect(store.history[0].id).toBe(2);
  });
  it('enforces the requested limit when the legacy server omits its headers', async () => {
    expect.assertions(2);
    vi.stubEnv('VITE_TRAKT_V2_HISTORY', 'false');
    const store = useHistoryStore();
    transport.mockResolvedValueOnce(Response.json(Array.from({ length: 101 }, (_, index) => play(index + 1))));
    await expect(store.fetchHistory()).rejects.toThrow('Unexpected History page');
    expect(store.history).toStrictEqual([]);
  });
  it('rejects an oversized page even when all pagination headers match the query', async () => {
    expect.assertions(2);
    const store = useHistoryStore();
    const rows = Array.from({ length: 101 }, (_, index) => play(index + 1));
    transport.mockResolvedValueOnce(Response.json(rows, { headers: page(1, 1).headers }));
    await expect(store.fetchHistory()).rejects.toThrow('Unexpected History page');
    expect(store.history).toStrictEqual([]);
  });

  it.each([false, true])('retries a repeated page and keeps distinct plays after reloading page one = %s', async reload => {
    expect.assertions(4);
    const store = useHistoryStore();
    transport.mockResolvedValueOnce(page(1, 1)).mockResolvedValueOnce(page(2, 1)).mockResolvedValueOnce(page(2, 2));
    await store.fetchHistory();
    await store.refreshHistory({ page: 2 });
    expect(store.history.map(row => row.id)).toStrictEqual([1]);
    expect(store.pagination.page).toBe(1);
    await (reload ? store.fetchHistory() : Promise.resolve());
    await store.fetchHistory({ page: 2 });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(store.history.map(row => row.id)).toStrictEqual([1, 2]);
  });

  describe('#273 History page overlap', () => {
    const episode = {
      id: 1,
      watched_at: play(1).watched_at,
      type: 'episode',
      show: { title: 'North', ids: { trakt: 31 } },
      episode: { title: 'Pilot', season: 0, number: 0, ids: { trakt: 42 } },
    };
    const exact = '9007199254740993';
    const movie = { ...play(1), id: exact, action: 'watch' };
    function batch(number: number, ...rows: object[]) {
      return Response.json(rows, { headers: page(number, 1).headers });
    }
    it.each([
      { name: 'movie', first: movie, next: { ...movie, movie: { ...MOVIE, ids: { trakt: 43 } } } },
      { name: 'instant', first: movie, next: { ...movie, watched_at: '2026-03-02T04:05:06Z' } },
      { name: 'sub-millisecond instant', first: movie, next: { ...movie, watched_at: '2026-03-01T04:05:06.00001Z' } },
      { name: 'action', first: movie, next: { ...movie, action: 'scrobble' } },
      { name: 'media kind', first: movie, next: { ...episode, id: exact } },
      { name: 'episode', first: episode, next: { ...episode, episode: { ...episode.episode, ids: { trakt: 43 } } } },
      { name: 'show', first: episode, next: { ...episode, show: { ...episode.show, ids: { trakt: 32 } } } },
      { name: 'season', first: episode, next: { ...episode, episode: { ...episode.episode, season: 1 } } },
      { name: 'episode number', first: episode, next: { ...episode, episode: { ...episode.episode, number: 1 } } },
    ])('keeps the previous page when a fresh row precedes a changed $name', async ({ first, next }) => {
      expect.assertions(9);
      const store = useHistoryStore();
      transport
        .mockResolvedValueOnce(batch(1, first))
        .mockResolvedValueOnce(batch(2, play(2), next))
        .mockResolvedValueOnce(page(2, 3));
      await store.fetchHistory();
      await expect(store.fetchHistory({ page: 2 })).rejects.toThrow('Unexpected History page');
      expect(store.history.map(row => row.id)).toStrictEqual([first.id]);
      expect(store.pagination.page).toBe(1);
      expect(store.belowThreshold).toBeFalsy();
      expect(transport).toHaveBeenCalledTimes(2);
      await store.fetchHistory({ page: 2 });
      expect(store.history.map(row => row.id)).toStrictEqual([first.id, 3]);
      expect(store.pagination.page).toBe(2);
      await store.fetchHistory();
      await store.fetchHistory({ page: 2 });
      expect(store.history.map(row => row.id)).toStrictEqual([first.id, 3]);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('retains the first known action across overlapping pages, retry and reload', async () => {
      expect.assertions(10);
      const store = useHistoryStore();
      const incomplete = { ...play(1), id: exact };
      const changed = { ...movie, action: 'scrobble' };
      transport
        .mockResolvedValueOnce(batch(1, incomplete))
        .mockResolvedValueOnce(batch(2, movie, play(2)))
        .mockResolvedValueOnce(batch(3, changed, play(3)))
        .mockResolvedValueOnce(batch(3, incomplete, play(4)));
      await store.fetchHistory();
      expect(store.history[0].action).toBeUndefined();
      await store.fetchHistory({ page: 2 });
      expect(store.history[0].action).toBe('watch');
      await expect(store.fetchHistory({ page: 3 })).rejects.toThrow('Unexpected History page');
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 2]);
      expect(store.pagination.page).toBe(2);
      await store.fetchHistory({ page: 3 });
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 2, 4]);
      expect(store.history[0].action).toBe('watch');
      await store.fetchHistory();
      await store.fetchHistory({ page: 2 });
      await store.fetchHistory({ page: 3 });
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 2, 4]);
      expect(store.history[0].action).toBe('watch');
      expect(transport).toHaveBeenCalledTimes(4);
    });

    it('does not adopt an action from a page that contains a different conflicting row', async () => {
      expect.assertions(5);
      const store = useHistoryStore();
      const incomplete = { ...play(1), id: exact };
      const changed = { ...play(2), watched_at: '2026-03-02T04:05:06Z' };
      transport
        .mockResolvedValueOnce(batch(1, incomplete, play(2)))
        .mockResolvedValueOnce(batch(2, movie, play(3), changed))
        .mockResolvedValueOnce(batch(2, { ...movie, action: 'checkin' }, play(4)));
      await store.fetchHistory();
      await expect(store.fetchHistory({ page: 2 })).rejects.toThrow('Unexpected History page');
      expect(store.history[0].action).toBeUndefined();
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 2]);
      await store.fetchHistory({ page: 2 });
      expect(store.history[0].action).toBe('checkin');
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 2, 4]);
    });

    it.each(['season', 'number'])('rejects a rounded %s coordinate before comparing or caching an overlap', async field => {
      expect.assertions(6);
      const store = useHistoryStore();
      const original = { ...episode, episode: { ...episode.episode, season: 1, number: 1 } };
      const body = JSON.stringify([original, play(2)]).replace(`"${field}":1`, `"${field}":1.00000000000000001`);
      const invalid = new Response(body, { headers: page(2, 1).headers });
      transport
        .mockResolvedValueOnce(batch(1, original))
        .mockResolvedValueOnce(invalid)
        .mockResolvedValueOnce(batch(2, original, play(3)));
      await store.fetchHistory();
      await expect(store.fetchHistory({ page: 2 })).rejects.toThrow('Unexpected History page');
      expect(store.history.map(row => row.id)).toStrictEqual([1]);
      expect(store.pagination.page).toBe(1);
      await store.fetchHistory();
      await store.fetchHistory({ page: 2 });
      expect(store.history.map(row => row.id)).toStrictEqual([1, 3]);
      expect(store.pagination.page).toBe(2);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('refetches an older cached page that contradicts an earlier viewing', async () => {
      expect.assertions(5);
      const store = useHistoryStore();
      transport
        .mockResolvedValueOnce(batch(2, { ...episode, id: exact }, play(2)))
        .mockResolvedValueOnce(batch(1, movie))
        .mockResolvedValueOnce(page(2, 3));
      const cached = await TraktService.history({ pagination: { page: 2, limit: 100 } });
      expect(cached.data[0].type).toBe('episode');
      await store.fetchHistory();
      await store.fetchHistory({ page: 2 });
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 3]);
      expect(store.history[0].type).toBe('movie');
      await store.fetchHistory();
      await store.fetchHistory({ page: 2 });
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 3]);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('accepts a matching instant with a different offset and updated title on the third page', async () => {
      expect.assertions(4);
      const store = useHistoryStore();
      const first = { ...movie, watched_at: '2026-03-01T04:05:06.12345Z' };
      const repeated = { ...first, watched_at: '2026-03-01T05:05:06.1234500+01:00', movie: { ...MOVIE, title: 'Updated title' } };
      transport
        .mockResolvedValueOnce(batch(1, first))
        .mockResolvedValueOnce(page(2, 2))
        .mockResolvedValueOnce(batch(3, repeated, play(3)));
      await store.fetchHistory();
      await store.fetchHistory({ page: 2 });
      await store.fetchHistory({ page: 3 });
      expect(store.history.map(row => row.id)).toStrictEqual([exact, 2, 3]);
      expect(store.getMovieHistory(42).value?.id).toBe(exact);
      expect(store.pagination.page).toBe(3);
      expect(transport).toHaveBeenCalledTimes(3);
    });
  });

  describe('opt-in v2 History', () => {
    const query = { pagination: { page: 1, limit: 100 } };
    const path = '/users/me/history/';
    const paths = () => transport.mock.calls.map(([url]) => new URL(String(url)).pathname);
    const rejected = () => Response.json({}, { status: 401 });
    beforeEach(() => {
      vi.stubEnv('VITE_TRAKT_V2_ACTIVITY', 'false');
      vi.stubEnv('VITE_TRAKT_V2_CALENDAR', 'false');
      vi.stubEnv('VITE_TRAKT_V2_WATCHING', 'false');
      vi.stubEnv('VITE_TRAKT_V2_HISTORY', 'true');
    });

    it('sends the captured full feed with exact bounds, page and detail level only once', async () => {
      expect.assertions(7);
      const bounds = { start_at: '2026-03-01T04:05:06.789Z', end_at: '2026-03-31T23:59:59.999Z' };
      const input = { ...bounds, pagination: { page: 2, limit: 100 }, extended: 'full' as const };
      transport.mockResolvedValueOnce(exactPage(['9007199254740993'], 2));
      const pending = TraktService.history(input);
      input.start_at = bounds.end_at;
      input.pagination.page = 3;
      const result = await pending;
      expect(paths()).toStrictEqual([path]);
      const [url, options] = transport.mock.calls[0];
      expect(new URL(String(url)).origin).toBe('https://api.trakt.tv');
      expect(Object.fromEntries(new URL(String(url)).searchParams)).toStrictEqual({ ...bounds, page: '2', limit: '100', extended: 'full' });
      expect(new Headers(options?.headers).get('authorization')).toBe('Bearer first');
      expect(options?.redirect).toBe('error');
      expect(result.pagination).toStrictEqual({ page: 2, pageCount: 3, limit: 100, itemCount: 234 });
      expect(result.data[0].id).toBe('9007199254740993');
    });

    it.each(['disabled', 'legacy', 'staging', 'filtered'] as const)('keeps %s reads on their original route', async mode => {
      expect.assertions(2);
      const configure = {
        disabled: async () => vi.stubEnv('VITE_TRAKT_V2_HISTORY', 'false'),
        staging: async () => vi.spyOn(TraktService, 'isStaging', 'get').mockReturnValue(true),
        legacy: async () =>
          useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'legacy', expires: Date.now() + 3600000 } }),
        filtered: async () => undefined,
      };
      await configure[mode]();
      const filter = mode === 'filtered' ? { type: 'movies' as const, id: '42' } : {};
      transport.mockResolvedValueOnce(Response.json({}, { status: 503 }));
      await expect(TraktService.history({ ...query, ...filter })).rejects.toBeInstanceOf(TraktApiResponseError);
      expect(paths()).toStrictEqual([mode === 'filtered' ? '/sync/history/movies/42' : '/sync/history']);
    });

    it.each(['true', 'false'])('reads the same valid page after changing clients from v2=%s without spending a refresh', async active => {
      expect.assertions(4);
      const renew = vi.spyOn(TraktService, 'renewGrant');
      vi.stubEnv('VITE_TRAKT_V2_HISTORY', active);
      transport.mockResolvedValueOnce(exactPage(['9007199254740993']));
      const saved = await TraktService.history(query);
      expect(saved.data[0].id).toBe('9007199254740993');
      vi.stubEnv('VITE_TRAKT_V2_HISTORY', active === 'true' ? 'false' : 'true');
      vi.setSystemTime(Date.now() + 43200000);
      await expect(TraktService.history(query)).resolves.toStrictEqual(saved);
      expect(renew).not.toHaveBeenCalled();
      expect(paths()).toStrictEqual([active === 'true' ? path : '/sync/history']);
    });

    it.each([
      ['Page', '2'],
      ['Page', '0'],
      ['Page', '1.0000000000000001'],
      ['Page-Count', '00'],
      ['Page-Count', ''],
      ['Item-Count', '-1'],
      ['Limit', '10'],
      ['Limit', '1e2'],
      ['Page-Count', '9007199254740992'],
    ])('does not save a malformed %s header of "%s"', async (field, value) => {
      expect.assertions(3);
      const invalid = page(1, 1);
      invalid.headers.set(`X-Pagination-${field}`, value);
      transport.mockResolvedValueOnce(invalid).mockResolvedValueOnce(page(1, 2));
      await expect(TraktService.history(query)).rejects.toThrow(/Invalid Trakt pagination|Unexpected History page/u);
      expect((await TraktService.history(query)).data[0].id).toBe(2);
      expect(paths()).toStrictEqual([path, path]);
    });

    it.each([
      { name: 'incomplete headers', error: 'Invalid Trakt pagination', response: () => Response.json([], { headers: { 'X-Pagination-Page': '1' } }) },
      { name: 'missing headers', error: 'Invalid Trakt pagination', response: () => Response.json([]) },
      { name: 'empty body', error: 'Unexpected Trakt history status', response: () => new Response(null, { status: 204 }) },
      { name: 'a provider failure', error: HttpError, response: () => Response.json({}, { status: 503 }) },
      { name: 'invalid JSON', error: SyntaxError, response: () => new Response('[') },
    ])('leaves a good snapshot intact after $name without v1 replay', async ({ response, error }) => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(page(1, 1)).mockResolvedValueOnce(response());
      const saved = await TraktService.history(query);
      await expect(TraktService.history(query, true)).rejects.toThrow(error);
      await expect(TraktService.history(query)).resolves.toStrictEqual(saved);
      expect(paths()).toStrictEqual([path, path]);
    });

    it.each(['Page', 'Page-Count', 'Item-Count', 'Limit'])('keeps the previous page when X-Pagination-%s is absent', async field => {
      expect.assertions(3);
      const invalid = page(1, 55);
      invalid.headers.delete(`X-Pagination-${field}`);
      transport.mockResolvedValueOnce(page(1, 1)).mockResolvedValueOnce(invalid);
      const saved = await TraktService.history(query);
      await expect(TraktService.history(query, true)).rejects.toThrow('Invalid Trakt pagination');
      await expect(TraktService.history(query)).resolves.toStrictEqual(saved);
      expect(paths()).toStrictEqual([path, path]);
    });

    it('bypasses the browser cache for the initial GET, forced refresh and retry', async () => {
      expect.assertions(5);
      const cache: RequestCache[] = [];
      const responses = [page(1, 1), rejected(), page(1, 2)];
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        cache.push(request.cache);
        const next = responses.shift();
        if (!next) throw new Error('Unexpected request');
        return next;
      });
      expect((await TraktService.history(query)).data[0].id).toBe(1);
      expect((await TraktService.history(query, true)).data[0].id).toBe(2);
      expect((await TraktService.history(query)).data[0].id).toBe(2);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(cache).toStrictEqual(['no-store', 'no-store', 'no-store']);
    });

    it.each([
      {
        cause: 'unavailable',
        fail: async () => Response.json({ detail: 'unavailable' }, { status: 503 }),
        message: 'Trakt History returned HTTP 503',
      },
      {
        cause: 'offline',
        fail: async () => {
          throw new TypeError('Network unavailable');
        },
        message: 'Trakt History request failed',
      },
    ])('reports one $cause History request and preserves the original failure', async ({ fail, message }) => {
      expect.assertions(4);
      const stop = TraktService.listen();
      try {
        transport.mockImplementationOnce(fail);
        await expect(TraktService.history(query)).rejects.toThrow(/503|Network unavailable/u);
        expect(ErrorService.errors).toHaveLength(1);
        expect(ErrorService.lastError.error).toStrictEqual(new Error(message));
        expect(paths()).toStrictEqual([path]);
      } finally {
        stop();
      }
    });

    it('restores a warm session with a single renewal and one GET', async () => {
      expect.assertions(4);
      vi.setSystemTime(Date.now() + 43200000);
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockResolvedValueOnce(page(1, 1));
      expect((await TraktService.history(query)).data[0].id).toBe(1);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(paths()).toStrictEqual([path]);
      expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer renewed');
    });

    it.each([true, false])('shares one rotation allowance with cache reconciliation when expired=%s', async expired => {
      expect.assertions(5);
      vi.setSystemTime(Date.now() + (expired ? 43200000 : 0));
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockImplementation(async () => rejected());
      await expect(TraktService.history(query)).rejects.toBeInstanceOf(HttpError);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(paths()).toStrictEqual(expired ? [path] : [path, path]);
      expect(useAuthSettingsStore().recovery).toBe('retry');
      expect(ErrorService.errors).toHaveLength(0);
    });

    it('adopts a replacement from another view before sending, preserving a retry for an actual 401', async () => {
      expect.assertions(4);
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      await storage.sync.set(key, { trakt: grant('replacement') });
      transport.mockResolvedValueOnce(rejected()).mockResolvedValueOnce(page(1, 5));
      expect((await TraktService.history(query)).data[0].id).toBe(5);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(paths()).toStrictEqual([path, path]);
      expect(transport.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toStrictEqual([
        'Bearer replacement',
        'Bearer renewed',
      ]);
    });

    it('keeps the active view and the original History session distinct through retry', async () => {
      expect.assertions(4);
      const view = createPinia();
      const session = useAuthSettingsStore();
      vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockResolvedValueOnce(rejected()).mockResolvedValueOnce(page(1, 5));
      const pending = TraktService.history(query);
      setActivePinia(view);
      try {
        expect((await pending).data[0].id).toBe(5);
        expect(getActivePinia()).toBe(view);
        expect(session.auth?.trakt?.access_token).toBe('renewed');
        expect(useAuthSettingsStore().isAuthenticated).toBeFalsy();
      } finally {
        setActivePinia(pinia);
        disposePinia(view);
      }
    });
  });
});
