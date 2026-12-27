import { createPinia, disposePinia, setActivePinia, storeToRefs } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref } from 'vue';

import { deferred, expectedOutcome, MOVIE } from './fixtures';

import type { Pinia } from 'pinia';
import type { Ref } from 'vue';

import { useWatchingProgress } from '~/stores/composable/use-watching';
import { useActivityStore } from '~/stores/data/activity.store';
import { useWatchingStore } from '~/stores/data/watching.store';

const { activity, watching, checkin, cancel, read, save, success } = vi.hoisted(() => ({
  activity: vi.fn(),
  watching: vi.fn(),
  checkin: vi.fn(),
  cancel: vi.fn(),
  read: vi.fn(),
  save: vi.fn(),
  success: vi.fn(),
}));
let user: Ref<string>;
vi.mock('~/services/trakt.service', () => ({ TraktService: { activity, checkin: { watching, checkin, cancel } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn(), message: { success } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ isAuthenticated: ref(true), user }) }));
vi.mock('~/stores/settings/user.store', () => ({ useUserSettingsStore: () => ({ fetchUserSettings: vi.fn() }) }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: read, set: save } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

const ACTIVITY = { all: '2026-12-27T12:00:00Z' };
const CHECKIN = { type: 'movie', movie: MOVIE, action: 'checkin', started_at: ACTIVITY.all, expires_at: '2026-12-27T12:00:01Z' };

describe('activity and watching lifecycle', () => {
  let pinia: Pinia;

  beforeEach(() => {
    user = ref('first');
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ACTIVITY.all));
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    activity.mockResolvedValue(ACTIVITY);
    watching.mockResolvedValue(undefined);
    save.mockResolvedValue(undefined);
  });

  afterEach(() => {
    useActivityStore().destroyActivityStore();
    useWatchingStore().destroyWatchingStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it.each([
    { delay: 100, saves: 1, settled: false },
    { delay: 400, saves: 2, settled: true },
  ])('#215 finishes initialization on foreground after $delay ms', async ({ delay, saves, settled }) => {
    expect.assertions(4);
    read.mockResolvedValueOnce({ polling: 0 });
    const started = useActivityStore()
      .initActivityStore()
      .then(() => true);
    await vi.advanceTimersByTimeAsync(delay);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5000);
    const completed = await Promise.race([started, Promise.resolve(false)]);
    expect(activity).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(saves);
    expect(vi.getTimerCount()).toBe(0);
    expect(completed).toBe(expectedOutcome({ baseline: settled, target: true }));
  });

  it('#217 attributes a delayed activity response to the requesting profile', async () => {
    expect.assertions(2);
    const store = useActivityStore();
    const held = deferred<typeof ACTIVITY>();
    const second = { all: '2026-12-28T12:00:00Z' };
    activity.mockReturnValueOnce(held.promise).mockResolvedValueOnce(second);
    const original = store.fetchActivity();
    user.value = 'second';
    await nextTick();
    const replacement = store.fetchActivity();
    held.resolve(ACTIVITY);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([original, replacement]);
    expect(store.loading).toBeFalsy();
    expect({ reads: activity.mock.calls.length, second: store.activity.second }).toStrictEqual(
      expectedOutcome({
        baseline: { reads: 1, second: ACTIVITY },
        target: { reads: 2, second },
      }),
    );
  });

  it('#218 stops fetching on user changes after teardown', async () => {
    expect.assertions(2);
    const store = useActivityStore();
    read.mockResolvedValueOnce({ polling: 0 });
    const started = store.initActivityStore();
    await vi.advanceTimersByTimeAsync(500);
    await started;
    expect(activity).toHaveBeenCalledTimes(1);
    store.destroyActivityStore();
    user.value = 'second';
    await vi.advanceTimersByTimeAsync(500);
    expect(activity).toHaveBeenCalledTimes(expectedOutcome({ baseline: 2, target: 1 }));
  });

  it.each([true, false])('#205 continues polling after becoming visible when initially hidden is %s', async hidden => {
    expect.assertions(3);
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
    const activityStore = useActivityStore();
    const watchingStore = useWatchingStore();
    await activityStore.initActivityStore();
    await watchingStore.initWatchingStore();
    await vi.advanceTimersByTimeAsync(500);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual(hidden ? [0, 0] : [1, 1]);
    visibility.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(500);
    const firstCounts = [activity.mock.calls.length, watching.mock.calls.length];
    expect(firstCounts).toStrictEqual(hidden ? [1, 1] : [2, 2]);
    await vi.advanceTimersByTimeAsync(61000);
    const later = [activity.mock.calls.length - firstCounts[0], watching.mock.calls.length - firstCounts[1]];
    expect(later).toStrictEqual(expectedOutcome({ baseline: hidden ? [0, 0] : [1, 2], target: [1, 2] }));
  });

  it('#235 refreshes Watching for the next profile while a prior read is pending', async () => {
    expect.assertions(2);
    const store = useWatchingStore();
    const held = deferred<typeof CHECKIN>();
    watching.mockReturnValueOnce(held.promise);
    await store.initWatchingStore();
    user.value = 'second';
    await nextTick();
    held.resolve(CHECKIN);
    await vi.advanceTimersByTimeAsync(1);
    expect(user.value).toBe('second');
    expect({ profiles: watching.mock.calls.map(([id]) => id), item: store.watching?.type }).toStrictEqual(
      expectedOutcome({
        baseline: { profiles: ['first'], item: 'movie' },
        target: { profiles: ['first', 'second'], item: undefined },
      }),
    );
  });

  it.each([false, true])('#236 restores an explicit override of %s', async override => {
    expect.assertions(2);
    read.mockResolvedValueOnce({ polling: 0, override });
    const store = useWatchingStore();
    await store.initWatchingStore();
    expect(store.polling).toBe(0);
    expect(store.override).toBe(expectedOutcome({ baseline: true, target: override }));
  });

  it('#207 expires a check-in even before the next poll', async () => {
    expect.assertions(2);
    watching.mockResolvedValueOnce(CHECKIN);
    const store = useWatchingStore();
    await store.initWatchingStore();
    await nextTick();
    expect(store.isWatching).toBeTruthy();
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.isWatching).toBe(expectedOutcome({ baseline: true, target: false }));
  });

  it('#206 stops the old progress clock when the watching item changes and on unmount', async () => {
    expect.assertions(2);
    watching.mockResolvedValueOnce(CHECKIN);
    const store = useWatchingStore();
    await store.initWatchingStore();
    await nextTick();
    const initial = vi.getTimerCount();
    const app = createApp({
      name: 'WatchingProgressHost',
      setup() {
        useWatchingProgress(storeToRefs(store).watching);
        return () => h('div');
      },
    });
    app.mount(document.createElement('div'));
    let during;
    try {
      expect(vi.getTimerCount() - initial).toBe(1);
      watching.mockResolvedValueOnce({ ...CHECKIN });
      document.dispatchEvent(new Event('visibilitychange'));
      await nextTick();
      await nextTick();
      during = vi.getTimerCount() - initial;
    } finally {
      app.unmount();
    }
    expect({ during, after: vi.getTimerCount() - initial }).toStrictEqual(
      expectedOutcome({ baseline: { during: 2, after: 2 }, target: { during: 1, after: 0 } }),
    );
  });

  describe.each([
    { name: 'check-in', service: checkin, run: () => useWatchingStore().checkin({ movie: MOVIE }) },
    { name: 'cancellation', service: cancel, run: () => useWatchingStore().cancel() },
  ])('$name', ({ service, run }) => {
    it('#237 sends one write and stays busy while its response is pending', async () => {
      expect.assertions(2);
      const held = deferred<void>();
      service.mockReturnValueOnce(held.promise).mockResolvedValueOnce(undefined);
      const first = run();
      const duplicate = run();
      await vi.advanceTimersByTimeAsync(1);
      const busy = Boolean(useWatchingStore().loading);
      held.resolve();
      await Promise.all([first, duplicate]);
      expect(Boolean(useWatchingStore().loading)).toBeFalsy();
      expect({ busy, writes: service.mock.calls.length }).toStrictEqual(
        expectedOutcome({
          baseline: { busy: false, writes: 2 },
          target: { busy: true, writes: 1 },
        }),
      );
    });

    it('#238 preserves write success when only the follow-up read fails', async () => {
      expect.assertions(3);
      const offline = new Error('read offline');
      service.mockResolvedValueOnce(undefined);
      watching.mockRejectedValueOnce(offline);
      const result = await run().then(
        () => undefined,
        error => error,
      );
      expect(service).toHaveBeenCalledTimes(1);
      expect(success).toHaveBeenCalledTimes(1);
      expect(result).toBe(expectedOutcome({ baseline: offline, target: undefined }));
    });
  });
});
