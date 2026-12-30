import { HttpError } from '@dvcol/trakt-http-client';
import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';
import { useUserSettingsStore } from './user.store';

import type { Pinia } from 'pinia';

import { dayKey, releaseDay } from '~/models/calendar-day.model';
import { viewingTarget } from '~/models/watching.model';
import { ErrorService } from '~/services/error.service';
import { SignInRequired } from '~/services/trakt/grant-store';
import { TraktService } from '~/services/trakt.service';
import { spaceDate } from '~/stores/composable/use-calendar';
import { fetchCalendarData, useCalendarStore } from '~/stores/data/calendar.store';
import { useReleasesStore } from '~/stores/data/releases.store';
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
const grant = (token: string) => ({ access_token: token, refresh_token: token, expires: Date.now() + 3600000 });
const unauthorized = () => Response.json({}, { status: 401 });
const profile = () => Response.json({ user: { username: account } });
const activity = { all: '2026-03-01T04:05:06Z' };
const query = { start_date: '2026-12-27', days: 7 };

async function simultaneousReads() {
  return Promise.all([TraktService.activity(), TraktService.checkin.watching(account), TraktService.calendar(query)]);
}

describe('foreground session recovery', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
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
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    transport.mockReset();
    localStorage.clear();
    ErrorService.clear();
  });

  it.each(['shows', 'movies'])('replaces a malformed cached %s page on a Calendar retry', async feed => {
    expect.assertions(5);
    const store = useCalendarStore();
    const urls: string[] = [];
    transport.mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname.includes(`/${feed}/`)) {
        urls.push(url.href);
        return Response.json(urls.length === 1 ? {} : []);
      }
      return Response.json([]);
    });
    await expect(store.fetchCalendar()).rejects.toThrow('Invalid Trakt calendar response');
    expect(store.failed).toBe('reload');
    await vi.advanceTimersByTimeAsync(500);
    await store.fetchCalendar();
    await vi.advanceTimersByTimeAsync(500);
    await store.fetchCalendar();
    expect(urls).toStrictEqual([urls[0], urls[0]]);
    expect(store.failed).toBeUndefined();
    expect(store.calendar).toHaveLength(14);
  });

  it.each([[], [{}], [null], {}, [{ iso_3166_1: 'fr' }], [{ iso_3166_1: 'FR', native_name: 1 }]].map(results => ({ results })))(
    'retries an unusable cached region response %# without making a worldwide query',
    async ({ results }) => {
      expect.assertions(6);
      const store = useReleasesStore();
      const requests: string[] = [];
      const films: (string | null)[] = [];
      transport.mockImplementation(async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/regions')) {
          requests.push(url.href);
          return Response.json({ results: requests.length === 1 ? results : [{ iso_3166_1: 'FR', native_name: 'France' }] });
        }
        if (!url.pathname.endsWith('/discover/movie')) throw new Error('Unexpected request');
        films.push(url.searchParams.get('region'));
        return Response.json({ results: [], page: 1, total_pages: 0, total_results: 0 });
      });
      await store.fetchReleases();
      expect(store.failed).toBe('reload');
      expect(store.regions).toStrictEqual([]);
      expect(films).toStrictEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      await store.fetchReleases();
      expect(requests).toStrictEqual([requests[0], requests[0]]);
      expect(films).toStrictEqual(['FR']);
      expect(store.failed).toBeUndefined();
    },
  );

  it.each([
    { zone: 'America/Los_Angeles', first_aired: '2027-01-03T04:30:00Z', expected: '2027-01-02', utcStart: '2026-12-20' },
    { zone: 'Pacific/Kiritimati', first_aired: '2027-01-02T11:30:00Z', expected: '2027-01-03', utcStart: '2026-12-19' },
  ])('keeps an airing at an adjacent UTC page edge exactly once in $zone', async ({ zone, first_aired, expected, utcStart }) => {
    expect.assertions(3);
    vi.stubEnv('TZ', zone);
    const paths: string[] = [];
    const airing = {
      first_aired,
      episode: { title: 'Special', season: 0, number: 1, ids: { trakt: 801 } },
      show: { title: 'Late night', ids: { trakt: 8 } },
    };
    transport.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      const [type, start, count] = path.split('/').slice(-3);
      paths.push([type, start, count].join('/'));
      const day = (Date.parse(first_aired.slice(0, 10)) - Date.parse(start)) / 86400000;
      return Response.json(type === 'shows' && day >= 0 && day < Number(count) ? [airing] : []);
    });
    const pages = await Promise.all(
      ['2026-12-20', '2027-01-03'].map(async start => {
        const startDate = releaseDay(start);
        if (!startDate) throw new Error('Invalid test date');
        const endDate = new Date(startDate);
        endDate.setDate(endDate.getDate() + 13);
        const rows = await fetchCalendarData({ start_date: start, days: 14 });
        return spaceDate(rows, { startDate, endDate, days: 14 });
      }),
    );
    expect(paths).toContain(`shows/${utcStart}/15`);
    expect(paths).toContain('movies/2026-12-20/14');
    expect(
      pages
        .flat()
        .filter(row => row.id === 801)
        .map(row => dayKey(row.date)),
    ).toStrictEqual([expected]);
  });

  it.each(['expiry', '401'])('shares one rotation across three reads on %s and saves before retrying', async reason => {
    expect.assertions(7);
    vi.setSystemTime(Date.now() + (reason === 'expiry' ? 43200000 : 1000));
    const rotated = grant('fresh');
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(rotated);
    const observed: string[] = [];
    // Hold each denial until all three reads have selected the same rejected grant.
    const rejected = Promise.withResolvers<void>();
    let waiting = 0;
    transport.mockImplementation(async (input, init) => {
      const token = new Headers(init?.headers).get('authorization');
      if (token === 'Bearer first') {
        waiting += 1;
        if (waiting === 3) rejected.resolve();
        await rejected.promise;
        return unauthorized();
      }
      const saved = await storage.sync.get<{ trakt: ReturnType<typeof grant> }>(key);
      observed.push(token === 'Bearer fresh' && saved?.trakt.access_token === 'fresh' ? 'saved' : 'unexpected');
      if (String(input).includes('last_activities')) return Response.json(activity);
      if (String(input).includes('watching')) return new Response(null, { status: 204 });
      return Response.json([]);
    });
    await expect(simultaneousReads()).resolves.toStrictEqual([activity, undefined, []]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(reason === 'expiry' ? 3 : 6);
    expect(observed).toStrictEqual(['saved', 'saved', 'saved']);
    expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
    expect(useAuthSettingsStore().auth?.trakt).toStrictEqual(rotated);
    expect(ErrorService.errors).toHaveLength(0);
  });

  it('recognizes a grant renewed in a second view during a rejected read', async () => {
    expect.assertions(3);
    const rotated = grant('second');
    const refresh = vi.spyOn(TraktService, 'renewGrant');
    transport
      .mockImplementationOnce(async () => {
        await storage.sync.set(key, { trakt: rotated });
        return unauthorized();
      })
      .mockResolvedValueOnce(Response.json(activity));
    await expect(TraktService.activity()).resolves.toStrictEqual(activity);
    expect(useAuthSettingsStore().auth?.trakt).toStrictEqual(rotated);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('offers retry on another rejection without an automatic refresh loop', async () => {
    expect.assertions(6);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('fresh'));
    transport.mockImplementation(async () => unauthorized());
    await expect(TraktService.activity()).rejects.toBeInstanceOf(HttpError);
    const session = useAuthSettingsStore();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(session.isAuthenticated).toBeFalsy();
    expect(session.recovery).toBe('retry');
    expect(TraktService.auth.trakt?.access_token).toBeUndefined();
  });

  it('renews a locally valid but rejected grant when connectivity returns', async () => {
    expect.assertions(5);
    const session = useAuthSettingsStore();
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(grant('fresh'));
    transport.mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(profile());
    await expect(TraktService.activity()).rejects.toThrow('offline');
    expect(session.recovery).toBe('retry');
    await session.importAuth();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(session.isAuthenticated).toBeTruthy();
    expect(session.auth?.trakt?.access_token).toBe('fresh');
  });

  it('stops authenticated reads after a revoked session', async () => {
    expect.assertions(5);
    vi.setSystemTime(Date.now() + 43200000);
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new SignInRequired());
    await expect(TraktService.activity()).rejects.toBeInstanceOf(SignInRequired);
    await expect(TraktService.activity()).rejects.toMatchObject({ name: 'AbortError' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(useAuthSettingsStore().recovery).toBe('sign-in');
    expect(transport).not.toHaveBeenCalled();
  });

  const libraries = [
    {
      name: 'History',
      load: (signal?: AbortSignal) => TraktService.history({ pagination: { page: 1, limit: 10 } }, false, signal),
      body: [],
      expected: { data: [], pagination: { page: 1, limit: 10, pageCount: 0, itemCount: 0 } },
    },
    { name: 'watched movies', load: (signal?: AbortSignal) => TraktService.progress.movie.watched(false, signal), body: [], expected: [] },
    { name: 'collected movies', load: (signal?: AbortSignal) => TraktService.progress.movie.collection(false, signal), body: [], expected: [] },
    {
      name: 'watched shows',
      load: (signal?: AbortSignal) => TraktService.progress.show.watched(31, undefined, signal),
      body: { seasons: [] },
      expected: { seasons: [] },
    },
    {
      name: 'collected shows',
      load: (signal?: AbortSignal) => TraktService.progress.show.collection(31, undefined, signal),
      body: { seasons: [] },
      expected: { seasons: [] },
    },
  ];

  const pagination = { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '0', 'X-Pagination-Limit': '10', 'X-Pagination-Item-Count': '0' };
  const overnight = 12 * 60 * 60 * 1000;

  describe.each(libraries)('$name', ({ load, body, expected }) => {
    it.each(['expiry', '401'])('recreates the read once on %s and caches the result', async reason => {
      expect.assertions(7);
      vi.setSystemTime(Date.now() + (reason === 'expiry' ? overnight : 1000));
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('fresh'));
      const requests: string[] = [];
      const credentials: (string | null)[] = [];
      const policies: (RequestCache | undefined)[] = [];
      transport.mockImplementation(async (input, init) => {
        requests.push(String(input));
        policies.push(init?.cache);
        const token = new Headers(init?.headers).get('authorization');
        credentials.push(token);
        if (token === 'Bearer first') return unauthorized();
        return Response.json(body, { headers: pagination });
      });
      await expect(load()).resolves.toStrictEqual(expected);
      await expect(load()).resolves.toStrictEqual(expected);
      expect(credentials).toStrictEqual(reason === 'expiry' ? ['Bearer fresh'] : ['Bearer first', 'Bearer fresh']);
      expect(new Set(requests).size).toBe(1);
      expect(new Set(policies)).toStrictEqual(new Set(['no-store']));
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(ErrorService.errors).toHaveLength(0);
    });

    it('serves a saved result offline after local expiry', async () => {
      expect.assertions(4);
      transport.mockResolvedValueOnce(Response.json(body, { headers: pagination }));
      await expect(load()).resolves.toStrictEqual(expected);
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('offline'));
      vi.setSystemTime(Date.now() + overnight);
      await expect(load()).resolves.toStrictEqual(expected);
      expect(refresh).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(1);
    });

    it('stops after the second rejection and exposes the session retry', async () => {
      expect.assertions(5);
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('fresh'));
      transport.mockImplementation(async () => unauthorized());
      await expect(load()).rejects.toBeInstanceOf(HttpError);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(useAuthSettingsStore().recovery).toBe('retry');
      expect(ErrorService.errors).toHaveLength(0);
    });

    it('does not consult the previous app profile after an unrelated mount', async () => {
      expect.assertions(2);
      transport.mockResolvedValueOnce(Response.json(body, { headers: pagination }));
      await load();
      const other = createPinia();
      setActivePinia(other);
      try {
        await expect(load()).rejects.toMatchObject({ name: 'AbortError' });
        expect(transport).toHaveBeenCalledTimes(1);
      } finally {
        setActivePinia(pinia);
        disposePinia(other);
      }
    });

    it.each(['valid', 'expiry', '401'])('keeps the replacement view active after an earlier read with %s', async reason => {
      expect.assertions(4);
      vi.setSystemTime(Date.now() + (reason === 'expiry' ? overnight : 1000));
      vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      const other = createPinia();
      transport.mockImplementation(async (_input, init) => {
        if (reason === '401' && new Headers(init?.headers).get('authorization') === 'Bearer first') return unauthorized();
        return Response.json(body, { headers: pagination });
      });
      const pending = load();
      setActivePinia(other);
      try {
        await expect(pending).resolves.toStrictEqual(expected);
        expect(getActivePinia()).toBe(other);
        await expect(load()).rejects.toMatchObject({ name: 'AbortError' });
        expect(transport).toHaveBeenCalledTimes(reason === '401' ? 2 : 1);
      } finally {
        setActivePinia(pinia);
        disposePinia(other);
      }
    });

    it.each(['valid', 'expired'])('reuses the saved result after another view renews a %s local session', async state => {
      expect.assertions(5);
      transport.mockResolvedValueOnce(Response.json(body, { headers: pagination }));
      await expect(load()).resolves.toStrictEqual(expected);
      vi.setSystemTime(Date.now() + (state === 'expired' ? overnight : 1000));
      const renewed = grant('other-view');
      await storage.sync.set(key, { trakt: renewed });
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('unexpected renewal'));
      await expect(load()).resolves.toStrictEqual(expected);
      expect(useAuthSettingsStore().auth?.trakt).toStrictEqual(renewed);
      expect(refresh).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(1);
    });

    it('adopts the same account’s replacement before the first network read', async () => {
      expect.assertions(4);
      const renewed = grant('other-view');
      await storage.sync.set(key, { trakt: renewed });
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockRejectedValue(new Error('unexpected renewal'));
      const requests: (string | null)[] = [];
      transport.mockImplementation(async (_input, init) => {
        requests.push(new Headers(init?.headers).get('authorization'));
        return Response.json(body, { headers: pagination });
      });
      await expect(load()).resolves.toStrictEqual(expected);
      expect(useAuthSettingsStore().auth?.trakt).toStrictEqual(renewed);
      expect(requests).toStrictEqual(['Bearer other-view']);
      expect(refresh).not.toHaveBeenCalled();
    });

    it('renews a saved replacement that also expired overnight', async () => {
      expect.assertions(5);
      vi.setSystemTime(Date.now() + 3600000);
      await storage.sync.set(key, { trakt: grant('other-view') });
      vi.setSystemTime(Date.now() + overnight);
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockResolvedValueOnce(Response.json(body, { headers: pagination }));
      await expect(load()).resolves.toStrictEqual(expected);
      expect(refresh).toHaveBeenCalledExactlyOnceWith('other-view');
      expect(transport).toHaveBeenCalledTimes(1);
      expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer renewed');
      expect(useAuthSettingsStore().isAuthenticated).toBeTruthy();
    });

    it('limits recovery to one renewal when the saved replacement has expired and the read fails', async () => {
      expect.assertions(4);
      await storage.sync.set(key, { trakt: grant('other-view') });
      vi.setSystemTime(Date.now() + overnight);
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockImplementation(async () => unauthorized());
      await expect(load()).rejects.toBeInstanceOf(HttpError);
      expect(refresh).toHaveBeenCalledExactlyOnceWith('other-view');
      expect(transport).toHaveBeenCalledTimes(1);
      expect(useAuthSettingsStore().recovery).toBe('retry');
    });

    it('counts a renewal that became necessary while waiting for the saved session', async () => {
      expect.assertions(4);
      const pending = { ...grant('other-view'), expires: Date.now() + 1000 };
      await storage.sync.set(key, { trakt: pending });
      const { get } = storage.sync;
      let lookups = 0;
      vi.spyOn(storage.sync, 'get').mockImplementation(async <Value>(name: string) => {
        if (name === key) lookups += 1;
        if (lookups === 2) vi.setSystemTime(pending.expires + 1000);
        return get<Value>(name);
      });
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('renewed'));
      transport.mockImplementation(async () => unauthorized());
      await expect(load()).rejects.toBeInstanceOf(HttpError);
      expect(refresh).toHaveBeenCalledExactlyOnceWith('other-view');
      expect(transport).toHaveBeenCalledTimes(1);
      expect(useAuthSettingsStore().recovery).toBe('retry');
    });

    it('does not start an uncached read after sign-out in another view', async () => {
      expect.assertions(3);
      await storage.sync.remove(key);
      const refresh = vi.spyOn(TraktService, 'renewGrant');
      await expect(load()).rejects.toMatchObject({ name: 'AbortError' });
      expect(refresh).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    });

    it('rejects saved results after another view signs out', async () => {
      expect.assertions(4);
      transport.mockResolvedValueOnce(Response.json(body, { headers: pagination }));
      await expect(load()).resolves.toStrictEqual(expected);
      vi.setSystemTime(Date.now() + overnight);
      await storage.sync.remove(key);
      const refresh = vi.spyOn(TraktService, 'renewGrant');
      await expect(load()).rejects.toMatchObject({ name: 'AbortError' });
      expect(refresh).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(1);
    });

    it('detaches during renewal while an activity read still needs it', async () => {
      expect.assertions(4);
      vi.setSystemTime(Date.now() + overnight);
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const held = Promise.withResolvers<ReturnType<typeof grant>>();
      const refresh = vi.spyOn(TraktService, 'renewGrant').mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      });
      transport.mockResolvedValueOnce(Response.json(activity));
      const first = load(controller.signal);
      await started.promise;
      const second = TraktService.activity();
      controller.abort();
      try {
        await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        held.resolve(grant('fresh'));
      }
      await expect(second).resolves.toStrictEqual(activity);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(1);
    });
  });

  it.each(['expiry', '401'])('restores all library reads and the current activity together on %s', async reason => {
    expect.assertions(5);
    vi.setSystemTime(Date.now() + (reason === 'expiry' ? overnight : 1000));
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockResolvedValue(grant('fresh'));
    const requests: string[] = [];
    transport.mockImplementation(async (input, init) => {
      if (new Headers(init?.headers).get('authorization') === 'Bearer first') return unauthorized();
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path.endsWith('/last_activities')) return Response.json(activity);
      if (path.includes('/progress/')) return Response.json({ seasons: [] });
      return Response.json([], { headers: pagination });
    });
    const combined = Promise.all([...libraries.map(({ load }) => load()), TraktService.activity()]);
    await expect(combined).resolves.toStrictEqual([...libraries.map(({ expected }) => expected), activity]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(new Set(requests).size).toBe(6);
    expect(requests).toHaveLength(6);
    expect(ErrorService.errors).toHaveLength(0);
  });

  it('keeps error reporting for a History service outage', async () => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(TraktService.history({ pagination: { page: 1, limit: 10 } })).rejects.toBeInstanceOf(HttpError);
    expect(ErrorService.errors).toHaveLength(1);
  });

  it('detaches a cancelled reader while another reader awaits the rotation', async () => {
    expect.assertions(5);
    vi.setSystemTime(Date.now() + 43200000);
    const held = Promise.withResolvers<ReturnType<typeof grant>>();
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    const refresh = vi.spyOn(TraktService, 'renewGrant').mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    transport.mockResolvedValueOnce(Response.json(activity));
    const first = TraktService.checkin.watching(account, undefined, controller.signal);
    await started.promise;
    const second = TraktService.activity();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).not.toHaveBeenCalled();
    held.resolve(grant('fresh'));
    await expect(second).resolves.toStrictEqual(activity);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('leaves a newer renewal in charge when a previous retry fails late', async () => {
    expect.assertions(5);
    const session = useAuthSettingsStore();
    const delayedRead = Promise.withResolvers<Response>();
    const delayedRefresh = Promise.withResolvers<ReturnType<typeof grant>>();
    const retryStarted = Promise.withResolvers<void>();
    const renewalStarted = Promise.withResolvers<void>();
    vi.spyOn(TraktService, 'renewGrant')
      .mockResolvedValueOnce(grant('fresh'))
      .mockImplementationOnce(() => {
        renewalStarted.resolve();
        return delayedRefresh.promise;
      });
    transport
      .mockResolvedValueOnce(unauthorized())
      .mockImplementationOnce(() => {
        retryStarted.resolve();
        return delayedRead.promise;
      })
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json(activity));
    const first = TraktService.activity();
    await retryStarted.promise;
    const second = TraktService.activity();
    await renewalStarted.promise;
    delayedRead.resolve(unauthorized());
    await expect(first).rejects.toBeInstanceOf(HttpError);
    delayedRefresh.resolve(grant('replacement'));
    await expect(second).resolves.toStrictEqual(activity);
    expect(session.recovery).toBeUndefined();
    expect(session.isAuthenticated).toBeTruthy();
    expect(session.auth?.trakt).toStrictEqual(grant('replacement'));
  });

  const watching = {
    type: 'movie',
    movie: { title: 'Moonrise', ids: { trakt: 42 } },
    action: 'checkin',
    started_at: '2026-12-27T11:00:00Z',
    expires_at: '2026-12-27T13:00:00Z',
  } as const;
  const start = { movie: watching.movie };
  const confirmation = { account, target: viewingTarget(watching), ownsSession: () => true, current: () => true };

  it.each([
    { action: 'start', status: 201 },
    { action: 'start', status: 409 },
    { action: 'cancel', status: 204 },
  ])('drops a check-in $action reply after sign-out during HTTP $status', async ({ action, status }) => {
    expect.assertions(2);
    vi.spyOn(TraktService.checkin, 'watching').mockResolvedValueOnce(watching);
    transport.mockImplementationOnce(async () => {
      await storage.sync.remove(key);
      return new Response(null, { status });
    });
    const scope = { account, signal: new AbortController().signal };
    const pending = action === 'cancel' ? TraktService.checkin.cancel(confirmation, scope) : TraktService.checkin.checkin(start, scope);
    const [result] = await Promise.allSettled([pending]);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
  });

  it.each([
    { name: 'movie and episode', input: { movie: { ids: { trakt: 42 } }, episode: { ids: { trakt: 10 } } } },
    { name: 'fractional id', input: { episode: { ids: { trakt: 1.5 } } } },
    { name: 'rounded id', input: { movie: { ids: { trakt: Number.MAX_SAFE_INTEGER + 1 } } } },
  ])('rejects a check-in with $name before dispatch', async ({ input }) => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(new Response(null, { status: 201 }));
    const [result] = await Promise.allSettled([TraktService.checkin.checkin(input, { account, signal: new AbortController().signal })]);
    expect(transport).not.toHaveBeenCalled();
    expect(result.status).toBe('rejected');
  });

  it('keeps message and sharing settings while sending only the Trakt identity', async () => {
    expect.assertions(5);
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream({ cancel });
    transport.mockResolvedValueOnce(new Response(stream, { status: 201 }));
    const options = { message: 'Film night', sharing: { mastodon: true, twitter: false } };
    const movie = { title: 'Moonrise', ids: { trakt: 42, tmdb: 77 } };
    await expect(TraktService.checkin.checkin({ movie, ...options }, { account, signal: new AbortController().signal })).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    const [, init] = transport.mock.calls[0];
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect(JSON.parse(String(init?.body))).toStrictEqual({ movie: { ids: { trakt: 42 } }, ...options });
  });

  it('renews an expired check-in before sending it once', async () => {
    expect.assertions(3);
    vi.setSystemTime(Date.now() + 3600001);
    const renew = vi.spyOn(TraktService, 'renewGrant').mockResolvedValueOnce(grant('renewed'));
    transport.mockResolvedValueOnce(new Response(null, { status: 201 }));
    await TraktService.checkin.checkin({ movie: { ids: { trakt: 42 } } }, { account, signal: new AbortController().signal });
    expect(renew).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer renewed');
  });

  it('never retries a rejected mutation', async () => {
    expect.assertions(4);
    const refresh = vi.spyOn(TraktService, 'renewGrant');
    vi.spyOn(TraktService.checkin, 'watching').mockResolvedValueOnce(watching);
    transport.mockResolvedValueOnce(unauthorized());
    await expect(TraktService.checkin.cancel(confirmation, { account, signal: new AbortController().signal })).rejects.toBeInstanceOf(HttpError);
    expect(ErrorService.errors).toHaveLength(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(['switch', 'sign out'] as const)('does not retry the old read after %s during renewal', async action => {
    expect.assertions(4);
    const session = useAuthSettingsStore();
    const gate = Promise.withResolvers<ReturnType<typeof grant>>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(TraktService, 'renewGrant').mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    await storage.sync.set('settings.auth.other', { trakt: grant('other') });
    transport.mockResolvedValueOnce(unauthorized());
    const read = TraktService.activity();
    await started.promise;
    const changes = {
      switch: () => session.setCurrentUser('other'),
      'sign out': () => session.setAuth(),
    };
    await changes[action]();
    const renewed = grant('fresh');
    gate.resolve(renewed);
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitUntil(() => !useUserSettingsStore().userSettingLoading);
    const paths = transport.mock.calls.map(([input]) => new URL(String(input)).pathname.split('/').pop());
    expect(paths).toStrictEqual(action === 'switch' ? ['last_activities', 'settings'] : ['last_activities']);
    expect(session.user).toBe(action === 'switch' ? 'other' : account);
    const saved = await storage.sync.get(key);
    expect(saved).toStrictEqual(action === 'sign out' ? undefined : { trakt: renewed });
  });
});
