import { TraktClient } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deferred, expectedOutcome, MOVIE, requestProfile } from './fixtures';

import type { Pinia } from 'pinia';

import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { useUserSettingsStore } from '~/stores/settings/user.store';
import { storage } from '~/utils/browser/browser-storage.utils';

/** The HTTP clients capture fetch during module initialization. */
const transport = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return request;
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/stores/data/simkl.store', () => ({ useSimklStore: () => ({}) }));

const HOUR = 3600000;
const GRANT_KEY = 'settings.auth.first';
const SELECTION_KEY = 'settings.last-user';

/** Fail immediately if a cache hit or an error prevents the operation reaching the transport. */
async function waitForDispatch(dispatched: Promise<void>, operation: Promise<unknown>) {
  const completed = operation.then(() => {
    throw new Error('Operation completed before dispatch');
  });
  await Promise.race([dispatched, completed]);
}

/** Use distinct opaque values for each synthetic profile and rotation. */
function grant(name: string, lifetime = 24 * HOUR) {
  return { trakt: { access_token: name, refresh_token: name, expires: Date.now() + lifetime } };
}

/** A read from each profile should return a different play of the same movie. */
function historyPage(id: number) {
  const rows = [{ id, movie: MOVIE, type: 'movie', watched_at: '2026-03-01T04:05:06Z' }];
  return new Response(JSON.stringify(rows), {
    headers: {
      'Content-Type': 'application/json',
      'X-Pagination-Page': '1',
      'X-Pagination-Page-Count': '1',
      'X-Pagination-Limit': '10',
      'X-Pagination-Item-Count': '1',
    },
  });
}

/** Observe the readiness gate without waiting forever on a broken restore. */
async function restoreSession() {
  const auth = useAuthSettingsStore();
  let outcome = 'ready';
  try {
    await auth.initAuthStore();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    outcome = error.message;
  }
  const ready = await Promise.race([auth.waitAuthReady, Promise.resolve(false)]);
  const saved = await storage.sync.get(GRANT_KEY);
  return { outcome, ready, authenticated: auth.isAuthenticated, saved };
}

