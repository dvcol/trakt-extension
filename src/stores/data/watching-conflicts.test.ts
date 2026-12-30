import { HttpError } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useWatchingStore } from './watching.store';

import { afterWrite } from '~/regression/fixtures';
import { ErrorService } from '~/services/error.service';
import { changeAuth } from '~/services/trakt/grant-store';
import { ProfileChanged } from '~/services/trakt/profile-cache';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const { transport, success, failure } = vi.hoisted(() => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return { transport: request, success: vi.fn(), failure: vi.fn() };
});
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success } } }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));

const current = {
  type: 'movie',
  movie: { title: 'North', ids: { trakt: 43 } },
  action: 'checkin',
  started_at: '2026-03-16T11:00:00Z',
  expires_at: '2026-03-16T13:00:00.123400Z',
} as const;
const next = { ...current, movie: { title: 'South', ids: { trakt: 42 } } };
const query = { movie: { ids: { trakt: 42 } } };
const key = 'data.watching';
const conflict = (expiry: unknown = '2026-03-16T14:00:00.1234+01:00') => Response.json({ expires_at: expiry }, { status: 409 });
const empty = () => new Response(null, { status: 204 });
const methods = () => transport.mock.calls.map(([url, options]) => (url instanceof Request ? url.method : options?.method));

