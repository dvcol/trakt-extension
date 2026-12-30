import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { activityStorage } from './activity-storage';
import { useActivityStore } from './activity.store';

const { activity, read, write, evict, fetchSettings } = vi.hoisted(() => ({
  activity: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  fetchSettings: vi.fn(),
  evict: {
    progress: { all: vi.fn(), show: vi.fn(), movie: vi.fn() },
    collection: { all: vi.fn(), show: vi.fn(), movie: vi.fn() },
    history: vi.fn(),
    calendar: vi.fn(),
    watchlist: vi.fn(),
    stats: vi.fn(),
    settings: vi.fn(),
    ratings: vi.fn(),
    favorites: vi.fn(),
    lists: vi.fn(),
  },
}));
const user = ref('first');
const isAuthenticated = ref(true);

vi.mock('~/services/trakt.service', () => ({ TraktService: { activity, evict } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/settings/user.store', () => ({ useUserSettingsStore: () => ({ fetchUserSettings: fetchSettings }) }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: read, set: write } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

const before = '2026-12-27T23:59:58Z';
const after = '2026-12-28T00:00:02Z';
const previous = { all: before, recommendations: { updated_at: before }, shows: { hidden_at: before } };
const updated = { all: after, shows: { hidden_at: before, dropped_at: after }, episodes: { watched_at: after } };

async function restore(first: unknown = previous) {
  read.mockResolvedValue({ activity: { first, second: { all: before } }, polling: 0 });
  const store = useActivityStore();
  await store.restoreState();
  return store;
}

async function refresh(snapshot: unknown) {
  activity.mockResolvedValueOnce(snapshot);
  const applied = useActivityStore().fetchActivity();
  await vi.advanceTimersByTimeAsync(300);
  await applied;
}

describe('#261 activity snapshots across client versions', () => {
  let pinia: Pinia;

  beforeEach(() => {
    user.value = 'first';
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
    write.mockResolvedValue(undefined);
    fetchSettings.mockResolvedValue(undefined);
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('#471 discards an expired reply before notifying list readers or invalidating caches', async () => {
    expect.assertions(7);
    const store = await restore();
    const held = Promise.withResolvers<unknown>();
    activity.mockReturnValueOnce(held.promise);
    const expired = store.fetchActivity();
    vi.setSystemTime(Date.now() + 20000);
    held.resolve({ ...previous, movies: { watchlisted_at: after }, account: { settings_at: after } });
    await expect(expired).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(store.activity.first).toStrictEqual(previous);
    expect(store.listChanges).toBeUndefined();
    expect(evict.watchlist).not.toHaveBeenCalled();
    expect(evict.calendar).not.toHaveBeenCalled();
    expect(fetchSettings).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('updates and saves one profile when a legacy group disappears and a watch appears', async () => {
    expect.assertions(7);
    const store = await restore();
    await refresh(updated);
    expect(store.activity.first).toStrictEqual(updated);
    expect(store.activity.second).toStrictEqual({ all: before });
    expect(store.evicted).toMatchObject({ history: true, calendar: true, progress: true, watchlist: false });
    expect(evict.calendar).toHaveBeenCalledTimes(1);
    expect(evict.history).toHaveBeenCalledTimes(1);
    expect(evict.progress.show).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('data.activity', { activity: { first: updated, second: { all: before } }, polling: 0 });
  });

  it('recognizes a newly added timestamp in an existing group even if all has not advanced', async () => {
    expect.assertions(4);
    await restore({ all: before, movies: { rated_at: before } });
    await refresh({ all: before, movies: { rated_at: before, watched_at: after } });
    expect(evict.progress.movie).toHaveBeenCalledTimes(1);
    expect(evict.history).toHaveBeenCalledTimes(1);
    expect(evict.calendar).toHaveBeenCalledTimes(1);
    expect(evict.ratings).not.toHaveBeenCalled();
  });

  it('marks each History change while the first refresh is still pending', async () => {
    expect.assertions(3);
    const store = await restore();
    await refresh(updated);
    expect(store.historyRevision).toBe(1);
    await refresh(previous);
    await refresh(previous);
    expect(store.evicted.history).toBeTruthy();
    expect(store.historyRevision).toBe(2);
  });

  it('handles a rollback and removes stale timestamps once', async () => {
    expect.assertions(4);
    await restore(updated);
    await refresh(previous);
    await refresh(previous);
    expect(evict.calendar).toHaveBeenCalledTimes(1);
    expect(evict.history).toHaveBeenCalledTimes(1);
    expect(evict.stats).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('ignores equivalent instants, nulls and unused group changes', async () => {
    expect.assertions(3);
    const store = await restore({ all: before, movies: { watched_at: before } });
    await refresh({ all: after, recommendations: { updated_at: after }, movies: { watched_at: '2026-12-28T00:59:58+01:00', rated_at: null } });
    expect(store.evicted.history).toBeFalsy();
    expect(evict.calendar).not.toHaveBeenCalled();
    expect(evict.stats).not.toHaveBeenCalled();
  });

  it('coalesces overlapping history, watchlist, collection, account and ratings changes', async () => {
    expect.assertions(6);
    await restore({ all: before });
    await refresh({
      all: after,
      account: { settings_at: after },
      movies: { watched_at: after, watchlisted_at: after, collected_at: after },
      episodes: { watched_at: after, rated_at: after, collected_at: after },
      favorites: { updated_at: after },
      lists: { updated_at: after },
    });
    const counts = [evict.progress.all, evict.collection.all, evict.watchlist, evict.favorites, evict.lists, evict.settings, evict.ratings].map(
      action => action.mock.calls.length,
    );
    expect(counts).toStrictEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(
      [evict.collection.show, evict.collection.movie, evict.progress.movie, evict.progress.show].map(action => action.mock.calls.length),
    ).toStrictEqual([0, 0, 0, 0]);
    expect(evict.history).toHaveBeenCalledTimes(1);
    expect(evict.calendar).toHaveBeenCalledTimes(1);
    expect(evict.stats).toHaveBeenCalledTimes(1);
    expect(fetchSettings).toHaveBeenCalledTimes(1);
  });

  it.each([{ all: 'yesterday' }, { all: after, movies: { watched_at: '2026-02-31T12:15:00Z' } }, { all: after, episodes: [before] }, null])(
    'rejects malformed live data %o before mutating the store',
    async data => {
      expect.assertions(4);
      const store = await restore();
      activity.mockResolvedValueOnce(data);
      await expect(store.fetchActivity()).rejects.toMatchObject({ name: 'ZodError' });
      expect(store.activity.first).toStrictEqual(previous);
      expect(evict.calendar).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );

  it('drops a corrupt cached snapshot without losing the other profile or the polling setting', async () => {
    expect.assertions(3);
    const store = await restore({ all: 'bad' });
    expect(store.activity).toStrictEqual({ second: { all: before } });
    expect(store.polling).toBe(0);
    await refresh(updated);
    expect(store.activity.first).toStrictEqual(updated);
  });

  it('#488 detaches Calendar before cache cancellation and releases it on timeout', async () => {
    expect.assertions(6);
    const store = await restore();
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<boolean>();
    evict.calendar.mockImplementationOnce(() => {
      started.resolve(store.clearingCalendar);
      return held.promise;
    });
    activity.mockResolvedValueOnce(updated);
    const pending = store.fetchActivity();
    await expect(started.promise).resolves.toBeTruthy();
    expect(store.evicted.calendar).toBeFalsy();
    const expired = Promise.allSettled([pending]);
    await vi.advanceTimersByTimeAsync(15000);
    await expect(expired).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(store.clearingCalendar).toBeFalsy();
    held.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.activity.first).toStrictEqual(previous);
    expect(store.calendarRevision).toBe(0);
  });

  it('retries a rejected eviction without accepting the new timestamp', async () => {
    expect.assertions(7);
    const store = await restore();
    activity.mockResolvedValueOnce(updated);
    evict.calendar.mockRejectedValueOnce(new Error('busy'));
    await expect(store.fetchActivity()).rejects.toThrow('busy');
    expect(store.clearingCalendar).toBeFalsy();
    expect(store.activity.first).toStrictEqual(previous);
    expect(write).not.toHaveBeenCalled();
    await refresh(updated);
    expect(evict.calendar).toHaveBeenCalledTimes(2);
    expect(store.clearingCalendar).toBeFalsy();
    expect(store.activity.first).toStrictEqual(updated);
  });

  it.each(['movies', 'shows'])('invalidates favorites when %s changes without the aggregate timestamp', async group => {
    expect.assertions(2);
    const store = await restore({ all: before });
    await refresh({ all: after, [group]: { favorited_at: after } });
    expect(evict.favorites).toHaveBeenCalledTimes(1);
    expect(store.evicted.watchlist).toBeTruthy();
  });

  it('#459 signals each changed membership as eviction starts, even if the route is already dirty', async () => {
    expect.assertions(6);
    const store = await restore({ all: before });
    const first = { all: after, movies: { watchlisted_at: after } };
    await refresh(first);
    const removal = store.listChanges;
    expect(removal).toMatchObject({ watchlist: true, lists: false, favorites: false });
    await refresh({ ...first, movies: { watchlisted_at: after, collected_at: after } });
    expect(store.listChanges).toBe(removal);
    await refresh({ all: after, movies: { watchlisted_at: before }, favorites: { updated_at: after }, collaborations: { updated_at: after } });
    expect(store.listChanges).toMatchObject({ watchlist: true, lists: true, favorites: true });
    const second = store.listChanges;
    await refresh({ all: after, movies: { watchlisted_at: after }, favorites: { updated_at: after }, collaborations: { updated_at: after } });
    expect(store.listChanges).not.toBe(second);
    expect(store.listChanges).toMatchObject({ watchlist: true, lists: false, favorites: false });
    expect(evict.watchlist).toHaveBeenCalledTimes(3);
  });

  it('preserves pending route refreshes across an unchanged poll until acknowledged', async () => {
    expect.assertions(2);
    const store = await restore();
    await refresh(updated);
    await refresh(updated);
    expect(store.evicted.calendar).toBeTruthy();
    store.evicted.calendar = false;
    await refresh(updated);
    expect(store.evicted.calendar).toBeFalsy();
  });

  it('signals a second calendar change even before the first is acknowledged', async () => {
    expect.assertions(4);
    const store = await restore();
    await refresh(updated);
    expect(store.calendarRevision).toBe(1);
    await refresh(updated);
    expect(store.calendarRevision).toBe(1);
    await refresh(previous);
    expect(store.calendarRevision).toBe(2);
    expect(store.evicted.calendar).toBeTruthy();
  });

  it('does not block a calendar change on a delayed profile read', async () => {
    expect.assertions(3);
    const store = await restore();
    const profile = Promise.withResolvers<void>();
    fetchSettings.mockReturnValueOnce(profile.promise);
    const data = { ...updated, account: { settings_at: after } };
    await refresh(data);
    expect(store.evicted.calendar).toBeTruthy();
    expect(store.activity.first).toStrictEqual(data);
    expect(write).toHaveBeenCalledTimes(1);
    profile.resolve();
  });

  it('merges two writers and a polling change without replacing another profile', async () => {
    expect.assertions(3);
    const first = activityStorage();
    const second = activityStorage();
    let state: unknown = { activity: { first: previous, second: previous }, polling: 60000 };
    read.mockImplementation(async () => state);
    write.mockImplementation(async (_name: string, next: unknown) => {
      state = next;
    });
    const other = { all: after, movies: { rated_at: after } };
    const saves = Promise.all([first.accept('first', updated), second.accept('second', other), first.setPolling(0)]);
    await vi.advanceTimersByTimeAsync(300);
    await saves;
    expect(state).toStrictEqual({ activity: { first: updated, second: other }, polling: 0 });
    const preference = second.setPolling(1000);
    await vi.advanceTimersByTimeAsync(300);
    await preference;
    expect(state).toStrictEqual({ activity: { first: updated, second: other }, polling: 1000 });
    expect(write).toHaveBeenCalledTimes(3);
  });

  it.each([-1, Infinity, 2147483648, '0'])('rejects invalid timer value %o', async interval => {
    expect.assertions(1);
    read.mockResolvedValueOnce({ polling: interval });
    const store = useActivityStore();
    await store.restoreState();
    expect(store.polling).toBe(60000);
  });

  it.each([
    { name: 'AbortError', finish: (cancel: () => void) => cancel() },
    { name: 'TimeoutError', finish: () => vi.advanceTimersByTimeAsync(15000) },
  ])('keeps an issued write serialized after $name while releasing the original waiter', async ({ name, finish }) => {
    expect.assertions(3);
    const first = activityStorage();
    const second = activityStorage();
    const gate = Promise.withResolvers<void>();
    let state: unknown = { activity: {}, polling: 60000 };
    read.mockImplementation(async () => state);
    write
      .mockImplementationOnce(async (_name: string, next: unknown) => {
        await gate.promise;
        state = next;
      })
      .mockImplementation(async (_name: string, next: unknown) => {
        state = next;
      });
    const result = Promise.allSettled([first.accept('first', previous)]);
    await vi.advanceTimersByTimeAsync(300);
    await finish(first.cancel);
    await expect(result).resolves.toMatchObject([{ status: 'rejected', reason: { name } }]);
    const next = Promise.all([second.accept('second', updated), second.setPolling(0)]);
    await vi.advanceTimersByTimeAsync(300);
    expect(write).toHaveBeenCalledTimes(1);
    gate.resolve();
    await next;
    expect(state).toStrictEqual({ activity: { first: previous, second: updated }, polling: 0 });
  });

  it('bounds a second caller while a dispatched write is stuck and drops the cancelled queued write', async () => {
    expect.assertions(3);
    const first = activityStorage();
    const second = activityStorage();
    const gate = Promise.withResolvers<void>();
    write.mockReturnValueOnce(gate.promise);
    const result = Promise.allSettled([first.accept('first', previous), second.accept('second', updated)]);
    await vi.advanceTimersByTimeAsync(16000);
    await expect(result).resolves.toMatchObject([
      { status: 'rejected', reason: { name: 'TimeoutError' } },
      { status: 'rejected', reason: { name: 'TimeoutError' } },
    ]);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never retries stale data during a later preference write after quota recovery', async () => {
    expect.assertions(2);
    const first = activityStorage();
    const second = activityStorage();
    let state: unknown = { activity: {}, polling: 60000 };
    read.mockImplementation(async () => state);
    write.mockRejectedValueOnce(new Error('quota')).mockImplementation(async (_name: string, next: unknown) => {
      state = next;
    });
    const failed = Promise.allSettled([first.accept('first', previous)]);
    await vi.advanceTimersByTimeAsync(300);
    await expect(failed).resolves.toMatchObject([{ status: 'rejected', reason: { message: 'quota' } }]);
    const accepted = second.accept('first', updated);
    await vi.advanceTimersByTimeAsync(300);
    await accepted;
    const preference = first.setPolling(1000);
    await vi.advanceTimersByTimeAsync(300);
    await preference;
    expect(state).toStrictEqual({ activity: { first: updated }, polling: 1000 });
  });

  it('ignores a stale account refresh when the view changes during eviction', async () => {
    expect.assertions(5);
    const store = await restore();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    evict.settings.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    activity.mockResolvedValueOnce({ ...updated, account: { settings_at: after } });
    const pending = store.fetchActivity();
    await started.promise;
    expect(store.evicted.calendar).toBeFalsy();
    user.value = 'second';
    gate.resolve();
    await expect(pending).resolves.toBeUndefined();
    expect(fetchSettings).not.toHaveBeenCalled();
    expect(store.activity.first).toStrictEqual(previous);
    expect(write).not.toHaveBeenCalled();
  });
});
