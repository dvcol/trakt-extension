import { CacheRetention } from '@dvcol/common-utils/common/cache';
import { HttpError, RateLimit } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CalendarRevision, CalendarRevisionChanged } from './calendar-cache';
import { authKey, SignInRequired } from './grant-store';
import { ProfileClients } from './profile-clients';

import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { traktClientSettings } from '~/settings/trakt.api';
import { useActivityStore } from '~/stores/data/activity.store';
import { useWatchingStore } from '~/stores/data/watching.store';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { useBadgeStore } from '~/stores/settings/badge.store';
import * as messages from '~/utils/browser/browser-message.utils';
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

describe('trakt reads', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(before));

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

  it('isolates installed grants from the caller and the exported snapshot', async () => {
    expect.assertions(3);
    const original = grant(account);
    await TraktService.importAuthentication({ trakt: original });
    original.access_token = 'changed-input';
    const { trakt } = TraktService.auth;
    expect(trakt?.access_token).toBe(account);
    Object.assign(trakt ?? {}, { access_token: 'changed-copy' });
    expect(TraktService.auth.trakt?.access_token).toBe(account);
    await TraktService.importAuthentication();
    expect(TraktService.auth.trakt?.access_token).toBeUndefined();
  });

  it('uses one provider call per activity read', async () => {
    expect.assertions(5);
    transport.mockImplementation(async () => Response.json(activity));

    await expect(TraktService.activity()).resolves.toStrictEqual(activity);

    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(transport).toHaveBeenCalledTimes(2);
    const [input, init] = transport.mock.calls[1];
    expect(String(input)).toBe('https://api.trakt.tv/sync/last_activities');
    expect(init?.redirect).toBe('error');
  });

  it('does not send staging reads or writes to the production API', async () => {
    expect.assertions(3);
    const { endpoint } = traktClientSettings;
    try {
      traktClientSettings.endpoint = 'https://api-staging.trakt.tv';
      await useAuthSettingsStore().importAuth();
      await expect(TraktService.activity()).rejects.toThrow('production API');
      await expect(TraktService.remove.history({ ids: [45] })).rejects.toThrow('production API');
      expect(transport).not.toHaveBeenCalled();
    } finally {
      traktClientSettings.endpoint = endpoint;
    }
  });

  it('reports the HTTP failure without replaying the request', async () => {
    expect.assertions(3);
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(TraktService.activity()).rejects.toBeInstanceOf(HttpError);
    expect(transport.mock.calls).toHaveLength(1);
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
  });

  it('uses the active bearer even when saved OAuth metadata is incomplete', async () => {
    expect.assertions(3);
    await useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'legacy', expires: Date.now() + 3600000 } });
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(TraktService.activity()).rejects.toBeInstanceOf(HttpError);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer legacy');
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

  it('shares one rotation across Activity and Watching, and commits before retry', async () => {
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

  it('#527 keeps the renewed session available for retry when both saves fail on wake', async () => {
    expect.assertions(7);
    vi.setSystemTime(Date.now() + 36000000);
    const auth = useAuthSettingsStore();
    const next = grant('renewed');
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(next);
    const full = new DOMException('storage full', 'QuotaExceededError');
    vi.spyOn(storage.sync, 'set').mockRejectedValueOnce(full).mockRejectedValueOnce(full);
    vi.spyOn(storage.local, 'set').mockRejectedValueOnce(full).mockRejectedValueOnce(full);
    await expect(TraktService.activity()).rejects.toBe(full);
    expect(auth.recovery).toBe('unsaved');
    await auth.importAuth();
    expect(auth.recovery).toBe('unsaved');
    await auth.importAuth();
    expect(auth.recovery).toBeUndefined();
    expect(auth.isAuthenticated).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect(storage.sync.get(key)).resolves.toStrictEqual({ trakt: next });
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

  it('defers renewal if a pending GET receives a 401 after disconnection and expiry', async () => {
    expect.assertions(6);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockImplementation(async () => grant('renewed'));
    transport
      .mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 3600000);
        online.mockReturnValue(false);
        return unauthorized();
      })
      .mockResolvedValueOnce(Response.json(activity));

    await expect(TraktService.activity()).rejects.toMatchObject({ name: 'NetworkError' });
    expect(refresh).not.toHaveBeenCalled();
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();

    online.mockReturnValue(true);
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(2);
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

  it('rotates an expired older grant before a read', async () => {
    expect.assertions(3);
    await useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'old', expires: Date.now() + 1000 } });
    vi.setSystemTime(Date.now() + 2000);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed'));
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 })).mockResolvedValueOnce(Response.json(activity));
    await expect(TraktService.activity()).rejects.toBeInstanceOf(HttpError);
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each(['activity', 'watching'] as const)('shares depleted %s quota with the other endpoint', async first => {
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
    { status: 401, outcome: { status: 'rejected', reason: expect.any(HttpError) } },
  ])('dispatches once via v2 after a renewal omits metadata, status $status', async ({ status, outcome }) => {
    expect.assertions(4);
    vi.setSystemTime(Date.now() + 43200000);
    const partial = { ...grant('renewed'), scope: undefined };
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(partial);
    transport.mockResolvedValueOnce(Response.json(activity, { status }));
    await expect(Promise.allSettled([TraktService.activity()])).resolves.toMatchObject([outcome]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1]?.redirect).toBe('error');
  });

  it('#438 keeps authenticated activity available during an anonymous search cooldown', async () => {
    expect.assertions(2);
    const started = Promise.withResolvers<void>();
    transport
      .mockImplementationOnce(async () => {
        started.resolve();
        return Response.json({}, { status: 429, headers: { 'Retry-After': '2' } });
      })
      .mockImplementation(async input => (String(input).includes('search') ? Response.json([]) : Response.json(activity)));
    const search = TraktService.search({ type: [], escape: false, query: 'moon', pagination: { limit: 10 } }, new AbortController().signal);
    await started.promise;
    await vi.advanceTimersByTimeAsync(50);
    const loaded = Promise.all([search, TraktService.activity()]);
    await vi.advanceTimersByTimeAsync(100);
    const sent = transport.mock.calls.map(([, options]) => new Headers(options?.headers).get('authorization'));
    await vi.advanceTimersByTimeAsync(2000);
    await expect(loaded).resolves.toMatchObject([{ data: [] }, activity]);
    expect(sent).toStrictEqual([null, 'Bearer first']);
  });

  it('#438 keeps anonymous search cooldowns across account changes', async () => {
    expect.assertions(3);
    const auth = useAuthSettingsStore();
    await auth.setAuth({ trakt: grant('other') }, 'other');
    transport.mockResolvedValueOnce(Response.json([], { headers: { 'Retry-After': '2' } })).mockResolvedValueOnce(Response.json([]));
    const input = { type: [], escape: false, query: 'moon', pagination: { limit: 10 } };
    const { signal } = new AbortController();
    await TraktService.search(input, signal);
    await auth.setCurrentUser('other');
    const next = TraktService.search({ ...input, query: 'sun' }, signal);
    await vi.advanceTimersByTimeAsync(100);
    const sent = transport.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    await expect(next).resolves.toMatchObject({ data: [] });
    expect(sent).toBe(1);
    expect(transport).toHaveBeenCalledTimes(2);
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

  it('uses the replacement bearer after a sibling renews during a quota wait', async () => {
    expect.assertions(5);
    const held = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport
      .mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      })
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }))
      .mockImplementation(async input => (String(input).includes('watching') ? new Response(null, { status: 204 }) : Response.json(activity)));
    const sibling = TraktService.activity();
    await started.promise;
    const queued = TraktService.checkin.watching(account);
    const settled = Promise.allSettled([sibling, queued]);
    await vi.advanceTimersByTimeAsync(100);
    expect(transport).toHaveBeenCalledTimes(2);
    held.resolve(unauthorized());
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(settled).resolves.toStrictEqual([
      { status: 'fulfilled', value: activity },
      { status: 'fulfilled', value: undefined },
    ]);
    expect(transport.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toStrictEqual([
      'Bearer first',
      'Bearer first',
      'Bearer renewed',
      'Bearer renewed',
    ]);
  });

  it('stops after the replacement is rejected on a read queued before a sibling renewal', async () => {
    expect.assertions(5);
    const queued = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(RateLimit.prototype, 'reserve').mockImplementationOnce(async () => {
      queued.resolve();
      await release.promise;
    });
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
    transport
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json(activity))
      .mockImplementation(async () => unauthorized());
    const waiting = Promise.allSettled([TraktService.checkin.watching(account)]);
    try {
      await queued.promise;
      await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    } finally {
      release.resolve();
    }
    await expect(waiting).resolves.toMatchObject([{ status: 'rejected', reason: expect.any(HttpError) }]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toStrictEqual([
      'Bearer first',
      'Bearer renewed',
      'Bearer renewed',
    ]);
    expect(useAuthSettingsStore().recovery).toBe('retry');
  });

  it('cancels a queued read without dispatching it when quota resets', async () => {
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

  it.each(['watching', 'legacy'])('aborts underlying %s read while reading the body', async mode => {
    expect.assertions(2);
    await useAuthSettingsStore().setAuth({ trakt: { access_token: 'legacy', refresh_token: 'old', expires: Date.now() + 3600000 } });
    const controller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const gate = Promise.withResolvers<string>();
    transport.mockImplementationOnce(async (input, init) => {
      const { signal } = new Request(input, init);
      const response = Response.json(activity);
      vi.spyOn(response, 'text').mockImplementationOnce(() => {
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
    gate.resolve(JSON.stringify(activity));
    await expect(settled).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(request.aborted).toBeTruthy();
  });

  it('uses the v2 mutation payload captured at invocation', async () => {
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

  describe('calendar', () => {
    const query = { start_date: '2026-12-27', days: 7 };
    const movie = { movie: { title: 'Moonrise', year: null, ids: { trakt: 42, tmdb: null } }, released: query.start_date };
    const show = {
      show: { title: 'Midnight Tales', ids: { trakt: 9 } },
      episode: { title: null, number: 1, season: 0, ids: { trakt: 42 } },
      first_aired: '2026-12-27T00:30:00Z',
    };
    beforeEach(() => {
      vi.stubEnv('TZ', 'UTC');
    });

    it.each([
      { type: 'movies', variant: undefined, path: 'movies' },
      { type: 'shows', variant: undefined, path: 'shows' },
      { type: 'shows', variant: 'new', path: 'shows/new' },
      { type: 'shows', variant: 'premieres', path: 'shows/premieres' },
      { type: 'shows', variant: 'finales', path: 'shows/finales' },
    ] as const)('sends one authenticated extended request to $path', async ({ type, variant, path }) => {
      expect.assertions(5);
      const data = type === 'movies' ? [movie] : [show];
      transport.mockResolvedValueOnce(Response.json(data));
      await expect(TraktService.calendar({ ...query, extended: 'full' }, type, variant)).resolves.toStrictEqual(data);
      expect(transport).toHaveBeenCalledTimes(1);
      const [input, init] = transport.mock.calls[0];
      expect(String(input)).toBe(`https://api.trakt.tv/calendars/my/${path}/2026-12-27/7?extended=full`);
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer first');
    });

    it('keeps the active profile offline and renews once for all foreground reads on reconnect', async () => {
      expect.assertions(7);
      vi.setSystemTime(Date.now() + 86400000);
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      await expect(TraktService.calendar(query)).rejects.toMatchObject({ name: 'NetworkError' });
      expect(refresh).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();

      online.mockReturnValue(true);
      transport.mockImplementation(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/watching')) return new Response(null, { status: 204 });
        if (path.endsWith('/last_activities')) return Response.json(activity);
        return Response.json([show]);
      });
      const reads = [TraktService.calendar(query), TraktService.activity(), TraktService.checkin.watching(account)];
      await expect(Promise.all(reads)).resolves.toStrictEqual([[show], activity, undefined]);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it.each(['reconnect', 'activity', 'peer', 'closing'] as const)('#503 replaces an interrupted toolbar read after %s', async reason => {
      expect.assertions(4);
      const send = vi.spyOn(messages, 'sendMessage').mockResolvedValue(undefined);
      const held = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      const peer = new ProfileClients(account);
      const poll = useActivityStore();
      peer.setGrant(grant(account));
      let first = true;
      transport.mockImplementation(async url => {
        if (String(url).includes('/movies/')) return Response.json([movie]);
        if (!first) return Response.json([show]);
        first = false;
        started.resolve();
        return held.promise;
      });
      const interrupt = {
        reconnect: async () => {
          window.dispatchEvent(new Event('offline'));
          window.dispatchEvent(new Event('online'));
          window.dispatchEvent(new Event('online'));
          await vi.advanceTimersByTimeAsync(10);
          held.reject(new Error('Interrupted'));
        },
        activity: async () => {
          poll.clearingCalendar = true;
          await TraktService.evict.calendar();
          poll.clearingCalendar = false;
          held.resolve(Response.json([]));
        },
        closing: async () => {
          const pending = Promise.withResolvers<unknown[]>();
          const reading = Promise.withResolvers<void>();
          const input = { start_date: '2026-12-26', days: 8 };
          const refresh = peer.calendar.read(
            'shows',
            input,
            undefined,
            () => {
              reading.resolve();
              return pending.promise;
            },
            { force: true },
          );
          await reading.promise;
          peer.close();
          await Promise.allSettled([refresh]);
          pending.resolve([]);
          held.resolve(Response.json([]));
        },
        peer: async () => {
          await peer.calendar.clear();
          held.resolve(Response.json([]));
        },
      };
      try {
        await storage.sync.set('settings.badge', { enableBadge: true, badgeMode: 'calendar' });
        await useBadgeStore().initBadgeStore();
        await started.promise;
        await vi.advanceTimersByTimeAsync(10);
        expect(transport).toHaveBeenCalledTimes(2);
        await interrupt[reason]();
        await vi.advanceTimersByTimeAsync(10);
        expect(transport).toHaveBeenCalledTimes(reason === 'closing' ? 3 : 4);
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining({ text: '2' }) }));
        expect(NotificationService.error).not.toHaveBeenCalled();
      } finally {
        held.resolve(Response.json([]));
        peer.close();
      }
    });

    it('replaces a cached day only after a successful forced refresh', async () => {
      expect.assertions(7);
      transport
        .mockResolvedValueOnce(Response.json([show]))
        .mockResolvedValueOnce(Response.json({}, { status: 503 }))
        .mockResolvedValueOnce(Response.json([]));
      const refresh = () => TraktService.calendar(query, 'shows', undefined, { force: true });
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      await expect(refresh()).rejects.toBeInstanceOf(HttpError);
      expect(transport.mock.calls[1][1]?.cache).toBe('no-store');
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      await expect(refresh()).resolves.toStrictEqual([]);
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([]);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('widens only the airing window and keeps captured arguments through dynamic loading', async () => {
      expect.assertions(2);
      vi.stubEnv('TZ', 'Europe/Paris');
      transport.mockImplementation(async () => Response.json([]));
      const range = { ...query };
      const pending = Promise.all([TraktService.calendar(range), TraktService.calendar(range, 'movies')]);
      range.days = 1;
      await pending;
      expect(transport.mock.calls.map(([url]) => new URL(String(url)).pathname).sort()).toStrictEqual([
        '/calendars/my/movies/2026-12-27/7',
        '/calendars/my/shows/2026-12-26/8',
      ]);
      expect(range.start_date).toBe(query.start_date);
    });

    it('coalesces reads, caches an empty page and isolates variants, date bounds and detail levels', async () => {
      expect.assertions(4);
      transport.mockImplementation(async () => Response.json([]));
      await Promise.all([TraktService.calendar(query), TraktService.calendar({ ...query })]);
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([]);
      expect(transport).toHaveBeenCalledTimes(1);
      await TraktService.calendar({ ...query, extended: 'full' });
      await TraktService.calendar(query, 'shows', 'new');
      await TraktService.calendar({ ...query, days: 2 });
      await TraktService.calendar({ ...query, start_date: '2026-12-29' });
      await TraktService.calendar(query, 'movies');
      expect(transport).toHaveBeenCalledTimes(6);
      await TraktService.evict.calendar();
      await TraktService.calendar(query);
      expect(transport).toHaveBeenCalledTimes(7);
    });

    it('separates cached responses after switching away and back', async () => {
      expect.assertions(5);
      const auth = useAuthSettingsStore();
      await auth.setAuth({ trakt: grant('other') }, 'other');
      transport
        .mockResolvedValueOnce(Response.json([show]))
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json([]));
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      await auth.setCurrentUser('other');
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([]);
      await auth.setCurrentUser(account);
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      await TraktService.evict.trakt();
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([]);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('bounds cache freshness and respects a shorter profile retention', async () => {
      expect.assertions(3);
      transport.mockResolvedValueOnce(Response.json([show])).mockResolvedValueOnce(Response.json([]));
      const normal = { trakt: CacheRetention.Week, simkl: CacheRetention.Week, tmdb: CacheRetention.Year };
      TraktService.changeRetention({ ...normal, trakt: 8000 });
      try {
        await TraktService.calendar(query);
        vi.setSystemTime(Date.now() + 7999);
        await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
        vi.setSystemTime(Date.now() + 1);
        await expect(TraktService.calendar(query)).resolves.toStrictEqual([]);
        expect(transport).toHaveBeenCalledTimes(2);
      } finally {
        TraktService.changeRetention(normal);
      }
    });

    it('continues live on an unavailable local cache', async () => {
      expect.assertions(3);
      vi.spyOn(storage.local, 'get').mockRejectedValue(new Error('offline cache'));
      transport.mockResolvedValueOnce(Response.json([show])).mockResolvedValueOnce(Response.json([]));
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([]);
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it.each(['same', 'other'])('rejects a stale page after a forced refresh in the %s view', async view => {
      expect.assertions(4);
      const other = new ProfileClients(account);
      const held = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      try {
        other.setGrant(grant(account));
        transport
          .mockImplementationOnce(() => {
            started.resolve();
            return held.promise;
          })
          .mockResolvedValueOnce(Response.json([show]));
        const earlier = Promise.allSettled([TraktService.calendar(query)]);
        await started.promise;
        const refresh =
          view === 'same'
            ? TraktService.calendar(query, 'shows', undefined, { force: true })
            : other.calendar.read('shows', query, undefined, async () => [show], { force: true });
        await vi.advanceTimersByTimeAsync(10);
        held.resolve(Response.json([]));
        await expect(refresh).resolves.toStrictEqual([show]);
        await expect(earlier).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
        await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
        expect(transport).toHaveBeenCalledTimes(view === 'same' ? 2 : 1);
      } finally {
        held.resolve(Response.json([]));
        other.close();
      }
    });

    it('#490 detects a shared clear between two individually successful intervals', async () => {
      expect.assertions(4);
      const other = new ProfileClients(account);
      const revision = new CalendarRevision();
      const later = { ...query, start_date: '2027-01-03' };
      try {
        other.setGrant(grant(account));
        transport.mockResolvedValueOnce(Response.json([show])).mockResolvedValueOnce(Response.json([]));
        await expect(TraktService.calendar(query, 'shows', undefined, { revision })).resolves.toStrictEqual([show]);
        await other.calendar.clear();
        await expect(TraktService.calendar(later, 'movies', undefined, { revision })).rejects.toBeInstanceOf(CalendarRevisionChanged);
        await expect(TraktService.calendar(later, 'movies', undefined, { revision: new CalendarRevision() })).resolves.toStrictEqual([]);
        expect(transport).toHaveBeenCalledTimes(2);
      } finally {
        other.close();
      }
    });

    it('discards a delayed response after eviction from another view', async () => {
      expect.assertions(4);
      const other = new ProfileClients(account);
      const held = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      try {
        other.setGrant(grant(account));
        transport
          .mockImplementationOnce(() => {
            started.resolve();
            return held.promise;
          })
          .mockResolvedValueOnce(Response.json([show]));
        const request = Promise.allSettled([TraktService.calendar(query)]);
        await started.promise;
        await other.calendar.clear();
        const following = TraktService.calendar(query);
        await vi.advanceTimersByTimeAsync(1);
        held.resolve(Response.json([]));
        await expect(request).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
        await expect(request).resolves.toMatchObject([{ reason: expect.any(CalendarRevisionChanged) }]);
        await expect(following).resolves.toStrictEqual([show]);
        expect(transport).toHaveBeenCalledTimes(2);
      } finally {
        other.close();
      }
    });

    it('uses the live result after the local cache stops responding', async () => {
      expect.assertions(3);
      const held = Promise.withResolvers<undefined>();
      const started = Promise.withResolvers<void>();
      vi.spyOn(storage.local, 'get').mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      });
      transport.mockResolvedValueOnce(Response.json([show]));
      const request = TraktService.calendar(query);
      await started.promise;
      await vi.advanceTimersByTimeAsync(1501);
      try {
        await expect(request).resolves.toStrictEqual([show]);
        expect(transport).toHaveBeenCalledTimes(1);
        const clear = Promise.allSettled([TraktService.evict.calendar()]);
        await vi.advanceTimersByTimeAsync(1501);
        await expect(clear).resolves.toMatchObject([{ status: 'rejected' }]);
      } finally {
        held.resolve(undefined);
      }
    });

    it.each(['local', 'sync'] as const)('keeps the live result when %s storage fails while saving', async area => {
      expect.assertions(3);
      transport
        .mockImplementationOnce(async () => {
          vi.spyOn(storage[area], 'get').mockRejectedValueOnce(new Error('offline'));
          return Response.json([show]);
        })
        .mockResolvedValueOnce(Response.json([]));
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([]);
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it.each(['timeout', 'ownership', 'remove'] as const)('bypasses stale pages after a failed clear due to %s', async mode => {
      expect.assertions(5);
      const other = new ProfileClients(account);
      const held = Promise.withResolvers<never>();
      try {
        other.setGrant(grant(account));
        transport
          .mockResolvedValueOnce(Response.json([show]))
          .mockResolvedValueOnce(Response.json([]))
          .mockResolvedValueOnce(Response.json([show]));
        const read = () => other.calendar.read('shows', query, undefined, async () => (await transport('https://example.test/')).json());
        await expect(read()).resolves.toStrictEqual([show]);
        const failures = {
          timeout: () => vi.spyOn(storage.local, 'removeAll').mockImplementationOnce(() => held.promise),
          remove: () => vi.spyOn(storage.local, 'removeAll').mockRejectedValueOnce(new Error('unavailable storage')),
          ownership: () => vi.spyOn(storage.sync, 'get').mockRejectedValueOnce(new Error('offline')),
        };
        failures[mode]();
        const clear = Promise.allSettled([other.calendar.clear()]);
        await vi.advanceTimersByTimeAsync(1501);
        await expect(clear).resolves.toMatchObject([{ status: 'rejected' }]);
        await expect(read()).resolves.toStrictEqual([]);
        if (mode === 'timeout') held.reject(new Error('late failure'));
        await other.calendar.clear();
        await read();
        await expect(read()).resolves.toStrictEqual([show]);
        expect(transport).toHaveBeenCalledTimes(3);
      } finally {
        other.close();
      }
    });

    it('keeps new requests when cleanup removes an older page', async () => {
      expect.assertions(1);
      const normal = { trakt: CacheRetention.Week, simkl: CacheRetention.Week, tmdb: CacheRetention.Year };
      TraktService.changeRetention({ ...normal, trakt: 8000 });
      const held = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      try {
        transport.mockResolvedValueOnce(Response.json([show])).mockImplementationOnce(() => {
          started.resolve();
          return held.promise;
        });
        await TraktService.calendar(query);
        vi.setSystemTime(Date.now() + 7000);
        const pending = TraktService.calendar({ ...query, days: 2 });
        await started.promise;
        vi.setSystemTime(Date.now() + 1500);
        await TraktService.evict.clean();
        held.resolve(Response.json([show]));
        await expect(pending).resolves.toStrictEqual([show]);
      } finally {
        held.resolve(Response.json([]));
        TraktService.changeRetention(normal);
      }
    });

    it.each(['local', 'other'] as const)('cancels cached pages on a clear in the %s view during the final profile check', async view => {
      expect.assertions(2);
      transport.mockResolvedValueOnce(Response.json([show]));
      await TraktService.calendar(query);
      const started = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const get = storage.sync.get.bind(storage.sync);
      const local = storage.local.get.bind(storage.local);
      let count = -1;
      vi.spyOn(storage.local, 'get').mockImplementation(async id => {
        if (String(id).includes('calendar:[')) count = 0;
        return local(id);
      });
      vi.spyOn(storage.sync, 'get').mockImplementation(async id => {
        if (count >= 0) count += 1;
        if (count === 2) {
          started.resolve();
          await held.promise;
        }
        return get(id);
      });
      const other = new ProfileClients(account);
      other.setGrant(grant(account));
      const page = Promise.allSettled([TraktService.calendar(query)]);
      await started.promise;
      try {
        if (view === 'local') await TraktService.evict.calendar();
        else await other.calendar.clear();
      } finally {
        other.close();
        held.resolve();
      }
      await expect(page).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
      const [result] = await page;
      expect(result.status === 'rejected' && result.reason instanceof CalendarRevisionChanged).toBe(view === 'other');
    });

    it('discards a cache hit if the persisted account disappears during revision validation', async () => {
      expect.assertions(2);
      transport.mockResolvedValueOnce(Response.json([show]));
      await TraktService.calendar(query);
      const local = storage.local.get.bind(storage.local);
      let count = 0;
      vi.spyOn(storage.local, 'get').mockImplementation(async id => {
        if (String(id).endsWith('calendar:revision')) {
          count += 1;
          if (count === 2) await storage.sync.remove(key);
        }
        return local(id);
      });
      await expect(TraktService.calendar(query)).rejects.toMatchObject({ name: 'AbortError' });
      expect(count).toBe(2);
    });

    it('permits signed-out clears', async () => {
      expect.assertions(2);

      await useAuthSettingsStore().setCurrentUser('default');
      await expect(TraktService.evict.calendar()).resolves.toBeUndefined();
      await expect(TraktService.evict.trakt()).resolves.toBeDefined();
    });

    it('keeps revision metadata when the SDK purges pages under quota pressure', async () => {
      expect.assertions(3);
      const usage = vi.spyOn(storage.local, 'getBytesInUse').mockResolvedValue(0);
      const other = new ProfileClients(account);
      const load = vi.fn(async () => {
        usage.mockResolvedValueOnce(Number.MAX_SAFE_INTEGER);
        return [show];
      });
      try {
        other.setGrant(grant(account));
        await expect(other.calendar.read('shows', query, undefined, load)).resolves.toStrictEqual([show]);
        await expect(other.calendar.read('shows', query, undefined, load)).resolves.toStrictEqual([show]);
        expect(load).toHaveBeenCalledTimes(1);
      } finally {
        other.close();
      }
    });

    it('never persists invalid rows or interprets a malformed response as an empty page', async () => {
      expect.assertions(4);
      const mixed = [null, show];
      transport
        .mockResolvedValueOnce(Response.json(mixed))
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json([show]));
      await expect(TraktService.calendar(query)).resolves.toStrictEqual(mixed);
      await expect(TraktService.calendar(query)).rejects.toThrow('Invalid Trakt calendar response');
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it.each(['profile', 'eviction', 'timeout'] as const)('drops a held request on %s and permits another attempt', async mode => {
      expect.assertions(4);
      const started = Promise.withResolvers<AbortSignal | undefined | null>();
      const held = Promise.withResolvers<Response>();
      transport
        .mockImplementationOnce((_input, init) => {
          started.resolve(init?.signal);
          return held.promise;
        })
        .mockResolvedValueOnce(Response.json([show]));
      const request = Promise.allSettled([TraktService.calendar(query)]);
      const signal = await started.promise;
      const cancel = {
        profile: async () => useAuthSettingsStore().setAuth({ trakt: grant('new') }),
        eviction: async () => TraktService.evict.calendar(),
        timeout: async () => vi.advanceTimersByTimeAsync(15001),
      };
      await cancel[mode]();
      held.resolve(Response.json([]));
      await expect(request).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
      expect(signal?.aborted).toBeTruthy();
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it('delegates exactly one retry to the SDK', async () => {
      expect.assertions(5);
      const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed'));
      transport
        .mockResolvedValueOnce(unauthorized())
        .mockResolvedValueOnce(Response.json([show]))
        .mockResolvedValueOnce(Response.json({}, { status: 503 }));
      await expect(TraktService.calendar(query)).resolves.toStrictEqual([show]);
      await expect(TraktService.calendar(query, 'movies')).rejects.toBeInstanceOf(HttpError);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(3);
      expect(transport.mock.calls.every(([, init]) => init?.redirect === 'error')).toBeTruthy();
    });
  });

  describe('watching', () => {
    const checkin = { action: 'checkin', started_at: before, expires_at: '2026-12-28T01:00:00Z' };
    const movie = { ...checkin, type: 'movie', movie: { title: 'Moonrise', year: null, ids: { trakt: 801, tmdb: null }, runtime: 120 } };
    const episode = {
      ...checkin,
      type: 'episode',
      action: 'scrobble',
      show: { title: 'Late night', ids: { trakt: 1 } },
      episode: { title: null, season: 0, number: 1, ids: { trakt: 9 } },
    };

    it.each([movie, episode])('returns the same $type and extended fields on repeated calls', async value => {
      expect.assertions(5);
      transport.mockImplementation(async () => Response.json(value));

      await expect(TraktService.checkin.watching(account, true)).resolves.toStrictEqual(value);

      await expect(TraktService.checkin.watching(account, true)).resolves.toStrictEqual(value);
      expect(transport).toHaveBeenCalledTimes(2);
      const [input, init] = transport.mock.calls[1];
      expect(String(input)).toBe('https://api.trakt.tv/users/me/watching?extended=full');
      expect(init?.redirect).toBe('error');
    });

    it('clears a 204 without reading a body', async () => {
      expect.assertions(4);

      transport.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await expect(TraktService.checkin.watching('a b')).resolves.toBeUndefined();
      expect(transport).toHaveBeenCalledTimes(1);
      const [input, init] = transport.mock.calls[0];
      expect(String(input)).toBe('https://api.trakt.tv/users/a%20b/watching');
      expect(init?.redirect).toBe('error');
    });

    it.each([
      { ...movie, movie: null },
      { ...movie, movie: { ...movie.movie, title: '   ' } },
      { ...episode, show: { ...episode.show, title: '' } },
      { ...movie, expires_at: before },
      { ...episode, show: undefined },
      { ...episode, episode: null },
      { ...episode, episode: { ...episode.episode, ids: { trakt: 0 } } },
      { ...movie, started_at: '1970-01-01' },
      { ...movie, expires_at: '2026-12-27T00:00:00Z' },
      { ...movie, action: 'other' },
      null,
    ])('rejects unusable check-in %# on successive reads', async value => {
      expect.assertions(3);
      transport.mockImplementation(async () => Response.json(value));
      await expect(TraktService.checkin.watching(account)).rejects.toBeInstanceOf(Error);

      await expect(TraktService.checkin.watching(account)).rejects.toBeInstanceOf(Error);
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it.each([202, 401, 503])('does not fall back on unexpected status %i', async status => {
      expect.assertions(3);
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed'));
      transport.mockImplementation(async () => Response.json(movie, { status }));
      await expect(TraktService.checkin.watching(account)).rejects.toBeInstanceOf(Error);
      expect(transport).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
      expect(refresh).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    });

    it('keeps the previous check-in on a malformed episode and clears it only on 204', async () => {
      expect.assertions(4);

      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      transport
        .mockResolvedValueOnce(Response.json(movie))
        .mockResolvedValueOnce(Response.json({ ...episode, show: null }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const store = useWatchingStore();
      await store.initWatchingStore();
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(1);
      expect(store.watching).toStrictEqual(movie);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1);
      expect(store.watching).toStrictEqual(movie);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1);
      expect(store.watching).toBeUndefined();
      expect(transport).toHaveBeenCalledTimes(3);
    });

    it('shares one rotation across both v2 endpoints', async () => {
      expect.assertions(3);
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed'));
      transport.mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (request.headers.get('authorization') === 'Bearer first') return unauthorized();
        return Response.json(request.url.includes('/watching') ? episode : activity);
      });
      const results = await Promise.all([TraktService.activity(), TraktService.checkin.watching(account)]);
      expect(results).toStrictEqual([activity, episode]);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(4);
    });

    it('discards a late watching response when the profile changes', async () => {
      expect.assertions(2);
      const started = Promise.withResolvers<Request>();
      const gate = Promise.withResolvers<Response>();
      transport.mockImplementationOnce((input, init) => {
        started.resolve(new Request(input, init));
        return gate.promise;
      });
      const result = Promise.allSettled([TraktService.checkin.watching(account)]);
      const request = await started.promise;
      await useAuthSettingsStore().setAuth({ trakt: grant('replacement') });
      gate.resolve(Response.json(movie));
      await expect(result).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
      expect(request.signal.aborted).toBeTruthy();
    });
  });
});
