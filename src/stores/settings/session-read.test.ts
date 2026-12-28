import { TraktApiResponseError } from '@dvcol/trakt-http-client/models';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthSettingsStore } from './auth.store';

import type { Pinia } from 'pinia';

import { dayKey, releaseDay } from '~/models/calendar-day.model';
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
    await expect(store.fetchCalendar()).rejects.toThrow('Expected calendar arrays');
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
    transport.mockImplementation(async (input, init) => {
      const token = new Headers(init?.headers).get('authorization');
      if (token === 'Bearer first') return unauthorized();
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
    await expect(TraktService.activity()).rejects.toBeInstanceOf(TraktApiResponseError);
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

  it('keeps error reporting for an unrelated History rejection', async () => {
    expect.assertions(2);
    transport.mockResolvedValueOnce(unauthorized());
    await expect(TraktService.history({ pagination: { page: 1, limit: 10 } })).rejects.toBeInstanceOf(TraktApiResponseError);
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
    await expect(first).rejects.toBeInstanceOf(TraktApiResponseError);
    delayedRefresh.resolve(grant('replacement'));
    await expect(second).resolves.toStrictEqual(activity);
    expect(session.recovery).toBeUndefined();
    expect(session.isAuthenticated).toBeTruthy();
    expect(session.auth?.trakt).toStrictEqual(grant('replacement'));
  });

  it('never retries a rejected mutation', async () => {
    expect.assertions(3);
    const refresh = vi.spyOn(TraktService, 'renewGrant');
    transport.mockResolvedValueOnce(unauthorized());
    await expect(TraktService.checkin.cancel()).rejects.toBeInstanceOf(TraktApiResponseError);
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
    gate.resolve(grant('fresh'));
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    const paths = transport.mock.calls.map(([input]) => new URL(String(input)).pathname.split('/').pop());
    expect(paths).toStrictEqual(action === 'switch' ? ['last_activities', 'settings'] : ['last_activities']);
    expect(session.user).toBe(action === 'switch' ? 'other' : account);
    const saved = await storage.sync.get(key);
    expect(saved).toStrictEqual(action === 'sign out' ? undefined : { trakt: grant('fresh') });
  });
});
