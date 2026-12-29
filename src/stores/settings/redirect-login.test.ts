import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';
import { extensionLogin, loginCallback } from './login.mock';

import type { Pinia } from 'pinia';

import { TraktService } from '~/services/trakt.service';
import { traktClientSettings } from '~/settings/trakt.api';
import { useRouterStore } from '~/stores/router.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({}) }));

vi.mock('~/stores/app-state.store', () => ({ useAppStateStore: () => ({ isModal: true }) }));
const openTab = vi.hoisted(() => vi.fn());
vi.mock(import('@dvcol/web-extension-utils/chrome/tabs'), async importOriginal => ({ ...(await importOriginal()), createTab: openTab }));
const account = 'first';
const redirectUri = 'chrome-extension://extension-id/views/options/index.html';
const settings = { ...traktClientSettings };
const key = 'settings.auth.first';
const grant = (token: string, lifetime = 3600000) => ({ access_token: token, refresh_token: token, expires: Date.now() + lifetime });

const approval = () =>
  Response.json({
    access_token: 'approved',
    refresh_token: 'new',
    scope: 'public',
    token_type: 'bearer',
    created_at: Math.floor(Date.now() / 1000),
    expires_in: 3600,
  });
const profile = (username = 'new-user') => Response.json({ user: { username, name: 'Viewer' } });

