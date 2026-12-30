import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';
import { extensionLogin, loginCallback } from './login.mock';
import { useUserSettingsStore } from './user.store';

import type { Pinia } from 'pinia';

import { deferred } from '~/regression/fixtures';
import { clearProfileCache } from '~/services/trakt/profile-cache';
import { TraktService } from '~/services/trakt.service';
import { traktClientSettings } from '~/settings/trakt.api';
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
const profileKey = 'settings.user.first';
const key = 'settings.auth.first';
const grant = (token: string, lifetime = 3600000) => ({ access_token: token, refresh_token: token, expires: Date.now() + lifetime });
const profile = (name = 'Viewer', username = account) => ({ user: { username, name } });

describe('trakt account reads', () => {
  let pinia: Pinia;
  let extension: ReturnType<typeof extensionLogin>;

  beforeEach(async () => {
    extension = extensionLogin();
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', account);
    await storage.sync.set(key, { trakt: grant('first') });
  });

  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    extension.restore();
    vi.unstubAllGlobals();
    transport.mockReset();
    localStorage.clear();
  });

  it('unblocks startup after renewal while the optional profile response is pending', async () => {
    expect.assertions(4);
    await storage.sync.set(key, { trakt: grant('first', -1000) });
    vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const auth = useAuthSettingsStore();
    const startup = auth.initAuthStore();
    await started.promise;
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(auth.loading).toBeFalsy();
      expect(auth.isAuthenticated).toBeTruthy();
      await expect(Promise.race([auth.waitAuthReady, Promise.resolve(false)])).resolves.toBeTruthy();
    } finally {
      gate.resolve(Response.json(profile()));
      await startup;
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(useUserSettingsStore().userSetting).toMatchObject(profile());
  });

  it('releases the profile spinner if saving a renewed profile stalls', async () => {
    expect.assertions(4);
    await storage.sync.set(key, { trakt: grant('first', -1000) });
    vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport.mockResolvedValueOnce(Response.json(profile()));
    const started = deferred<void>();
    const gate = deferred<void>();
    const write = storage.sync.set;
    vi.spyOn(storage.sync, 'set').mockImplementation(async (...args) => {
      if (args[0] === profileKey) {
        started.resolve();
        await gate.promise;
      }
      await write(...args);
    });
    const auth = useAuthSettingsStore();
    const startup = auth.initAuthStore();
    await started.promise;
    try {
      await vi.advanceTimersByTimeAsync(15001);
      expect(auth.isAuthenticated).toBeTruthy();
      expect(auth.loading).toBeFalsy();
      expect(useUserSettingsStore().userSettingLoading).toBeFalsy();
    } finally {
      gate.resolve();
      await startup;
      await vi.advanceTimersByTimeAsync(1);
    }
    await expect(storage.sync.get(profileKey)).resolves.toBeUndefined();
  });

  it('keeps the newest profile after two reads finish out of order', async () => {
    expect.assertions(3);
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(profile('New')));
    const first = store.fetchUserSettings();
    await started.promise;
    try {
      await store.fetchUserSettings();
      expect(store.userSetting).toMatchObject(profile('New'));
    } finally {
      gate.resolve(Response.json(profile('Old')));
      await first;
    }
    expect(store.userSetting).toMatchObject(profile('New'));
    await expect(storage.sync.get(profileKey)).resolves.toMatchObject(profile('New'));
  });

  it.each(['Current', 'Original'])('#505 rejects a late response after another view saved %s', async name => {
    expect.assertions(5);
    await storage.sync.set(profileKey, profile('Original'));
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    await store.initUserStore();
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(profile(name)));
    const waiting = store.fetchUserSettings();
    const peer = createPinia();
    try {
      await started.promise;
      // Both documents have already restored this grant. A second login would replace the test transport's owner.
      useAuthSettingsStore(peer).$patch({ user: account, auths: { [account]: { trakt: grant('first') } } });
      const other = useUserSettingsStore(peer);
      await other.fetchUserSettings();
      expect(other.userSetting).toMatchObject(profile(name));
      await expect(storage.sync.get(profileKey)).resolves.toMatchObject(profile(name));
    } finally {
      gate.resolve(Response.json(profile('Stale')));
      await waiting;
      disposePinia(peer);
      setActivePinia(pinia);
    }
    expect(store.userSetting?.user?.name).not.toBe('Stale');
    expect(store.userSettingLoading).toBeFalsy();
    await expect(storage.sync.get(profileKey)).resolves.toMatchObject(profile(name));
  });

  it.each(['set', 'get'] as const)('#505 lets logout finish while a profile marker %s is stalled', async operation => {
    expect.assertions(4);
    await storage.sync.set(profileKey, profile());
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    await store.initUserStore();
    const gate = deferred<void>();
    const started = deferred<void>();
    const { get, set } = storage.local;
    const hold = async (name: string) => {
      if (!name.endsWith(':profile-read')) return;
      started.resolve();
      await gate.promise;
    };
    const stall = {
      set: () =>
        vi.spyOn(storage.local, 'set').mockImplementation(async (name, value) => {
          await hold(name);
          return set(name, value);
        }),
      get: () =>
        vi.spyOn(storage.local, 'get').mockImplementation(async <Stored>(name: string) => {
          await hold(name);
          return get<Stored>(name);
        }),
    };
    stall[operation]();
    transport.mockResolvedValueOnce(Response.json(profile('Late')));
    const read = store.fetchUserSettings();
    await started.promise;
    const logout = TraktService.logout(account);
    try {
      await vi.advanceTimersByTimeAsync(15001);
      await expect(Promise.race([logout, Promise.resolve('blocked')])).resolves.toBeUndefined();
      await expect(storage.sync.get(profileKey)).resolves.toBeUndefined();
    } finally {
      gate.resolve();
      await Promise.all([read, logout]);
      await vi.advanceTimersByTimeAsync(1);
    }
    await expect(storage.local.getAll('^trakt-profile:first:')).resolves.toStrictEqual({});
    expect(store.userSetting).toBeUndefined();
  });

  it('#505 removes a stalled reservation if another view signed out while it was saving', async () => {
    expect.assertions(3);
    await useAuthSettingsStore().initAuthStore();
    const gate = deferred<void>();
    const started = deferred<void>();
    const { set } = storage.local;
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async (name, value) => {
      started.resolve();
      await gate.promise;
      return set(name, value);
    });
    const read = useUserSettingsStore().fetchUserSettings();
    await started.promise;
    try {
      await storage.sync.remove(key);
      await clearProfileCache('trakt', account);
    } finally {
      gate.resolve();
      await read;
    }
    await expect(storage.local.getAll('^trakt-profile:first:')).resolves.toStrictEqual({});
    await expect(storage.sync.get(profileKey)).resolves.toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  });

  it('#505 preserves a pending refresh when quota cleanup evicts calendar data', async () => {
    expect.assertions(3);
    vi.stubGlobal('chrome', undefined);
    const usage = vi.spyOn(storage.local, 'getBytesInUse').mockResolvedValue(0);
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json([]));
    const read = store.fetchUserSettings();
    await started.promise;
    try {
      const purge = vi.spyOn(storage.local, 'removeAll');
      usage.mockResolvedValueOnce(Number.MAX_SAFE_INTEGER);
      await TraktService.calendar({ start_date: '2026-12-27', days: 7 });
      expect(purge).toHaveBeenCalledExactlyOnceWith('^trakt-profile:first:(?!meta:)');
    } finally {
      gate.resolve(Response.json(profile('Current')));
      await read;
    }
    expect(store.userSetting).toMatchObject(profile('Current'));
    await expect(storage.sync.get(profileKey)).resolves.toMatchObject(profile('Current'));
  });

  it('does not repopulate a profile after another tab signs out', async () => {
    expect.assertions(3);
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const waiting = store.fetchUserSettings();
    await started.promise;
    await storage.sync.remove(key);
    gate.resolve(Response.json(profile()));
    await waiting;
    expect(store.userSetting).toBeUndefined();
    await expect(storage.sync.get(profileKey)).resolves.toBeUndefined();
    expect(store.userSettingLoading).toBeFalsy();
  });

  it('preserves the selected profile when the reply identifies another account', async () => {
    expect.assertions(2);
    await storage.sync.set(profileKey, profile());
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    await store.initUserStore();
    transport.mockResolvedValueOnce(Response.json(profile('Other', 'second')));
    await store.fetchUserSettings();
    expect(store.userSetting).toMatchObject(profile());
    await expect(storage.sync.get(profileKey)).resolves.toMatchObject(profile());
  });

  it('keeps the loading indicator while the replacement request is outstanding', async () => {
    expect.assertions(4);
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    const started = deferred<void>();
    const gate = deferred<Response>();
    const fresh = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockReturnValueOnce(fresh.promise);
    const first = store.fetchUserSettings();
    await started.promise;
    const second = store.fetchUserSettings();
    gate.resolve(Response.json(profile('Old')));
    try {
      await first;
      expect(store.userSettingLoading).toBeTruthy();
      expect(store.userSetting).toBeUndefined();
    } finally {
      fresh.resolve(Response.json(profile('New')));
      await second;
    }
    expect(store.userSettingLoading).toBeFalsy();
    expect(store.userSetting).toMatchObject(profile('New'));
  });

  it('cancels the pending account request during eviction and accepts the next one', async () => {
    expect.assertions(4);
    await useAuthSettingsStore().initAuthStore();
    const store = useUserSettingsStore();
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(Response.json(profile('New')));
    const pending = store.fetchUserSettings();
    await started.promise;
    await TraktService.evict.settings();
    try {
      await pending;
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      expect(store.userSettingLoading).toBeFalsy();
      await store.fetchUserSettings();
      expect(store.userSetting).toMatchObject(profile('New'));
    } finally {
      gate.resolve(Response.json(profile('Old')));
    }
    await expect(storage.sync.get(profileKey)).resolves.toMatchObject(profile('New'));
  });

  it('leaves the saved profile alone if another view has already signed out', async () => {
    expect.assertions(2);
    await useAuthSettingsStore().initAuthStore();
    await storage.sync.remove(key);
    await useUserSettingsStore().fetchUserSettings();
    expect(transport).not.toHaveBeenCalled();
    await expect(storage.sync.get(profileKey)).resolves.toBeUndefined();
  });

  it.each([
    { name: 'complete', data: profile() },
    { name: 'nullable', data: { user: { username: account, name: null, location: null }, limits: null } },
  ])('undoes a $name profile write that spans a sign-out in another tab', async ({ data }) => {
    expect.assertions(3);
    await useAuthSettingsStore().initAuthStore();
    transport.mockResolvedValueOnce(Response.json(data));
    const started = deferred<void>();
    const gate = deferred<void>();
    const write = storage.sync.set;
    vi.spyOn(storage.sync, 'set').mockImplementation(async (...args) => {
      if (args[0] === profileKey) {
        started.resolve();
        await gate.promise;
      }
      await write(...args);
    });
    const store = useUserSettingsStore();
    const waiting = store.fetchUserSettings();
    await started.promise;
    await storage.sync.remove(key);
    gate.resolve();
    await waiting;
    expect(store.userSetting).toBeUndefined();
    await expect(storage.sync.get(profileKey)).resolves.toBeUndefined();
    expect(store.userSettingLoading).toBeFalsy();
  });

  it('renews an expired active session once before reading the account through the PWA proxy', async () => {
    expect.assertions(6);
    await useAuthSettingsStore().initAuthStore();
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed', 7200000));
    vi.advanceTimersByTime(3600001);
    const { corsProxy, corsPrefix } = traktClientSettings;
    transport.mockResolvedValueOnce(Response.json(profile()));
    try {
      traktClientSettings.corsProxy = 'https://proxy.invalid';
      traktClientSettings.corsPrefix = 'api-trakt';
      await useUserSettingsStore().fetchUserSettings();
    } finally {
      traktClientSettings.corsProxy = corsProxy;
      traktClientSettings.corsPrefix = corsPrefix;
    }
    expect(refresh).toHaveBeenCalledExactlyOnceWith('first');
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0];
    expect(String(url)).toBe('https://proxy.invalid/api-trakt/users/settings');
    expect(options).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer renewed');
    expect(useUserSettingsStore().userSetting).toMatchObject(profile());
  });

  it('identifies a new login using only its candidate session', async () => {
    expect.assertions(5);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    transport
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'candidate',
          refresh_token: 'candidate',
          created_at: Math.floor(Date.now() / 1000),
          expires_in: 3600,
          token_type: 'bearer',
          scope: 'public',
        }),
      )
      .mockResolvedValueOnce(Response.json(profile('Second', 'second')));
    await TraktService.login(await loginCallback());
    expect(transport).toHaveBeenCalledTimes(2);
    const [url, options] = transport.mock.calls[1];
    expect(new URL(String(url)).pathname).toMatch(/\/users\/settings$/u);
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer candidate');
    expect(auth.user).toBe('second');
    await expect(storage.sync.get(key)).resolves.toMatchObject({ trakt: { access_token: 'first' } });
  });
  it('abandons a stalled candidate lookup without installing its session', async () => {
    expect.assertions(5);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const started = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'candidate',
          refresh_token: 'candidate',
          created_at: Math.floor(Date.now() / 1000),
          expires_in: 3600,
          token_type: 'bearer',
          scope: 'public',
        }),
      )
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      });
    const waiting = Promise.allSettled([TraktService.login(await loginCallback())]);
    await started.promise;
    try {
      await vi.advanceTimersByTimeAsync(15001);
      await expect(waiting).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
      expect(transport.mock.calls[1][1]?.signal?.aborted).toBeTruthy();
    } finally {
      gate.resolve(Response.json(profile('Second', 'second')));
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(auth.user).toBe(account);
    await expect(storage.sync.get('settings.user.second')).resolves.toBeUndefined();
    await expect(storage.sync.get('settings.auth.second')).resolves.toBeUndefined();
  });
});