describe('session persistence and request ownership', () => {
  let pinia: Pinia;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected HTTP request'));
    await storage.sync.set(SELECTION_KEY, 'first');
    await storage.sync.set(GRANT_KEY, grant('first'));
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

  it('restores a valid grant without HTTP and clears it on explicit logout', async () => {
    expect.assertions(3);
    const saved = grant('first');
    await expect(restoreSession()).resolves.toStrictEqual({ outcome: 'ready', ready: true, authenticated: true, saved });
    expect(transport).not.toHaveBeenCalled();
    await TraktService.logout('first');
    await expect(storage.sync.get(GRANT_KEY)).resolves.toBeUndefined();
  });

  it('#186 reaches a recoverable state and retains a grant after an offline refresh', async () => {
    expect.assertions(2);
    const saved = grant('first', -1000);
    await storage.sync.set(GRANT_KEY, saved);
    const refresh = vi.spyOn(TraktClient.prototype, 'refreshToken').mockRejectedValue(new Error('offline'));
    const restored = await restoreSession();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(restored).toStrictEqual(
      expectedOutcome({
        baseline: { outcome: 'Account is not set', ready: false, authenticated: false, saved: undefined },
        target: { outcome: 'ready', ready: true, authenticated: false, saved },
      }),
    );
  });

  it('#223 keeps a valid saved session when the local storage write fails', async () => {
    expect.assertions(2);
    const saved = grant('first');
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(new DOMException('storage full', 'QuotaExceededError'));
    const restored = await restoreSession();
    expect(transport).not.toHaveBeenCalled();
    expect(restored).toStrictEqual(
      expectedOutcome({
        baseline: { outcome: 'Account is not set', ready: false, authenticated: false, saved: undefined },
        target: { outcome: 'ready', ready: true, authenticated: true, saved },
      }),
    );
  });

  it('#223 preserves a newer grant when an earlier refresh fails in another context', async () => {
    expect.assertions(2);
    await storage.sync.set(GRANT_KEY, grant('first', -1000));
    const started = deferred<void>();
    const pending = deferred<never>();
    const refresh = vi.spyOn(TraktClient.prototype, 'refreshToken').mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const restore = restoreSession();
    const saved = grant('rotated');
    await waitForDispatch(started.promise, restore);
    try {
      await storage.sync.set(GRANT_KEY, saved);
    } finally {
      pending.reject(new Error('rotation failed'));
    }
    const restored = await restore;
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(restored).toStrictEqual(
      expectedOutcome({
        baseline: { outcome: 'Account is not set', ready: false, authenticated: false, saved: undefined },
        target: { outcome: 'ready', ready: true, authenticated: true, saved },
      }),
    );
  });

  it.each([30000, 12 * HOUR])('reads activity after %i ms idle while the grant is valid', async idle => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    vi.setSystemTime(Date.now() + idle);
    transport.mockResolvedValueOnce(Response.json({ all: '2026-03-01T04:05:06Z' }));
    await expect(TraktService.activity()).resolves.toStrictEqual({ all: '2026-03-01T04:05:06Z' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(auth.isAuthenticated).toBeTruthy();
  });

  it.each([
    { trigger: 'local expiry', lifetime: HOUR, calls: 0, name: 'TraktExpiredTokenError' },
    { trigger: 'HTTP 401', lifetime: 24 * HOUR, calls: 1, name: 'TraktApiResponseError' },
  ])('#193 requests recovery on the first read after 12 hours with $trigger', async ({ lifetime, calls, name }) => {
    expect.assertions(4);
    const saved = grant('first', lifetime);
    await storage.sync.set(GRANT_KEY, saved);
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    vi.setSystemTime(Date.now() + 12 * HOUR);
    transport.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    const offline = new Error('offline');
    const refresh = vi.spyOn(TraktClient.prototype, 'refreshToken').mockRejectedValue(offline);
    let failure;
    try {
      await TraktService.activity();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      failure = error === offline ? 'offline' : error.name;
    }
    await expect(storage.sync.get(GRANT_KEY)).resolves.toStrictEqual(saved);
    expect(auth.isAuthenticated).toBeTruthy();
    expect(transport).toHaveBeenCalledTimes(calls);
    expect({ failure, refreshes: refresh.mock.calls.length }).toStrictEqual(
      expectedOutcome({ baseline: { failure: name, refreshes: 0 }, target: { failure: 'offline', refreshes: 1 } }),
    );
  });

  /** Exercise the real token exchange so each test installs its own client credentials. */
  function mockRotation({ username, name, status }: { username: string; name: string; status: number }) {
    const rotated = { access_token: 'updated', refresh_token: 'updated', created_at: Date.now() / 1000, expires_in: 86400, token_type: 'bearer' };
    transport.mockResolvedValueOnce(Response.json(rotated)).mockResolvedValueOnce(Response.json({ user: { name, username } }, { status }));
  }

  it.each([
    { profile: 'available', status: 200, active: 'second', first: 'first', second: 'updated' },
    { profile: 'offline', status: 503, active: 'first', first: 'updated', second: 'second' },
  ])('#211 saves a rotated grant to its initiating account with the profile service $profile', async ({ status, active, first, second }) => {
    expect.assertions(3);
    await storage.sync.set('settings.auth.second', grant('second', -1000));
    await storage.sync.set(SELECTION_KEY, 'second');
    const refresh = vi.spyOn(TraktClient.prototype, 'refreshToken');
    mockRotation({ username: 'second', name: 'second', status });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const firstSaved = await storage.sync.get<ReturnType<typeof grant>>(GRANT_KEY);
    const secondSaved = await storage.sync.get<ReturnType<typeof grant>>('settings.auth.second');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(2);
    expect({ active: auth.user, first: firstSaved?.trakt.access_token, second: secondSaved?.trakt.access_token }).toStrictEqual(
      expectedOutcome({
        baseline: { active, first, second },
        target: { active: 'second', first: 'first', second: 'updated' },
      }),
    );
  });

  it('#183 keeps the selected profile when the display name differs from the username', async () => {
    expect.assertions(2);
    await storage.sync.set(GRANT_KEY, grant('first', -1000));
    mockRotation({ username: 'first', name: 'Example Viewer', status: 200 });
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    expect(transport).toHaveBeenCalledTimes(2);
    const profile = useUserSettingsStore().userSetting?.user?.username;
    expect({ active: auth.user, profile }).toStrictEqual(
      expectedOutcome({
        baseline: { active: 'Example Viewer', profile: undefined },
        target: { active: 'first', profile: 'first' },
      }),
    );
  });

  it('#224 persists the active profile before acknowledging a switch', async () => {
    expect.assertions(3);
    await storage.sync.set('settings.auth.second', grant('second'));
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    await vi.advanceTimersByTimeAsync(500);
    await auth.setCurrentUser('second');
    expect(auth.user).toBe('second');
    const beforeTeardown = await storage.sync.get(SELECTION_KEY);
    await vi.advanceTimersByTimeAsync(500);
    await expect(storage.sync.get(SELECTION_KEY)).resolves.toBe('second');
    expect(beforeTeardown).toBe(expectedOutcome({ baseline: 'first', target: 'second' }));
  });

  /** Dispatch under the first identity and change the session while fetch is in flight. */
  async function completePendingRead(action: 'stay' | 'switch' | 'logout') {
    await storage.sync.set('settings.auth.second', grant('second'));
    const auth = useAuthSettingsStore();
    await auth.initAuthStore();
    const started = deferred<void>();
    const pending = deferred<Response>();
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      })
      .mockResolvedValueOnce(historyPage(502));
    const history = () => TraktService.history({ pagination: { page: 1, limit: 10 } });
    const original = history();
    await waitForDispatch(started.promise, original);
    try {
      if (action === 'switch') await auth.setCurrentUser('second');
      if (action === 'logout') await TraktService.logout('first');
      await vi.advanceTimersByTimeAsync(500);
    } finally {
      pending.resolve(historyPage(501));
      await original;
    }
    await vi.advanceTimersByTimeAsync(500);
    return history;
  }

  it('reuses the history page for a second read by the same profile', async () => {
    expect.assertions(2);
    const history = await completePendingRead('stay');
    const page = await history();
    expect(page.data[0]?.id).toBe(501);
    expect(transport.mock.calls.map(requestProfile)).toStrictEqual(['first']);
  });

  it('#222 never serves a cached history page from a different profile', async () => {
    expect.assertions(2);
    const history = await completePendingRead('switch');
    const page = await history();
    expect(useAuthSettingsStore().user).toBe('second');
    expect({ profiles: transport.mock.calls.map(requestProfile), play: page.data[0]?.id }).toStrictEqual(
      expectedOutcome({
        baseline: { profiles: ['first'], play: 501 },
        target: { profiles: ['first', 'second'], play: 502 },
      }),
    );
  });

  it('#222 cannot recreate a logged-out history cache on a late response', async () => {
    expect.assertions(2);
    await completePendingRead('logout');
    const entries = await storage.local.getAll<Record<string, unknown>>('^trakt-cache-first:');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(Object.keys(entries)).toHaveLength(expectedOutcome({ baseline: 1, target: 0 }));
  });
});