describe('return from Trakt sign-in', () => {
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
    traktClientSettings.redirect_uri = redirectUri;
    traktClientSettings.client_id = 'fixture';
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
    sessionStorage.clear();
    openTab.mockReset();
    window.history.replaceState(null, '', '/');
    Object.assign(traktClientSettings, settings);
  });

  it('uses the browser authorization flow and honors the login choices', async () => {
    expect.assertions(5);
    openTab.mockResolvedValue({ id: 9 });
    await TraktService.approve({ signup: true, prompt: true });
    const url = new URL(openTab.mock.calls[0][0].url);
    expect(url.origin + url.pathname).toBe('https://auth.trakt.tv/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'fixture',
      redirect_uri: redirectUri,
      prompt: 'login',
      signup: 'true',
      response_type: 'code',
    });
    expect(url.searchParams.get('state')).toHaveLength(43);
    expect(url.searchParams.get('code_challenge')).toHaveLength(43);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('lets the options page finish once after the popup has closed', async () => {
    expect.assertions(10);
    openTab.mockResolvedValue({ id: 9 });
    await TraktService.approve({ signup: false, prompt: false });
    const url = new URL(openTab.mock.calls[0][0].url);
    expect(url.searchParams.has('signup')).toBeFalsy();
    expect(url.searchParams.has('prompt')).toBeFalsy();
    expect(extension.values.size).toBe(1);
    expect(sessionStorage).toHaveLength(0);
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    const callback = { code: 'fixture', state: url.searchParams.get('state') ?? '' };
    useRouterStore().setRouteParam(callback);
    transport.mockResolvedValueOnce(approval()).mockResolvedValueOnce(profile());
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(auth.user).toBe('new-user');
    expect(extension.values.size).toBe(0);
    const [target, options] = transport.mock.calls[0];
    expect(String(target)).toBe('https://auth.trakt.tv/oauth/token');
    expect(JSON.parse(String(options?.body))).toStrictEqual({
      grant_type: 'authorization_code',
      code: 'fixture',
      redirect_uri: redirectUri,
      client_id: 'fixture',
      code_verifier: expect.any(String),
    });
    await expect(TraktService.login(callback)).rejects.toThrow('invalid_callback');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer attempt on denial and clears only a matching cancellation', async () => {
    expect.assertions(4);
    const initial = await loginCallback();
    const latest = await loginCallback();
    await TraktService.discardLogin(initial.state);
    expect(extension.values.size).toBe(1);
    useRouterStore().setRouteParam({ error: 'access_denied', state: latest.state });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(extension.values.size).toBe(0);
    expect(transport).not.toHaveBeenCalled();
    expect(auth.user).toBe(account);
  });

  it('does not open a tab when session storage refuses a new attempt', async () => {
    expect.assertions(2);
    extension.session.set.mockRejectedValueOnce(new Error('unavailable'));
    await expect(TraktService.approve()).rejects.toThrow('unavailable');
    expect(openTab).not.toHaveBeenCalled();
  });

  it('forgets the attempted redirect if opening a new tab fails', async () => {
    expect.assertions(2);
    openTab.mockResolvedValue(null);
    await expect(TraktService.approve()).rejects.toThrow('Unable to open');
    expect(extension.values.size).toBe(0);
  });

  it('claims a callback once across two simultaneous deliveries', async () => {
    expect.assertions(3);
    const callback = await loginCallback();
    transport.mockResolvedValueOnce(approval()).mockResolvedValueOnce(profile());
    const outcomes = await Promise.allSettled([TraktService.login(callback), TraktService.login(callback)]);
    expect(outcomes).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected' }]);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(extension.values.size).toBe(0);
  });

  it.each(['', 'unrelated'])('restores a known account without exchanging a callback with state "%s"', async state => {
    expect.assertions(4);
    useRouterStore().setRouteParam({ code: 'fixture', state });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(transport).not.toHaveBeenCalled();
    expect(auth.user).toBe(account);
    expect(auth.isAuthenticated).toBeTruthy();
    expect(auth.loading).toBeFalsy();
  });

  it('falls back to the saved selection if the callback cannot complete', async () => {
    expect.assertions(4);
    useRouterStore().setRouteParam({ code: 'fixture', state: 'fixture' });
    vi.spyOn(TraktService, 'login').mockRejectedValueOnce(new Error('offline'));
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(auth.user).toBe(account);
    expect(auth.isAuthenticated).toBeTruthy();
    expect(auth.loading).toBeFalsy();
    await expect(storage.sync.get(key)).resolves.toMatchObject({ trakt: { access_token: account } });
  });

  it('restores a known profile after a stalled Chrome callback read', async () => {
    expect.assertions(3);
    const callback = await loginCallback();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Record<string, unknown>>();
    extension.session.get.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    useRouterStore().setRouteParam(callback);
    const auth = useAuthSettingsStore();
    const restoring = auth.initAuthStore();
    await started.promise;
    try {
      await vi.advanceTimersByTimeAsync(15001);
      await restoring;
      expect(auth.user).toBe(account);
      expect(auth.loading).toBeFalsy();
    } finally {
      gate.resolve(Object.fromEntries(extension.values));
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('returns to the saved user after the new account marker fails to save', async () => {
    expect.assertions(4);
    useRouterStore().setRouteParam(await loginCallback());
    const write = storage.sync.set;
    vi.spyOn(storage.sync, 'set').mockImplementation(async (...args) => {
      if (args[0] === 'settings.last-user') throw new Error('marker failed');
      return write(...args);
    });
    transport.mockResolvedValueOnce(approval()).mockResolvedValueOnce(profile());
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(auth.user).toBe(account);
    expect(auth.isAuthenticated).toBeTruthy();
    await expect(storage.sync.get('settings.last-user')).resolves.toBe(account);
    await expect(storage.sync.get('settings.auth.new-user')).resolves.toBeUndefined();
  });

  it('does not allow a late profile to displace a newer login in another document', async () => {
    expect.assertions(3);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    transport
      .mockResolvedValueOnce(approval())
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(approval())
      .mockResolvedValueOnce(profile('latest'));
    const first = TraktService.login(await loginCallback());
    const waiting = Promise.allSettled([first]);
    await started.promise;
    const second = createPinia();
    setActivePinia(second);
    try {
      await TraktService.login(await loginCallback());
      gate.resolve(profile('older'));
      await expect(waiting).resolves.toMatchObject([{ status: 'rejected' }]);
      await expect(storage.sync.get('settings.last-user')).resolves.toBe('latest');
      await expect(storage.sync.get('settings.auth.older')).resolves.toBeUndefined();
    } finally {
      gate.resolve(profile('older'));
      await waiting;
      disposePinia(second);
      setActivePinia(pinia);
    }
  });

  it('retires a pending browser callback on an explicit account switch', async () => {
    expect.assertions(2);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const callback = await loginCallback();
    await auth.setCurrentUser(account);
    await expect(TraktService.login(callback)).rejects.toThrow('Login superseded');
    expect(transport).not.toHaveBeenCalled();
  });

  it('discards the older callback and lets device sign-in finish', async () => {
    expect.assertions(5);
    const callback = await loginCallback();
    const controller = new AbortController();
    const shown = Promise.withResolvers<void>();
    transport.mockResolvedValueOnce(
      Response.json({ device_code: 'device', user_code: 'TEST', verification_url: 'https://auth.trakt.tv/activate', expires_in: 30, interval: 2 }),
    );
    transport.mockResolvedValueOnce(approval()).mockResolvedValueOnce(profile());
    const device = Promise.allSettled([TraktService.loginDevice(controller.signal, () => shown.resolve())]);
    await shown.promise;
    try {
      await expect(TraktService.login(callback)).rejects.toThrow('invalid_callback');
      expect(transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2100);
      await expect(device).resolves.toMatchObject([{ status: 'fulfilled' }]);
      expect(useAuthSettingsStore().user).toBe('new-user');
    } finally {
      controller.abort();
      await device;
    }
    expect(extension.values.size).toBe(0);
  });

  it('prevents an old callback from signing the user back in after logout', async () => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const callback = await loginCallback();
    await TraktService.logout(account);
    await expect(TraktService.login(callback)).rejects.toThrow('Login superseded');
    expect(transport).not.toHaveBeenCalled();
    await expect(storage.sync.get(key)).resolves.toBeUndefined();
  });

  it('clears denied login details from the address while leaving the hash and ordinary query intact', async () => {
    expect.assertions(3);
    window.history.replaceState(null, '', '/?source=test&error=access_denied&error_description=cancelled&state=fixture#/search?search=Example');
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(window.location.search).toBe('?source=test');
    expect(window.location.hash).toBe('#/search?search=Example');
    expect(auth.user).toBe(account);
  });
});
