import { createPinia, disposePinia, setActivePinia } from 'pinia';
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
const grant = (token: string) => ({ access_token: token, refresh_token: token, expires: Date.now() + 3600000 });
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
    { name: 'non-array body', bad: () => Response.json({ error: 'invalid' }) },
    { name: 'malformed play', bad: () => Response.json([{ id: 2, type: 'movie' }]) },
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
    transport.mockResolvedValueOnce(Response.json({ error: 'invalid' })).mockResolvedValueOnce(page(1, 2));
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
  it('enforces the requested limit when the server omits its headers', async () => {
    expect.assertions(2);
    const store = useHistoryStore();
    transport.mockResolvedValueOnce(Response.json(Array.from({ length: 101 }, (_, index) => play(index + 1))));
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
});
