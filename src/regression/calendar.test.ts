import { DateUtils } from '@dvcol/common-utils/common/date';
import { createPinia, disposePinia, setActivePinia, storeToRefs } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref, watch } from 'vue';

import { deferred, expectedOutcome, MOVIE } from './fixtures';

import type { TraktCalendarQuery } from '@dvcol/trakt-http-client/models';
import type { Pinia } from 'pinia';

import { computeNewArray, useListScroll } from '~/components/common/list/use-list-scroll';
import { spaceDate, useCalendar, useCenterButton } from '~/stores/composable/use-calendar';
import { fetchCalendarData, useCalendarStore } from '~/stores/data/calendar.store';
import { useBadgeStore } from '~/stores/settings/badge.store';
import { storage } from '~/utils/browser/browser-storage.utils';

const suffix = vi.hoisted(() => vi.fn<() => string>());
vi.mock('@dvcol/common-utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@dvcol/common-utils')>()),
  randomHex: suffix,
}));
const { calendar } = vi.hoisted(() => ({ calendar: vi.fn<(query: TraktCalendarQuery, type: 'movies' | 'shows') => Promise<unknown[]>>() }));
const sendMessage = vi.hoisted(() => vi.fn<(message: { payload: { text: string } }) => void>());
vi.mock('~/utils/browser/browser-message.utils', () => ({ sendMessage }));
vi.mock('~/stores/data/progress.store', () => ({ fetchProgressData: vi.fn() }));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStoreRefs: () => ({ isProgressEnabled: ref(false) }) }));
vi.mock('~/styles/colors.style', () => ({ BrandColors: { traktDark: '#990000' }, Colors: { white: '#fff' } }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { calendar } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ isAuthenticated: ref(true), user: ref('viewer') }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));
vi.mock('~/components/common/panel/use-panel-item', () => ({}));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { search: () => '' } }));
vi.mock('~/stores/settings/links.store', () => ({ useLinksStore: () => ({ getLinks: () => [], getAlias: () => '' }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => () => 'label' }));

const EDGES = ['start', 'end'] as const;

describe('calendar', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.stubEnv('TZ', 'UTC');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
    let counter = 0;
    suffix.mockImplementation(() => {
      counter += 1;
      return String(counter).padStart(4, '0');
    });
    calendar.mockResolvedValue([]);
  });

  afterEach(() => {
    disposePinia(pinia);
    calendar.mockReset();
    suffix.mockReset();
    sendMessage.mockClear();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    localStorage.clear();
  });

  /** Keep the two endpoint responses independent of request order. */
  function returnRelease(released = '2026-12-27') {
    calendar.mockImplementation(async (_query, type) => (type === 'movies' ? [{ movie: MOVIE, released }] : []));
  }

  /** Calendar requests the same window for shows and movies. */
  function startsFor(type: 'movies' | 'shows') {
    return calendar.mock.calls.filter(([, source]) => source === type).map(([query]) => query.start_date);
  }

  describe('chrome badge', () => {
    beforeEach(async () => {
      await storage.sync.set('settings.badge', { enableBadge: true, badgeMode: 'calendar' });
    });

    const episode = { episode: { title: 'Pilot', number: 1, season: 1, ids: { trakt: 42 } }, show: { title: 'Show', ids: { trakt: 10 } } };

    it.each([
      { zone: 'UTC', day: 28, count: '' },
      { zone: 'America/Los_Angeles', day: 27, count: '1' },
    ])('#208 counts a late airing on its local day in $zone', async ({ zone, day, count }) => {
      expect.assertions(2);
      vi.stubEnv('TZ', zone);
      const first_aired = '2026-12-28T02:00:00Z';
      expect(new Date(first_aired).getDate()).toBe(day);
      calendar.mockImplementation(async (_query, type) => (type === 'shows' ? [{ ...episode, first_aired }] : []));
      await useBadgeStore().initBadgeStore();
      await vi.advanceTimersByTimeAsync(1);
      expect(sendMessage.mock.calls.map(([message]) => message.payload.text)).toStrictEqual(expectedOutcome({ baseline: [''], target: [count] }));
    });

    it('#209 keeps the badge empty if it is disabled during a calendar read', async () => {
      expect.assertions(3);
      const held = deferred<unknown[]>();
      calendar.mockImplementation(async (_query, type) => (type === 'shows' ? held.promise : []));
      const badge = useBadgeStore();
      try {
        await badge.initBadgeStore();
        expect(startsFor('shows')).toHaveLength(1);
        badge.enableBadge = false;
        await nextTick();
        expect(sendMessage.mock.calls.at(-1)?.[0].payload.text).toBe('');
      } finally {
        held.resolve([{ ...episode, first_aired: '2026-12-27T18:00:00Z' }]);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(sendMessage.mock.calls.at(-1)?.[0].payload.text).toBe(expectedOutcome({ baseline: '1', target: '' }));
    });
  });

  describe('coverage', () => {
    it.each(EDGES)('loads 28 consecutive days when the %s page is empty', async edge => {
      expect.assertions(3);
      const store = useCalendarStore();
      await store.fetchCalendar();
      await store.fetchCalendar(edge);

      const dates = store.calendar.map(row => row.date.toISOString().slice(0, 10));
      const first = edge === 'start' ? '2026-12-06' : '2026-12-20';
      const expected = Array.from({ length: 28 }, (_, index) => new Date(Date.parse(first) + index * 86400000).toISOString().slice(0, 10));
      expect(dates).toStrictEqual(expected);
      expect(startsFor('movies')).toStrictEqual(startsFor('shows'));
      expect(startsFor('movies')).toHaveLength(2);
    });

    it.each(EDGES)('#187 retries the failed %s interval without skipping a fortnight', async edge => {
      expect.assertions(3);
      const store = useCalendarStore();
      await store.fetchCalendar();
      calendar.mockRejectedValueOnce(new Error('offline'));
      await expect(store.fetchCalendar(edge)).rejects.toThrow('offline');
      await store.fetchCalendar(edge);

      const failed = edge === 'start' ? '2026-12-06' : '2027-01-03';
      const skipped = edge === 'start' ? '2026-11-22' : '2027-01-17';
      const starts = ['2026-12-20', failed, expectedOutcome({ baseline: skipped, target: failed })];
      expect(startsFor('shows')).toStrictEqual(starts);
      expect(startsFor('movies')).toStrictEqual(starts);
    });

    it.each(EDGES)('#187 resumes after loading the %s page without a hole in the next window', async edge => {
      expect.assertions(2);
      const store = useCalendarStore();
      await store.fetchCalendar();
      await store.fetchCalendar(edge);
      await store.fetchCalendar();
      await store.fetchCalendar('end');
      const days = store.calendar.map(row => row.date.getTime());
      expect(days).toHaveLength(28);
      expect((days[14] - days[13]) / 86400000).toBe(expectedOutcome({ baseline: 15, target: 1 }));
    });

    it.each(EDGES)('#214 retains a reversal during a pending %s request', async edge => {
      expect.assertions(2);
      const store = useCalendarStore();
      await store.fetchCalendar();
      const held = deferred<never[]>();
      calendar.mockReturnValueOnce(held.promise);
      const first = store.fetchCalendar(edge);
      const reverse = store.fetchCalendar(edge === 'start' ? 'end' : 'start');
      held.resolve([]);
      await Promise.all([first, reverse]);
      await vi.advanceTimersByTimeAsync(500);

      const before = '2026-12-06';
      const after = '2027-01-03';
      const initial = ['2026-12-20', edge === 'start' ? before : after];
      const starts = expectedOutcome({ baseline: initial, target: [...initial, edge === 'start' ? after : before] });
      expect({ movies: startsFor('movies'), shows: startsFor('shows') }).toStrictEqual({ movies: starts, shows: starts });
      expect(new Set(store.calendar.map(row => row.date.toDateString())).size).toBe(expectedOutcome({ baseline: 28, target: 42 }));
    });

    it('#188 keeps stable virtual-list keys when the same empty days are fetched again', async () => {
      expect.assertions(2);
      const store = useCalendarStore();
      const list = useListScroll(storeToRefs(store).filteredCalendar, 'date');
      await store.fetchCalendar();
      const keys = new Set(list.value.map(row => row.key));
      expect(keys.size).toBe(14);
      await store.fetchCalendar();
      expect(list.value.map(row => keys.has(row.key))).toStrictEqual(Array(14).fill(expectedOutcome({ baseline: false, target: true })));
    });

    it('#189 includes the last day even when the response has one release', async () => {
      expect.assertions(2);
      returnRelease();
      const store = useCalendarStore();
      await store.fetchCalendar();
      expect(store.calendar.some(row => row.id === 42)).toBeTruthy();
      expect(store.calendar.at(-1)?.date.toISOString().slice(0, 10)).toBe(expectedOutcome({ baseline: '2027-01-01', target: '2027-01-02' }));
    });

    it('moves a corrected release without leaving a stale occurrence behind', async () => {
      expect.assertions(2);
      const store = useCalendarStore();
      returnRelease();
      await store.fetchCalendar();
      expect(store.calendar.filter(row => row.id === 42).map(row => row.date.getDate())).toStrictEqual([27]);
      returnRelease('2026-12-28');
      await store.fetchCalendar();
      expect(store.calendar.filter(row => row.id === 42).map(row => row.date.getDate())).toStrictEqual([28]);
    });

    it.each([0, 300])('#213 retains the last confirmed release when a refresh fails after %i ms', async delay => {
      expect.assertions(3);
      const store = useCalendarStore();
      returnRelease();
      await store.fetchCalendar();
      const held = deferred<never[]>();
      calendar.mockReturnValueOnce(held.promise);
      const pending = store.fetchCalendar();
      await vi.advanceTimersByTimeAsync(delay);
      held.reject(new Error('offline'));
      await expect(pending).rejects.toThrow('offline');
      expect(store.loading).toBeFalsy();
      expect(store.calendar.some(row => row.id === 42)).toBe(expectedOutcome({ baseline: delay === 0, target: true }));
    });

    it('#212 clears a default window on profile change even with no date pinned', async () => {
      expect.assertions(2);
      returnRelease();
      const store = useCalendarStore();
      await store.fetchCalendar();
      expect(store.calendar.some(row => row.id === 42)).toBeTruthy();
      store.clearState();
      expect(store.calendar.some(row => row.id === 42)).toBe(expectedOutcome({ baseline: true, target: false }));
    });

    it('#196 follows today after midnight when the user has not pinned a date', async () => {
      expect.assertions(2);
      const store = useCalendarStore();
      await store.fetchCalendar();
      expect(store.center.getDate()).toBe(27);
      vi.setSystemTime(new Date(2026, 11, 28, 12));
      await store.fetchCalendar();
      expect(store.center.getDate()).toBe(expectedOutcome({ baseline: 27, target: 28 }));
    });

    it.each(['', 'no matches'])('#225 centers on the picked date after clearing filter "%s"', async filter => {
      expect.assertions(2);
      const store = useCalendarStore();
      const { center, filteredCalendar } = storeToRefs(store);
      const list = useListScroll(filteredCalendar, 'date');
      const { centerItem } = useCenterButton({ list, center });
      const { reload } = useCalendar({ list, centerItem, fetchData: store.fetchCalendar });
      await reload();
      expect(centerItem.value?.date?.current.getDate()).toBe(27);
      let pending = Promise.resolve();
      const stop = watch(center, () => {
        pending = reload();
      });
      try {
        store.filter = filter;
        store.clearState(new Date(2026, 11, 14, 12), false);
        await nextTick();
        await pending;
        store.filter = '';
        await nextTick();
        await vi.advanceTimersByTimeAsync(500);
        expect(centerItem.value?.date?.current.getDate()).toBe(expectedOutcome({ baseline: filter ? undefined : 14, target: 14 }));
      } finally {
        stop();
      }
    });
  });

  describe('projection', () => {
    const movie = { movie: MOVIE, id: 42, date: new Date('2026-12-27T12:00:00Z') };
    const episode = {
      id: 42,
      date: movie.date,
      show: { title: 'North', year: 2020, ids: { trakt: 3, slug: 'north', imdb: 'tt0000003', tvdb: 31, tmdb: 32 } },
      episode: { title: 'Pilot', season: 1, number: 1, ids: { trakt: 42, imdb: 'tt0000043', tvdb: 43, tmdb: 44 } },
    };

    it('#188 keeps a movie and an episode with the same Trakt ID on the same day', () => {
      expect.assertions(1);
      const rows = computeNewArray([movie, episode], 'date');
      expect(rows.map(row => row.type)).toStrictEqual(expectedOutcome({ baseline: ['movie'], target: ['movie', 'episode'] }));
    });

    it('#188 keeps two occurrences of one title on different dates', () => {
      expect.assertions(1);
      const earlier = { ...movie, date: new Date('2026-12-20T12:00:00Z') };
      const rows = computeNewArray([earlier, movie], 'date');
      expect(rows.map(row => row.date?.current.getDate())).toStrictEqual(expectedOutcome({ baseline: [20], target: [20, 27] }));
    });

    it('keeps distinct episodes on the same day', () => {
      expect.assertions(2);
      const second = { ...episode, id: 43, episode: { ...episode.episode, number: 2, ids: { ...episode.episode.ids, trakt: 43 } } };
      const rows = computeNewArray([episode, second], 'date');
      expect(rows.map(row => row.id)).toStrictEqual([42, 43]);
      expect(rows[0].date?.sameDayAsNext).toBeTruthy();
    });

    it('#188 computes indexes and day neighbors from the final deduplicated list', () => {
      expect.assertions(2);
      const next = { id: 99, movie: { ...MOVIE, ids: { ...MOVIE.ids, trakt: 99 } }, date: new Date('2026-12-28T12:00:00Z') };
      const rows = computeNewArray([movie, movie, next], 'date');
      expect(rows.map(row => row.id)).toStrictEqual([42, 99]);
      expect({ indexes: rows.map(row => row.index), sameDay: rows[0].date?.sameDayAsNext }).toStrictEqual(
        expectedOutcome({
          baseline: { indexes: [0, 2], sameDay: true },
          target: { indexes: [0, 1], sameDay: false },
        }),
      );
    });

    it('#190 bounds date padding when the next event has no valid air date', () => {
      expect.assertions(1);
      const startDate = new Date(2026, 11, 1);
      const endDate = new Date(2026, 11, 14);
      const advance = DateUtils.next.bind(DateUtils);
      const limit = new Error('Exceeded two whole calendar windows');
      let steps = 0;
      vi.spyOn(DateUtils, 'next').mockImplementation((days, from) => {
        steps += 1;
        if (steps > 28) throw limit;
        return advance(days, from);
      });
      let outcome;
      try {
        const result = spaceDate(
          [
            { id: 1, date: startDate },
            { id: 2, date: new Date(Number.NaN) },
          ],
          { startDate, endDate, days: 14 },
        );
        outcome = result.map(row => row.date.getDate());
      } catch (error) {
        if (error !== limit) throw error;
        outcome = 'exceeded window';
      }
      expect(outcome).toStrictEqual(expectedOutcome({ baseline: 'exceeded window', target: Array.from({ length: 14 }, (_, index) => index + 1) }));
    });
  });

  describe('day boundaries', () => {
    it.each([
      { zone: 'America/Los_Angeles', releaseDay: 26, start: '2026-12-20' },
      { zone: 'Europe/Paris', releaseDay: 27, start: '2026-12-19' },
    ])('#191 keeps date-only releases and midnight picker days local in $zone', async ({ zone, releaseDay, start }) => {
      expect.assertions(2);
      vi.stubEnv('TZ', zone);
      returnRelease();
      const [release] = await fetchCalendarData({ start_date: '2026-12-20', days: 14 });
      expect(release.date.getDate()).toBe(expectedOutcome({ baseline: releaseDay, target: 27 }));
      const store = useCalendarStore();
      store.clearState(new Date(2026, 11, 27, 0), false);
      await store.fetchCalendar();
      expect(startsFor('movies').at(-1)).toBe(expectedOutcome({ baseline: start, target: '2026-12-20' }));
    });

    describe.each(EDGES)('loading the %s edge', edge => {
      it.each([
        { transition: 'spring', month: 2, day: 8, hour: 16, spacing: 13 },
        { transition: 'fall', month: 10, day: 1, hour: 16, spacing: 15 },
        { transition: 'spring', month: 2, day: 8, hour: 12, spacing: 14 },
        { transition: 'fall', month: 10, day: 1, hour: 12, spacing: 14 },
      ])('#191 requests adjacent fortnights across the $transition transition at $hour:30', async ({ month, day, hour, spacing }) => {
        expect.assertions(3);
        vi.stubEnv('TZ', 'America/Los_Angeles');
        const centerDay = edge === 'start' ? day + 14 : day;
        vi.setSystemTime(new Date(2026, month, centerDay, hour, 30));
        const store = useCalendarStore();
        await store.fetchCalendar();
        await store.fetchCalendar(edge);
        const dates = startsFor('movies');
        expect(dates).toStrictEqual(startsFor('shows'));
        expect(calendar.mock.calls.map(([query]) => query.days)).toStrictEqual([14, 14, 14, 14]);
        const [first, second] = dates.map(date => Date.parse(String(date)));
        const distance = edge === 'start' ? first - second : second - first;
        expect(distance / 86400000).toBe(expectedOutcome({ baseline: spacing, target: 14 }));
      });
    });
  });
});
