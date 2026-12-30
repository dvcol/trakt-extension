import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { useBadgeStore } from './badge.store';

import type { Pinia } from 'pinia';
import type { BadgeUpdatePayload } from '~/models/message/message-type.model';

import { applyBadge } from '~/scripts/background/badge';
import { claimBadge } from '~/services/badge-request';

const { calendar, progress, send, notify, text, title, get, set } = vi.hoisted(() => ({
  calendar: vi.fn(),
  progress: vi.fn(),
  send: vi.fn<(message: { payload: BadgeUpdatePayload }) => Promise<void>>(),
  notify: vi.fn(),
  text: vi.fn(),
  title: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
}));
type SettingsChanges = Record<string, { newValue?: { enableBadge: boolean; badgeMode: string } }>;
const listeners = new Set<(changes: SettingsChanges) => void>();
function listen(callback: (changes: SettingsChanges) => void) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}
const user = ref('North');
const isAuthenticated = ref(true);
const isProgressEnabled = ref(true);
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStoreRefs: () => ({ isProgressEnabled }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ clearingCalendar: false }) }));
vi.mock('~/stores/data/calendar.store', () => ({ fetchCalendarData: calendar }));
vi.mock('~/stores/data/progress.store', () => ({ fetchProgressData: progress }));
vi.mock('~/stores/composable/use-calendar', () => ({ spaceDate: (items: unknown[]) => items }));
vi.mock('~/utils/browser/browser-message.utils', () => ({ sendMessage: send }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { sync: { get, set, listen } } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notify } }));
vi.mock('~/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('~/styles/colors.style', () => ({ BrandColors: { traktDark: '#990000' }, Colors: { white: '#fff' } }));
vi.mock('@dvcol/web-extension-utils/chrome/action', () => ({
  setBadgeText: text,
  setTitle: title,
  setBadgeTextColor: vi.fn(),
  setBadgeBackgroundColor: vi.fn(),
}));

const today = (name: string) => [{ type: 'movie', movie: { title: name }, date: new Date() }];
const clear = { text: '', title: '' };
const tick = () => vi.advanceTimersByTimeAsync(1);
const last = () => send.mock.calls.at(-1)?.[0].payload;

describe('toolbar badge ownership', () => {
  let pinia: Pinia;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 30, 12));
    pinia = createPinia();
    setActivePinia(pinia);
    user.value = 'North';
    isAuthenticated.value = true;
    isProgressEnabled.value = true;
    get.mockResolvedValue({ enableBadge: true, badgeMode: 'calendar' });
    set.mockResolvedValue(undefined);
    calendar.mockResolvedValue(today('North'));
    progress.mockResolvedValue([{ type: 'movie', title: 'Next' }]);
    const values: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          set: async (data: Record<string, unknown>) => {
            Object.assign(values, data);
          },
          get: async () => ({ ...values }),
        },
      },
    });
    send.mockImplementation(({ payload }) => applyBadge(payload));
  });

  afterEach(() => {
    disposePinia(pinia);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it.each([
    { month: 2, date: 8, hours: 23, start_date: '2026-03-08' },
    { month: 10, date: 1, hours: 25, start_date: '2026-11-01' },
  ])('#503 schedules the next local midnight after a $hours hour day', async ({ month, date, hours, start_date }) => {
    expect.assertions(4);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    vi.setSystemTime(new Date(2026, month, date));
    calendar.mockImplementation(async () => today('Current'));
    await useBadgeStore().initBadgeStore();
    await vi.advanceTimersByTimeAsync(hours * 3600000 - 1);
    expect(calendar).toHaveBeenCalledTimes(1);
    await tick();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(calendar).toHaveBeenLastCalledWith({ start_date, days: 8 }, expect.objectContaining({ force: false }));
    expect(last()?.title).toContain('Today');
  });

  it.each(['focus', 'pageshow', 'visibilitychange'])('#503 catches up once on %s and drops the previous day’s pending result', async event => {
    expect.assertions(5);
    vi.setSystemTime(new Date(2026, 11, 30, 18));
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise);
    await useBadgeStore().initBadgeStore();
    await tick();
    vi.setSystemTime(new Date(2026, 11, 31, 1));
    calendar.mockResolvedValue([...today('Morning'), ...today('Evening')]);
    const target = event === 'visibilitychange' ? document : window;
    target.dispatchEvent(new Event(event));
    await tick();
    expect(last()?.text).toBe('2');
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    held.resolve(today('Yesterday'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(last()?.title).toContain('2026-12-31 - Today');
    expect(last()?.title).not.toContain('Yesterday');
    expect(notify).not.toHaveBeenCalled();
  });

  it('#503 regroups airings on a same-date time zone change', async () => {
    expect.assertions(3);
    vi.stubEnv('TZ', 'UTC');
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    calendar.mockResolvedValue([{ type: 'movie', movie: { title: 'Overnight' }, date: new Date('2026-12-31T02:00:00Z') }]);
    await useBadgeStore().initBadgeStore();
    await tick();
    expect(last()?.text).toBe('');
    vi.stubEnv('TZ', 'America/Los_Angeles');
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(last()?.text).toBe('1');
  });

  it('#503 clears a missed day offline and reads once on reconnect', async () => {
    expect.assertions(5);
    vi.setSystemTime(new Date(2026, 11, 30, 18));
    calendar.mockImplementation(async () => today('Current'));
    await useBadgeStore().initBadgeStore();
    await tick();
    window.dispatchEvent(new Event('offline'));
    vi.setSystemTime(new Date(2026, 11, 31, 1));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(1);
    expect(last()).toMatchObject(clear);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(last()?.title).toContain('2026-12-31 - Today');
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['mode', 'disabled', 'logout', 'abort'] as const)('#503 stops the clock and wake listeners on %s', async reason => {
    expect.assertions(3);
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 59));
    const startup = new AbortController();
    const badge = useBadgeStore();
    await badge.initBadgeStore(startup.signal);
    await tick();
    const stop = {
      mode: () => {
        badge.badgeMode = 'progress';
      },
      disabled: () => {
        badge.enableBadge = false;
      },
      logout: () => {
        isAuthenticated.value = false;
      },
      abort: () => startup.abort(),
    };
    stop[reason]();
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledTimes(reason === 'mode' ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['resolve', 'reject'] as const)('#209 ignores a late calendar %s after disable', async settle => {
    expect.assertions(5);
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise);
    const badge = useBadgeStore();
    await badge.initBadgeStore();
    await tick();
    badge.enableBadge = false;
    await tick();
    held[settle](today('Old'));
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(last()).toMatchObject(clear);
    expect(text).toHaveBeenLastCalledWith({ text: '' });
    expect(title).toHaveBeenLastCalledWith({ title: '' });
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['mode', 'profile', 'reauthenticate'] as const)('#209 clears the old title during a slow %s transition', async phase => {
    expect.assertions(4);
    const badge = useBadgeStore();
    await badge.initBadgeStore();
    await tick();
    expect(last()?.title).toContain('North');
    const held = Promise.withResolvers<unknown>();
    progress.mockReturnValueOnce(held.promise);
    calendar.mockReturnValueOnce(held.promise);
    const transition = {
      mode: () => {
        badge.badgeMode = 'progress';
      },
      profile: () => {
        user.value = 'South';
        badge.badgeMode = 'progress';
      },
      reauthenticate: () => {
        isAuthenticated.value = false;
        user.value = 'South';
        isAuthenticated.value = true;
      },
    };
    transition[phase]();
    await tick();
    expect(text).toHaveBeenLastCalledWith({ text: '' });
    expect(title).toHaveBeenLastCalledWith({ title: '' });
    held.resolve([]);
    await tick();
    expect(last()).toMatchObject(clear);
  });

  it.each(['disable', 'logout', 'mode', 'profile', 'reauthenticate'] as const)(
    '#209 preserves a clear through immediate popup closure on %s',
    async phase => {
      expect.assertions(3);
      const badge = useBadgeStore();
      const startup = new AbortController();
      await badge.initBadgeStore(startup.signal);
      await tick();
      expect(last()?.title).toContain('North');
      const clearBadge = {
        mode: () => {
          badge.badgeMode = 'progress';
        },
        profile: () => {
          user.value = 'South';
        },
        reauthenticate: () => {
          isAuthenticated.value = false;
          user.value = 'South';
          isAuthenticated.value = true;
        },
        disable: () => {
          badge.enableBadge = false;
        },
        logout: () => {
          isAuthenticated.value = false;
        },
      };
      clearBadge[phase]();
      startup.abort();
      await tick();
      expect(text).toHaveBeenLastCalledWith({ text: '' });
      expect(title).toHaveBeenLastCalledWith({ title: '' });
    },
  );

  it('#209 rejects a delayed worker dispatch after a view closes', async () => {
    expect.assertions(2);
    const startup = new AbortController();
    const gate = Promise.withResolvers<void>();
    send.mockImplementationOnce(async ({ payload }) => {
      await gate.promise;
      await applyBadge(payload);
    });
    await useBadgeStore().initBadgeStore(startup.signal);
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    startup.abort();
    gate.resolve();
    await tick();
    expect(text).not.toHaveBeenCalled();
  });

  it.each(['pending', 'delivered'] as const)('#209 preserves the newest available result after closing a %s panel', async phase => {
    expect.assertions(3);
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await useBadgeStore().initBadgeStore();
    await tick();
    const panel = createPinia();
    await useBadgeStore(panel).initBadgeStore();
    await tick();
    const settle = { delivered: () => second.resolve(today('Panel')), pending: () => disposePinia(panel) };
    settle[phase]();
    await tick();
    const finish = { delivered: () => disposePinia(panel), pending: () => second.resolve(today('Discarded')) };
    finish[phase]();
    first.resolve(today('Popup'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(last()?.title).toContain(phase === 'delivered' ? 'Panel' : 'Popup');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['pending', 'delivered'] as const)('#209 keeps a %s popup result when a panel receives the same mode change and closes', async phase => {
    expect.assertions(4);
    const popup = useBadgeStore();
    await popup.initBadgeStore();
    await tick();
    const panel = createPinia();
    await useBadgeStore(panel).initBadgeStore();
    await tick();

    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    progress.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    title.mockClear();
    popup.badgeMode = 'progress';
    await tick();
    const deliver = () => first.resolve([{ type: 'movie', title: 'Popup' }]);
    const sync = () => listeners.forEach(callback => callback({ 'settings.badge': { newValue: { enableBadge: true, badgeMode: 'progress' } } }));
    const close = () => disposePinia(panel);
    const steps = { pending: [sync, close, deliver], delivered: [deliver, sync, close] };
    const [firstStep, secondStep, thirdStep] = steps[phase];
    firstStep();
    await tick();
    secondStep();
    await tick();
    thirdStep();
    second.resolve([{ type: 'movie', title: 'Panel' }]);
    await tick();

    expect(progress).toHaveBeenCalledTimes(2);
    expect(title).toHaveBeenCalledTimes(2);
    expect(title).toHaveBeenNthCalledWith(1, { title: '' });
    expect(title).toHaveBeenLastCalledWith({ title: expect.stringContaining('Popup') });
  });

  it('#209 clears the old title when a new panel restores the next mode before the popup receives it', async () => {
    expect.assertions(5);
    await useBadgeStore().initBadgeStore();
    await tick();
    expect(last()?.title).toContain('North');
    const panel = createPinia();
    const settings = { enableBadge: true, badgeMode: 'progress' };
    get.mockResolvedValueOnce(settings);
    const pending = Promise.withResolvers<unknown>();
    progress.mockReturnValue(pending.promise);
    await useBadgeStore(panel).initBadgeStore();
    await tick();
    expect(last()).toMatchObject(clear);
    listeners.forEach(callback => callback({ 'settings.badge': { newValue: settings } }));
    await tick();
    expect(progress).toHaveBeenCalledTimes(2);
    expect(title).toHaveBeenCalledTimes(2);
    disposePinia(panel);
    pending.resolve([{ type: 'movie', title: 'Next' }]);
    await tick();
    expect(last()?.title).toContain('Next');
  });

  it('#209 keeps a completed popup result while a temporary panel closes', async () => {
    expect.assertions(3);
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await useBadgeStore().initBadgeStore();
    await tick();
    const panel = createPinia();
    await useBadgeStore(panel).initBadgeStore();
    await tick();
    first.resolve(today('Popup'));
    await tick();
    disposePinia(panel);
    second.resolve(today('Discarded'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(title).toHaveBeenLastCalledWith({ title: expect.stringContaining('Popup') });
    expect(text).toHaveBeenLastCalledWith({ text: '1' });
  });

  it('#209 applies progress immediately, then replaces it if progress becomes unavailable', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise);
    const badge = useBadgeStore();
    await badge.initBadgeStore();
    await tick();
    badge.badgeMode = 'progress';
    await tick();
    expect(last()).toMatchObject({ text: '1', title: 'Progress\n\nmovie |  Next' });
    isProgressEnabled.value = false;
    await tick();
    held.resolve(today('Old'));
    await tick();
    expect(badge.badgeMode).toBe('calendar');
    expect(last()?.title).toContain('North');
    expect(calendar).toHaveBeenCalledTimes(2);
  });

  it('#209 clears the previous profile while the next account loads, including on logout', async () => {
    expect.assertions(5);
    const badge = useBadgeStore();
    await badge.initBadgeStore();
    await tick();
    expect(last()?.title).toContain('North');
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise);
    user.value = 'South';
    await tick();
    expect(last()).toMatchObject(clear);
    isAuthenticated.value = false;
    held.resolve(today('South'));
    await tick();
    expect(last()).toMatchObject(clear);
    expect(calendar).toHaveBeenCalledTimes(2);
    calendar.mockResolvedValue(today('East'));
    isAuthenticated.value = true;
    await tick();
    expect(last()?.title).toContain('East');
  });

  it('#209 runs the latest read even when the original has not completed', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise).mockResolvedValueOnce(today('Latest'));
    const badge = useBadgeStore();
    await badge.initBadgeStore();
    await tick();
    badge.enableBadge = false;
    badge.enableBadge = true;
    await tick();
    expect(last()?.title).toContain('Latest');
    held.resolve(today('First'));
    await tick();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(last()?.title).toContain('Latest');
  });

  it('#209 drops pending work and removes watchers on teardown', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise);
    const badge = useBadgeStore();
    const startup = new AbortController();
    await badge.initBadgeStore(startup.signal);
    await tick();
    startup.abort();
    held.reject(new Error('late'));
    user.value = 'South';
    await tick();
    expect(calendar).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('#209 discards an earlier restore and does not install watchers twice', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<unknown>();
    get.mockReturnValueOnce(held.promise);
    const badge = useBadgeStore();
    const first = badge.initBadgeStore();
    await badge.initBadgeStore();
    held.resolve({ enableBadge: false, badgeMode: 'progress' });
    await first;
    await tick();
    expect(badge.enableBadge).toBeTruthy();
    expect(last()?.title).toContain('North');
    badge.enableBadge = false;
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('#209 accepts a newer view clearing the badge while a different view is fetching', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise);
    await useBadgeStore().initBadgeStore();
    await tick();
    const panel = createPinia();
    try {
      get.mockResolvedValueOnce({ enableBadge: false, badgeMode: 'calendar' });
      await useBadgeStore(panel).initBadgeStore();
      await tick();
      held.resolve(today('Old'));
      await tick();
      expect(send).toHaveBeenCalledTimes(1);
      expect(last()).toMatchObject(clear);
      expect(text).toHaveBeenLastCalledWith({ text: '' });
    } finally {
      disposePinia(panel);
    }
  });

  it('#209 keeps a disable from another view when the initial settings read finishes late', async () => {
    expect.assertions(5);
    const held = Promise.withResolvers<unknown>();
    get.mockReturnValueOnce(held.promise);
    const badge = useBadgeStore();
    const starting = badge.initBadgeStore();
    listeners.forEach(callback => callback({ 'settings.badge': { newValue: { enableBadge: false, badgeMode: 'progress' } } }));
    held.resolve({ enableBadge: true, badgeMode: 'calendar' });
    await starting;
    await tick();
    user.value = 'Other';
    await tick();
    expect(badge.enableBadge).toBeFalsy();
    expect(last()).toMatchObject(clear);
    expect(calendar).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    badge.$dispose();
    expect(listeners.size).toBe(0);
  });

  it('#209 handles settings removal while a panel is loading', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<unknown>();
    calendar.mockReturnValueOnce(held.promise);
    const badge = useBadgeStore();
    await badge.initBadgeStore();
    await tick();
    listeners.forEach(callback => callback({ 'settings.badge': {} }));
    held.resolve(today('Old'));
    await tick();
    expect(badge.enableBadge).toBeFalsy();
    expect(last()).toMatchObject(clear);
    expect(send).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();
  });

  it('#209 serializes toolbar writes and discards a superseded message at the worker', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<void>();
    text.mockReturnValueOnce(held.promise);
    const first = (await claimBadge())?.requestId;
    const older = applyBadge({ requestId: first, text: '1', title: 'Past' });
    await tick();
    const current = (await claimBadge())?.requestId;
    const clearing = applyBadge({ requestId: current, ...clear });
    const late = applyBadge({ requestId: first, text: '2', title: 'Stale' });
    await tick();
    expect(title).toHaveBeenCalledTimes(1);
    held.resolve();
    await Promise.all([older, clearing, late]);
    expect(title).toHaveBeenCalledTimes(2);
    expect(title).toHaveBeenLastCalledWith({ title: '' });
    expect(text).toHaveBeenLastCalledWith({ text: '' });
  });

  it('#209 clears stale text on timeout and recovers on a subsequent change', async () => {
    expect.assertions(3);
    const badge = useBadgeStore();
    calendar.mockReturnValueOnce(new Promise<never>(() => {}));
    await badge.initBadgeStore();
    await vi.advanceTimersByTimeAsync(15001);
    expect(last()).toMatchObject(clear);
    expect(notify).toHaveBeenCalledTimes(1);
    badge.badgeMode = 'progress';
    await tick();
    expect(last()?.title).toContain('Next');
  });
});
