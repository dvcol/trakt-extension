import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { useHistoryStore } from './history.store';

import { pickedDays } from '~/models/history-range.model';
import { deferred } from '~/regression/fixtures';
import { storage } from '~/utils/browser/browser-storage.utils';

const { history } = vi.hoisted(() => ({ history: vi.fn() }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { history } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn(), message: { error: vi.fn() } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user: ref('viewer'), isAuthenticated: ref(true) }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));

describe('history date selection', () => {
  let pinia: Pinia;
  const days = { first: '2026-12-11', last: '2026-12-16' };
  const open = async () => {
    const store = useHistoryStore();
    await store.initHistoryStore();
    return store;
  };
  const reopen = () => {
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    return open();
  };
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.stubEnv('TZ', 'Europe/Paris');
    history.mockResolvedValue({ data: [] });
  });
  afterEach(() => {
    disposePinia(pinia);
    localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it.each([
    ['Europe/Paris', '2026-03-29', '2026-03-28T23:00:00.000Z', '2026-03-29T21:59:59.999Z'],
    ['Europe/Paris', '2026-10-25', '2026-10-24T22:00:00.000Z', '2026-10-25T22:59:59.999Z'],
    ['America/Los_Angeles', '2026-03-08', '2026-03-08T08:00:00.000Z', '2026-03-09T06:59:59.999Z'],
    ['Pacific/Kiritimati', '2028-02-29', '2028-02-28T10:00:00.000Z', '2028-02-29T09:59:59.999Z'],
  ])('includes one complete day in %s on %s', async (zone, day, start, end) => {
    expect.assertions(3);
    vi.stubEnv('TZ', zone);
    const store = await open();
    await store.setHistoryRange({ first: day, last: day });
    expect(store.historyStart?.toISOString()).toBe(start);
    expect(store.historyEnd?.toISOString()).toBe(end);
    expect(history).toHaveBeenCalledWith(expect.objectContaining({ start_at: start, end_at: end }), false, expect.any(AbortSignal), new Map());
  });

  it('uses the entire last day on every page and clears saved bounds', async () => {
    expect.assertions(6);
    const store = await open();
    await store.setHistoryRange(pickedDays(new Date(2026, 11, 11, 9), new Date(2026, 11, 16, 0)));
    await store.fetchHistory({ page: 2 });
    const dates = { start_at: '2026-12-10T23:00:00.000Z', end_at: '2026-12-16T22:59:59.999Z' };
    expect(history).toHaveBeenNthCalledWith(1, expect.objectContaining(dates), false, expect.any(AbortSignal), new Map());
    expect(history).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ ...dates, pagination: expect.objectContaining({ page: 2 }) }),
      false,
      expect.any(AbortSignal),
      new Map(),
    );
    await expect(storage.local.get('data.history')).resolves.toMatchObject({
      historyDays: days,
      historyStart: Date.parse(dates.start_at),
      historyEnd: Date.parse(dates.end_at),
    });
    await store.setHistoryRange();
    expect(history).toHaveBeenLastCalledWith(
      expect.objectContaining({ start_at: undefined, end_at: undefined }),
      false,
      expect.any(AbortSignal),
      new Map(),
    );
    const next = await reopen();
    expect(next.historyStart).toBeUndefined();
    expect(next.historyEnd).toBeUndefined();
  });

  it.each([true, false])('keeps the dates after travel with restart = %s', async restart => {
    expect.assertions(3);
    const store = await open();
    await store.setHistoryRange(days);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const next = restart ? await reopen() : store;
    await next.fetchHistory(restart ? {} : { page: 2 });
    expect(next.historyStart?.toISOString()).toBe('2026-12-11T08:00:00.000Z');
    expect(next.historyEnd?.toISOString()).toBe('2026-12-17T07:59:59.999Z');
    expect(history).toHaveBeenLastCalledWith(
      expect.objectContaining({
        start_at: next.historyStart?.toISOString(),
        end_at: next.historyEnd?.toISOString(),
        pagination: expect.objectContaining({ page: undefined }),
      }),
      false,
      expect.any(AbortSignal),
      new Map(),
    );
  });

  it.each([
    {
      order: 'before',
      until: async (gate: ReturnType<typeof deferred<never>>, reconnect: () => void) => {
        gate.reject(new Error('offline'));
        await vi.advanceTimersByTimeAsync(1);
        reconnect();
      },
    },
    {
      order: 'after',
      until: async (gate: ReturnType<typeof deferred<never>>, reconnect: () => void) => {
        reconnect();
        gate.reject(new Error('offline'));
        await vi.advanceTimersByTimeAsync(1);
      },
    },
  ])('recomputes day boundaries when an offline preload fails $order reconnect', async ({ until }) => {
    expect.assertions(4);
    vi.useFakeTimers();
    const day = '2026-03-08';
    await storage.local.set('data.history', { historyDays: { first: day, last: day }, init: true });
    const held = deferred<never>();
    history.mockReturnValueOnce(held.promise);
    const store = await open();
    expect(history.mock.calls[0][0]).toMatchObject({ start_at: '2026-03-07T23:00:00.000Z' });
    await until(held, () => {
      vi.stubEnv('TZ', 'America/Los_Angeles');
      window.dispatchEvent(new Event('online'));
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(history).toHaveBeenCalledTimes(2);
    expect(history.mock.calls[1][0]).toMatchObject({ start_at: '2026-03-08T08:00:00.000Z', end_at: '2026-03-09T06:59:59.999Z' });
    expect(store.historyStart?.toISOString()).toBe('2026-03-08T08:00:00.000Z');
  });

  it.each([
    { action: 'changes', selection: days, start: '2026-12-10T23:00:00.000Z', end: '2026-12-16T22:59:59.999Z' },
    { action: 'clears', selection: undefined, start: undefined, end: undefined },
  ])('restores a filter the viewer $action offline after reconnecting', async ({ selection, start, end }) => {
    expect.assertions(5);
    vi.useFakeTimers();
    const store = await open();
    await store.setHistoryRange({ first: '2026-01-02', last: '2026-01-07' });
    history.mockRejectedValueOnce(new Error('offline'));
    await expect(store.setHistoryRange(selection)).rejects.toThrow('offline');
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect(history).toHaveBeenCalledTimes(3);
    expect(history.mock.calls[2][0]).toMatchObject({ start_at: start, end_at: end });
    const next = await reopen();
    expect(next.historyStart?.toISOString()).toBe(start);
    expect(next.historyEnd?.toISOString()).toBe(end);
  });

  it('remembers the new filter if a different local zone is active before the first failure', async () => {
    expect.assertions(4);
    vi.useFakeTimers();
    const store = await open();
    await store.setHistoryRange({ first: '2026-01-02', last: '2026-01-07' });
    const held = deferred<never>();
    history.mockReturnValueOnce(held.promise);
    const selected = store.setHistoryRange(days);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    window.dispatchEvent(new Event('online'));
    held.reject(new Error('offline'));
    await selected;
    expect(history).toHaveBeenCalledTimes(3);
    expect(store.historyStart?.toISOString()).toBe('2026-12-11T08:00:00.000Z');
    const next = await reopen();
    expect(next.historyStart?.toISOString()).toBe('2026-12-11T08:00:00.000Z');
    expect(next.historyEnd?.toISOString()).toBe('2026-12-17T07:59:59.999Z');
  });

  it('preserves explicit instants on an automatic retry even if the caller changes its dates', async () => {
    expect.assertions(3);
    vi.useFakeTimers();
    const store = await open();
    const start = new Date('2026-12-09T15:22:11Z');
    const end = new Date('2026-12-16T06:10:02Z');
    history.mockRejectedValueOnce(new Error('offline'));
    await expect(store.fetchHistory({ start, end, limit: 50 })).rejects.toThrow('offline');
    vi.stubEnv('TZ', 'Asia/Tokyo');
    start.setFullYear(2000);
    end.setFullYear(2010);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect(history).toHaveBeenCalledTimes(2);
    expect(history.mock.calls[1][0]).toStrictEqual(history.mock.calls[0][0]);
  });

  it('upgrades a pair of earlier midnight values, including the epoch', async () => {
    expect.assertions(2);
    vi.stubEnv('TZ', 'UTC');
    await storage.local.set('data.history', { historyStart: 0, historyEnd: 86400000 });
    const store = await open();
    expect(store.historyStart?.getTime()).toBe(0);
    expect(store.historyEnd?.toISOString()).toBe('1970-01-02T23:59:59.999Z');
  });

  it.each([
    ['2026-12-09T15:22:11Z', '2026-12-16T06:10:02Z'],
    ['2026-12-08T23:00:00Z', '2026-12-16T06:10:02Z'],
    ['2026-12-09T15:22:11Z', '2026-12-15T23:00:00Z'],
  ])('preserves legacy timed bounds %s through %s', async (from, to) => {
    expect.assertions(2);
    await storage.local.set('data.history', { historyStart: Date.parse(from), historyEnd: Date.parse(to) });
    const next = await open();
    expect(next.historyStart).toStrictEqual(new Date(from));
    expect(next.historyEnd).toStrictEqual(new Date(to));
  });

  it('preserves exact timestamp filters when restored in another zone', async () => {
    expect.assertions(2);
    const store = await open();
    const start = new Date('2026-12-09T15:22:11Z');
    const end = new Date('2026-12-16T06:10:02Z');
    await store.setHistoryRange({ start, end });
    vi.stubEnv('TZ', 'Asia/Tokyo');
    const next = await reopen();
    expect(next.historyStart).toStrictEqual(start);
    expect(next.historyEnd).toStrictEqual(end);
  });

  it.each([
    { historyStart: 5, historyEnd: 4 },
    { historyStart: 2 },
    { historyStart: 'abc', historyEnd: 3 },
    { historyStart: 0, historyEnd: 9e15 },
    { historyStart: 0, historyEnd: 5, historyDays: { first: '2026-02-29', last: '2026-03-01' } },
    { historyDays: { first: days.last, last: days.first } },
    { historyDays: 'instant', historyEnd: 'invalid' },
    { historyDays: null },
  ])('ignores a malformed saved range %#', async saved => {
    expect.assertions(3);
    await storage.local.set('data.history', saved);
    const store = await open();
    await store.fetchHistory();
    expect(store.historyStart).toBeUndefined();
    expect(store.historyEnd).toBeUndefined();
    expect(history).toHaveBeenCalledWith(
      expect.objectContaining({ start_at: undefined, end_at: undefined }),
      false,
      expect.any(AbortSignal),
      new Map(),
    );
  });
});
