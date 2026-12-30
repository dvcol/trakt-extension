import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';

import type { Pinia } from 'pinia';

import { deferred } from '~/regression/fixtures';
import { TraktService } from '~/services/trakt.service';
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

describe('device sign-in', () => {
  let pinia: Pinia;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', account);
    await storage.sync.set(key, { trakt: grant('first') });
    await useAuthSettingsStore().initAuthStore();
  });

  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    transport.mockReset();
    localStorage.clear();
  });

  const device = { user_code: 'ABCDE', device_code: 'device', verification_url: 'https://auth.trakt.tv/activate', expires_in: 30, interval: 2 };
  const approval = () =>
    Response.json({
      access_token: 'fresh',
      refresh_token: 'rotated',
      created_at: Math.floor(Date.now() / 1000),
      expires_in: 3600,
      token_type: 'bearer',
      scope: 'public',
    });
  const profile = () => Response.json({ user: { username: 'second', name: 'Viewer' } });

  it.each([
    { reason: 'cancel', stop: (controller: AbortController) => controller.abort() },
    { reason: 'timeout', stop: () => vi.advanceTimersByTimeAsync(15001) },
    {
      reason: 'the original deadline after a short sleep',
      stop: async () => {
        vi.setSystemTime(Date.now() + 13000);
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(2000);
      },
    },
    {
      reason: 'wake after the deadline',
      stop: () => {
        vi.setSystemTime(Date.now() + 15001);
        document.dispatchEvent(new Event('visibilitychange'));
      },
    },
  ])('releases the first device request on $reason', async ({ stop }) => {
    expect.assertions(4);
    const started = deferred<void>();
    const gate = deferred<Response>();
    const controller = new AbortController();
    const show = vi.fn();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const waiting = Promise.allSettled([TraktService.loginDevice(controller.signal, show)]);
    await started.promise;
    try {
      await stop(controller);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
      await expect(waiting).resolves.toMatchObject([{ status: 'rejected' }]);
    } finally {
      controller.abort();
      gate.resolve(Response.json(device));
      await waiting;
    }
    expect(show).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('discards the first response when the page wakes after its deadline', async () => {
    expect.assertions(3);
    const started = deferred<void>();
    const gate = deferred<Response>();
    const controller = new AbortController();
    const show = vi.fn();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const waiting = Promise.allSettled([TraktService.loginDevice(controller.signal, show)]);
    await started.promise;
    vi.setSystemTime(Date.now() + 3600000);
    gate.resolve(Response.json(device));
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await expect(waiting).resolves.toMatchObject([{ status: 'rejected' }]);
    expect(show).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('retires the prompt while an approved profile is loading', async () => {
    expect.assertions(5);
    const gate = deferred<Response>();
    const started = deferred<void>();
    const shown = deferred<void>();
    const show = vi.fn(() => shown.resolve());
    transport
      .mockResolvedValueOnce(Response.json({ ...device, expires_in: 3 }))
      .mockResolvedValueOnce(approval())
      .mockImplementationOnce(() => {
        started.resolve();
        return gate.promise;
      });
    const waiting = TraktService.loginDevice(new AbortController().signal, show);
    await shown.promise;
    await vi.advanceTimersByTimeAsync(2000);
    await started.promise;
    await vi.advanceTimersByTimeAsync(2000);
    try {
      expect(show).toHaveBeenCalledTimes(2);
      expect(show).toHaveBeenLastCalledWith(undefined);
      expect(useAuthSettingsStore().user).toBe(account);
    } finally {
      gate.resolve(profile());
      await waiting;
    }
    expect(useAuthSettingsStore().user).toBe('second');
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each([
    {
      event: 'pageshow',
      expire: () => {
        vi.setSystemTime(Date.now() + 1);
        window.dispatchEvent(new Event('pageshow'));
      },
    },
    { event: 'focus', expire: () => vi.advanceTimersByTimeAsync(1) },
  ])('#507 stops polling at the original deadline after $event', async ({ event, expire }) => {
    expect.assertions(5);
    const started = deferred<void>();
    const gate = deferred<Response>();
    const shown = deferred<void>();
    const controller = new AbortController();
    transport.mockResolvedValueOnce(Response.json(device)).mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const waiting = Promise.allSettled([TraktService.loginDevice(controller.signal, () => shown.resolve())]);
    try {
      await shown.promise;
      await vi.advanceTimersByTimeAsync(2000);
      await started.promise;
      const signal = transport.mock.calls[1][1]?.signal;
      vi.setSystemTime(Date.now() + 26000);
      window.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(1999);
      expect(signal?.aborted).toBeFalsy();
      await expire();
      expect(signal?.aborted).toBeTruthy();
      await expect(waiting).resolves.toMatchObject([{ status: 'rejected' }]);
    } finally {
      controller.abort();
      gate.resolve(approval());
      await waiting;
    }
    expect(transport).toHaveBeenCalledTimes(2);
    expect(useAuthSettingsStore().user).toBe(account);
  });

  it('never sends a second poll while the previous reply is pending', async () => {
    expect.assertions(3);
    const controller = new AbortController();
    const shown = deferred<void>();
    const gate = deferred<Response>();
    transport.mockResolvedValueOnce(Response.json(device)).mockReturnValue(gate.promise);
    const waiting = Promise.allSettled([TraktService.loginDevice(controller.signal, () => shown.resolve())]);
    await shown.promise;
    try {
      await vi.advanceTimersByTimeAsync(6100);
      expect(transport).toHaveBeenCalledTimes(2);
      controller.abort();
      await waiting;
      expect(transport.mock.calls[1][1]?.signal?.aborted).toBeTruthy();
    } finally {
      controller.abort();
      gate.resolve(new Response(null, { status: 400 }));
      await waiting;
    }
    expect(useAuthSettingsStore().user).toBe(account);
  });

  it.each([
    { clock: 'running', elapse: () => vi.advanceTimersByTimeAsync(1500) },
    { clock: 'suspended', elapse: () => vi.setSystemTime(Date.now() + 1500) },
  ])('drops an approval after expiry with a $clock clock', async ({ elapse }) => {
    expect.assertions(4);
    const shown = deferred<void>();
    const gate = deferred<Response>();
    transport
      .mockResolvedValueOnce(Response.json({ ...device, expires_in: 3 }))
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce(profile());
    const waiting = Promise.allSettled([TraktService.loginDevice(new AbortController().signal, () => shown.resolve())]);
    await shown.promise;
    await vi.advanceTimersByTimeAsync(2000);
    await elapse();
    gate.resolve(approval());
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toMatchObject([{ status: 'rejected' }]);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(useAuthSettingsStore().user).toBe(account);
    await expect(storage.sync.get('settings.auth.second')).resolves.toBeUndefined();
  });

  it.each([
    { user_code: '  ' },
    { device_code: ' ' },
    { expires_in: 2147484 },
    { interval: 0.01 },
    { interval: 30 },
    { verification_url: 'https://example.invalid/activate' },
    { verification_url: 'http://auth.trakt.tv/activate' },
    { verification_url: 'https://user@trakt.tv/activate' },
  ])('rejects unusable device data %j without polling', async invalid => {
    expect.assertions(3);
    const show = vi.fn();
    transport.mockResolvedValueOnce(Response.json({ ...device, ...invalid }));
    await expect(TraktService.loginDevice(new AbortController().signal, show)).rejects.toThrow('Invalid device code response');
    expect(show).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('honors a slow-down response and waits for the specified retry time', async () => {
    expect.assertions(3);
    const shown = deferred<void>();
    const controller = new AbortController();
    transport
      .mockResolvedValueOnce(Response.json(device))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '7' } }))
      .mockResolvedValueOnce(approval())
      .mockResolvedValueOnce(profile());
    const waiting = Promise.allSettled([TraktService.loginDevice(controller.signal, () => shown.resolve())]);
    await shown.promise;
    try {
      await vi.advanceTimersByTimeAsync(8999);
      expect(transport).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2);
      await expect(waiting).resolves.toMatchObject([{ status: 'fulfilled' }]);
      expect(useAuthSettingsStore().user).toBe('second');
    } finally {
      controller.abort();
      await waiting;
    }
  });
});
