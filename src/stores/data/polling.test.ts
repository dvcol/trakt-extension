import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

import { useActivityStore } from './activity.store';
import { useWatchingStore } from './watching.store';

import { computeNewArray } from '~/components/common/list/use-list-scroll';

const { activity, watching, read, write } = vi.hoisted(() => ({ activity: vi.fn(), watching: vi.fn(), read: vi.fn(), write: vi.fn() }));
const user = ref('first');
const isAuthenticated = ref(true);
vi.mock('~/services/trakt.service', () => ({ TraktService: { activity, checkin: { lifetime: () => new AbortController().signal, watching } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/settings/user.store', () => ({ useUserSettingsStore: () => ({ fetchUserSettings: vi.fn() }) }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: read, set: write } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

const first = { all: '2026-12-27T12:00:00Z' };
const second = { all: '2026-12-28T12:00:00Z' };
const currentMovie = {
  type: 'movie',
  movie: { title: 'Moonrise', ids: { trakt: 42 } },
  action: 'checkin',
  started_at: first.all,
  expires_at: '2026-12-27T12:00:01Z',
} as const;

describe('foreground activity and watching', () => {
  let pinia: Pinia;
  let hidden: boolean;
  function visible(value: boolean) {
    hidden = !value;
    document.dispatchEvent(new Event('visibilitychange'));
  }
  async function start() {
    await useActivityStore().initActivityStore();
    await useWatchingStore().initWatchingStore();
    await vi.advanceTimersByTimeAsync(1);
  }
  beforeEach(() => {
    user.value = 'first';
    isAuthenticated.value = true;
    hidden = false;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(first.all));
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    pinia = createPinia();
    setActivePinia(pinia);
    activity.mockResolvedValue(first);
    watching.mockResolvedValue(undefined);
    write.mockResolvedValue(undefined);
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('#477 applies current responses and ignores cancelled reads without throwIfAborted', async () => {
    expect.assertions(5);
    /** Mask the newer method only on the signals received by these requests. */
    function reply<Value>(signal: AbortSignal, value: Value) {
      Object.defineProperty(signal, 'throwIfAborted', { value: undefined });
      return Promise.resolve(value);
    }
    activity.mockImplementationOnce((signal: AbortSignal) => reply(signal, first));
    watching.mockImplementationOnce((_account: string, _options: undefined, signal: AbortSignal) => reply(signal, currentMovie));
    await start();
    expect(useActivityStore().activity.first).toStrictEqual(first);
    expect(useWatchingStore().watching).toStrictEqual(currentMovie);
    const held = Promise.withResolvers<typeof second>();
    activity.mockImplementationOnce((signal: AbortSignal) => reply(signal, held.promise));
    const pending = useActivityStore().fetchActivity();
    visible(false);
    held.resolve(second);
    await pending;
    await vi.advanceTimersByTimeAsync(500);
    expect(useActivityStore().activity.first).toStrictEqual(first);
    expect(useActivityStore().loading).toBeFalsy();
    expect(useWatchingStore().loading).toBeFalsy();
  });

  it.each([-1, 1, 999, 1000.5, 2147483648, Infinity, '0', '30000', null])(
    '#475 restores safe defaults for invalid polling delay %o',
    async polling => {
      expect.assertions(3);
      hidden = true;
      read.mockResolvedValue({ polling, override: true });
      await start();
      expect([useActivityStore().polling, useWatchingStore().polling]).toStrictEqual([60000, 30000]);
      expect(useWatchingStore().override).toBeTruthy();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([0, 1000, 12500, 2147483647])('#475 retains supported polling delay %i on restore and save', async polling => {
    expect.assertions(3);
    hidden = true;
    read.mockResolvedValue({ polling, override: false });
    await start();
    const events = useActivityStore();
    const viewing = useWatchingStore();
    expect([events.polling, viewing.polling]).toStrictEqual([polling, polling]);
    events.polling = polling;
    viewing.polling = polling;
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledWith('data.activity', { activity: {}, polling });
    expect(write).toHaveBeenCalledWith('data.watching', { override: false, polling });
  });

  it('#475 resets a removed delay on reinitialization without losing a newer edit', async () => {
    expect.assertions(4);
    hidden = true;
    const store = useWatchingStore();
    read.mockResolvedValueOnce({ polling: 1000 });
    await store.initWatchingStore();
    expect(store.polling).toBe(1000);
    read.mockResolvedValueOnce({ override: true });
    await store.initWatchingStore();
    expect(store.polling).toBe(30000);
    expect(store.override).toBeTruthy();

    const held = Promise.withResolvers<{ polling: number }>();
    read.mockReturnValueOnce(held.promise);
    const restoring = store.initWatchingStore();
    await vi.advanceTimersByTimeAsync(1);
    store.polling = 0;
    held.resolve({ polling: -1 });
    await restoring;
    expect(store.polling).toBe(0);
  });

  it('#475 normalizes invalid edits before writing and resumes both schedules once', async () => {
    expect.assertions(6);
    hidden = true;
    read.mockResolvedValue({ polling: 0, override: true });
    await start();
    useActivityStore().polling = 1;
    useWatchingStore().polling = 2147483648;
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledWith('data.activity', { activity: {}, polling: 60000 });
    expect(write).toHaveBeenCalledWith('data.watching', { override: true, polling: 30000 });
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([0, 0]);
    visible(true);
    await vi.advanceTimersByTimeAsync(61000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 3]);
    vi.setSystemTime(new Date(second.all));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(500);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([3, 4]);
    expect(vi.getTimerCount()).toBe(2);
  });

  it.each(['focus', 'pageshow'])('#471 catches up once on %s after a sleep without visibility or network events', async event => {
    expect.assertions(6);
    await start();
    await vi.advanceTimersByTimeAsync(500);
    window.dispatchEvent(new Event(event));
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 1]);
    vi.setSystemTime(new Date(second.all));
    window.dispatchEvent(new Event(event));
    await vi.advanceTimersByTimeAsync(500);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(500);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([3, 4]);
    useActivityStore().destroyActivityStore();
    useWatchingStore().destroyWatchingStore();
    vi.setSystemTime(Date.now() + 86400000);
    window.dispatchEvent(new Event(event));
    await vi.advanceTimersByTimeAsync(60000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([3, 4]);
  });

  it.each([
    { event: 'response', wait: 1 },
    { event: 'timeout', wait: 15000 },
  ])('#471 replaces an expired poll when its $event arrives before focus', async ({ wait }) => {
    expect.assertions(5);
    const previous = Promise.withResolvers<typeof first>();
    activity.mockReturnValueOnce(previous.promise).mockResolvedValue(second);
    await start();
    vi.setSystemTime(Date.now() + 20000);
    await vi.advanceTimersByTimeAsync(wait);
    previous.resolve(first);
    await vi.advanceTimersByTimeAsync(1);
    expect(useActivityStore().loading).toBeFalsy();
    expect(useActivityStore().activity.first).toBeUndefined();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(500);
    expect(activity).toHaveBeenCalledTimes(2);
    expect(useActivityStore().activity.first).toStrictEqual(second);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(500);
    expect(activity).toHaveBeenCalledTimes(2);
  });

  it('#471 replaces reads past their deadline while sleep has suspended the timeout', async () => {
    expect.assertions(5);
    const oldActivity = Promise.withResolvers<typeof first>();
    const oldViewing = Promise.withResolvers<typeof currentMovie>();
    activity.mockReturnValueOnce(oldActivity.promise).mockResolvedValue(second);
    watching.mockReturnValueOnce(oldViewing.promise).mockResolvedValue({ ...currentMovie, expires_at: '2026-12-29T00:00:00Z' });
    await start();
    vi.setSystemTime(new Date(second.all));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(500);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
    expect(useWatchingStore().loading).toBeFalsy();
    expect(useActivityStore().loading).toBeFalsy();
    oldActivity.resolve(first);
    oldViewing.resolve(currentMovie);
    await vi.advanceTimersByTimeAsync(500);
    expect(useActivityStore().activity.first).toStrictEqual(second);
    expect(useWatchingStore().watching?.expires_at).toBe('2026-12-29T00:00:00Z');
  });

  it('#471 checks each schedule independently and leaves disabled schedules stopped', async () => {
    expect.assertions(3);
    await start();
    vi.setSystemTime(Date.now() + 32000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(500);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 2]);
    useActivityStore().polling = 0;
    useWatchingStore().polling = 0;
    await vi.advanceTimersByTimeAsync(1000);
    vi.setSystemTime(new Date(second.all));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(60000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('#205 re-arms both schedules after failure, hide and resume', async () => {
    expect.assertions(5);
    activity.mockRejectedValueOnce(new Error('offline'));
    watching.mockRejectedValueOnce(new Error('offline'));
    await start();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(500);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
    visible(false);
    await vi.advanceTimersByTimeAsync(62000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
    visible(true);
    await vi.advanceTimersByTimeAsync(61000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([4, 5]);
    isAuthenticated.value = false;
    await vi.advanceTimersByTimeAsync(62000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([4, 5]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('#217 ignores the first response even if the same account has been selected again', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<typeof first>();
    activity.mockReturnValueOnce(held.promise).mockResolvedValueOnce(second);
    await start();
    user.value = 'second';
    user.value = 'first';
    await nextTick();
    held.resolve(first);
    await vi.advanceTimersByTimeAsync(500);
    expect(activity).toHaveBeenCalledTimes(2);
    expect(useActivityStore().activity.first).toStrictEqual(second);
    expect(write).toHaveBeenCalledTimes(1);
    expect(watching).toHaveBeenCalledTimes(2);
  });

  it.each([100, 250, 400])('#215 settles every waiting writer after %i ms', async delay => {
    expect.assertions(3);
    const store = useActivityStore();
    const earlier = store.saveState();
    await vi.advanceTimersByTimeAsync(delay);
    const later = store.saveState();
    await vi.advanceTimersByTimeAsync(500);
    await expect(Promise.all([earlier, later])).resolves.toStrictEqual([undefined, undefined]);
    expect(write).toHaveBeenCalledTimes(delay < 250 ? 1 : 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('#215 delivers a shared rejection to both writers then allows a later save', async () => {
    expect.assertions(4);
    const store = useActivityStore();
    const error = new Error('storage is full');
    write.mockRejectedValueOnce(error);
    const settled = Promise.allSettled([store.saveState(), store.saveState()]);
    await vi.advanceTimersByTimeAsync(500);
    await expect(settled).resolves.toStrictEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    expect(write).toHaveBeenCalledTimes(1);
    const retry = store.saveState();
    await vi.advanceTimersByTimeAsync(500);
    await expect(retry).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('#218 cancels queued writes, releases waiters and never reinstalls timers after disposal', async () => {
    expect.assertions(5);
    const store = useActivityStore();
    const held = Promise.withResolvers<typeof first>();
    activity.mockReturnValueOnce(held.promise);
    await start();
    const saved = store.saveState();
    store.destroyActivityStore();
    useWatchingStore().destroyWatchingStore();
    await expect(saved).rejects.toMatchObject({ name: 'AbortError' });
    held.resolve(first);
    user.value = 'second';
    visible(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(61000);
    expect(write).not.toHaveBeenCalled();
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 1]);
    expect(store.activity).toStrictEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('#218 reinitializes once after an earlier settings read is abandoned', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<{ polling: number }>();
    read.mockReturnValueOnce(held.promise);
    const store = useActivityStore();
    const old = store.initActivityStore();
    await start();
    held.resolve({ polling: 0 });
    await old;
    visible(true);
    await vi.advanceTimersByTimeAsync(61000);
    expect(store.polling).toBe(60000);
    expect(activity).toHaveBeenCalledTimes(3);
    expect(watching).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(2);
  });

  it('#205 shares rapid resumes and retries on reconnect while both reads are stalled', async () => {
    expect.assertions(4);
    const a = Promise.withResolvers<typeof first>();
    const b = Promise.withResolvers<never>();
    activity.mockReturnValueOnce(a.promise);
    watching.mockReturnValueOnce(b.promise);
    await start();
    visible(true);
    visible(true);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 1]);
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
    a.resolve(second);
    b.reject(new Error('late'));
    await vi.advanceTimersByTimeAsync(500);
    expect(useActivityStore().activity.first).toStrictEqual(first);
    expect(vi.getTimerCount()).toBe(2);
  });

  it.each(['movie', 'episode'] as const)('matches a playing %s across History and lists using its typed Trakt ID', async type => {
    expect.assertions(5);
    const movie = { title: 'Moonrise', ids: { trakt: 42 } };
    const show = { title: 'North', ids: { trakt: 42 } };
    const episode = { title: 'Pilot', season: 1, number: 1, ids: { trakt: 42 } };
    const active = type === 'movie' ? { movie } : { show, episode };
    const otherType = type === 'movie' ? { show, episode } : { movie };
    const other = { ...active, [type]: { ...active[type], ids: { trakt: 99 } } };
    watching.mockResolvedValueOnce({ type, ...active, action: 'checkin', started_at: first.all, expires_at: second.all });
    const store = useWatchingStore();
    const [play, repeat, collision] = computeNewArray([
      { id: '9223372036854775807', ...active },
      { id: 501, ...active },
      { id: 42, ...other },
    ]);
    const [differentType] = computeNewArray([{ id: 42, ...otherType }]);

    expect(store.isWatchingListItem(play)).toBeFalsy();
    await start();
    expect(store.isWatchingListItem(play)).toBeTruthy();
    expect(store.isWatchingListItem(repeat)).toBeTruthy();
    expect(store.isWatchingListItem(collision)).toBeFalsy();
    expect(store.isWatchingListItem(differentType)).toBeFalsy();
  });

  it('does not infer active media from a matching record, parent show or placeholder', async () => {
    expect.assertions(6);
    const show = { title: 'North', ids: { trakt: 42 } };
    const episode = { title: 'Pilot', season: 1, number: 1, ids: { trakt: 42 } };
    watching.mockResolvedValueOnce({ type: 'episode', show, episode, action: 'scrobble', started_at: first.all, expires_at: second.all });
    await start();
    const { isWatchingListItem } = useWatchingStore();
    const [row] = computeNewArray([{ id: 42, show, episode }]);
    expect(isWatchingListItem()).toBeFalsy();
    expect(isWatchingListItem({ ...row, meta: undefined })).toBeFalsy();
    expect(isWatchingListItem({ ...row, meta: { source: { id: 42 }, ids: { show: show.ids } } })).toBeFalsy();
    expect(isWatchingListItem({ ...row, type: 'show' })).toBeFalsy();
    expect(isWatchingListItem({ ...row, type: undefined })).toBeFalsy();
    expect(isWatchingListItem({ ...row, loading: true })).toBeFalsy();
  });

  describe('watching deadline', () => {
    const row = { id: 501, movie: currentMovie.movie };

    it('expires the bar and row together without a poll or network', async () => {
      expect.assertions(7);
      const store = useWatchingStore();
      const [item] = computeNewArray([row]);
      watching.mockResolvedValueOnce(currentMovie);
      await start();
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(998);
      expect(store.isWatching).toBeTruthy();
      expect(store.isWatchingListItem(item)).toBeTruthy();
      await vi.advanceTimersByTimeAsync(1);
      expect(store.watching).toBeUndefined();
      expect(store.isWatching).toBeFalsy();
      expect(store.isWatchingListItem(item)).toBeFalsy();
      expect(watching).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['visibilitychange', 'pageshow', 'focus'])('rechecks wall time on %s after suspension and reconciles on reconnect', async event => {
      expect.assertions(5);
      const store = useWatchingStore();
      watching.mockResolvedValueOnce(currentMovie).mockResolvedValueOnce({ ...currentMovie, expires_at: second.all });
      await start();
      window.dispatchEvent(new Event('offline'));
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      vi.setSystemTime(Date.parse(first.all) + 3600000);
      hidden = false;
      const target = event === 'visibilitychange' ? document : window;
      target.dispatchEvent(new Event(event));
      expect(store.watching).toBeUndefined();
      expect(store.isWatching).toBeFalsy();
      expect(watching).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1);
      expect(watching).toHaveBeenCalledTimes(2);
      expect(store.watching?.expires_at).toBe(second.all);
    });

    it.each(['focus', 'pageshow'])('resumes foreground polling on %s without another visibilitychange', async event => {
      expect.assertions(6);
      const store = useWatchingStore();
      watching.mockResolvedValueOnce(currentMovie).mockResolvedValue({ ...currentMovie, expires_at: second.all });
      await start();
      visible(false);
      vi.setSystemTime(Date.parse(first.all) + 3600000);
      hidden = false;
      window.dispatchEvent(new Event(event));
      expect(store.isWatching).toBeFalsy();
      await vi.advanceTimersByTimeAsync(1);
      expect(watching).toHaveBeenCalledTimes(2);
      expect(store.watching?.expires_at).toBe(second.all);
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      await vi.advanceTimersByTimeAsync(1);
      expect(watching).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30000);
      expect(watching).toHaveBeenCalledTimes(3);
      store.destroyWatchingStore();
      window.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(30000);
      expect(watching).toHaveBeenCalledTimes(3);
    });

    it.each([
      { event: 'visibilitychange', wake: 'direct', events: [false] },
      { event: 'focus', wake: 'direct', events: [false] },
      { event: 'pageshow', wake: 'direct', events: [false] },
      { event: 'focus', wake: 'visible before network', events: [false, true] },
      { event: 'pageshow', wake: 'visible before network', events: [false, true] },
      { event: 'focus', wake: 'no visibility events', events: [] },
      { event: 'pageshow', wake: 'no visibility events', events: [] },
    ])('detects a missed reconnect on $event with $wake', async ({ event, events }) => {
      expect.assertions(5);
      const network = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      watching.mockResolvedValueOnce(currentMovie).mockResolvedValue({ ...currentMovie, expires_at: second.all });
      await start();
      network.mockReturnValue(false);
      window.dispatchEvent(new Event('offline'));
      events.forEach(visible);
      await vi.advanceTimersByTimeAsync(5000);
      expect(useWatchingStore().isWatching).toBeFalsy();
      expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 1]);
      network.mockReturnValue(true);
      hidden = false;
      const target = event === 'visibilitychange' ? document : window;
      target.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(1);
      expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
      expect(useWatchingStore().isWatching).toBeTruthy();
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1);
      expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([2, 2]);
    });

    it('keeps a replacement past the previous deadline and respects a shortened expiry', async () => {
      expect.assertions(4);
      const store = useWatchingStore();
      store.watching = currentMovie;
      store.watching = { ...currentMovie, expires_at: second.all };
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(store.watching?.expires_at).toBe(second.all);
      store.watching.expires_at = '2026-12-27T12:00:03Z';
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.watching).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not reinstate a viewing when a slow poll returns after expiry', async () => {
      expect.assertions(5);
      const store = useWatchingStore();
      const held = Promise.withResolvers<typeof currentMovie>();
      watching.mockResolvedValueOnce(currentMovie).mockReturnValueOnce(held.promise);
      await start();
      visible(true);
      await vi.advanceTimersByTimeAsync(1100);
      expect(store.isWatching).toBeFalsy();
      held.resolve({ ...currentMovie });
      await vi.advanceTimersByTimeAsync(1);
      expect(store.watching).toBeUndefined();
      expect(store.isWatching).toBeFalsy();
      expect(watching).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(2);
    });

    it('does not wrap long deadlines or leave listeners after disposal', async () => {
      expect.assertions(5);
      const store = useWatchingStore();
      const duration = 30 * 24 * 3600000;
      store.watching = { ...currentMovie, expires_at: new Date(Date.parse(first.all) + duration).toISOString() };
      await vi.advanceTimersByTimeAsync(duration - 1);
      expect(store.isWatching).toBeTruthy();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.watching).toBeUndefined();
      store.watching = { ...currentMovie, expires_at: new Date(Date.now() + 5000).toISOString() };
      store.$dispose();
      expect(vi.getTimerCount()).toBe(0);
      window.dispatchEvent(new Event('focus'));
      visible(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears the deadline on user change before the new profile responds', async () => {
      expect.assertions(4);
      const store = useWatchingStore();
      watching.mockResolvedValueOnce(currentMovie);
      await store.initWatchingStore();
      await vi.advanceTimersByTimeAsync(1);
      expect(store.isWatching).toBeTruthy();
      user.value = 'second';
      expect(store.isWatching).toBeFalsy();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.watching).toBeUndefined();
    });
  });

  it('#235 clears the prior check-in on logout and rejects its late reply', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<{ type: string }>();
    watching.mockResolvedValueOnce(currentMovie).mockReturnValueOnce(held.promise);
    await start();
    const store = useWatchingStore();
    expect(store.watching?.type).toBe('movie');
    visible(true);
    isAuthenticated.value = false;
    await nextTick();
    expect(store.watching).toBeUndefined();
    held.resolve({ type: 'episode' });
    await vi.advanceTimersByTimeAsync(61000);
    expect(store.watching).toBeUndefined();
    expect(watching).toHaveBeenCalledTimes(2);
  });

  it('#218 releases the caller on teardown and orders a fresh save after the issued write', async () => {
    expect.assertions(5);
    const store = useActivityStore();
    const held = Promise.withResolvers<void>();
    write.mockReturnValueOnce(held.promise);
    const firstSave = store.saveState();
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({ polling: 0 });
    const result = Promise.allSettled([firstSave]);
    await store.initActivityStore();
    await expect(result).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    const secondSave = store.saveState();
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledTimes(1);
    held.resolve();
    await vi.advanceTimersByTimeAsync(1);
    await expect(secondSave).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('#215 bounds in-flight persistence and allows the queued batch to run', async () => {
    expect.assertions(4);
    const store = useActivityStore();
    const held = Promise.withResolvers<void>();
    write.mockReturnValueOnce(held.promise);
    const initial = Promise.allSettled([store.saveState()]);
    await vi.advanceTimersByTimeAsync(500);
    const next = store.saveState();
    await vi.advanceTimersByTimeAsync(16000);
    await expect(initial).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'TimeoutError' } }]);
    expect(write).toHaveBeenCalledTimes(1);
    held.resolve();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('#205 keeps timers stopped across a hide and show while offline', async () => {
    expect.assertions(3);
    await start();
    window.dispatchEvent(new Event('offline'));
    visible(false);
    visible(true);
    await vi.advanceTimersByTimeAsync(62000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(0);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(61000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([3, 4]);
  });

  it('#205 sends no extra reads when polling is disabled', async () => {
    expect.assertions(2);
    await start();
    useActivityStore().polling = 0;
    useWatchingStore().polling = 0;
    await vi.advanceTimersByTimeAsync(62000);
    expect([activity.mock.calls.length, watching.mock.calls.length]).toStrictEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
