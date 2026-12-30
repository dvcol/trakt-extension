import { HttpError } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';
import { extensionLogin, loginCallback } from './login.mock';
import { useUserSettingsStore } from './user.store';

import type { Pinia } from 'pinia';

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
const key = 'settings.auth.first';
const grant = (token: string, lifetime = 3600000) => ({ access_token: token, refresh_token: token, expires: Date.now() + lifetime });
const profile = () => Response.json({ user: { username: account, name: 'Viewer' } });
const rotate = () =>
  Response.json({
    access_token: 'fresh',
    refresh_token: 'fresh',
    created_at: Math.floor(Date.now() / 1000),
    expires_in: 3600,
    token_type: 'bearer',
    scope: 'public',
  });

async function stalledRefresh() {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<ReturnType<typeof grant>>();
  const refresh = vi.spyOn(TraktService, 'renewGrant').mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  const auth = useAuthSettingsStore();
  const restoring = auth.initAuthStore();
  await started.promise;
  return { auth, refresh, gate, restoring };
}

describe('recovering the selected session', () => {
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
    await storage.sync.set(key, { trakt: grant('first', -1000) });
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

  it('#434 renews once on the OAuth host and retries a failed write without another exchange', async () => {
    expect.assertions(10);
    const saved = await storage.sync.get(key);
    transport.mockResolvedValueOnce(rotate()).mockResolvedValueOnce(profile());
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new DOMException('storage full', 'QuotaExceededError'));
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    await expect(auth.waitAuthReady).resolves.toBeTruthy();
    expect(auth.recovery).toBe('unsaved');
    await expect(storage.sync.get(key)).resolves.toStrictEqual(saved);
    const [target, init] = transport.mock.calls[0];
    const request = new Request(target, init);
    expect(request).toMatchObject({ url: 'https://auth.trakt.tv/oauth/token', method: 'POST', redirect: 'error' });
    expect(request.headers.has('authorization')).toBeFalsy();
    await expect(request.json()).resolves.toStrictEqual({
      client_id: 'fixture',
      redirect_uri: traktClientSettings.redirect_uri,
      grant_type: 'refresh_token',
      refresh_token: 'first',
    });
    await auth.importAuth();
    await vi.waitUntil(() => !useUserSettingsStore().userSettingLoading);
    expect(auth.isAuthenticated).toBeTruthy();
    expect(auth.recovery).toBeUndefined();
    await expect(storage.sync.get(key)).resolves.toMatchObject({ trakt: { access_token: 'fresh', refresh_token: 'fresh' } });
    expect(transport.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
  });

  it('#186 retries offline startup without a second sign-in and restores the result after a restart', async () => {
    expect.assertions(7);
    const requested = Promise.withResolvers<void>();
    transport
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(rotate())
      .mockImplementationOnce(async () => {
        requested.resolve();
        return profile();
      });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(auth.recovery).toBe('retry');
    expect(auth.isAuthenticated).toBeFalsy();
    await auth.importAuth();
    expect(auth.recovery).toBeUndefined();
    expect(auth.isAuthenticated).toBeTruthy();
    await requested.promise;
    auth.destroyAuthStore();
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    const reloaded = useAuthSettingsStore();
    await reloaded.initAuthStore();
    expect(reloaded.user).toBe(account);
    expect(reloaded.auth?.trakt?.access_token).toBe('fresh');
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each([
    { status: 400, error: 'invalid_grant', outcome: 'sign-in' },
    { status: 401, error: 'invalid_grant', outcome: 'sign-in' },
    { status: 400, error: 'invalid_client', outcome: 'retry' },
    { status: 429, error: 'rate_limit', outcome: 'retry' },
    { status: 503, error: 'offline', outcome: 'retry' },
    { status: 200, error: 'malformed', outcome: 'retry' },
  ])('#186 classifies $status $error without removing the saved profile', async ({ status, error, outcome }) => {
    expect.assertions(5);
    const saved = await storage.sync.get(key);
    transport.mockResolvedValueOnce(Response.json({ error }, { status }));
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    await expect(auth.waitAuthReady).resolves.toBeTruthy();
    expect(auth.isAuthenticated).toBeFalsy();
    expect(auth.recovery).toBe(outcome);
    expect(TraktService.auth.trakt?.access_token).toBeUndefined();
    await expect(storage.sync.get(key)).resolves.toStrictEqual(saved);
  });

  it('#186 releases the route when a provider never replies and ignores a late result', async () => {
    expect.assertions(5);
    const gate = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(gate.promise);
    const auth = useAuthSettingsStore();
    const restoring = auth.initAuthStore();
    const saved = await storage.sync.get(key);
    await vi.advanceTimersByTimeAsync(16000);
    await restoring;
    expect(auth.recovery).toBe('retry');
    expect(auth.loading).toBeFalsy();
    await expect(auth.waitAuthReady).resolves.toBeTruthy();
    gate.resolve(rotate());
    await vi.advanceTimersByTimeAsync(1);
    expect(auth.isAuthenticated).toBeFalsy();
    await expect(storage.sync.get(key)).resolves.toStrictEqual(saved);
  });

  it('#211 does not activate a previous profile when its delayed renewal completes', async () => {
    expect.assertions(4);
    await storage.sync.set('settings.auth.second', { trakt: grant('second') });
    const { auth, gate, restoring } = await stalledRefresh();
    await auth.setCurrentUser('second');
    gate.resolve(grant('fresh'));
    await restoring;
    expect(auth.user).toBe('second');
    expect(TraktService.auth.trakt?.access_token).toBe('second');
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ trakt: grant('fresh') });
    await expect(storage.sync.get('settings.auth.second')).resolves.toStrictEqual({ trakt: grant('second') });
  });

  it('#223 keeps a replacement written while another refresh succeeds', async () => {
    expect.assertions(3);
    const { auth, gate, restoring } = await stalledRefresh();
    const latest = { trakt: grant('newer') };
    await storage.sync.set(key, latest);
    gate.resolve(grant('stale'));
    await restoring;
    expect(auth.isAuthenticated).toBeTruthy();
    expect(TraktService.auth.trakt?.access_token).toBe('newer');
    await expect(storage.sync.get(key)).resolves.toStrictEqual(latest);
  });

  it('#223 saves a pending rotation after a quota failure without spending the original token twice', async () => {
    expect.assertions(5);
    const { auth, refresh, gate, restoring } = await stalledRefresh();
    const saved = await storage.sync.get(key);
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new DOMException('storage full', 'QuotaExceededError'));
    gate.resolve(grant('fresh'));
    await restoring;
    expect(auth.recovery).toBe('unsaved');
    await expect(storage.sync.get(key)).resolves.toStrictEqual(saved);
    await auth.importAuth();
    expect(auth.isAuthenticated).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ trakt: grant('fresh') });
  });

  it('#223 preserves logout while a rotation is in flight', async () => {
    expect.assertions(4);
    const { auth, gate, restoring } = await stalledRefresh();
    await TraktService.logout(account);
    gate.resolve(grant('late'));
    await restoring;
    expect(auth.loading).toBeFalsy();
    expect(auth.isAuthenticated).toBeFalsy();
    expect(TraktService.auth.trakt?.access_token).toBeUndefined();
    await expect(storage.sync.get(key)).resolves.toBeUndefined();
  });

  it('#223 shares a single rotation between two waiting clients', async () => {
    expect.assertions(3);
    const { auth, refresh, gate, restoring } = await stalledRefresh();
    const retry = auth.importAuth();
    gate.resolve(grant('fresh'));
    await Promise.all([restoring, retry]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(auth.isAuthenticated).toBeTruthy();
    expect(TraktService.auth.trakt?.access_token).toBe('fresh');
  });

  it.each([
    { access_token: 42 },
    { access_token: ' ' },
    { refresh_token: true },
    { refresh_token: {} },
    { refresh_token: 'wrong format' },
    { created_at: '1798372800' },
    { expires_in: '1' },
    { expires_in: '3600' },
    { expires_in: -1 },
    { expires_in: Number.MAX_SAFE_INTEGER },
  ])('#186 rejects a malformed token response %o without spending the saved grant again', async invalid => {
    expect.assertions(4);
    const saved = await storage.sync.get(key);
    const next = { access_token: 'fresh', refresh_token: 'fresh', created_at: Date.now() / 1000, expires_in: 3600 };
    transport.mockResolvedValueOnce(Response.json({ ...next, ...invalid }));
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(auth.recovery).toBe('retry');
    expect(auth.isAuthenticated).toBeFalsy();
    expect(transport).toHaveBeenCalledTimes(1);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(saved);
  });

  it('#186 leaves recovery available if logout cannot remove the grant', async () => {
    expect.assertions(6);
    transport.mockRejectedValueOnce(new TypeError('offline'));
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    vi.spyOn(storage.sync, 'remove').mockRejectedValueOnce(new Error('write denied'));
    const logout = TraktService.logout(account);
    expect(auth.isAuthenticated).toBeFalsy();
    await expect(logout).rejects.toThrow('write denied');
    expect(auth.isAuthenticated).toBeFalsy();
    expect(auth.recovery).toBe('retry');
    expect(auth.loading).toBeFalsy();
    expect(TraktService.auth.trakt?.access_token).toBeUndefined();
  });

  it('#223 rotates the pending token if the page recovers from quota exhaustion after its expiry', async () => {
    expect.assertions(4);
    const { auth, refresh, gate, restoring } = await stalledRefresh();
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new DOMException('storage full', 'QuotaExceededError'));
    gate.resolve(grant('pending', 1000));
    await restoring;
    expect(auth.recovery).toBe('unsaved');
    vi.setSystemTime(Date.now() + 2000);
    refresh.mockResolvedValueOnce(grant('latest'));
    await auth.importAuth();
    expect(refresh.mock.calls).toStrictEqual([['first'], ['pending']]);
    expect(auth.isAuthenticated).toBeTruthy();
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ trakt: grant('latest') });
  });

  it.each([
    { action: 'logout', change: () => TraktService.logout(account), expected: undefined },
    { action: 'replacement', change: () => useAuthSettingsStore().setAuth({ trakt: grant('replacement') }), expected: 'replacement' },
  ])('#211 discards delayed profile details after $action', async ({ change, expected }) => {
    expect.assertions(3);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    transport.mockResolvedValueOnce(rotate()).mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const auth = useAuthSettingsStore();
    const restoring = auth.initAuthStore();
    await started.promise;
    await change();
    await vi.advanceTimersByTimeAsync(500);
    gate.resolve(profile());
    await restoring;
    await vi.advanceTimersByTimeAsync(500);
    expect(useUserSettingsStore().userSettings[account]).toBeUndefined();
    await expect(storage.sync.getAll('settings.user.')).resolves.toStrictEqual({});
    expect(TraktService.auth.trakt?.access_token).toBe(expected);
  });

  it('#211 does not install a new sign-in if profile identification fails', async () => {
    expect.assertions(4);
    const original = { trakt: grant('first') };
    await storage.sync.set(key, original);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    transport.mockResolvedValueOnce(rotate()).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(TraktService.login(await loginCallback())).rejects.toThrow(HttpError);
    expect(auth.user).toBe(account);
    expect(TraktService.auth.trakt?.access_token).toBe('first');
    await expect(storage.sync.get(key)).resolves.toStrictEqual(original);
  });

  it('#211 keeps a newer account selection when a previous sign-in obtains its profile', async () => {
    expect.assertions(5);
    const original = { trakt: grant('first') };
    await storage.sync.set(key, original);
    await storage.sync.set('settings.auth.second', { trakt: grant('second') });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    transport.mockResolvedValueOnce(rotate()).mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const login = TraktService.login(await loginCallback());
    await started.promise;
    expect(TraktService.auth.trakt?.access_token).toBe('first');
    await auth.setCurrentUser('second');
    gate.resolve(profile());
    await expect(login).rejects.toMatchObject({ name: 'AbortError' });
    expect(auth.user).toBe('second');
    expect(TraktService.auth.trakt?.access_token).toBe('second');
    await expect(storage.sync.get(key)).resolves.toStrictEqual(original);
  });

  it('#183 installs a verified profile using its username and preserves a companion grant', async () => {
    expect.assertions(5);
    const simkl = { access_token: 'companion' };
    await storage.sync.set(key, { trakt: grant('first'), simkl });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    transport.mockResolvedValueOnce(rotate()).mockResolvedValueOnce(profile());
    await TraktService.login(await loginCallback());
    expect(auth.user).toBe('first');
    expect(useUserSettingsStore().userSetting.user?.name).toBe('Viewer');
    expect(TraktService.auth.trakt?.access_token).toBe('fresh');
    await expect(storage.sync.get(key)).resolves.toMatchObject({ trakt: { access_token: 'fresh' }, simkl });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  async function startDeviceLogin() {
    const original = { trakt: grant('first') };
    await storage.sync.set(key, original);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const code = { device_code: 'device', user_code: 'user', verification_url: 'https://auth.trakt.tv/activate/', expires_in: 300, interval: 2 };
    const approved = {
      access_token: 'fresh',
      refresh_token: 'fresh',
      created_at: Math.floor(Date.now() / 1000),
      expires_in: 3600,
      token_type: 'bearer',
      scope: 'public',
    };
    transport.mockResolvedValueOnce(Response.json(code)).mockResolvedValueOnce(Response.json(approved)).mockResolvedValueOnce(profile());
    const controller = new AbortController();
    const shown = Promise.withResolvers<void>();
    const show = vi.fn(() => shown.resolve());
    const login = TraktService.loginDevice(controller.signal, show);
    await shown.promise;
    expect(show).toHaveBeenCalledExactlyOnceWith({
      userCode: 'user',
      verificationUrl: 'https://auth.trakt.tv/activate',
      interval: 2000,
      expiresAt: Date.now() + 300000,
      lifetime: 300000,
    });
    expect(TraktService.auth.trakt?.access_token).toBe('first');
    return { controller, login };
  }

  it('#211 cancels device polling without changing the existing account', async () => {
    expect.assertions(5);
    const { controller, login } = await startDeviceLogin();
    controller.abort();
    await expect(login).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(TraktService.auth.trakt?.access_token).toBe('first');
  });

  it('#211 installs the device grant after approval and profile lookup', async () => {
    expect.assertions(5);
    const { login } = await startDeviceLogin();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(login).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(4000);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(TraktService.auth.trakt?.access_token).toBe('fresh');
  });

  it.each([{}, 42, '', '  ', '__proto__', 'default'])('#211 rejects an invalid account identifier %j before saving a grant', async username => {
    expect.assertions(3);
    const original = { trakt: grant('first') };
    await storage.sync.set(key, original);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    transport.mockResolvedValueOnce(rotate()).mockResolvedValueOnce(Response.json({ user: { username } }));
    await expect(TraktService.login(await loginCallback())).rejects.toThrow('Missing Trakt profile');
    expect(auth.user).toBe('first');
    await expect(storage.sync.getAll('settings.auth.')).resolves.toStrictEqual({ [key]: original });
  });

  it('#223 adopts the other tab’s saved rotation when removing a companion grant', async () => {
    expect.assertions(3);
    const simkl = { access_token: 'companion' };
    await storage.sync.set(key, { trakt: grant('first'), simkl });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const latest = grant('latest');
    await storage.sync.set(key, { trakt: latest, simkl });
    await auth.setAuth({ simkl: null });
    expect(auth.auth.trakt?.access_token).toBe('latest');
    expect(TraktService.auth.trakt?.access_token).toBe('latest');
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ trakt: latest });
  });

  it.each([
    { situation: 'the previous account', replace: false },
    { situation: 'a newer grant from another tab', replace: true },
  ])('#211 restores $situation if sign-in is cancelled during persistence', async ({ replace }) => {
    expect.assertions(4);
    const original = { trakt: grant('first') };
    const latest = { trakt: grant('latest') };
    await storage.sync.set(key, original);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const write = storage.sync.set;
    vi.spyOn(storage.sync, 'set').mockImplementation(async (...args) => {
      await write(...args);
      if (args[0] !== key) return;
      started.resolve();
      await gate.promise;
    });
    transport.mockResolvedValueOnce(rotate()).mockResolvedValueOnce(Response.json({ user: { username: account, name: null, about: null } }));
    const controller = new AbortController();
    const login = TraktService.login(await loginCallback(), controller.signal);
    await started.promise;
    controller.abort();
    await (replace ? write(key, latest) : Promise.resolve());
    const restoring = auth.importAuth();
    await vi.advanceTimersByTimeAsync(1);
    gate.resolve();
    await expect(login).rejects.toMatchObject({ name: 'AbortError' });
    await restoring;
    await expect(storage.sync.get('settings.user.first')).resolves.toBeUndefined();
    expect(TraktService.auth.trakt?.access_token).toBe(replace ? 'latest' : 'first');
    await expect(storage.sync.get(key)).resolves.toStrictEqual(replace ? latest : original);
  });

  it('#211 rejects a string lifetime in a device approval', async () => {
    expect.assertions(3);
    const original = { trakt: grant('first') };
    await storage.sync.set(key, original);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const code = { device_code: 'device', user_code: 'user', verification_url: 'https://auth.trakt.tv/activate/', expires_in: 300, interval: 2 };
    const malformed = {
      access_token: 'fresh',
      refresh_token: 'fresh',
      created_at: Math.floor(Date.now() / 1000),
      expires_in: '1',
      token_type: 'bearer',
      scope: 'public',
    };
    transport.mockResolvedValueOnce(Response.json(code)).mockResolvedValueOnce(Response.json(malformed));
    const started = Promise.withResolvers<void>();
    const login = TraktService.loginDevice(new AbortController().signal, () => started.resolve());
    await started.promise;
    await Promise.all([expect(login).rejects.toThrow('invalid_token_response'), vi.advanceTimersByTimeAsync(2100)]);
    expect(transport).toHaveBeenCalledTimes(2);
    await expect(storage.sync.get(key)).resolves.toStrictEqual(original);
  });
});
