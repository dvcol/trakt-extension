import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchCalendarData } from './calendar.store';
import { useReleasesStore } from './releases.store';

import { computeNewArray } from '~/components/common/list/use-list-scroll';

import { airingTime, airingWindow, dayKey, releaseDay, validCenter, validWeeks } from '~/models/calendar-day.model';
import { spaceDate } from '~/stores/composable/use-calendar';

const { calendar, releases, warn, read } = vi.hoisted(() => ({ calendar: vi.fn(), releases: vi.fn(), warn: vi.fn(), read: vi.fn() }));
vi.mock('~/components/common/panel/use-panel-item', () => ({}));
vi.mock('~/services/router.service', () => ({}));
vi.mock('~/stores/settings/links.store', () => ({ useLinksStore: () => ({ getLinks: () => [], getAlias: () => '' }) }));
vi.mock('~/services/trakt.service', () => ({ TraktService: { calendar, releases: { movie: releases } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { warn, debug: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: vi.fn() } }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: read, set: vi.fn(async () => {}) } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: vi.fn() }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: vi.fn() }));

describe('calendar day projection', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.stubEnv('TZ', 'UTC');
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each(['UTC', 'America/Los_Angeles', 'Europe/Paris', 'Pacific/Kiritimati'])('keeps leap-day releases local in %s', zone => {
    expect.assertions(2);
    vi.stubEnv('TZ', zone);
    const date = releaseDay('2028-02-29');
    expect(date && dayKey(date)).toBe('2028-02-29');
    expect(date?.getHours()).toBe(0);
  });

  it.each(['2027-02-29', '2026-04-31', '2026-01-00', '', null, undefined, 1234])('rejects invalid date %#', input => {
    expect.assertions(2);
    expect(releaseDay(input)).toBeUndefined();
    expect(airingTime(input)).toBeUndefined();
  });

  it.each(['2026-03-08T02:30:00', '2026-03-08', '2026-02-30T00:00:00Z'])('requires an absolute airing time for %s', input => {
    expect.assertions(1);
    expect(airingTime(input)).toBeUndefined();
  });

  it('distinguishes a date-only release and a late-night showing', async () => {
    expect.assertions(3);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const movie = { title: 'Fixture', ids: { trakt: 1 } };
    const episode = { title: 'Episode', ids: { trakt: 2 }, season: 0, number: 4 };
    const shows = [
      { first_aired: '2026-04-01T04:30:00Z', show: movie, episode },
      { episode, show: movie, first_aired: null },
      { episode: { ...episode, season: null }, show: movie, first_aired: '2026-03-31T02:00:00Z' },
      { episode: { ...episode, number: -1 }, show: movie, first_aired: '2026-04-01T04:30:00Z' },
      null,
    ];
    const movies = [
      { movie, released: '2026-04-01' },
      { movie, released: '2026-02-30' },
      { movie: null, released: '2026-04-01' },
    ];
    calendar.mockImplementation(async (_query, type) => (type === 'shows' ? shows : movies));
    const data = await fetchCalendarData({ start_date: '2026-03-31', days: 2 });
    expect(data.map(row => [row.id, dayKey(row.date)])).toStrictEqual([
      [2, '2026-03-31'],
      [1, '2026-04-01'],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Skipped invalid calendar entries', { count: 6 });
  });

  it('bounds reversed, invalid and distant entries by the requested days without dropping real neighbors', () => {
    expect.assertions(3);
    const startDate = new Date(2026, 11, 30);
    const endDate = new Date(2027, 0, 1);
    const rows = [
      { id: 3, date: endDate },
      { id: 4, date: new Date(9999, 5, 1) },
      { id: 1, date: new Date(2026, 11, 30, 16) },
      { id: 2, date: startDate },
      { id: 5, date: new Date(Number.NaN) },
    ];
    const page = spaceDate(rows, { startDate, endDate, days: 3 });
    expect(page.map(row => dayKey(row.date))).toStrictEqual(['2026-12-30', '2026-12-30', '2026-12-31', '2027-01-01']);
    expect(page.map(row => row.type ?? row.id)).toStrictEqual([2, 1, 'placeholder', 3]);
    expect(warn).toHaveBeenCalledWith('Skipped calendar entries with invalid or out-of-range dates', { count: 2 });
  });

  it.each([2, 10])('includes the final placeholder across a Los Angeles clock change in month %i', month => {
    expect.assertions(2);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const startDate = new Date(2026, month, 1, 1, 30);
    const endDate = new Date(2026, month, 14, 1, 30);
    const page = spaceDate([{ id: 1, date: startDate }], { startDate, endDate, days: 14 });
    expect(page).toHaveLength(14);
    expect(page.map(row => row.date.getDate())).toStrictEqual(Array.from({ length: 14 }, (_, index) => index + 1));
  });

  it.each(['start', 'end'] as const)('keeps all release days on %s when a premiere also appears in another window', async edge => {
    expect.assertions(5);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
    read.mockResolvedValueOnce({ region: { iso_3166_1: 'US' }, weeks: 1 });
    const old = { id: 42, title: 'Classic', release_date: '1996-12-01' };
    const recent = { id: 21, title: 'New', release_date: '2026-12-27' };
    releases.mockResolvedValueOnce({ data: [old, recent] }).mockResolvedValueOnce({ data: [old, recent, old] });
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    const first = computeNewArray(store.releases, 'date');
    await store.fetchReleases(edge);
    const rows = computeNewArray(store.releases, 'date');
    expect(new Set(rows.map(row => row.date?.current.toDateString())).size).toBe(28);
    expect(rows.findIndex(row => row.key === first[0].key)).toBe(edge === 'start' ? 14 : 0);
    expect(rows.filter(row => row.id === 42)).toHaveLength(2);
    expect(rows.find(row => row.key === first[7].key)?.date?.current.getDate()).toBe(27);
    expect(new Set(rows.map(row => row.key)).size).toBe(rows.length);
  });

  it('skips bad release dates while retaining the last day of the TMDB window', async () => {
    expect.assertions(4);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
    read.mockResolvedValueOnce({ region: { iso_3166_1: 'US' }, weeks: 1 });
    releases.mockResolvedValueOnce({
      data: [
        { id: 1, title: 'Film', release_date: '2026-12-27' },
        { id: 2, title: 'Unknown', release_date: null },
        { title: 'Missing identity', release_date: '2026-12-29' },
      ],
    });
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    const movie = store.releases.find(row => row.id === 1);
    expect(movie && dayKey(movie.date)).toBe('2026-12-27');
    expect(store.releases.every(row => !!row.id)).toBeTruthy();
    expect(store.releases).toHaveLength(14);
    expect(store.releases.at(-1)?.date.getDate()).toBe(2);
  });

  it.each([
    { zone: 'UTC', start: '2026-03-01', first: '2026-03-01', length: 14 },
    { zone: 'America/Los_Angeles', start: '2026-03-01', first: '2026-03-01', length: 15 },
    { zone: 'Europe/Paris', start: '2026-10-19', first: '2026-10-18', length: 15 },
    { zone: 'Pacific/Kiritimati', start: '2026-12-20', first: '2026-12-19', length: 15 },
    { zone: 'Europe/London', start: '2026-03-23', first: '2026-03-23', length: 14 },
  ])('covers all UTC days touching the local range in $zone', ({ zone, start, first, length }) => {
    expect.assertions(1);
    vi.stubEnv('TZ', zone);
    expect(airingWindow(start, 14)).toStrictEqual({ start_date: first, days: length });
  });

  it.each([Number.NaN, 8640000000000000, -8640000000000000])('rejects a center which cannot represent the full range %#', stamp => {
    expect.assertions(1);
    expect(validCenter(new Date(stamp), 1)).toBeFalsy();
  });

  it('accepts only whole week counts that fit a Trakt request', () => {
    expect.assertions(1);
    expect([0, 1, 2, 3, 7.5, Number.MAX_SAFE_INTEGER].filter(validWeeks)).toStrictEqual([1, 2]);
  });
});
