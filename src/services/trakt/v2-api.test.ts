import { TraktApiResponseError } from '@dvcol/trakt-http-client/models';
import { HttpError } from '@dvcol/trakt-v2';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authKey, SignInRequired } from './grant-store';

import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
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
const key = authKey(account);
const before = '2026-12-27T23:59:58Z';
const activity = { all: before, movies: { rated_at: before }, episodes: { watched_at: before }, shows: { dropped_at: before } };
const unauthorized = () => Response.json({}, { status: 401 });
function grant(name: string) {
  const created = Date.now();
  return {
    access_token: name,
    refresh_token: `${name}-refresh`,
    created,
    expires: created + 3600000,
    created_at: created / 1000,
    expires_in: 3600,
    scope: 'public',
    token_type: 'bearer',
  };
}

describe('opt-in activity reads', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(before));
    vi.stubEnv('VITE_TRAKT_V2_ACTIVITY', 'true');
    vi.stubGlobal('fetch', transport);
    transport.mockRejectedValue(new Error('Unexpected request'));
    await storage.sync.set('settings.last-user', account);
    await storage.sync.set(key, { trakt: grant(account) });
    await useAuthSettingsStore().initAuthStore();
  });
  afterEach(() => {
    useAuthSettingsStore().destroyAuthStore();
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    transport.mockReset();
    localStorage.clear();
  });

  it('uses the same activity events with each client and one provider call per read', async () => {
    expect.assertions(5);
    transport.mockImplementation(async () => Response.json(activity));
    vi.stubEnv('VITE_TRAKT_V2_ACTIVITY', 'false');
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    vi.stubEnv('VITE_TRAKT_V2_ACTIVITY', 'true');
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(transport).toHaveBeenCalledTimes(2);
    const [input, init] = transport.mock.calls[1];
    expect(String(input)).toBe('https://api.trakt.tv/sync/last_activities');
    expect(init?.redirect).toBe('error');
  });

  it('reports a v2 HTTP failure without invoking the v1 adapter', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(TraktService.activity()).rejects.toBeInstanceOf(HttpError);
    expect(transport.mock.calls).toHaveLength(1);
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
  });

  it.each(['disabled', 'legacy', 'staging'] as const)('keeps %s reads on v1 without initiating a migration', async mode => {
    expect.assertions(2);
    const configure = {
      disabled: async () => vi.stubEnv('VITE_TRAKT_V2_ACTIVITY', 'false'),
      staging: async () => vi.spyOn(TraktService, 'isStaging', 'get').mockReturnValue(true),
      legacy: async () => useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'old', expires: Date.now() + 3600000 } }),
    };
    await configure[mode]();
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(TraktService.activity()).rejects.toBeInstanceOf(TraktApiResponseError);
    expect(transport.mock.calls).toHaveLength(1);
  });

  it.each([Response.json({ all: 'invalid' }), new Response(null, { status: 204 })])(
    'does not make a second request for invalid activity %#',
    async response => {
      expect.assertions(2);
      transport.mockResolvedValueOnce(response);
      await expect(TraktService.activity()).rejects.toBeInstanceOf(Error);
      expect(transport.mock.calls).toHaveLength(1);
    },
  );

  it('shares one rotation across simultaneous v2 readers and v1 watching, and commits before retry', async () => {
    expect.assertions(5);
    const next = grant('fresh');
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(next);
    const saved: unknown[] = [];
    transport.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.headers.get('authorization') === 'Bearer first') return unauthorized();
      saved.push(await storage.sync.get(key));
      if (request.url.includes('/watching')) return new Response(null, { status: 204 });
      return Response.json(activity);
    });
    const results = await Promise.all([TraktService.activity(), TraktService.activity(), TraktService.checkin.watching(account)]);
    expect(results).toStrictEqual([activity, activity, undefined]);
    expect(refresh.mock.calls).toHaveLength(1);
    expect(saved).toStrictEqual([{ trakt: next }, { trakt: next }, { trakt: next }]);
    expect(useAuthSettingsStore().auth?.trakt).toStrictEqual(next);
    expect(TraktService.auth.trakt?.access_token).toBe('fresh');
  });

  it('preflights expiry on a warm resume', async () => {
    expect.assertions(3);
    vi.setSystemTime(Date.now() + 43200000);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport.mockResolvedValueOnce(Response.json(activity));
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(refresh.mock.calls).toHaveLength(1);
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('stops after the single retry on a second rejection', async () => {
    expect.assertions(4);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport.mockImplementation(async () => unauthorized());
    await expect(TraktService.activity()).rejects.toBeInstanceOf(HttpError);
    expect(refresh.mock.calls).toHaveLength(1);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(useAuthSettingsStore().recovery).toBe('retry');
  });

  it('honors a newer saved grant on another page without spending it', async () => {
    expect.assertions(3);
    const refresh = vi.spyOn(TraktService, 'renewGrant');
    const other = grant('other');
    transport
      .mockImplementationOnce(async () => {
        await storage.sync.set(key, { trakt: other });
        return unauthorized();
      })
      .mockResolvedValueOnce(Response.json(activity));
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(refresh).not.toHaveBeenCalled();
    expect(useAuthSettingsStore().auth?.trakt).toStrictEqual(other);
  });

  it('keeps revoked access separate from transient provider failures', async () => {
    expect.assertions(3);
    vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new SignInRequired());
    transport.mockResolvedValueOnce(unauthorized());
    await expect(TraktService.activity()).rejects.toBeInstanceOf(SignInRequired);
    expect(useAuthSettingsStore().recovery).toBe('sign-in');
    expect(transport.mock.calls).toHaveLength(1);
  });

  it('detaches an aborted caller from a shared rotation', async () => {
    expect.assertions(3);
    const view = new AbortController();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<ReturnType<typeof grant>>();
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    transport.mockImplementation(async (input, init) =>
      new Request(input, init).headers.get('authorization') === 'Bearer first' ? unauthorized() : Response.json(activity),
    );
    const first = TraktService.activity(view.signal);
    await started.promise;
    const second = TraktService.activity();
    view.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    gate.resolve(grant('latest'));
    await expect(second).resolves.toStrictEqual(activity);
    expect(refresh.mock.calls).toHaveLength(1);
  });

  it('cancels the request and ignores its late body on profile replacement', async () => {
    expect.assertions(3);
    const started = Promise.withResolvers<Request>();
    const gate = Promise.withResolvers<Response>();
    transport.mockImplementationOnce((input, init) => {
      started.resolve(new Request(input, init));
      return gate.promise;
    });
    const pending = TraktService.activity();
    const settled = Promise.allSettled([pending]);
    const request = await started.promise;
    await useAuthSettingsStore().setAuth({ trakt: grant('replacement') });
    await expect(settled).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(request.signal.aborted).toBeTruthy();
    gate.resolve(Response.json(activity));
    expect(useAuthSettingsStore().auth?.trakt?.access_token).toBe('replacement');
  });

  it('can read again after a failed account deletion', async () => {
    expect.assertions(4);
    transport.mockImplementation(async () => Response.json(activity));
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    vi.spyOn(storage.sync, 'remove').mockRejectedValueOnce(new Error('quota'));
    await expect(TraktService.logout(account)).rejects.toThrow('quota');
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
  });

  it('shares one rotation allowance between preflight and 401 handling', async () => {
    expect.assertions(4);
    vi.setSystemTime(Date.now() + 43200000);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed')).mockResolvedValueOnce(grant('spent'));
    transport.mockImplementation(async () => unauthorized());
    await expect(TraktService.activity()).rejects.toBeInstanceOf(HttpError);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(useAuthSettingsStore().recovery).toBe('retry');
  });

  it('renews when local expiry races the first 401', async () => {
    expect.assertions(2);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockImplementation(async () => grant('renewed'));
    transport
      .mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 3600000);
        return unauthorized();
      })
      .mockResolvedValueOnce(Response.json(activity));
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('detaches during preflight on profile replacement', async () => {
    expect.assertions(2);
    vi.setSystemTime(Date.now() + 43200000);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<ReturnType<typeof grant>>();
    vi.spyOn(TraktService, 'renewGrant').mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const result = Promise.allSettled([TraktService.activity()]);
    await started.promise;
    await useAuthSettingsStore().setAuth({ trakt: grant('replacement') });
    try {
      await expect(result).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      gate.resolve(grant('late'));
    }
  });

  it('keeps an expired legacy read on v1 even when renewal supplies all the v2 fields', async () => {
    expect.assertions(3);
    await useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'old', expires: Date.now() + 1000 } });
    vi.setSystemTime(Date.now() + 2000);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed'));
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 })).mockResolvedValueOnce(Response.json(activity));
    await expect(TraktService.activity()).rejects.toBeInstanceOf(TraktApiResponseError);
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each(['activity', 'watching'] as const)('shares depleted %s quota with the other client', async first => {
    expect.assertions(4);
    const reads = {
      activity: (signal?: AbortSignal) => TraktService.activity(signal),
      watching: (signal?: AbortSignal) => TraktService.checkin.watching(account, true, signal),
    };
    const next = first === 'activity' ? 'watching' : 'activity';
    const headers = { 'x-ratelimit': JSON.stringify({ remaining: 0, until: new Date(Date.now() + 30000).toISOString() }) };
    transport.mockImplementation(async input =>
      String(input).includes('last_activities') ? Response.json(activity, { headers }) : new Response(null, { status: 204, headers }),
    );
    await reads[first]();
    const view = new AbortController();
    const waiting = Promise.allSettled([reads[next](view.signal)]);
    await vi.advanceTimersByTimeAsync(29999);
    expect(transport).toHaveBeenCalledTimes(1);
    view.abort();
    await expect(waiting).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(reads[next]()).resolves.toStrictEqual(next === 'activity' ? activity : undefined);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { status: 200, outcome: { status: 'fulfilled', value: activity } },
    { status: 401, outcome: { status: 'rejected', reason: expect.any(TraktApiResponseError) } },
  ])('dispatches once via v1 after a renewal omits metadata, status $status', async ({ status, outcome }) => {
    expect.assertions(4);
    vi.setSystemTime(Date.now() + 43200000);
    const partial = { ...grant('renewed'), scope: undefined };
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(partial);
    transport.mockResolvedValueOnce(Response.json(activity, { status }));
    await expect(Promise.allSettled([TraktService.activity()])).resolves.toMatchObject([outcome]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1]?.redirect).not.toBe('error');
  });

  it('preserves rate limits across reselection while keeping other profiles independent', async () => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    await auth.setAuth({ trakt: grant('other') }, 'other');
    transport.mockResolvedValueOnce(Response.json(activity, { headers: { 'retry-after': '30' } })).mockResolvedValueOnce(Response.json(activity));
    await TraktService.activity();
    await auth.setCurrentUser('other');
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    await auth.setCurrentUser(account);
    const view = new AbortController();
    const waiting = Promise.allSettled([TraktService.checkin.watching(account, true, view.signal)]);
    await vi.advanceTimersByTimeAsync(100);
    expect(transport).toHaveBeenCalledTimes(2);
    view.abort();
    await expect(waiting).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
  });

  it('cancels a queued v1 read without dispatching it when quota resets', async () => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(Response.json(activity, { headers: { 'retry-after': '30' } }));
    await TraktService.activity();
    const view = new AbortController();
    const waiting = Promise.allSettled([TraktService.checkin.watching(account, true, view.signal)]);
    await vi.advanceTimersByTimeAsync(1);
    view.abort();
    await expect(waiting).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    await vi.advanceTimersByTimeAsync(30000);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each(['watching', 'legacy'])('aborts underlying v1 %s while reading the body', async mode => {
    expect.assertions(2);
    await useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'old', expires: Date.now() + 3600000 } });
    const controller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const gate = Promise.withResolvers<unknown>();
    transport.mockImplementationOnce(async (input, init) => {
      const { signal } = new Request(input, init);
      const response = Response.json(activity);
      vi.spyOn(response, 'json').mockImplementationOnce(() => {
        started.resolve(signal);
        signal.addEventListener('abort', () => gate.reject(new DOMException('Aborted', 'AbortError')), { once: true });
        return gate.promise;
      });
      return response;
    });
    const read = mode === 'watching' ? TraktService.checkin.watching(account, true, controller.signal) : TraktService.activity(controller.signal);
    const settled = Promise.allSettled([read]);
    const request = await started.promise;
    controller.abort();
    gate.resolve(activity);
    await expect(settled).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(request.aborted).toBeTruthy();
  });

  it('uses the v1 mutation payload captured at invocation', async () => {
    expect.assertions(2);
    const body = { movies: [{ ids: { trakt: 11, slug: 'demo', imdb: 'tt1000011', tmdb: 111 } }] };
    transport.mockResolvedValueOnce(Response.json({ added: { movies: 1 } }));
    const read = TraktService.add.watchlist(body);
    body.movies[0].ids.trakt = 22;
    await read;
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toStrictEqual({
      movies: [{ ids: { trakt: 11, slug: 'demo', imdb: 'tt1000011', tmdb: 111 } }],
    });
  });
});
