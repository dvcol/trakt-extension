import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deferred, expectedOutcome, inspectRequest } from './fixtures';

import type { Pinia } from 'pinia';

import { TraktService } from '~/services/trakt.service';
import { useAppStateStore } from '~/stores/app-state.store';
import { useActivityStore } from '~/stores/data/activity.store';
import { useWatchingStore } from '~/stores/data/watching.store';
import { useRouterStore } from '~/stores/router.store';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { useBadgeStore } from '~/stores/settings/badge.store';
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
vi.mock('~/utils/i18n.utils', () => ({ initLocalI18n: () => ({ promise: Promise.resolve() }), useI18n: () => () => 'label' }));

/** Sample the two gates that the router awaits, even when startup rejects. */
async function readiness() {
  const auth = useAuthSettingsStore();
  const app = useAppStateStore();
  const authReady = await Promise.race([auth.waitAuthReady, Promise.resolve(false)]);
  const appReady = await Promise.race([app.waitAppReady, Promise.resolve(false)]);
  return { authReady, appReady, authenticated: auth.isAuthenticated };
}

/** Only classify a parse error when the storage read itself failed with that error. */
async function boot() {
  const reads = vi.spyOn(storage.sync, 'get');
  try {
    await initServices({ web: true });
    return 'ready';
  } catch (error) {
    if (error instanceof SyntaxError) {
      const failedRead = reads.mock.settledResults.some(read => read.type === 'rejected' && read.value === error);
      if (failedRead) return 'invalid storage';
      throw error;
    }
    if (error instanceof Error) return error.message;
    throw error;
  }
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
    const read = vi.spyOn(storage.sync, 'get').mockReturnValueOnce(settings.promise);
    const subscribe = vi.spyOn(storage.sync, 'listen');
    const booting = initServices({ web: true }, startup.signal);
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
    expect.assertions(1);
    localStorage.setItem('trakt-sync-storage', '{');
    const result = await boot();
    expect({ result, ...(await readiness()) }).toStrictEqual(
      expectedOutcome({
        baseline: { result: 'invalid storage', authReady: false, appReady: false, authenticated: false },
        target: { result: 'ready', authReady: true, appReady: true, authenticated: false },
      }),
    );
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
