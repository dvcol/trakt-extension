import { LogLevel } from '@dvcol/common-utils/common/logger';
import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deferred, inspectRequest } from './fixtures';

import type { Pinia } from 'pinia';

import { TraktService } from '~/services/trakt.service';
import { useAppStateStore } from '~/stores/app-state.store';
import { useActivityStore } from '~/stores/data/activity.store';
import { useHistoryStore } from '~/stores/data/history.store';
import { useMovieStore } from '~/stores/data/movie.store';
import { useWatchingStore } from '~/stores/data/watching.store';
import { useRouterStore } from '~/stores/router.store';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { useBadgeStore } from '~/stores/settings/badge.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useLogStore } from '~/stores/settings/log.store';
import { sendMessage } from '~/utils/browser/browser-message.utils';
import { storage } from '~/utils/browser/browser-storage.utils';
import { initServices } from '~/web/init-services';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/utils/window.utils', () => ({ watchBreakpoint: () => ({ bottom: {}, minimum: {}, floating: {} }) }));
vi.mock('~/utils/browser/browser-message.utils', () => ({ sendMessage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('~/services/logger.service', () => ({ Logger: { colorize: () => [], debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/utils/i18n.utils', () => ({ initLocalI18n: () => Promise.resolve(), useI18n: () => () => 'label' }));

/** Sample the two gates that the router awaits, even when startup rejects. */
async function readiness() {
  const auth = useAuthSettingsStore();
  const app = useAppStateStore();
  const authReady = await Promise.race([auth.waitAuthReady, Promise.resolve(false)]);
  const appReady = await Promise.race([app.waitAppReady, Promise.resolve(false)]);
  return { authReady, appReady, authenticated: auth.isAuthenticated };
}

async function boot() {
  await initServices({ web: true });
  return (await readiness()).appReady ? 'ready' : 'pending';
}

/** Seed web storage before the auth store reads the last profile. */
async function saveSession(lifetime = 86400000) {
  await storage.sync.set('settings.last-user', 'viewer');
  await storage.sync.set('settings.auth.viewer', { trakt: { access_token: 'fixture', refresh_token: 'fixture', expires: Date.now() + lifetime } });
}

describe('web startup', () => {
  let pinia: Pinia;
  const unexpectedRequests = new Set<string>();

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockImplementation(async (resource, options) => {
      const request = inspectRequest(resource, options);
      const route = `${request.method} ${new URL(request.url).pathname}`;
      if (route === 'GET /3/configuration')
        return Response.json({ images: { secure_base_url: 'https://images.example.test/', poster_sizes: ['w300'], still_sizes: ['w300'] } });
      if (route === 'GET /sync/last_activities') return Response.json({ all: '2026-03-01T04:05:06Z' });
      unexpectedRequests.add(route);
      throw new Error(`Unexpected startup request ${route}`);
    });
    vi.spyOn(TraktService.checkin, 'watching').mockResolvedValue(undefined);
  });

  afterEach(() => {
    useLogStore().destroyLogStore();
    useActivityStore().destroyActivityStore();
    useWatchingStore().destroyWatchingStore();
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    transport.mockReset();
    localStorage.clear();
    if (unexpectedRequests.size) {
      const requests = Array.from(unexpectedRequests);
      unexpectedRequests.clear();
      throw new Error(`Unexpected startup requests ${requests.join(', ')}`);
    }
  });

  it('#259 stops before subscribing or starting the next profile after removal', async () => {
    expect.assertions(4);
    const startup = new AbortController();
    const settings = deferred<undefined>();
    const reading = deferred<void>();
    const read = vi.spyOn(storage.sync, 'get').mockImplementationOnce(() => {
      reading.resolve();
      return settings.promise;
    });
    const subscribe = vi.spyOn(storage.sync, 'listen');
    const booting = initServices({ web: true }, startup.signal);
    await reading.promise;
    expect(read).toHaveBeenCalledWith('settings.logs');

    startup.abort();
    const replacement = createPinia();
    setActivePinia(replacement);
    try {
      const restore = vi.spyOn(useAuthSettingsStore(), 'initAuthStore');
      settings.resolve(undefined);
      await expect(booting).resolves.toBeUndefined();
      expect(subscribe).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
    } finally {
      disposePinia(replacement);
      setActivePinia(pinia);
    }
  });

  it('#259 skips account selection when removal interrupts credential restore', async () => {
    expect.assertions(3);
    const startup = new AbortController();
    const credentials = deferred<Record<string, never>>();
    const reading = deferred<void>();
    const read = vi.spyOn(storage.sync, 'getAll').mockImplementationOnce(() => {
      reading.resolve();
      return credentials.promise;
    });
    const listen = vi.spyOn(TraktService, 'listen');
    const restoring = useAuthSettingsStore().initAuthStore(startup.signal);
    await reading.promise;
    expect(read).toHaveBeenCalledWith('settings.auth.');

    startup.abort();
    credentials.resolve({});
    await restoring;
    expect(listen).not.toHaveBeenCalled();
    await expect(readiness()).resolves.toStrictEqual({ authReady: false, appReady: false, authenticated: false });
  });

  it('#259 cancels a Simkl callback waiting for the selected profile', async () => {
    expect.assertions(3);
    const startup = new AbortController();
    const selected = deferred<string>();
    const reading = deferred<void>();
    const read = vi.spyOn(storage.sync, 'get').mockImplementationOnce(() => {
      reading.resolve();
      return selected.promise;
    });
    const changeUser = vi.spyOn(TraktService, 'changeUser');
    const login = vi.spyOn(TraktService.simkl, 'login');
    useRouterStore().setRouteParam({ code: 'fixture', simkl: '1' });
    const restoring = useAuthSettingsStore().initAuthStore(startup.signal);
    await reading.promise;
    expect(read).toHaveBeenCalledWith('settings.last-user');
    startup.abort();
    selected.resolve('viewer');
    await restoring;
    expect(changeUser).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
  });

  it('#259 skips badge updates after removal during settings restore', async () => {
    expect.assertions(2);
    const startup = new AbortController();
    const settings = deferred<undefined>();
    const read = vi.spyOn(storage.sync, 'get').mockReturnValueOnce(settings.promise);
    vi.mocked(sendMessage).mockClear();
    const restoring = useBadgeStore().initBadgeStore(startup.signal);
    expect(read).toHaveBeenCalledWith('settings.badge');
    startup.abort();
    settings.resolve(undefined);
    await restoring;
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('#186 leaves both route gates recoverable after a failed offline refresh', async () => {
    expect.assertions(2);
    await saveSession(-1000);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('offline'));
    const result = await boot();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect({ result, ...(await readiness()) }).toStrictEqual({ result: 'ready', authReady: true, appReady: true, authenticated: false });
  });

  function library() {
    const history = vi.spyOn(TraktService, 'history').mockResolvedValue({ data: [] });
    const watched = vi.spyOn(TraktService.progress.movie, 'watched').mockResolvedValue([]);
    const collected = vi.spyOn(TraktService.progress.movie, 'collection').mockResolvedValue([]);
    const counts = () => [history, watched, collected].map(spy => spy.mock.calls.length);
    return { history, watched, collected, counts };
  }

  async function enableLibrary() {
    await storage.local.set('data.history', { init: true, pageSize: 50, extended: true });
    await storage.local.set('data.movie', { init: true });
  }

  it('#221 opens the first route before optional library reads settle', async () => {
    expect.assertions(10);
    await saveSession();
    await enableLibrary();
    const { history, watched, collected, counts } = library();
    const gate = deferred<never>();
    history.mockReturnValueOnce(gate.promise);
    watched.mockReturnValueOnce(gate.promise);
    collected.mockReturnValueOnce(gate.promise);
    const started = boot();
    await vi.advanceTimersByTimeAsync(500);
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: true });
    await expect(started).resolves.toBe('ready');
    expect(useAppStateStore().startupFailure).toBeUndefined();
    expect(counts()).toStrictEqual([1, 1, 1]);
    expect(history.mock.calls[0][0]).toMatchObject({ pagination: { limit: 50 }, extended: 'full' });
    const route = useHistoryStore().refreshHistory();
    expect(counts()).toStrictEqual([1, 1, 1]);
    await vi.advanceTimersByTimeAsync(15000);
    await route;
    expect([useHistoryStore().loading, useMovieStore().loadingWatched, useMovieStore().loadingCollected]).toStrictEqual([false, false, false]);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(100);
    expect(counts()).toStrictEqual([2, 2, 2]);
    gate.reject(new Error('late response'));
    await vi.advanceTimersByTimeAsync(100);
    window.dispatchEvent(new Event('online'));
    expect(counts()).toStrictEqual([2, 2, 2]);
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
  });

  it.each([
    { label: 'History', key: 'history', expected: [2, 1, 1] },
    { label: 'watched movies', key: 'watched', expected: [1, 2, 1] },
    { label: 'collected movies', key: 'collected', expected: [1, 1, 2] },
  ] as const)('#221 retries only failed $label on reconnect', async ({ key, expected }) => {
    expect.assertions(5);
    await saveSession();
    await enableLibrary();
    const requests = library();
    requests[key].mockRejectedValueOnce(new Error('offline'));
    const started = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(started).resolves.toBe('ready');
    expect(useAppStateStore().startupFailure).toBeUndefined();
    expect(requests.counts()).toStrictEqual([1, 1, 1]);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(100);
    expect(requests.counts()).toStrictEqual(expected);
    window.dispatchEvent(new Event('online'));
    expect(requests.counts()).toStrictEqual(expected);
  });

  it('#221 keeps signed out startup free of personal requests', async () => {
    expect.assertions(3);
    await enableLibrary();
    const requests = library();
    const started = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(started).resolves.toBe('ready');
    expect(useAuthSettingsStore().isAuthenticated).toBeFalsy();
    window.dispatchEvent(new Event('online'));
    expect(requests.counts()).toStrictEqual([0, 0, 0]);
  });

  it('#221 cancels all three preloads when the view is removed', async () => {
    expect.assertions(4);
    await saveSession();
    await enableLibrary();
    const { history, watched, collected, counts } = library();
    const gate = deferred<never>();
    history.mockReturnValueOnce(gate.promise);
    watched.mockReturnValueOnce(gate.promise);
    collected.mockReturnValueOnce(gate.promise);
    const view = new AbortController();
    const startup = initServices({ web: true }, view.signal);
    await vi.advanceTimersByTimeAsync(1000);
    await startup;
    expect(counts()).toStrictEqual([1, 1, 1]);
    view.abort();
    expect([history.mock.calls[0][2], watched.mock.calls[0][1], collected.mock.calls[0][1]].map(signal => signal?.aborted)).toStrictEqual([
      true,
      true,
      true,
    ]);
    gate.reject(new Error('late response'));
    await vi.advanceTimersByTimeAsync(100);
    window.dispatchEvent(new Event('online'));
    expect(counts()).toStrictEqual([1, 1, 1]);
    expect(useAppStateStore().startupFailure).toBeUndefined();
  });

  it('#221 bounds slow optional preferences and ignores late replies', async () => {
    expect.assertions(4);
    await saveSession();
    const requests = library();
    const gate = deferred<{ init: boolean }>();
    const get = storage.local.get.bind(storage.local);
    vi.spyOn(storage.local, 'get').mockImplementation(key => (key === 'data.history' || key === 'data.movie' ? gate.promise : get(key)));
    const started = boot();
    await vi.advanceTimersByTimeAsync(3500);
    await expect(started).resolves.toBe('ready');
    expect(useAppStateStore().startupFailure).toBeUndefined();
    gate.resolve({ init: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests.counts()).toStrictEqual([0, 0, 0]);
    expect([useHistoryStore().init, useMovieStore().init]).toStrictEqual([false, false]);
  });

  it('#221 uses defaults for unavailable library preferences', async () => {
    expect.assertions(3);
    await saveSession();
    const requests = library();
    const get = storage.local.get.bind(storage.local);
    vi.spyOn(storage.local, 'get').mockImplementation(key =>
      key === 'data.history' || key === 'data.movie' ? Promise.reject(new Error('temporarily unavailable')) : get(key),
    );
    const started = boot();
    await vi.advanceTimersByTimeAsync(500);
    await expect(started).resolves.toBe('ready');
    expect(useAppStateStore().startupFailure).toBeUndefined();
    expect(requests.counts()).toStrictEqual([0, 0, 0]);
  });

  it('#221 ignores malformed preload flags and History page sizes', async () => {
    expect.assertions(4);
    await saveSession();
    await storage.local.set('data.history', { init: 'false', pageSize: -1, extended: 'false' });
    await storage.local.set('data.movie', { init: 'false' });
    const requests = library();
    const started = boot();
    await vi.advanceTimersByTimeAsync(500);
    await expect(started).resolves.toBe('ready');
    expect(requests.counts()).toStrictEqual([0, 0, 0]);
    expect(useHistoryStore().loadingPlaceholder).toHaveLength(100);
    expect(useHistoryStore().extended).toBeFalsy();
  });

  it('#221 handles failed preloads when enabling the option after startup', async () => {
    expect.assertions(3);
    await saveSession();
    const requests = library();
    const started = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await started;
    expect(requests.counts()).toStrictEqual([0, 0, 0]);
    requests.history.mockRejectedValueOnce(new Error('offline'));
    requests.watched.mockRejectedValueOnce(new Error('offline'));
    requests.collected.mockRejectedValueOnce(new Error('offline'));
    useMovieStore().init = true;
    useHistoryStore().init = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests.counts()).toStrictEqual([1, 1, 1]);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests.counts()).toStrictEqual([2, 2, 2]);
  });

  it.each([0, 60000])('#221 opens the shell when activity fails with polling interval %i', async polling => {
    expect.assertions(4);
    await saveSession();
    await storage.local.set('data.activity', { polling });
    const activity = vi.spyOn(TraktService, 'activity').mockRejectedValueOnce(new Error('activity offline'));
    const started = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(started).resolves.toBe('ready');
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: true });
    expect(activity).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(activity).toHaveBeenCalledTimes(2);
  });

  it('#215 finishes startup during a held activity response with polling off', async () => {
    expect.assertions(4);
    await saveSession();
    await storage.local.set('data.activity', { polling: 0 });
    const held = deferred<never>();
    const activity = vi.spyOn(TraktService, 'activity').mockReturnValueOnce(held.promise);
    const started = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: true });
    await expect(started).resolves.toBe('ready');
    expect(activity).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(16000);
    held.reject(new Error('late'));
    expect(useActivityStore().loading).toBeFalsy();
  });

  it('#216 permits recovery from unreadable local storage', async () => {
    expect.assertions(3);
    localStorage.setItem('trakt-sync-storage', '{');
    const result = await boot();
    expect({ result, ...(await readiness()) }).toStrictEqual({ result: 'ready', authReady: true, appReady: true, authenticated: false });
    expect(useAppStateStore().startupFailure).toBe('invalid');
    expect(localStorage.getItem('trakt-sync-storage')).toBe('{');
  });

  it('#216 retries a transient settings read without clearing the selected profile', async () => {
    expect.assertions(7);
    await saveSession();
    const before = localStorage.getItem('trakt-sync-storage');
    vi.spyOn(storage.sync, 'getAll').mockRejectedValueOnce(new Error('read unavailable'));
    await initServices({ web: true });
    const app = useAppStateStore();
    expect(app.startupFailure).toBe('unavailable');
    expect(app.isAppReady).toBeFalsy();
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: false });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
    const started = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await started;
    expect(app.startupFailure).toBeUndefined();
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: true });
  });

  it('#216 settles the auth gate if listing accounts fails independently', async () => {
    expect.assertions(5);
    await saveSession();
    const before = localStorage.getItem('trakt-sync-storage');
    const auth = useAuthSettingsStore();
    const waiting = auth.waitAuthReady;
    vi.spyOn(storage.sync, 'getAll').mockRejectedValueOnce(new Error('not available'));
    await expect(auth.initAuthStore()).rejects.toThrow('not available');
    await expect(waiting).resolves.toBeTruthy();
    expect(auth.recovery).toBe('retry');
    expect(auth.isAuthenticated).toBeFalsy();
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
  });

  it('#216 ignores isolated malformed records while restoring a valid account', async () => {
    expect.assertions(4);
    await saveSession();
    await storage.sync.set('settings.auth.%', { trakt: {} });
    await storage.sync.set('settings.auth.another', 'broken');
    await storage.sync.set('settings.auth.%76iewer', 'broken');
    await storage.sync.set('settings.user.%', { user: { username: 'viewer' } });
    const before = localStorage.getItem('trakt-sync-storage');
    const started = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await started;
    expect(useAppStateStore().startupFailure).toBeUndefined();
    expect(Object.keys(useAuthSettingsStore().auths)).toStrictEqual(['viewer']);
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: true });
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
  });

  it('#216 leaves a bad selection intact instead of opening another account', async () => {
    expect.assertions(3);
    await saveSession();
    await storage.sync.set('settings.last-user', 'another');
    await storage.sync.set('settings.auth.another', 'broken');
    const before = localStorage.getItem('trakt-sync-storage');
    await boot();
    expect(useAppStateStore().startupFailure).toBe('invalid');
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: false });
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
  });

  it('#216 leaves a non-object local storage area untouched', async () => {
    expect.assertions(4);
    await saveSession();
    const before = localStorage.getItem('trakt-sync-storage');
    localStorage.setItem('trakt-local-storage', '[]');
    await boot();
    expect(useAppStateStore().startupFailure).toBe('invalid');
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: false });
    expect(localStorage.getItem('trakt-local-storage')).toBe('[]');
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
  });

  it.each([
    { event: 'timer', target: undefined, sleep: 0, remaining: 45_000 },
    { event: 'visibilitychange', target: document, sleep: 36_000_000, remaining: 0 },
    { event: 'pageshow', target: window, sleep: 45_000, remaining: 0 },
    { event: 'focus', target: window, sleep: 30_000, remaining: 15_000 },
    { event: 'focus', target: window, sleep: -3_600_000, remaining: 45_000 },
  ])('#216 #533 bounds a stalled startup on $event after a $sleep ms clock change', async ({ event, target, sleep, remaining }) => {
    expect.assertions(8);
    await saveSession();
    const app = useAppStateStore();
    const saved = localStorage.getItem('trakt-sync-storage');
    const held = deferred<Record<string, never>>();
    const read = vi.spyOn(storage.sync, 'getAll').mockReturnValueOnce(held.promise);
    const startup = boot();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledExactlyOnceWith('settings.auth.');
      vi.setSystemTime(Date.now() + sleep);
      target?.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(Math.max(0, remaining - 1));
      expect(app.startupFailure).toBe(remaining ? undefined : 'timeout');
      await vi.advanceTimersByTimeAsync(1);
      expect(app.startupFailure).toBe('timeout');
      await expect(startup).resolves.toBe('ready');
      await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: false });
    } finally {
      held.resolve({});
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(localStorage.getItem('trakt-sync-storage')).toBe(saved);
    expect(useAuthSettingsStore().isAuthenticated).toBeFalsy();
    expect(app.isAppReady).toBeFalsy();
  });

  it('#216 keeps an earlier startup failure in its own view', async () => {
    expect.assertions(5);
    const first = useAppStateStore();
    const firstAuth = useAuthSettingsStore();
    const waiting = deferred<Record<string, never>>();
    const entered = deferred<void>();
    vi.spyOn(storage.sync, 'getAll').mockImplementationOnce(() => {
      entered.resolve();
      return waiting.promise;
    });
    const starting = initServices({ web: true });
    await entered.promise;
    const replacement = createPinia();
    setActivePinia(replacement);
    try {
      const current = useAppStateStore();
      waiting.reject(new Error('unavailable'));
      await starting;
      expect(getActivePinia()).toBe(replacement);
      expect(current.startupFailure).toBeUndefined();
      expect(first.startupFailure).toBe('unavailable');
      await expect(firstAuth.waitAuthReady).resolves.toBeTruthy();
      await expect(first.waitAppReady).resolves.toBeTruthy();
    } finally {
      disposePinia(replacement);
      setActivePinia(pinia);
    }
  });

  it('#216 recognizes an empty storage value as unreadable', async () => {
    expect.assertions(3);
    localStorage.setItem('trakt-sync-storage', '');
    await boot();
    expect(useAppStateStore().startupFailure).toBe('invalid');
    expect(localStorage.getItem('trakt-sync-storage')).toBe('');
    expect(useAppStateStore().isAppReady).toBeFalsy();
  });

  it('#216 rejects a selected name containing leading or trailing whitespace', async () => {
    expect.assertions(3);
    await saveSession();
    await storage.sync.set('settings.last-user', ' viewer ');
    const before = localStorage.getItem('trakt-sync-storage');
    await boot();
    expect(useAppStateStore().startupFailure).toBe('invalid');
    expect(useAuthSettingsStore().isAuthenticated).toBeFalsy();
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
  });

  it('#216 keeps valid settings and skips malformed theme and list fields', async () => {
    expect.assertions(5);
    await storage.sync.set('settings.extension', { theme: { main: 17, dark: '#abc123' }, loadLists: null });
    const before = localStorage.getItem('trakt-sync-storage');
    const startup = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await startup;
    expect(useAppStateStore().isAppReady).toBeTruthy();
    const settings = useExtensionSettingsStore();
    expect(settings.themeColors.main).toBeUndefined();
    expect(settings.themeColors.dark).toBe('#abc123');
    expect(settings.loadLists).toStrictEqual([]);
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
  });

  it('#216 distinguishes a late blocked storage read from other failures', async () => {
    expect.assertions(3);
    const read = storage.sync.get;
    vi.spyOn(storage.sync, 'get').mockImplementation(key =>
      key === 'settings.badge' ? Promise.reject(new DOMException('blocked', 'SecurityError')) : read(key),
    );
    const startup = boot();
    await vi.advanceTimersByTimeAsync(1000);
    await startup;
    expect(useAppStateStore().startupFailure).toBe('unavailable');
    expect(useAppStateStore().isAppReady).toBeFalsy();
    await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated: false });
  });

  it('#216 reports storage change counts without including account data', async () => {
    expect.assertions(2);
    await storage.sync.set('settings.logs', { logLevel: LogLevel.Debug });
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    await useLogStore().initLogStore();
    await storage.sync.set('settings.user.viewer', { user: { username: 'viewer' } });
    expect(debug).toHaveBeenCalledExactlyOnceWith('[sync] Changed storage entries', 1);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('viewer');
  });

  it('#216 keeps the original account store when the active view changes during log restoration', async () => {
    expect.assertions(5);
    const first = useAppStateStore();
    const firstAuth = useAuthSettingsStore();
    vi.spyOn(storage.sync, 'getAll').mockRejectedValueOnce(new Error('unavailable'));
    const starting = initServices({ web: true });
    const replacement = createPinia();
    setActivePinia(replacement);
    try {
      const current = useAppStateStore();
      const currentAuth = useAuthSettingsStore();
      await starting;
      expect(getActivePinia()).toBe(replacement);
      expect(current.startupFailure).toBeUndefined();
      expect(currentAuth.recovery).toBeUndefined();
      expect(first.startupFailure).toBe('unavailable');
      expect(firstAuth.recovery).toBe('retry');
    } finally {
      disposePinia(replacement);
      setActivePinia(pinia);
    }
  });

  it('#216 rejects a selected name that cannot be encoded for storage', async () => {
    expect.assertions(3);
    await saveSession();
    await storage.sync.set('settings.last-user', '\ud800');
    const before = localStorage.getItem('trakt-sync-storage');
    await boot();
    expect(useAppStateStore().startupFailure).toBe('invalid');
    expect(useAuthSettingsStore().isAuthenticated).toBeFalsy();
    expect(localStorage.getItem('trakt-sync-storage')).toBe(before);
  });

  describe.each([
    { profile: 'signed out', authenticated: false, prepare: async () => storage.sync.clear() },
    { profile: 'signed in', authenticated: true, prepare: saveSession },
  ])('$profile', ({ authenticated, prepare }) => {
    beforeEach(async () => {
      await prepare();
    });

    it('settles both gates on healthy startup', async () => {
      expect.assertions(2);
      const result = boot();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(result).resolves.toBe('ready');
      await expect(readiness()).resolves.toStrictEqual({ authReady: true, appReady: true, authenticated });
    });

    it('#221 allows the initial route when image configuration is offline', async () => {
      expect.assertions(2);
      const images = vi.spyOn(TraktService, 'tmdbConfiguration').mockRejectedValueOnce(new Error('images offline'));
      const started = boot();
      await vi.advanceTimersByTimeAsync(1000);
      const result = await started;
      expect(images).toHaveBeenCalledTimes(1);
      expect({ result, ...(await readiness()) }).toStrictEqual({ result: 'ready', authReady: true, appReady: true, authenticated });
    });

    it('#221 exposes a usable route while image configuration is still pending', async () => {
      expect.assertions(3);
      const held = deferred<void>();
      const load = TraktService.tmdbConfiguration.bind(TraktService);
      const images = vi.spyOn(TraktService, 'tmdbConfiguration').mockImplementationOnce(async () => {
        await held.promise;
        return load();
      });
      const startup = boot();
      await vi.advanceTimersByTimeAsync(60000);
      const whilePending = await readiness();
      held.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(startup).resolves.toBe('ready');
      expect(images).toHaveBeenCalledTimes(1);
      expect(whilePending).toStrictEqual({ authReady: true, appReady: true, authenticated });
    });
  });
});