describe('#236 replace only the confirmed check-in', () => {
  let pinia: Pinia;
  let store: ReturnType<typeof useWatchingStore>;
  let auth: ReturnType<typeof useAuthSettingsStore>;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-16T12:00:00Z'));
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', 'first');
    await Promise.all(
      ['first', 'second'].map(name =>
        storage.sync.set(`settings.auth.${name}`, {
          trakt: {
            access_token: name,
            refresh_token: name,
            created: Date.now(),
            expires: Date.now() + 3600000,
            created_at: Date.now() / 1000,
            expires_in: 3600,
            token_type: 'bearer',
            scope: 'public',
          },
        }),
      ),
    );
    auth = useAuthSettingsStore();
    await auth.initAuthStore();
    await storage.local.set(key, { polling: 0, override: true });
    store = useWatchingStore();
    await store.initWatchingStore();
    store.watching = structuredClone(current);
  });

  afterEach(() => {
    store.destroyWatchingStore();
    auth.destroyAuthStore();
    disposePinia(pinia);
    localStorage.clear();
    ErrorService.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    transport.mockReset();
  });

  it.each([current.expires_at, 'invalid'])('drops a delayed conflict body with expiry %s after sign-out', async expiry => {
    expect.assertions(4);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const reply = conflict(expiry);
    vi.spyOn(reply, 'json').mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return { expires_at: expiry };
    });
    transport.mockImplementationOnce(afterWrite(reply)).mockResolvedValueOnce(Response.json(current));
    const result = Promise.allSettled([store.checkin(query)]);
    await started.promise;
    try {
      await storage.sync.remove('settings.auth.first');
    } finally {
      gate.resolve();
    }
    await expect(result).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(methods()).toStrictEqual(['POST']);
    expect(success).not.toHaveBeenCalled();
    expect(store.loading).toBeFalsy();
  });

  it('refuses a mixed check-in without starting a Watching read', async () => {
    expect.assertions(3);
    const mixed = { ...query, episode: { ids: { trakt: 7 } } };
    const [result] = await Promise.allSettled([store.checkin(mixed)]);
    expect(methods()).toStrictEqual([]);
    expect(result).toStrictEqual({ status: 'fulfilled', value: false });
    expect(store.loading).toBeFalsy();
  });

  it.each([undefined, null, false, 1, 'true', {}, []])('does not replace when the saved choice is %j', async override => {
    expect.assertions(6);
    await storage.local.set(key, { polling: 0, override });
    await store.initWatchingStore();
    expect(store.override).toBeFalsy();
    store.watching = current;
    transport.mockImplementationOnce(afterWrite(conflict())).mockResolvedValueOnce(Response.json(current));
    await expect(store.checkin(query)).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['POST', 'GET']);
    expect(failure).toHaveBeenCalledExactlyOnceWith('checkin_in_progress', expect.objectContaining({ status: 409 }));
    expect(ErrorService.errors).toHaveLength(0);
    expect(success).not.toHaveBeenCalled();
  });

  it('orders edits before restart and preserves a saved off when another view changes polling', async () => {
    expect.assertions(4);
    store.override = false;
    store.override = true;
    store.override = false;
    await store.initWatchingStore();
    expect(store.override).toBeFalsy();
    store.override = true;
    await store.initWatchingStore();
    expect(store.override).toBeTruthy();
    await storage.local.set(key, { polling: 0, override: false });
    store.polling = 0;
    await store.initWatchingStore();
    expect(store.override).toBeFalsy();
    await expect(storage.local.get(key)).resolves.toStrictEqual({ polling: 0, override: false });
  });

  it('rejects a stale restore after a newer local edit', async () => {
    expect.assertions(3);
    const held = Promise.withResolvers<{ polling: number; override: boolean }>();
    vi.spyOn(storage.local, 'get').mockReturnValueOnce(held.promise);
    const restore = store.initWatchingStore();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.override).toBeFalsy();
    store.override = false;
    held.resolve({ polling: 0, override: true });
    await restore;
    expect(store.override).toBeFalsy();
    await store.initWatchingStore();
    expect(store.override).toBeFalsy();
  });

  it('turns replacement off on unreadable storage after an enabled run', async () => {
    expect.assertions(2);
    expect(store.override).toBeTruthy();
    vi.spyOn(storage.local, 'get').mockRejectedValueOnce(new Error('unavailable'));
    await store.initWatchingStore();
    expect(store.override).toBeFalsy();
  });

  it.each([null, 'not a date', '2026-03-16T13:00:00.123401Z', '2026-03-16T14:00:00Z'])(
    'declines replacement for a mismatched expiry %s',
    async expiry => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(conflict(expiry)).mockResolvedValueOnce(Response.json(current));
      await expect(store.checkin(query)).resolves.toBeFalsy();
      expect(methods()).toStrictEqual(['POST', 'GET']);
      expect(failure).toHaveBeenCalledExactlyOnceWith('checkin_in_progress', expect.objectContaining({ status: 409 }));
    },
  );

  it.each([undefined, next, { ...current, action: 'scrobble' }] as const)(
    'leaves absent, duplicate or scrobbling playback alone (%j)',
    async playing => {
      expect.assertions(3);
      store.watching = playing;
      transport.mockImplementationOnce(afterWrite(conflict())).mockResolvedValueOnce(Response.json(current));
      await expect(store.checkin(query)).resolves.toBeFalsy();
      expect(methods()).toStrictEqual(['POST', 'GET']);
      expect(success).not.toHaveBeenCalled();
    },
  );

  it.each([
    { change: 'changed play', update: () => next },
    {
      change: 'other view',
      update: async () => {
        await storage.local.set(key, { polling: 0, override: false });
        return current;
      },
    },
    {
      change: 'switch reversal',
      update: () => {
        store.override = false;
        store.override = true;
        return current;
      },
    },
    {
      change: 'local playback reversal',
      update: () => {
        store.watching = next;
        store.watching = current;
        return current;
      },
    },
    {
      change: 'missing storage',
      update: () => {
        vi.spyOn(storage.local, 'get').mockRejectedValueOnce(new Error('offline'));
        return current;
      },
    },
  ])('checks again before DELETE after $change', async ({ update }) => {
    expect.assertions(5);
    const lookup = Promise.withResolvers<Response>();
    transport.mockImplementationOnce(afterWrite(conflict())).mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(Response.json(next));
    const result = store.checkin(query);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(100);
    expect(methods()).toStrictEqual(['POST', 'GET']);
    lookup.resolve(Response.json(await update()));
    await expect(result).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['POST', 'GET', 'GET']);
    expect(failure).toHaveBeenCalledExactlyOnceWith('checkin_in_progress', expect.objectContaining({ status: 409 }));
    expect(store.watching).toStrictEqual(next);
  });

  it('abandons a replacement across a profile switch', async () => {
    expect.assertions(6);
    const lookup = Promise.withResolvers<Response>();
    transport.mockImplementationOnce(afterWrite(conflict())).mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(Response.json(next));
    const result = store.checkin(query);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(100);
    expect(methods()).toStrictEqual(['POST', 'GET']);
    await auth.setCurrentUser('second');
    lookup.resolve(Response.json(current));
    await expect(result).resolves.toBeFalsy();
    await vi.advanceTimersByTimeAsync(1);
    expect(methods()).toStrictEqual(['POST', 'GET', 'GET']);
    expect(store.watching).toStrictEqual(next);
    expect(failure).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it.each([false, true])('replaces once, even with a repeated click and second conflict = %s', async repeated => {
    expect.assertions(7);
    transport
      .mockImplementationOnce(afterWrite(conflict()))
      .mockResolvedValueOnce(Response.json(current))
      .mockImplementationOnce(afterWrite(empty()))
      .mockResolvedValueOnce(repeated ? conflict() : Response.json(next, { status: 201 }))
      .mockResolvedValueOnce(Response.json(next));
    const result = Promise.all([store.checkin(query), store.checkin(query)]);
    await expect(result).resolves.toStrictEqual([!repeated, !repeated]);
    expect(methods()).toStrictEqual(['POST', 'GET', 'DELETE', 'POST', 'GET']);
    expect(success).toHaveBeenCalledTimes(repeated ? 0 : 1);
    expect(failure.mock.calls.map(([notice]) => notice)).toStrictEqual(repeated ? ['checkin_in_progress'] : []);
    expect(ErrorService.errors).toHaveLength(0);
    expect(store.watching).toStrictEqual(next);
    expect(store.loading).toBeFalsy();
  });

  it.each([
    { method: 'POST', before: () => [] },
    { method: 'DELETE', before: () => [afterWrite(conflict()), async () => Response.json(current)] },
  ])('stops after $method fails without inferring any further permission', async ({ method, before }) => {
    expect.assertions(6);
    before().forEach(response => transport.mockImplementationOnce(response));
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 })).mockResolvedValueOnce(Response.json(current));
    await expect(store.checkin(query)).rejects.toBeInstanceOf(HttpError);
    expect(methods()).toStrictEqual(method === 'POST' ? ['POST', 'GET'] : ['POST', 'GET', 'DELETE', 'GET']);
    expect(failure).toHaveBeenCalledExactlyOnceWith('checkin_failed', expect.any(HttpError));
    expect(success).not.toHaveBeenCalled();
    expect(ErrorService.errors).toHaveLength(1);
    expect(store.loading).toBeFalsy();
  });

  it('rechecks the saved preference after the last profile read', async () => {
    expect.assertions(5);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const { get } = storage.sync;
    transport
      .mockImplementationOnce(afterWrite(conflict()))
      .mockImplementationOnce(async () => {
        vi.spyOn(storage.sync, 'get').mockImplementationOnce(async <Value>(name: string) => {
          started.resolve();
          await gate.promise;
          return get<Value>(name);
        });
        return Response.json(current);
      })
      .mockResolvedValueOnce(Response.json(next));
    const result = store.checkin(query);
    await started.promise;
    expect(methods()).toStrictEqual(['POST', 'GET']);
    await storage.local.set(key, { polling: 0, override: false });
    gate.resolve();
    await expect(result).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['POST', 'GET', 'GET']);
    expect(success).not.toHaveBeenCalled();
    expect(store.watching).toStrictEqual(next);
  });

  it('will not retry through a new client for the same account during DELETE cleanup', async () => {
    expect.assertions(6);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    transport
      .mockImplementationOnce(afterWrite(conflict()))
      .mockResolvedValueOnce(Response.json(current))
      .mockImplementationOnce(async () => {
        vi.spyOn(storage.local, 'removeAll').mockImplementationOnce(async () => {
          started.resolve();
          await finish.promise;
        });
        return afterWrite(empty())();
      });
    const result = store.checkin(query);
    await started.promise;
    expect(methods()).toStrictEqual(['POST', 'GET', 'DELETE']);
    const other = createPinia();
    setActivePinia(other);
    const second = useAuthSettingsStore();
    try {
      await second.initAuthStore();
      expect(second.user).toBe('first');
      finish.resolve();
      await expect(result).resolves.toBeFalsy();
      expect(methods()).toStrictEqual(['POST', 'GET', 'DELETE']);
      expect(success).not.toHaveBeenCalled();
      expect(failure).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      second.destroyAuthStore();
      disposePinia(other);
      setActivePinia(pinia);
    }
  });

  it('#237 joins the pending operation when progress is still updating the new play', async () => {
    expect.assertions(5);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    transport
      .mockImplementationOnce(afterWrite(conflict()))
      .mockResolvedValueOnce(Response.json(current))
      .mockImplementationOnce(afterWrite(empty()))
      .mockResolvedValueOnce(Response.json(next, { status: 201 }))
      .mockResolvedValueOnce(Response.json(next));
    const first = store.checkin(query, undefined, async () => {
      started.resolve();
      return finish.promise;
    });
    await started.promise;
    expect(store.watching).toStrictEqual(next);
    expect(store.loading).toBeTruthy();
    const repeat = store.checkin(query);
    finish.resolve();
    await expect(Promise.all([first, repeat])).resolves.toStrictEqual([true, true]);
    expect(methods()).toStrictEqual(['POST', 'GET', 'DELETE', 'POST', 'GET']);
    expect(success).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('keeps replacement off and offers recovery if saving %s failed', async value => {
    expect.assertions(6);
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(new Error('unavailable'));
    store.override = value;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.override).toBeFalsy();
    expect(store.overrideSaveFailed).toBeTruthy();
    await store.initWatchingStore();
    expect(store.override).toBeFalsy();
    store.retryOverride();
    await store.initWatchingStore();
    expect(store.overrideSaveFailed).toBeFalsy();
    expect(store.override).toBeFalsy();
    await expect(storage.local.get(key)).resolves.toStrictEqual({ polling: 0, override: false });
  });

  it('releases the preferences lock when a read stalls and ignores the late reply', async () => {
    expect.assertions(4);
    const held = Promise.withResolvers<{ polling: number; override: boolean }>();
    vi.spyOn(storage.local, 'get').mockReturnValueOnce(held.promise);
    const restore = store.initWatchingStore();
    await vi.advanceTimersByTimeAsync(3001);
    await restore;
    expect(store.override).toBeFalsy();
    store.override = true;
    store.override = false;
    await vi.advanceTimersByTimeAsync(1);
    await expect(storage.local.get(key)).resolves.toStrictEqual({ polling: 0, override: false });
    held.resolve({ polling: 0, override: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(store.override).toBeFalsy();
    expect(store.overrideSaveFailed).toBeFalsy();
  });

  it('ignores a failed older save after the newer selection succeeds', async () => {
    expect.assertions(3);
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(new Error('unavailable'));
    store.override = false;
    store.override = true;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.override).toBeTruthy();
    expect(store.overrideSaveFailed).toBeFalsy();
    await expect(storage.local.get(key)).resolves.toStrictEqual({ polling: 0, override: true });
  });

  it('refuses to delete after grant removal while reading the switch', async () => {
    expect.assertions(5);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { get } = storage.local;
    transport.mockImplementationOnce(afterWrite(conflict())).mockImplementationOnce(async () => {
      vi.spyOn(storage.local, 'get').mockImplementation(async <Value>(name: string) => {
        if (name === key) {
          started.resolve();
          await gate.promise;
        }
        return get<Value>(name);
      });
      return Response.json(current);
    });
    const result = store.checkin(query);
    await started.promise;
    expect(methods()).toStrictEqual(['POST', 'GET']);
    await changeAuth('first', () => undefined);
    await expect(storage.sync.get('settings.auth.first')).resolves.toBeUndefined();
    gate.resolve();
    await expect(result).rejects.toBeInstanceOf(ProfileChanged);
    expect(methods()).toStrictEqual(['POST', 'GET']);
    expect(success).not.toHaveBeenCalled();
  });

  it('revokes an in-flight replacement when saving an enabled switch fails', async () => {
    expect.assertions(6);
    const saving = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<Response>();
    vi.spyOn(storage.local, 'set').mockImplementationOnce(async () => {
      await saving.promise;
      throw new Error('unavailable');
    });
    store.override = true;
    transport.mockImplementationOnce(afterWrite(conflict())).mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(Response.json(current));
    const result = store.checkin(query);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(100);
    expect(methods()).toStrictEqual(['POST', 'GET']);
    saving.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.override).toBeFalsy();
    expect(store.overrideSaveFailed).toBeTruthy();
    lookup.resolve(Response.json(current));
    await expect(result).resolves.toBeFalsy();
    expect(methods()).toStrictEqual(['POST', 'GET', 'GET']);
    expect(success).not.toHaveBeenCalled();
  });

  it('allows disabling replacement while the provider processes DELETE', async () => {
    expect.assertions(4);
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    transport
      .mockImplementationOnce(afterWrite(conflict()))
      .mockResolvedValueOnce(Response.json(current))
      .mockImplementationOnce(async () => {
        started.resolve();
        return response.promise;
      })
      .mockResolvedValueOnce(Response.json(next, { status: 201 }))
      .mockResolvedValueOnce(Response.json(next));
    const result = store.checkin(query);
    await started.promise;
    store.override = false;
    await vi.advanceTimersByTimeAsync(1);
    await expect(storage.local.get(key)).resolves.toStrictEqual({ polling: 0, override: false });
    expect(methods()).toStrictEqual(['POST', 'GET', 'DELETE']);
    response.resolve(await afterWrite(empty())());
    await expect(result).resolves.toBeTruthy();
    expect(methods()).toStrictEqual(['POST', 'GET', 'DELETE', 'POST', 'GET']);
  });
});
