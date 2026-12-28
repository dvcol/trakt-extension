import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { nextTick, ref } from 'vue';

import { useWatchingStore } from './watching.store';

const { play, stop, read, notify, failure } = vi.hoisted(() => ({ play: vi.fn(), stop: vi.fn(), read: vi.fn(), notify: vi.fn(), failure: vi.fn() }));
const user = ref('first');
const isAuthenticated = ref(true);

vi.mock('~/services/trakt.service', () => ({
  TraktService: { checkin: { lifetime: () => new AbortController().signal, checkin: play, cancel: stop, watching: read } },
}));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success: notify } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: async () => ({ polling: 0 }), set: vi.fn() } } }));

const movie = (id = 42) => ({ movie: { ids: { trakt: id } } });
const current = {
  type: 'movie',
  movie: { ...movie().movie, title: 'Moonrise' },
  action: 'checkin',
  started_at: '2026-03-16T12:00:00Z',
  expires_at: '2026-03-16T13:00:00Z',
} as const;

describe('watching commands', () => {
  let pinia: Pinia;
  let store: ReturnType<typeof useWatchingStore>;
  beforeEach(async () => {
    user.value = 'first';
    isAuthenticated.value = true;
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-16T12:04:00Z'));
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    play.mockResolvedValue(undefined);
    stop.mockResolvedValue(new Response(null, { status: 204 }));
    read.mockResolvedValue(undefined);
    store = useWatchingStore();
    await store.initWatchingStore();
  });
  afterEach(() => {
    store.destroyWatchingStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe.each([
    { action: 'checkin', write: play, repeat: () => store.checkin(movie()), opposite: () => store.cancel() },
    { action: 'cancel_checkin', write: stop, repeat: () => store.cancel(), opposite: () => store.checkin(movie()) },
  ])('$action', ({ action, write, repeat, opposite }) => {
    it('#237 shares the outcome until the last read completes and refuses competing writes', async () => {
      expect.assertions(10);
      const request = Promise.withResolvers<void>();
      const refresh = Promise.withResolvers<void>();
      write.mockReturnValueOnce(request.promise);
      read.mockReturnValueOnce(refresh.promise);
      const first = repeat();
      const other = repeat();
      await expect(opposite()).resolves.toBeFalsy();
      expect(write).toHaveBeenCalledTimes(1);
      expect(store.loading).toBeTruthy();
      request.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(store.loading).toBeTruthy();
      const duringRefresh = repeat();
      await expect(opposite()).resolves.toBeFalsy();
      refresh.resolve();
      await expect(Promise.all([first, other, duringRefresh])).resolves.toStrictEqual([true, true, true]);
      expect(store.loading).toBeFalsy();
      expect(notify).toHaveBeenCalledExactlyOnceWith(`${action}_success`);
      expect(play.mock.calls.length + stop.mock.calls.length).toBe(1);
    });

    it.each([false, true])('#238 preserves the write error when a read also fails = %s', async readFails => {
      expect.assertions(7);
      const original = new Error('write refused');
      write.mockRejectedValueOnce(original);
      read.mockImplementationOnce(async () => {
        if (readFails) throw new Error('read offline');
      });
      const outcomes = await Promise.allSettled([repeat(), repeat()]);
      expect(outcomes).toStrictEqual([
        { status: 'rejected', reason: original },
        { status: 'rejected', reason: original },
      ]);
      expect(write).toHaveBeenCalledTimes(1);
      expect(failure).toHaveBeenCalledExactlyOnceWith(`${action}_failed`, original);
      expect(notify).not.toHaveBeenCalled();
      expect(store.stale).toBe(readFails);
      expect(store.loading).toBeFalsy();
      expect(read).toHaveBeenCalledTimes(1);
    });

    it.each([
      { mode: 'manual', refresh: () => store.fetchWatching() },
      {
        mode: 'reconnect',
        refresh: async () => {
          window.dispatchEvent(new Event('online'));
          await vi.advanceTimersByTimeAsync(1);
        },
      },
    ])('#238 reconciles only by GET on $mode after acknowledgement', async ({ refresh }) => {
      expect.assertions(10);
      store.watching = current;
      read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(current);
      await expect(repeat()).resolves.toBeTruthy();
      expect(store.stale).toBeTruthy();
      expect(store.watching).toBeUndefined();
      await expect(repeat()).resolves.toBeFalsy();
      await expect(opposite()).resolves.toBeFalsy();
      expect(failure).not.toHaveBeenCalled();
      await refresh();
      expect(store.watching).toStrictEqual(current);
      expect(store.stale).toBeFalsy();
      expect(read).toHaveBeenCalledTimes(2);
      expect(play.mock.calls.length + stop.mock.calls.length).toBe(1);
    });

    it('#237 ignores old completions without affecting the next viewer', async () => {
      expect.assertions(8);
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      write.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const old = repeat();
      await nextTick();
      user.value = 'second';
      await nextTick();
      expect(store.loading).toBeFalsy();
      const fresh = repeat();
      first.resolve();
      await expect(old).resolves.toBeFalsy();
      expect(notify).not.toHaveBeenCalled();
      expect(store.loading).toBeTruthy();
      second.resolve();
      await expect(fresh).resolves.toBeTruthy();
      expect(store.loading).toBeFalsy();
      expect(read.mock.calls.map(([id]) => id)).toStrictEqual(['second', 'second']);
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        mode: 'switch twice',
        leave: () => {
          user.value = 'second';
          user.value = 'first';
        },
      },
      {
        mode: 'logout',
        leave: () => {
          isAuthenticated.value = false;
        },
      },
      { mode: 'destroy', leave: () => store.destroyWatchingStore() },
    ])('#237 abandons queued work on $mode', async ({ leave }) => {
      expect.assertions(4);
      const task = repeat();
      leave();
      await expect(task).resolves.toBeFalsy();
      expect(write).not.toHaveBeenCalled();
      expect(store.loading).toBeFalsy();
      expect(notify).not.toHaveBeenCalled();
    });

    it('#238 retries once when connectivity returns during the failing read', async () => {
      expect.assertions(7);
      window.dispatchEvent(new Event('offline'));
      const delayed = Promise.withResolvers<never>();
      const retry = Promise.withResolvers<typeof current>();
      read.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(retry.promise);
      const done = repeat();
      await vi.advanceTimersByTimeAsync(1);
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
      delayed.reject(new Error('offline'));
      await vi.advanceTimersByTimeAsync(1);
      expect(store.loading).toBeTruthy();
      const duplicate = repeat();
      retry.resolve(current);
      await expect(duplicate).resolves.toBeTruthy();
      await expect(done).resolves.toBeTruthy();
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(store.watching).toStrictEqual(current);
      expect(store.stale).toBeFalsy();
      expect(write).toHaveBeenCalledTimes(1);
    });

    it('#238 cancels a pre-write read instead of treating it as confirmation', async () => {
      expect.assertions(5);
      const slow = Promise.withResolvers<undefined>();
      read.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(current);
      const old = store.fetchWatching();
      await expect(repeat()).resolves.toBeTruthy();
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[0][2].aborted).toBeTruthy();
      slow.resolve(undefined);
      await old;
      expect(store.watching).toStrictEqual(current);
      expect(store.stale).toBeFalsy();
    });

    it('#238 releases the write and leaves a read-only retry on a stalled follow-up', async () => {
      expect.assertions(5);
      const readBack = Promise.withResolvers<undefined>();
      read.mockReturnValueOnce(readBack.promise);
      const result = repeat();
      await vi.advanceTimersByTimeAsync(15001);
      await expect(result).resolves.toBeTruthy();
      expect(store.stale).toBeTruthy();
      expect(store.loading).toBeFalsy();
      readBack.resolve(undefined);
      await store.fetchWatching();
      expect(store.stale).toBeFalsy();
      expect(write).toHaveBeenCalledTimes(1);
    });
  });

  it('#237 compares the original request including type, replacement choice and optional fields', async () => {
    expect.assertions(6);
    const first = Promise.withResolvers<void>();
    play.mockReturnValueOnce(first.promise);
    const input = { ...movie(), message: 'first' };
    const result = store.checkin(input, false);
    input.movie.ids.trakt = 8;
    const same = store.checkin({ message: 'first', ...movie() }, false);
    await expect(store.checkin(input, false)).resolves.toBeFalsy();
    await expect(store.checkin({ ...movie(), message: 'other' }, false)).resolves.toBeFalsy();
    await expect(store.checkin({ ...movie(), message: 'first' }, true)).resolves.toBeFalsy();
    await expect(store.checkin({ episode: { ids: { trakt: 42 } }, message: 'first' }, false)).resolves.toBeFalsy();
    first.resolve();
    await expect(Promise.all([result, same])).resolves.toStrictEqual([true, true]);
    expect(play).toHaveBeenCalledExactlyOnceWith({ ...movie(), message: 'first' }, expect.objectContaining({ account: 'first' }));
  });
});
