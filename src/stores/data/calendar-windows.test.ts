import { TmdbMovieReleaseType } from '@dvcol/tmdb-http-client/models';
import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ref, h, reactive, KeepAlive, nextTick, computed, defineComponent, watch } from 'vue';

import { useCalendarStore } from './calendar.store';
import { useReleasesStore } from './releases.store';

import CalendarComponent from '~/components/views/calendar/CalendarComponent.vue';
import ReleasesComponent from '~/components/views/releases/ReleasesComponent.vue';

import labels from '~/i18n/en/common/calendar.json';
import { dayKey } from '~/models/calendar-day.model';
import { CalendarRevision, CalendarRevisionChanged } from '~/services/trakt/calendar-cache';

const { calendar, releases, lookupMovie, onItemClick, regions, notify, save, restore } = vi.hoisted(() => ({
  lookupMovie: vi.fn(),
  onItemClick: vi.fn(),
  calendar: vi.fn(),
  releases: vi.fn(),
  regions: vi.fn(),
  notify: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
}));
const user = ref('viewer');
const isAuthenticated = ref(true);
const evicted = reactive({ calendar: false });
const activity = reactive({ evicted, calendarRevision: 0, clearingCalendar: false });
vi.mock('~/services/trakt.service', () => ({ TraktService: { calendar, lookupMovie, releases: { movie: releases }, providers: { regions } } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notify } }));
vi.mock('~/utils/browser/browser-storage.utils', () => ({ storage: { local: { get: restore, set: save } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => activity }));
vi.mock('~/services/router.service', () => ({}));

const attached = ref(true);
const sizes = reactive({ itemSize: 145 });
const viewport = Object.assign(new EventTarget(), { scrollTop: 0, isConnected: true });
const scrollTo = vi.fn(({ top }: { top: number }) => {
  viewport.scrollTop = top;
});
const offsets = () => scrollTo.mock.calls.map(([options]) => options.top);
const surfaceApi = { $props: sizes, getScrollContainer: () => viewport, scrollTo };
vi.mock('~/components/common/list/ListScroll.vue', () => ({
  default: defineComponent({
    name: 'ListSurface',
    setup(_, { expose }) {
      expose({ list: computed(() => (attached.value ? surfaceApi : undefined)) });
      return () => h('div');
    },
  }),
}));
vi.mock('~/components/common/list/ListButtons.vue', () => ({ default: { render: () => null } }));
vi.mock('~/components/common/buttons/FloatingButton.vue', () => ({ default: { name: 'CenterControl', render: () => null } }));
const currentRoute = ref({ name: 'releases' });
vi.mock('~/components/common/panel/use-panel-item', () => ({ usePanelItem: () => ({ onItemClick, currentRoute }) }));
vi.mock('~/stores/app-state.store', () => ({ useAppStateStoreRefs: () => ({ footerOpen: ref(false) }) }));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStore: () => ({ getImageSettings: () => ({}) }) }));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { search: () => '' } }));
vi.mock('~/stores/settings/links.store', () => ({ useLinksStore: () => ({ getLinks: () => [], getAlias: () => '' }) }));
vi.mock('~/utils/i18n.utils', () => ({
  useI18n: () => (key: string) => labels[`common__calendar__${key}` as keyof typeof labels]?.message ?? 'label',
}));

const movie = { movie: { title: 'Moonrise', ids: { trakt: 42 } }, released: '2026-12-27' };
const airing = { show: { title: 'North', ids: { trakt: 7 } }, episode: { title: 'Pilot', season: 1, number: 1, ids: { trakt: 8 } } };
const film = { title: 'Classic', id: 42, release_date: '2026-12-27' };
const france = { iso_3166_1: 'FR' };
const japan = { iso_3166_1: 'JP' };
const page = (number = 1, total = 1, data = [film], results = data.length) => ({
  data,
  pagination: { page: number, total_pages: total, total_results: results },
});
const dates = (rows: { date: Date }[]) => rows.map(row => dayKey(row.date));
const sequence = (start: string, days: number) =>
  Array.from({ length: days }, (_, index) => new Date(Date.parse(start) + index * 86400000).toISOString().slice(0, 10));

const visibility = (hidden: boolean) => {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('calendar windows', () => {
  let pinia: Pinia;
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.stubEnv('TZ', 'UTC');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
    user.value = 'viewer';
    currentRoute.value = { name: 'releases' };
    viewport.scrollTop = 0;
    viewport.isConnected = true;
    attached.value = true;
    sizes.itemSize = 145;
    isAuthenticated.value = true;
    evicted.calendar = false;
    activity.calendarRevision = 0;
    activity.clearingCalendar = false;
    calendar.mockImplementation(async (_query, type) => (type === 'movies' ? [movie] : []));
    releases.mockResolvedValue(page());
    save.mockResolvedValue(undefined);
    restore.mockResolvedValue({ weeks: 1, region: france });
    regions.mockResolvedValue([france, japan]);
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it.each([
    ['shows', 1, true],
    ['movies', 1, false],
    ['both', 400, true],
    ['shows', 400, false],
    ['movies', 400, true],
  ] as const)('offers a persistent retry for %s after %i ms then accepts populated=%s', async (feed, delay, populated) => {
    expect.assertions(10);
    const store = useCalendarStore();
    const held = Promise.withResolvers<never[]>();
    calendar.mockImplementation(async (_query, type) => (feed === 'both' || type === feed ? held.promise : []));
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(delay);
      expect(wrapper.find('[role="status"]').exists()).toBe(delay > 250);
      held.reject(new Error('offline'));
      await vi.advanceTimersByTimeAsync(5000);
      expect(wrapper.get('[role="alert"]').text()).toContain('Couldn’t load these dates.');
      expect(wrapper.get('button').text()).toBe('Try again');
      expect({ rendered: wrapper.findComponent({ name: 'ListSurface' }).exists(), offsets: offsets() }).toStrictEqual({
        rendered: false,
        offsets: [],
      });
      const retry = Promise.withResolvers<(typeof movie)[]>();
      calendar.mockImplementation(async (_query, type) => (type === 'movies' ? retry.promise : []));
      const button = wrapper.get('button');
      await button.trigger('click');
      await button.trigger('click');
      await vi.advanceTimersByTimeAsync(400);
      expect(wrapper.get('[role="status"]').text()).toContain('Loading dates');
      expect(calendar.mock.calls.slice(2)).toStrictEqual(
        calendar.mock.calls
          .slice(0, 2)
          .map(([interval, kind]) => [interval, kind, undefined, { force: true, revision: expect.any(CalendarRevision) }]),
      );
      retry.resolve(populated ? [movie] : []);
      await vi.advanceTimersByTimeAsync(1);
      expect(wrapper.find('[role="alert"], [role="status"]').exists()).toBeFalsy();
      expect(store.calendar.some(row => row.id === 42)).toBe(populated);
      expect(offsets()).toStrictEqual([7 * 145]);
      wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onScrollBottom');
      await vi.advanceTimersByTimeAsync(1);
      expect(store.calendar).toHaveLength(28);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['start', 'end'] as const)('retries the same failed Calendar %s while preserving other failures', async first => {
    expect.assertions(8);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const before = store.calendar;
      calendar.mockClear();
      calendar.mockRejectedValue(new Error('offline'));
      const other = first === 'start' ? 'end' : 'start';
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      const fail = async (edge: string) => {
        surface.vm.$emit(edge === 'start' ? 'onScrollTop' : 'onScrollBottom');
        await vi.advanceTimersByTimeAsync(300);
      };
      await fail(first);
      await fail(other);
      expect(store.calendar).toBe(before);
      expect(store.failed).toBe(other);
      expect(wrapper.get('[role="alert"]').text()).toContain(other === 'start' ? 'earlier dates' : 'later dates');
      calendar.mockResolvedValue([]);
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(calendar.mock.calls.slice(4)).toStrictEqual(
        calendar.mock.calls
          .slice(2, 4)
          .map(([interval, kind]) => [interval, kind, undefined, { force: true, revision: expect.any(CalendarRevision) }]),
      );
      expect(store.failed).toBe(first);
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(calendar.mock.calls.slice(6)).toStrictEqual(
        calendar.mock.calls
          .slice(0, 2)
          .map(([interval, kind]) => [interval, kind, undefined, { force: true, revision: expect.any(CalendarRevision) }]),
      );
      expect(wrapper.find('[role="alert"]').exists()).toBeFalsy();
      expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-06', 42));
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps stale dates during the retry and anchors the same day when another airing arrives', async () => {
    expect.assertions(8);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const before = store.calendar;
      viewport.scrollTop = 9.5 * 145;
      scrollTo.mockClear();
      calendar.mockRejectedValueOnce(new Error('offline'));
      await expect(store.fetchCalendar()).rejects.toThrow('offline');
      await nextTick();
      expect(wrapper.get('[role="alert"]').text()).toContain('Showing previous results');
      const held = Promise.withResolvers<(typeof movie)[]>();
      calendar.mockImplementation(async (_query, type) => (type === 'movies' ? held.promise : []));
      const retry = wrapper.get('button');
      await retry.trigger('click');
      expect(retry.element.disabled).toBeTruthy();
      await vi.advanceTimersByTimeAsync(300);
      expect(wrapper.get('[role=status] button').element).toBe(retry.element);
      expect(wrapper.get('[role="status"]').text()).toContain('Updating dates');
      expect(store.calendar).toBe(before);
      held.resolve([movie, { ...movie, movie: { title: 'Encore', ids: { trakt: 43 } } }]);
      await vi.advanceTimersByTimeAsync(1);
      expect(offsets()).toStrictEqual([10.5 * 145]);
      expect(wrapper.find('[role="status"]').exists()).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it('only opens the last selected release while its route is active', async () => {
    expect.assertions(5);
    const first = Promise.withResolvers<number>();
    const last = Promise.withResolvers<number>();
    lookupMovie.mockReturnValueOnce(first.promise).mockResolvedValueOnce(52).mockReturnValueOnce(last.promise);
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      surface.vm.$emit('on-item-click', { item: { id: 1 } });
      surface.vm.$emit('on-item-click', { item: { id: 2 }, force: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(lookupMovie.mock.calls[0][2].aborted).toBeTruthy();
      expect(onItemClick).toHaveBeenCalledExactlyOnceWith({ item: { id: 2 }, id: 52, force: true });
      first.resolve(51);
      surface.vm.$emit('on-item-click', { item: { id: 3 } });
      currentRoute.value = { name: 'calendar' };
      last.resolve(53);
      await vi.advanceTimersByTimeAsync(1);
      expect(lookupMovie.mock.calls[2][2].aborted).toBeTruthy();
      expect(onItemClick).toHaveBeenCalledTimes(1);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['date', 'region', 'type', 'retained row'])('#519 discards a lookup from the previous release window (%s)', async change => {
    expect.assertions(6);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchRegions();
    const pending = Promise.withResolvers<number>();
    lookupMovie.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(52);
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      const replacement = Promise.withResolvers<ReturnType<typeof page>>();
      releases.mockReturnValue(replacement.promise);
      const select = (id: number) => surface.vm.$emit('on-item-click', { item: { id } });
      if (change !== 'retained row') select(42);
      if (change === 'date' || change === 'retained row') store.clearState(new Date(2026, 11, 12));
      if (change === 'region') {
        store.region = 'JP';
        store.region = 'FR';
      }
      if (change === 'type') store.releaseType = TmdbMovieReleaseType.Digital;
      await vi.advanceTimersByTimeAsync(1);
      expect(store.loading).toBeTruthy();
      if (change === 'retained row') select(42);
      replacement.resolve(page(1, 1, [{ ...film, id: 43 }]));
      await vi.advanceTimersByTimeAsync(1);
      expect(store.releases.some(row => row.id === 43)).toBeTruthy();
      expect(lookupMovie.mock.calls[0][2].aborted).toBeTruthy();
      if (change === 'type') pending.reject(new Error('late response'));
      else pending.resolve(51);
      await vi.advanceTimersByTimeAsync(1);
      expect(onItemClick).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      select(43);
      await vi.advanceTimersByTimeAsync(1);
      expect(onItemClick).toHaveBeenCalledExactlyOnceWith({ item: { id: 43 }, id: 52, force: undefined });
    } finally {
      wrapper.unmount();
    }
  });

  it('#519 keeps the selected release while loading more dates', async () => {
    expect.assertions(3);
    const store = useReleasesStore();
    await store.restoreState();
    const pending = Promise.withResolvers<number>();
    lookupMovie.mockReturnValueOnce(pending.promise);
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('on-item-click', { item: { id: 42 } });
      await store.fetchReleases('end');
      expect(store.releases).toHaveLength(28);
      expect(lookupMovie.mock.calls[0][2].aborted).toBeFalsy();
      pending.resolve(51);
      await vi.advanceTimersByTimeAsync(1);
      expect(onItemClick).toHaveBeenCalledExactlyOnceWith({ item: { id: 42 }, id: 51, force: undefined });
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['regions', 'page'])('offers a Releases retry after an unavailable %s response', async failure => {
    expect.assertions(7);
    const store = useReleasesStore();
    const request = failure === 'regions' ? regions : releases;
    request.mockRejectedValueOnce(new Error('offline'));
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(4000);
      expect(wrapper.get('[role="alert"]').text()).toContain('Couldn’t load these dates.');
      expect(notify).not.toHaveBeenCalled();
      expect(wrapper.findComponent({ name: 'ListSurface' }).exists()).toBeFalsy();
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(wrapper.find('[role="alert"]').exists()).toBeFalsy();
      expect(store.releases.some(row => row.id === 42)).toBeTruthy();
      expect(offsets()).toStrictEqual([7 * 145]);
      expect(releases).toHaveBeenCalledTimes(failure === 'regions' ? 1 : 2);
    } finally {
      wrapper.unmount();
    }
  });

  it('explains why retry is paused when filtering and clears the alert with the previous profile', async () => {
    expect.assertions(5);
    const store = useCalendarStore();
    calendar.mockRejectedValue(new Error('offline'));
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      store.filter = 'missing';
      await nextTick();
      expect(wrapper.get('[role="alert"]').text()).toContain('Clear the filter');
      expect(wrapper.find('button').exists()).toBeFalsy();
      store.filter = '';
      await nextTick();
      expect(wrapper.get('button').text()).toBe('Try again');
      calendar.mockResolvedValue([]);
      user.value = 'second';
      await vi.advanceTimersByTimeAsync(1);
      expect(wrapper.find('[role="alert"]').exists()).toBeFalsy();
      expect(store.calendar).toHaveLength(14);
    } finally {
      wrapper.unmount();
    }
  });

  it('lets a saved region retry while the navbar is still fetching available regions', async () => {
    expect.assertions(5);
    const store = useReleasesStore();
    await store.restoreState();
    const held = Promise.withResolvers<(typeof france)[]>();
    regions.mockReturnValueOnce(held.promise);
    const pending = store.fetchRegions();
    releases.mockRejectedValueOnce(new Error('offline'));
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(store.regionLoading).toBeTruthy();
      expect(wrapper.get('button').attributes('disabled')).toBeUndefined();
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(releases).toHaveBeenCalledTimes(2);
      expect(store.releases).toHaveLength(14);
      held.resolve([japan]);
      await pending;
      expect(store.region).toBe('FR');
    } finally {
      wrapper.unmount();
    }
  });

  it('indicates required region lookup on entry and on retry after an invalid saved region', async () => {
    expect.assertions(10);
    const store = useReleasesStore();
    restore.mockResolvedValueOnce({ weeks: 1, region: { iso_3166_1: '?' } });
    await store.restoreState();
    const first = Promise.withResolvers<never[]>();
    const second = Promise.withResolvers<(typeof japan)[]>();
    const firstPage = Promise.withResolvers<ReturnType<typeof page>>();
    releases.mockReturnValueOnce(firstPage.promise);
    regions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(wrapper.get('[role="status"]').text()).toContain('Loading dates');
      expect(releases).not.toHaveBeenCalled();
      first.resolve([]);
      await vi.advanceTimersByTimeAsync(1);
      const retry = wrapper.get('button');
      expect(retry.text()).toBe('Try again');
      await retry.trigger('click');
      await vi.advanceTimersByTimeAsync(500);
      expect(wrapper.get('[role=status] button').element).toBe(retry.element);
      expect(retry.element.disabled).toBeTruthy();
      expect(wrapper.get('[role="status"]').text()).toContain('Loading dates');
      expect(regions.mock.calls).toStrictEqual([[{ force: false }], [{ force: true }]]);
      second.resolve([japan]);
      await vi.advanceTimersByTimeAsync(1);
      // A second reload must not dismiss the active region retry while its first page is pending.
      await store.fetchReleases();
      await nextTick();
      expect(releases.mock.calls.map(([query]) => query.region)).toStrictEqual(['JP']);
      expect(wrapper.get('[role=status] button').element).toBe(retry.element);
      firstPage.resolve(page());
      await vi.advanceTimersByTimeAsync(1);
      expect(store.loading).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['calendar', 'releases'] as const)('captures the last visible %s day before a shorter retry clamps the viewport', async route => {
    expect.assertions(4);
    const events = useCalendarStore();
    const films = useReleasesStore();
    await films.restoreState();
    const initial = Array.from({ length: 21 }, (_, index) => ({
      ...movie,
      released: '2026-12-20',
      movie: { ...movie.movie, ids: { trakt: 100 + index } },
    }));
    calendar.mockImplementation(async (_q, type) => (type === 'movies' ? initial : []));
    releases.mockResolvedValue(
      page(
        1,
        1,
        initial.map(entry => ({ ...film, id: entry.movie.ids.trakt, release_date: entry.released })),
      ),
    );
    const rows = () => (route === 'calendar' ? events.calendar : films.releases);
    const fetchData = route === 'calendar' ? events.fetchCalendar : films.fetchReleases;
    const wrapper = mount(route === 'calendar' ? CalendarComponent : ReleasesComponent);
    const stop = watch(
      rows,
      next => {
        viewport.scrollTop = Math.min(viewport.scrollTop, next.length * 145 + 68 - 640);
      },
      { flush: 'post' },
    );
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(rows()).toHaveLength(34);
      const provider = route === 'calendar' ? calendar : releases;
      provider.mockRejectedValueOnce(new Error('offline'));
      await expect(fetchData()).rejects.toThrow('offline');
      const held = Promise.withResolvers<never[]>();
      calendar.mockReturnValue(held.promise);
      releases.mockReturnValue(held.promise.then(() => page(1, 0, [])));
      scrollTo.mockClear();
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(400);
      viewport.scrollTop = 29.5 * 145;
      held.resolve([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(rows()).toHaveLength(14);
      expect(offsets()).toStrictEqual([9.5 * 145]);
    } finally {
      stop();
      wrapper.unmount();
    }
  });

  it('restores a hidden date when an airing replaces its placeholder during retry', async () => {
    expect.assertions(3);
    const store = useCalendarStore();
    const active = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (active.value ? h(CalendarComponent) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      viewport.scrollTop = 9.5 * 145;
      calendar.mockRejectedValueOnce(new Error('offline'));
      await expect(store.fetchCalendar()).rejects.toThrow('offline');
      const held = Promise.withResolvers<(typeof movie)[]>();
      calendar.mockImplementation(async (_q, type) => (type === 'movies' ? held.promise : []));
      scrollTo.mockClear();
      await wrapper.get('button').trigger('click');
      active.value = false;
      await nextTick();
      held.resolve([movie, { ...movie, movie: { ...movie.movie, ids: { trakt: 65 } } }, { ...movie, released: '2026-12-29' }]);
      await vi.advanceTimersByTimeAsync(1);
      expect(scrollTo).not.toHaveBeenCalled();
      active.value = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(offsets()).toStrictEqual([10.5 * 145]);
    } finally {
      wrapper.unmount();
    }
  });

  it('#490 restarts every interval once when another view clears the shared revision', async () => {
    expect.assertions(9);
    const store = useCalendarStore();
    await store.fetchCalendar();
    await store.fetchCalendar('end');
    const before = store.calendar;
    const held = Promise.withResolvers<never[]>();
    calendar.mockClear();
    calendar
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([movie])
      .mockRejectedValueOnce(new CalendarRevisionChanged())
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue([]);
    const refresh = store.fetchCalendar();
    await vi.advanceTimersByTimeAsync(400);
    expect(store.calendar).toBe(before);
    expect(store.failed).toBeUndefined();
    held.resolve([]);
    await expect(refresh).resolves.toBeTruthy();
    expect(calendar.mock.calls.map(([interval]) => interval.start_date)).toStrictEqual([
      '2026-12-20',
      '2026-12-20',
      '2027-01-03',
      '2027-01-03',
      '2026-12-20',
      '2026-12-20',
      '2027-01-03',
      '2027-01-03',
    ]);
    const revisions = calendar.mock.calls.map(([, , , options]) => options.revision);
    expect(new Set(revisions.slice(0, 4)).size).toBe(1);
    expect(new Set(revisions.slice(4)).size).toBe(1);
    expect(revisions[0]).not.toBe(revisions[4]);
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-20', 28));
    expect(store.calendar.some(row => row.id === 42)).toBeFalsy();
  });

  it('#490 leaves a second revision change to manual retry at the same edge', async () => {
    expect.assertions(6);
    const store = useCalendarStore();
    await store.fetchCalendar();
    const before = store.calendar;
    calendar.mockClear();
    calendar.mockRejectedValue(new CalendarRevisionChanged());
    await expect(store.fetchCalendar('start')).rejects.toBeInstanceOf(CalendarRevisionChanged);
    expect(calendar).toHaveBeenCalledTimes(4);
    expect(store.calendar).toBe(before);
    expect(store.failed).toBe('start');
    calendar.mockResolvedValue([]);
    await store.fetchCalendar('start');
    expect(store.failed).toBeUndefined();
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-06', 28));
  });

  it('#490 never restarts an ordinary abort', async () => {
    expect.assertions(3);
    const store = useCalendarStore();
    const aborted = new DOMException('Read cancelled', 'AbortError');
    calendar.mockRejectedValue(aborted);
    await expect(store.fetchCalendar()).rejects.toBe(aborted);
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(store.failed).toBe('reload');
  });

  it('#490 ignores an old revision error after switching accounts', async () => {
    expect.assertions(3);
    const store = useCalendarStore();
    const held = Promise.withResolvers<never[]>();
    calendar.mockReturnValueOnce(held.promise);
    const old = store.fetchCalendar();
    user.value = 'next';
    held.reject(new CalendarRevisionChanged());
    await expect(old).resolves.toBeFalsy();
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(store.failed).toBeUndefined();
  });

  it('#488 keeps the old rows without offering retry while activity replaces the midnight window', async () => {
    expect.assertions(10);
    vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 59));
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const before = store.calendar;
      const previous = Promise.withResolvers<never[]>();
      const replacement = Promise.withResolvers<never[]>();
      calendar.mockReturnValueOnce(previous.promise).mockResolvedValueOnce([]).mockReturnValueOnce(replacement.promise);
      await vi.advanceTimersByTimeAsync(1200);
      expect(store.loading).toBeTruthy();
      activity.clearingCalendar = true;
      previous.reject(new DOMException('Read cancelled', 'AbortError'));
      await vi.advanceTimersByTimeAsync(400);
      expect(store.failed).toBeUndefined();
      expect(store.calendar).toBe(before);
      expect(calendar).toHaveBeenCalledTimes(4);
      expect(wrapper.get('[role="status"]').text()).toContain('Updating dates');
      activity.calendarRevision += 1;
      evicted.calendar = true;
      activity.clearingCalendar = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(wrapper.get('[role="status"]').text()).toContain('Updating dates');
      expect(wrapper.find('[role="status"] button').exists()).toBeFalsy();
      expect(calendar.mock.calls.slice(4).map(call => call[3])).toStrictEqual([
        { force: false, revision: expect.any(CalendarRevision) },
        { force: false, revision: expect.any(CalendarRevision) },
      ]);
      replacement.resolve([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-21', 14));
      expect([store.replacing, store.loading, evicted.calendar]).toStrictEqual([false, false, false]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ['onScrollTop', '2026-12-06'],
    ['onScrollBottom', '2027-01-03'],
  ] as const)('#488 resumes %s away from the center after a cache clear', async (event, day) => {
    expect.assertions(6);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      surface.vm.$emit('onScrollOutOfView', { ref: document.createElement('div') });
      const held = Promise.withResolvers<never[]>();
      calendar.mockReturnValueOnce(held.promise);
      surface.vm.$emit(event);
      await vi.advanceTimersByTimeAsync(400);
      activity.clearingCalendar = true;
      held.reject(new DOMException('Read cancelled', 'AbortError'));
      await vi.advanceTimersByTimeAsync(400);
      expect(store.loading).toBeTruthy();
      expect(store.failed).toBeUndefined();
      activity.calendarRevision += 1;
      activity.clearingCalendar = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(calendar.mock.calls.slice(2).map(([interval]) => interval.start_date)).toStrictEqual([day, day, day, day]);
      expect(store.calendar).toHaveLength(28);
      expect(store.loading).toBeFalsy();
      expect(evicted.calendar).toBeTruthy();
    } finally {
      wrapper.unmount();
    }
  });

  it('#488 accepts a new edge during a second eviction with the center offscreen', async () => {
    expect.assertions(5);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      surface.vm.$emit('onScrollOutOfView', { ref: document.createElement('div') });
      evicted.calendar = true;
      activity.calendarRevision += 1;
      await nextTick();
      expect(calendar).toHaveBeenCalledTimes(2);
      activity.clearingCalendar = true;
      await nextTick();
      expect(store.loading).toBeTruthy();
      surface.vm.$emit('onPendingScroll', 'end');
      activity.calendarRevision += 1;
      activity.clearingCalendar = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(calendar.mock.calls.slice(2).map(([interval]) => interval.start_date)).toStrictEqual(['2027-01-03', '2027-01-03']);
      expect(store.calendar).toHaveLength(28);
      expect(store.loading).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it('#488 drops an interrupted edge when the user scrolls away during eviction', async () => {
    expect.assertions(3);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      surface.vm.$emit('onScrollOutOfView', { ref: document.createElement('div') });
      activity.clearingCalendar = true;
      surface.vm.$emit('onScrollBottom');
      await vi.advanceTimersByTimeAsync(1);
      surface.vm.$emit('onPendingScroll');
      activity.calendarRevision += 1;
      activity.clearingCalendar = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(calendar).toHaveBeenCalledTimes(2);
      expect(store.loading).toBeFalsy();
      expect(store.calendar).toHaveLength(14);
    } finally {
      wrapper.unmount();
    }
  });

  it('#488 discards the old edge and rows after a profile change during eviction', async () => {
    expect.assertions(5);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      const held = Promise.withResolvers<(typeof movie)[]>();
      calendar.mockReturnValueOnce(held.promise).mockResolvedValue([]);
      surface.vm.$emit('onScrollTop');
      await vi.advanceTimersByTimeAsync(1);
      activity.clearingCalendar = true;
      isAuthenticated.value = false;
      user.value = 'second';
      evicted.calendar = false;
      activity.clearingCalendar = false;
      await nextTick();
      expect(store.calendar).toHaveLength(0);
      isAuthenticated.value = true;
      await vi.advanceTimersByTimeAsync(400);
      held.resolve([movie]);
      await vi.advanceTimersByTimeAsync(1);
      expect(calendar.mock.calls.slice(4).map(([interval]) => interval.start_date)).toStrictEqual(['2026-12-20', '2026-12-20']);
      expect(store.calendar).toHaveLength(14);
      expect(store.calendar.some(row => row.id === 42)).toBeFalsy();
      expect(store.loading).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it('#488 waits for eviction before reading a newly selected date', async () => {
    expect.assertions(5);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const before = store.calendar;
      activity.clearingCalendar = true;
      store.clearState(new Date(2026, 11, 14), false);
      await vi.advanceTimersByTimeAsync(400);
      expect(calendar).toHaveBeenCalledTimes(2);
      expect(store.calendar).toBe(before);
      activity.clearingCalendar = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(calendar).toHaveBeenCalledTimes(4);
      expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-07', 14));
      expect([store.replacing, store.loading, evicted.calendar]).toStrictEqual([false, false, false]);
    } finally {
      wrapper.unmount();
    }
  });

  it('#488 retries a real failure after an interrupted load even if the poll fails', async () => {
    expect.assertions(6);
    const store = useCalendarStore();
    const previous = Promise.withResolvers<never[]>();
    calendar.mockReturnValueOnce(previous.promise).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'));
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      activity.clearingCalendar = true;
      await vi.advanceTimersByTimeAsync(1);
      activity.clearingCalendar = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(store.failed).toBe('reload');
      expect(wrapper.get('[role="alert"] button').text()).toBe('Try again');
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(400);
      previous.resolve([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.failed).toBeUndefined();
      expect(evicted.calendar).toBeFalsy();
      expect(calendar).toHaveBeenCalledTimes(6);
      expect(store.calendar.some(row => row.id === 42)).toBeTruthy();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['picked', 'midnight', 'filter'] as const)('replays an activity change during a %s update', async mode => {
    expect.assertions(6);
    vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 59));
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const held = Promise.withResolvers<never[]>();
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      if (mode === 'filter') store.filter = 'Moonrise';
      else {
        surface.vm.$emit('onScrollOutOfView', { ref: document.createElement('div') });
        calendar.mockReturnValueOnce(held.promise);
        if (mode === 'picked') {
          store.filter = 'Moonrise';
          store.clearState(new Date(2026, 11, 14), false);
          store.filter = '';
        } else await vi.advanceTimersByTimeAsync(1200);
      }
      await nextTick();
      expect(store.loading).toBe(mode !== 'filter');
      activity.calendarRevision += 1;
      evicted.calendar = true;
      await nextTick();
      store.filter = '';
      await vi.advanceTimersByTimeAsync(50);
      if (mode !== 'filter') held.reject(new Error('late'));
      await vi.advanceTimersByTimeAsync(50);
      const requested = { picked: '2026-12-07', midnight: '2026-12-21', filter: '2026-12-20' }[mode];
      expect(calendar.mock.calls.at(-1)?.[0].start_date).toBe(requested);
      expect(calendar).toHaveBeenCalledTimes(mode === 'filter' ? 4 : 6);
      expect(dates(store.calendar)).toStrictEqual(sequence(requested, 14));
      expect([store.replacing, store.loading, evicted.calendar]).toStrictEqual([false, false, false]);
      expect(store.failed).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['calendar', 'releases'] as const)('restores a pinned %s day in a different time zone after restart', async route => {
    expect.assertions(5);
    vi.stubEnv('TZ', 'Asia/Tokyo');
    const chosen = new Date(2026, 11, 14);
    const store = route === 'calendar' ? useCalendarStore() : useReleasesStore();
    store.clearState(chosen);
    const state = save.mock.calls.at(-1)?.[1];
    expect(state).toMatchObject({ center: chosen.getTime(), centerDay: '2026-12-14' });
    vi.stubEnv('TZ', 'America/Los_Angeles');
    store.syncDay();
    expect(dayKey(store.center)).toBe('2026-12-14');
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    restore.mockResolvedValue(state);
    await (route === 'calendar' ? useCalendarStore().initCalendarStore() : useReleasesStore().restoreState());
    const selected = route === 'calendar' ? useCalendarStore() : useReleasesStore();
    expect(dayKey(selected.center)).toBe('2026-12-14');
    expect(selected.savedCenter?.getDate()).toBe(14);
    restore.mockResolvedValue({ ...state, centerDay: '2026-02-31' });
    await (route === 'calendar' ? useCalendarStore().initCalendarStore() : useReleasesStore().restoreState());
    expect(dayKey(selected.center)).toBe(dayKey(chosen));
  });

  it.each(['calendar', 'releases'] as const)('#191 retains the picked %s dates after a failed wake in a new zone', async route => {
    expect.assertions(9);
    vi.stubEnv('TZ', 'Europe/Paris');
    const events = useCalendarStore();
    const films = useReleasesStore();
    await films.restoreState();
    const store = route === 'calendar' ? events : films;
    const rows = () => (route === 'calendar' ? events.filteredCalendar : films.releases);
    store.clearState(new Date(2026, 11, 27), false);
    const wrapper = mount(route === 'calendar' ? CalendarComponent : ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(dates(rows())).toStrictEqual(sequence('2026-12-20', 14));
      visibility(true);
      vi.stubEnv('TZ', 'America/Los_Angeles');
      calendar.mockRejectedValue(new Error('offline'));
      releases.mockRejectedValue(new Error('offline'));
      visibility(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.failed).toBe('reload');
      expect(dayKey(store.center)).toBe('2026-12-27');
      expect(dayKey(store.startCalendar)).toBe('2026-12-20');
      expect(dayKey(store.endCalendar)).toBe('2027-01-03');
      expect(dates(rows())).toStrictEqual(sequence('2026-12-20', 14));
      events.filter = 'Moonrise';
      expect(dates(rows().filter(row => row.id === 42))).toStrictEqual(['2026-12-27']);
      events.filter = '';
      calendar.mockImplementation(async (_query, type) => (type === 'movies' ? [movie] : []));
      releases.mockResolvedValue(page());
      await wrapper.get('[role=alert] button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(store.failed).toBeUndefined();
      expect(dates(rows())).toStrictEqual(sequence('2026-12-20', 14));
    } finally {
      wrapper.unmount();
    }
  });

  it('#191 regroups an airing across a page boundary and back while offline', async () => {
    expect.assertions(7);
    vi.stubEnv('TZ', 'Europe/Paris');
    const store = useCalendarStore();
    const event = { ...airing, first_aired: '2027-01-03T04:30:00Z' };
    calendar.mockImplementation(async (query, type) => (query.start_date === '2027-01-03' && type === 'shows' ? [event] : []));
    await store.fetchCalendar();
    await store.fetchCalendar('end');
    const episodeDays = () => dates(store.calendar.filter(row => row.id === 8));
    expect(episodeDays()).toStrictEqual(['2027-01-03']);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    store.syncDay();
    expect(episodeDays()).toStrictEqual(['2027-01-02']);
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-20', 28));
    expect(store.calendar.find(row => row.id === 'empty:2027-01-03')?.type).toBe('placeholder');
    vi.stubEnv('TZ', 'Europe/Paris');
    store.syncDay();
    expect(episodeDays()).toStrictEqual(['2027-01-03']);
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-20', 28));
    expect(calendar).toHaveBeenCalledTimes(4);
  });

  it('#191 discards a response settled in a different zone before the wake event', async () => {
    expect.assertions(5);
    vi.stubEnv('TZ', 'Europe/Paris');
    const store = useCalendarStore();
    await store.fetchCalendar();
    const held = Promise.withResolvers<(typeof movie)[]>();
    calendar.mockImplementation(async (_query, type) => (type === 'movies' ? held.promise : []));
    const refresh = store.fetchCalendar();
    await vi.advanceTimersByTimeAsync(1);
    vi.stubEnv('TZ', 'America/Los_Angeles');
    held.resolve([{ ...movie, released: '2027-01-02' }]);
    await expect(refresh).resolves.toBeFalsy();
    store.syncDay();
    calendar.mockRejectedValue(new Error('offline'));
    await expect(store.fetchCalendar()).rejects.toThrow('offline');
    expect(store.failed).toBe('reload');
    expect(dates(store.calendar.filter(row => row.id === 42))).toStrictEqual(['2026-12-27']);
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-20', 14));
  });

  it.each([
    { day: '2026-12-28', before: 9, after: 8, offsetsAfter: [8.25 * 145] },
    { day: '2026-12-26', before: 6, after: 6, offsetsAfter: [] },
  ])('#191 keeps $day and its offset when an airing replaces a placeholder', async ({ day, before, after, offsetsAfter }) => {
    expect.assertions(3);
    vi.stubEnv('TZ', 'Europe/Paris');
    const store = useCalendarStore();
    const event = { ...airing, first_aired: '2026-12-27T03:00:00Z' };
    calendar.mockImplementation(async (_query, type) => (type === 'shows' ? [event] : [movie]));
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(dayKey(store.calendar[before].date)).toBe(day);
      viewport.scrollTop = (before + 0.25) * 145;
      scrollTo.mockClear();
      visibility(true);
      vi.stubEnv('TZ', 'America/Los_Angeles');
      calendar.mockRejectedValue(new Error('offline'));
      visibility(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(dayKey(store.calendar[after].date)).toBe(day);
      expect(offsets()).toStrictEqual(offsetsAfter);
    } finally {
      wrapper.unmount();
    }
  });

  it('#191 changes the picker timestamp when only the local day changes', () => {
    expect.assertions(3);
    vi.setSystemTime(new Date('2026-12-29T02:30:00Z'));
    vi.stubEnv('TZ', 'Europe/Paris');
    const store = useReleasesStore();
    const before = store.center.getTime();
    expect(dayKey(store.center)).toBe('2026-12-29');
    vi.stubEnv('TZ', 'America/Los_Angeles');
    store.syncDay();
    expect(dayKey(store.center)).toBe('2026-12-28');
    expect(store.center.getTime()).not.toBe(before);
  });

  it('#191 updates Today while filtering without reading until the filter clears', async () => {
    expect.assertions(5);
    vi.stubEnv('TZ', 'Europe/Paris');
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      store.filter = 'Moonrise';
      visibility(true);
      vi.stubEnv('TZ', 'America/Los_Angeles');
      vi.setSystemTime(new Date(2026, 11, 28, 12));
      visibility(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(dayKey(store.center)).toBe('2026-12-28');
      expect(store.savedCenter).toBeUndefined();
      expect(dates(store.filteredCalendar)).toStrictEqual(['2026-12-27']);
      expect(calendar).toHaveBeenCalledTimes(2);
      store.filter = '';
      await vi.advanceTimersByTimeAsync(1);
      expect(calendar.mock.calls.slice(2).map(([query]) => query.start_date)).toStrictEqual(['2026-12-21', '2026-12-21']);
    } finally {
      wrapper.unmount();
    }
  });

  it('#191 can retry if the new zone skipped the first date of the previous interval', async () => {
    expect.assertions(4);
    vi.stubEnv('TZ', 'Europe/Paris');
    const store = useCalendarStore();
    store.clearState(new Date(2012, 0, 6), false);
    calendar.mockResolvedValue([]);
    await store.fetchCalendar();
    expect(dayKey(store.startCalendar)).toBe('2011-12-30');
    vi.stubEnv('TZ', 'Pacific/Apia');
    store.syncDay();
    expect(store.calendar).toHaveLength(0);
    await store.fetchCalendar();
    expect(store.failed).toBeUndefined();
    expect(store.calendar).toHaveLength(14);
  });

  describe.each(['calendar', 'releases'] as const)('local day in %s', route => {
    const setup = async () => {
      const events = useCalendarStore();
      const movies = useReleasesStore();
      await movies.restoreState();
      const store = route === 'calendar' ? events : movies;
      const view = route === 'calendar' ? CalendarComponent : ReleasesComponent;
      const rows = () => (route === 'calendar' ? events.calendar : movies.releases);
      const reads = () =>
        route === 'calendar'
          ? calendar.mock.calls.filter(([, type]) => type === 'movies').map(([q]) => q.start_date)
          : releases.mock.calls.map(([q]) => dayKey(q.from));
      const provider = route === 'calendar' ? calendar : releases;
      return { store, view, rows, reads, provider };
    };

    it.each(['midnight', 'resume', 'restore', 'activate'] as const)('advances once on %s and stops listening on unmount', async reason => {
      expect.assertions(7);
      vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 59));
      const { store, view, rows, reads } = await setup();
      const active = ref(true);
      const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (active.value ? h(view) : h('div')) }) });
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toStrictEqual(['2026-12-20']);
        if (reason === 'activate') active.value = false;
        if (reason === 'resume') visibility(true);
        await nextTick();
        if (reason === 'restore') vi.setSystemTime(new Date(2026, 11, 28, 8));
        else await vi.advanceTimersByTimeAsync(1100);
        const inactive = reason !== 'midnight';
        expect(reads()).toHaveLength(inactive ? 1 : 2);
        if (reason === 'restore') window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        if (reason === 'resume') visibility(false);
        if (reason === 'activate') active.value = true;
        await vi.advanceTimersByTimeAsync(20);
        expect(dayKey(store.center)).toBe('2026-12-28');
        expect(store.savedCenter).toBeUndefined();
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-21']);
        expect(dates(rows())).toStrictEqual(sequence('2026-12-21', 14));
      } finally {
        wrapper.unmount();
        vi.restoreAllMocks();
      }
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      await vi.advanceTimersByTimeAsync(86400000);
      expect(reads()).toHaveLength(2);
    });

    /** Reconnect while the previous request is still in flight. */
    const reconnect = () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    };

    it('#471 loads a window once when the first focus follows a hidden start', async () => {
      expect.assertions(3);
      const { view, reads, rows } = await setup();
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toHaveLength(0);
        hidden.mockReturnValue(false);
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(10);
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(10);
        expect(reads()).toStrictEqual(['2026-12-20']);
        expect(dates(rows())).toStrictEqual(sequence('2026-12-20', 14));
      } finally {
        wrapper.unmount();
      }
    });

    it('#471 advances once on focus after sleep without visibility events and respects a pinned day', async () => {
      expect.assertions(7);
      const { store, view, rows, reads } = await setup();
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1);
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toStrictEqual(['2026-12-20']);
        vi.setSystemTime(new Date(2026, 11, 28, 8));
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(10);
        expect(dayKey(store.center)).toBe('2026-12-28');
        expect(dates(rows())).toStrictEqual(sequence('2026-12-21', 14));
        store.clearState(new Date(2026, 11, 14), false);
        await vi.advanceTimersByTimeAsync(1);
        vi.setSystemTime(new Date(2026, 11, 29, 8));
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(10);
        expect(store.today).toBe('2026-12-29');
        expect(dayKey(store.center)).toBe('2026-12-14');
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-21', '2026-12-07']);
      } finally {
        wrapper.unmount();
      }
      vi.setSystemTime(new Date(2026, 11, 30, 8));
      window.dispatchEvent(new Event('focus'));
      expect(store.today).toBe('2026-12-29');
    });

    it('#471 recovers a failed window when focus reveals a missed online event', async () => {
      expect.assertions(4);
      const network = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const { store, view, reads, provider } = await setup();
      provider.mockRejectedValueOnce(new Error('offline'));
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(store.failed).toBe('reload');
        network.mockReturnValue(true);
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(10);
        expect(store.failed).toBeUndefined();
        expect(reads()).toHaveLength(2);
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(10);
        expect(reads()).toHaveLength(2);
      } finally {
        wrapper.unmount();
      }
    });

    it('recovers the failed day once after a visible reconnect', async () => {
      expect.assertions(6);
      const { store, view, rows, reads, provider } = await setup();
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1);
        visibility(true);
        window.dispatchEvent(new Event('offline'));
        vi.setSystemTime(new Date(2026, 11, 28, 8));
        provider.mockRejectedValueOnce(new Error('offline'));
        visibility(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(store.failed).toBe('reload');
        expect(dates(rows())).toStrictEqual(sequence('2026-12-20', 14));

        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(1);
        expect(store.failed).toBeUndefined();
        expect(dates(rows())).toStrictEqual(sequence('2026-12-21', 14));
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-21', '2026-12-21']);
        expect(store.loading).toBeFalsy();
      } finally {
        wrapper.unmount();
        vi.restoreAllMocks();
      }
    });

    it('retries an interrupted window once and leaves manual retry available on a second failure', async () => {
      expect.assertions(5);
      const { store, view, reads, provider } = await setup();
      const held = Promise.withResolvers<never>();
      provider.mockReturnValueOnce(held.promise);
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1);
        reconnect();
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toHaveLength(1);
        provider.mockRejectedValueOnce(new Error('still unavailable'));
        held.reject(new Error('disconnected'));
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-20']);
        expect(store.failed).toBe('reload');
        expect(store.loading).toBeFalsy();
        expect(wrapper.get('[role=alert] button').text()).toBe('Try again');
      } finally {
        wrapper.unmount();
      }
    });

    it('does not carry a reconnect into a later selection', async () => {
      expect.assertions(4);
      const { store, view, reads, provider } = await setup();
      const held = Promise.withResolvers<never>();
      provider.mockReturnValueOnce(held.promise);
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1);
        reconnect();
        await nextTick();
        provider.mockRejectedValueOnce(new Error('different date failed'));
        store.clearState(new Date(2026, 11, 14), false);
        await vi.advanceTimersByTimeAsync(1);
        held.reject(new Error('obsolete'));
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-07']);
        expect(store.failed).toBe('reload');
        await wrapper.get('[role=alert] button').trigger('click');
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-07', '2026-12-07']);
        expect(store.failed).toBeUndefined();
      } finally {
        wrapper.unmount();
      }
    });

    it('accepts a successful pending window without fetching it again', async () => {
      expect.assertions(3);
      const { store, view, reads, provider } = await setup();
      const held = Promise.withResolvers<unknown>();
      provider.mockReturnValueOnce(held.promise);
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1);
        reconnect();
        await nextTick();
        held.resolve(route === 'calendar' ? [] : page());
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toStrictEqual(['2026-12-20']);
        expect(store.loading).toBeFalsy();
        expect(store.failed).toBeUndefined();
      } finally {
        wrapper.unmount();
      }
    });

    it('keeps an explicit local day across midnight until returning to Today', async () => {
      expect.assertions(7);
      vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 59));
      const { store, view, reads, rows } = await setup();
      const chosen = new Date(2026, 11, 27);
      store.clearState(chosen, false);
      chosen.setDate(13);
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(1500);
        expect(dayKey(store.center)).toBe('2026-12-27');
        expect(store.today).toBe('2026-12-28');
        expect(reads()).toStrictEqual(['2026-12-20']);
        store.clearState(undefined, false);
        await vi.advanceTimersByTimeAsync(50);
        expect(dayKey(store.center)).toBe('2026-12-28');
        expect(dates(rows())).toStrictEqual(sequence('2026-12-21', 14));
        store.clearState(undefined, false);
        await vi.advanceTimersByTimeAsync(50);
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-21', '2026-12-21']);
        expect(offsets()).toStrictEqual([1015, 1015, 1015]);
      } finally {
        wrapper.unmount();
      }
    });

    it('discards a held edge that finishes after midnight and retries the new day', async () => {
      expect.assertions(7);
      vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 59));
      const { store, view, reads, rows } = await setup();
      const wrapper = mount(view);
      try {
        await vi.advanceTimersByTimeAsync(5);
        const previous = rows();
        const held = Promise.withResolvers<never>();
        const provider = route === 'calendar' ? calendar : releases;
        provider.mockReturnValueOnce(held.promise);
        const surface = wrapper.getComponent({ name: 'ListSurface' });
        surface.vm.$emit('onScrollTop');
        await vi.advanceTimersByTimeAsync(350);
        surface.vm.$emit('onPendingScroll', 'end');
        provider.mockRejectedValueOnce(new Error('offline'));
        await vi.advanceTimersByTimeAsync(1000);
        held.reject(new Error('late'));
        await nextTick();
        expect(store.failed).toBe('reload');
        expect(rows()).toBe(previous);
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-06', '2026-12-21']);
        expect(dayKey(store.center)).toBe('2026-12-28');
        await wrapper.get('button').trigger('click');
        await vi.advanceTimersByTimeAsync(5);
        expect(dates(rows())).toStrictEqual(sequence('2026-12-21', 14));
        expect(store.failed).toBeUndefined();
        expect(offsets()).toStrictEqual([1015, 1015]);
      } finally {
        wrapper.unmount();
      }
    });
  });

  describe('calendar filter position', () => {
    /** Each day shares a movie and episode ID. The 27th also has a later airing of that same episode. */
    const openCalendar = async () => {
      const days = sequence('2026-12-20', 14);
      const films = days.map(released => ({ ...movie, released }));
      const airings = days.map(day => ({
        first_aired: `${day}T10:00:00Z`,
        show: { title: 'Valley', ids: { trakt: 7 } },
        episode: { title: 'River', ids: { trakt: 42 }, season: 2, number: 1 },
      }));
      airings.push({ ...airings[7], first_aired: '2026-12-27T16:00:00Z' });
      calendar.mockImplementation(async (_query, type) => (type === 'movies' ? films : airings));
      const store = useCalendarStore();
      const wrapper = mount(CalendarComponent);
      await vi.advanceTimersByTimeAsync(1);
      scrollTo.mockClear();
      return { store, wrapper };
    };

    it.each([130, 145])('keeps the filtered airing and its offset at %i px even when the viewer scrolls before clearing', async size => {
      expect.assertions(4);
      sizes.itemSize = size;
      const { store, wrapper } = await openCalendar();
      try {
        viewport.scrollTop = 16.25 * size;
        store.filter = 'River';
        await nextTick();
        expect(viewport.scrollTop).toBe(8.25 * size);
        expect(store.filteredCalendar[8]?.date.toISOString()).toBe('2026-12-27T16:00:00.000Z');
        viewport.scrollTop = 7.5 * size;
        store.filter = '';
        await nextTick();
        expect(viewport.scrollTop).toBe(15.5 * size);
        expect(calendar).toHaveBeenCalledTimes(2);
      } finally {
        wrapper.unmount();
      }
    });

    it.each([0, 1])('keeps the filtered view when an older page adds %i matches after a scroll', async count => {
      expect.assertions(3);
      const { store, wrapper } = await openCalendar();
      const earlier = {
        first_aired: '2026-12-10T10:00:00Z',
        show: { title: 'Valley', ids: { trakt: 7 } },
        episode: { title: 'River', ids: { trakt: 41 }, season: 1, number: 1 },
      };
      const held = Promise.withResolvers<(typeof earlier)[]>();
      try {
        viewport.scrollTop = 0;
        calendar.mockReturnValueOnce(held.promise);
        wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onScrollTop');
        await vi.advanceTimersByTimeAsync(1);
        viewport.scrollTop = 16.25 * 145;
        store.filter = 'River';
        await nextTick();
        expect(viewport.scrollTop).toBe(8.25 * 145);
        viewport.scrollTop = 7.5 * 145;
        held.resolve([earlier].slice(0, count));
        await vi.advanceTimersByTimeAsync(1);
        expect(viewport.scrollTop).toBe((7.5 + count) * 145);
        expect(calendar).toHaveBeenCalledTimes(4);
      } finally {
        wrapper.unmount();
      }
    });

    it('restores the nearest day after filtering out the anchor', async () => {
      expect.assertions(2);
      const { store, wrapper } = await openCalendar();
      try {
        viewport.scrollTop = 15.5 * 145;
        store.filter = 'Moonrise';
        await nextTick();
        expect(viewport.scrollTop).toBe(7.5 * 145);
        expect(dayKey(store.filteredCalendar[7].date)).toBe('2026-12-27');
      } finally {
        wrapper.unmount();
      }
    });

    it('keeps the same airing when a prepend completes during a zero-match filter', async () => {
      expect.assertions(4);
      const { store, wrapper } = await openCalendar();
      const held = Promise.withResolvers<never[]>();
      try {
        viewport.scrollTop = 0;
        calendar.mockReturnValueOnce(held.promise);
        wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onScrollTop');
        await vi.advanceTimersByTimeAsync(1);
        viewport.scrollTop = 15.5 * 145;
        store.filter = 'no match';
        await nextTick();
        expect(store.filteredCalendar).toHaveLength(0);
        viewport.scrollTop = 0;
        held.resolve([]);
        await vi.advanceTimersByTimeAsync(1);
        attached.value = false;
        await nextTick();
        expect(store.filteredCalendar).toHaveLength(0);
        store.filter = '';
        await nextTick();
        attached.value = true;
        await nextTick();
        expect(store.filteredCalendar[29]?.date.toISOString()).toBe('2026-12-27T10:00:00.000Z');
        expect(viewport.scrollTop).toBe(29.5 * 145);
      } finally {
        wrapper.unmount();
      }
    });

    it('keeps the offset through no results and a remount', async () => {
      expect.assertions(3);
      const { store, wrapper } = await openCalendar();
      try {
        viewport.scrollTop = 15.5 * 145;
        store.filter = 'no match';
        await nextTick();
        expect(store.filteredCalendar).toHaveLength(0);
        attached.value = false;
        viewport.scrollTop = 0;
        await nextTick();
        store.filter = '';
        await nextTick();
        expect(scrollTo).not.toHaveBeenCalled();
        attached.value = true;
        await nextTick();
        expect(viewport.scrollTop).toBe(15.5 * 145);
      } finally {
        wrapper.unmount();
      }
    });
  });

  it.each(['before', 'same tick', 'during', 'again'] as const)('replays the final picked day once when filtering %s', async mode => {
    expect.assertions(6);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const previous = store.calendar;
      const held = Promise.withResolvers<never[]>();
      const reads = () => calendar.mock.calls.filter(([, type]) => type === 'movies').map(([q]) => q.start_date);
      if (mode === 'before' || mode === 'again') store.filter = 'no match';
      if (mode === 'during') {
        calendar.mockReturnValueOnce(held.promise);
        wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onScrollBottom');
        await vi.advanceTimersByTimeAsync(10);
        store.filter = 'Moonrise';
      }
      if (mode !== 'same tick') {
        store.clearState(new Date(2026, 11, 13), false);
        await nextTick();
      }
      store.clearState(new Date(2026, 11, 14), false);
      if (mode === 'same tick') store.filter = 'nothing';
      await nextTick();
      expect(store.calendar).toBe(previous);
      expect(reads()).toStrictEqual(mode === 'during' ? ['2026-12-20', '2027-01-03'] : ['2026-12-20']);
      scrollTo.mockClear();
      if (mode === 'again') calendar.mockReturnValueOnce(held.promise);
      store.filter = '';
      await vi.advanceTimersByTimeAsync(25);
      if (mode === 'again') {
        store.filter = 'no match';
        held.resolve([]);
        await vi.advanceTimersByTimeAsync(50);
        store.filter = '';
      } else held.resolve([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(dayKey(store.center)).toBe('2026-12-14');
      expect(reads().slice(mode === 'during' ? 2 : 1)).toStrictEqual(['2026-12-07']);
      expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-07', 14));
      expect(offsets().at(-1)).toBe(1015);
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps a failed selection until retry instead of reloading old dates on scroll', async () => {
    expect.assertions(6);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const previous = store.calendar;
      store.filter = 'Moonrise';
      store.clearState(new Date(2026, 11, 14), false);
      calendar.mockRejectedValueOnce(new Error('offline'));
      store.filter = '';
      await vi.advanceTimersByTimeAsync(1);
      expect(store.failed).toBe('reload');
      expect(store.calendar).toBe(previous);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      surface.vm.$emit('onScrollTop');
      surface.vm.$emit('onScrollBottom');
      await vi.advanceTimersByTimeAsync(5);
      expect(calendar).toHaveBeenCalledTimes(4);
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(5);
      expect(calendar.mock.calls.at(-1)?.[0].start_date).toBe('2026-12-07');
      expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-07', 14));
      expect(offsets()).toStrictEqual([1015, 1015]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    { latest: 'unchanged', expected: ['2026-12-06'], top: 0, offsetsAfter: [14 * 145] },
    { latest: 'end', expected: ['2027-01-03'], top: 1200, offsetsAfter: [] },
    { latest: undefined, expected: [], top: 700, offsetsAfter: [] },
  ] as const)(
    '#495 keeps the latest edge ($latest) across activity eviction with the center visible',
    async ({ latest, expected, top, offsetsAfter }) => {
      expect.assertions(4);
      const store = useCalendarStore();
      const wrapper = mount(CalendarComponent);
      try {
        await vi.advanceTimersByTimeAsync(1);
        const interrupted = Promise.withResolvers<never[]>();
        const replacement = Promise.withResolvers<never[]>();
        calendar.mockReturnValueOnce(interrupted.promise).mockResolvedValueOnce([movie]).mockReturnValueOnce(replacement.promise);
        visibility(true);
        visibility(false);
        await vi.advanceTimersByTimeAsync(400);
        const surface = wrapper.getComponent({ name: 'ListSurface' });
        viewport.scrollTop = 0;
        scrollTo.mockClear();
        surface.vm.$emit('onPendingScroll', 'start');
        activity.clearingCalendar = true;
        interrupted.resolve([]);
        await vi.advanceTimersByTimeAsync(10);
        activity.calendarRevision += 1;
        activity.clearingCalendar = false;
        await vi.advanceTimersByTimeAsync(400);
        expect(store.loading).toBeTruthy();
        viewport.scrollTop = top;
        if (latest !== 'unchanged') surface.vm.$emit('onPendingScroll', latest);
        replacement.resolve([]);
        await vi.advanceTimersByTimeAsync(500);
        expect(calendar.mock.calls.filter(([, type]) => type === 'movies').map(([query]) => query.start_date)).toStrictEqual([
          '2026-12-20',
          '2026-12-20',
          '2026-12-20',
          ...expected,
        ]);
        expect(offsets()).toStrictEqual(offsetsAfter);
        expect(store.loading).toBeFalsy();
      } finally {
        wrapper.unmount();
      }
    },
  );

  it('#495 does not extend stale dates after a failed refresh or replay the scroll on retry', async () => {
    expect.assertions(4);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const held = Promise.withResolvers<never[]>();
      calendar.mockReturnValueOnce(held.promise);
      visibility(true);
      visibility(false);
      await vi.advanceTimersByTimeAsync(400);
      wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onPendingScroll', 'end');
      held.reject(new Error('offline'));
      await vi.advanceTimersByTimeAsync(400);
      expect(store.failed).toBe('reload');
      expect(calendar).toHaveBeenCalledTimes(4);
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(400);
      expect(store.failed).toBeUndefined();
      expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-20', 14));
    } finally {
      wrapper.unmount();
    }
  });

  describe.each(['calendar', 'releases'] as const)('scroll demand in %s', route => {
    /** Observe one request per interval across the two different feed shapes. */
    async function mountWindow() {
      const events = useCalendarStore();
      const films = useReleasesStore();
      await films.restoreState();
      const store = route === 'calendar' ? events : films;
      const rows = () => (route === 'calendar' ? events.calendar : films.releases);
      const reads = () => {
        if (route === 'releases') return releases.mock.calls.map(([query]) => dayKey(query.from));
        return calendar.mock.calls.filter(([, type]) => type === 'movies').map(([query]) => query.start_date);
      };
      const wrapper = mount(route === 'calendar' ? CalendarComponent : ReleasesComponent);
      return { store, rows, reads, wrapper };
    }

    /** Hold one feed until the viewer finishes scrolling. */
    function holdNextRead() {
      const held = Promise.withResolvers<never[]>();
      if (route === 'calendar') calendar.mockReturnValueOnce(held.promise);
      else releases.mockReturnValueOnce(held.promise.then(() => page(1, 0, [])));
      return held;
    }

    it.each([
      { edge: 'start', additional: ['2026-12-06'], top: 0, expected: [14 * 145] },
      { edge: 'end', additional: ['2027-01-03'], top: 1200, expected: [] },
      { edge: undefined, additional: [], top: 400, expected: [] },
    ] as const)('#495 follows the last edge ($edge) reached during a same-day refresh', async ({ edge, additional, top, expected }) => {
      expect.assertions(5);
      const { wrapper, store, reads } = await mountWindow();
      try {
        await vi.advanceTimersByTimeAsync(1);
        visibility(true);
        const held = holdNextRead();
        visibility(false);
        await vi.advanceTimersByTimeAsync(400);
        scrollTo.mockClear();
        const surface = wrapper.getComponent({ name: 'ListSurface' });
        surface.vm.$emit('onPendingScroll', 'start');
        surface.vm.$emit('onPendingScroll', 'end');
        viewport.scrollTop = top;
        surface.vm.$emit('onPendingScroll', edge);
        expect(store.loading).toBeTruthy();
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-20']);
        held.resolve([]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(reads()).toStrictEqual(['2026-12-20', '2026-12-20', ...additional]);
        expect(store.loading).toBeFalsy();
        expect(offsets()).toStrictEqual(expected);
      } finally {
        wrapper.unmount();
      }
    });

    it.each([
      ['start', false, 145, 1200],
      ['end', false, 145, 1200],
      ['start', true, 145, 1200],
      ['end', true, 145, 1200],
      ['start', false, 130, 1108],
    ] as const)('follows a pending %s reversal exactly once after failure=%s at %i px per row', async (first, failed, size, bottom) => {
      expect.assertions(6);
      sizes.itemSize = size;
      const { wrapper, store, rows, reads } = await mountWindow();
      try {
        await vi.advanceTimersByTimeAsync(1);
        const held = holdNextRead();
        const surface = wrapper.getComponent({ name: 'ListSurface' });
        const other = first === 'start' ? 'end' : 'start';
        const near = first === 'start' ? '2026-12-06' : '2027-01-03';
        const far = first === 'start' ? '2027-01-03' : '2026-12-06';
        viewport.scrollTop = first === 'start' ? 0 : bottom;
        scrollTo.mockClear();
        surface.vm.$emit(first === 'start' ? 'onScrollTop' : 'onScrollBottom');
        await vi.advanceTimersByTimeAsync(400);
        viewport.scrollTop = first === 'start' ? bottom : 0;
        surface.vm.$emit('onPendingScroll', other);
        surface.vm.$emit('onPendingScroll', other);
        expect(reads()).toStrictEqual(['2026-12-20', near]);
        if (failed) held.reject(new Error('offline'));
        else held.resolve([]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(reads()).toStrictEqual(['2026-12-20', near, far]);
        expect(store.failed).toBe(failed ? first : undefined);
        expect(store.loading).toBeFalsy();
        expect(dates(rows())).toStrictEqual(sequence(failed && first === 'start' ? '2026-12-20' : '2026-12-06', failed ? 28 : 42));
        const firstOffset = first === 'start' ? [bottom + 14 * size] : [14 * size];
        expect(offsets()).toStrictEqual(failed && first === 'start' ? [] : firstOffset);
      } finally {
        wrapper.unmount();
      }
    });

    it('coalesces repeated direct requests even if the earlier page fails', async () => {
      expect.assertions(5);
      const events = useCalendarStore();
      const films = useReleasesStore();
      await films.restoreState();
      const load = route === 'calendar' ? events.fetchCalendar : films.fetchReleases;
      const store = route === 'calendar' ? events : films;
      const rows = () => (route === 'calendar' ? events.calendar : films.releases);
      await load();
      const held = Promise.withResolvers<never>();
      const provider = route === 'calendar' ? calendar : releases;
      provider.mockReturnValueOnce(held.promise);
      const attempted = Promise.allSettled([load('start'), load('end'), load('end'), load('start')]);
      held.reject(new Error('offline'));
      const results = await attempted;
      expect(results.map(r => r.status)).toStrictEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
      expect(store.failed).toBe('start');
      expect(provider).toHaveBeenCalledTimes(route === 'calendar' ? 6 : 3);
      expect(dates(rows())).toStrictEqual(sequence('2026-12-20', 28));
      await load('start');
      expect(dates(rows())).toStrictEqual(sequence('2026-12-06', 42));
    });
  });

  it.each(['away', 'same', 'detached', 'filter', 'cleared', 'profile', 'center'])('discards obsolete opposite demand on %s', async reason => {
    expect.assertions(2);
    const store = useCalendarStore();
    const active = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (active.value ? h(CalendarComponent) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      const held = Promise.withResolvers<never[]>();
      calendar.mockReturnValueOnce(held.promise);
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      viewport.scrollTop = 0;
      surface.vm.$emit('onScrollTop');
      await vi.advanceTimersByTimeAsync(400);
      surface.vm.$emit('onPendingScroll', 'end');
      if (reason === 'away') surface.vm.$emit('onPendingScroll');
      if (reason === 'same') surface.vm.$emit('onPendingScroll', 'start');
      if (reason === 'detached') active.value = false;
      if (reason === 'filter' || reason === 'cleared') store.filter = 'Moonrise';
      if (reason === 'cleared') {
        await nextTick();
        store.filter = '';
      }
      if (reason === 'profile') user.value = 'second';
      if (reason === 'center') store.clearState(new Date(2027, 1, 1), false);
      await nextTick();
      held.resolve([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(calendar.mock.calls.map(([q]) => q.start_date)).not.toContain('2027-01-03');
      expect(store.loading).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['filter', 'cleared', 'profile', 'center'] as const)('cancels the queued store boundary on %s', async reason => {
    expect.assertions(2);
    const store = useCalendarStore();
    await store.fetchCalendar();
    const held = Promise.withResolvers<never[]>();
    calendar.mockReturnValueOnce(held.promise);
    const work = Promise.all([store.fetchCalendar('end'), store.fetchCalendar('start')]);
    const changes = {
      cleared: () => {
        store.filter = 'Moonrise';
        store.filter = '';
      },
      filter: () => {
        store.filter = 'Moonrise';
      },
      profile: () => {
        user.value = 'another';
      },
      center: () => store.clearState(new Date(2027, 1, 1), false),
    };
    changes[reason]();
    held.resolve([]);
    await work;
    expect(calendar.mock.calls.map(([q]) => q.start_date)).toStrictEqual(['2026-12-20', '2026-12-20', '2027-01-03', '2027-01-03']);
    expect(store.loading).toBeFalsy();
  });

  it.each(['calendar', 'releases'] as const)('uses the rendered height for %s on a late mount, resize and repeat Today clicks', async route => {
    expect.assertions(5);
    await useReleasesStore().restoreState();
    attached.value = false;
    const wrapper = mount(route === 'calendar' ? CalendarComponent : ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(scrollTo).not.toHaveBeenCalled();
      sizes.itemSize = 130;
      attached.value = true;
      await nextTick();
      expect(offsets()).toStrictEqual([7 * 130]);
      viewport.scrollTop = 4.5 * 130;
      sizes.itemSize = 145;
      await nextTick();
      expect(viewport.scrollTop).toBe(4.5 * 145);
      sizes.itemSize = 130;
      await nextTick();
      expect(viewport.scrollTop).toBe(4.5 * 130);
      const button = wrapper.getComponent({ name: 'CenterControl' });
      button.vm.$emit('onClick');
      button.vm.$emit('onClick');
      expect(offsets().slice(-2)).toStrictEqual([7 * 130, 7 * 130]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['calendar', 'releases'] as const)('keeps the visible %s occurrence during a slow prepend and a width change', async route => {
    expect.assertions(4);
    const events = useCalendarStore();
    const films = useReleasesStore();
    await films.restoreState();
    const rows = () => (route === 'calendar' ? events.calendar : films.releases);
    const wrapper = mount(route === 'calendar' ? CalendarComponent : ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const held = Promise.withResolvers<never[]>();
      if (route === 'calendar') calendar.mockReturnValueOnce(held.promise);
      else releases.mockReturnValueOnce(held.promise.then(() => page(1, 0, [])));
      const before = rows();
      scrollTo.mockClear();
      viewport.scrollTop = 0;
      wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onScrollTop');
      await vi.advanceTimersByTimeAsync(400);
      expect(rows()).toBe(before);
      expect(scrollTo).not.toHaveBeenCalled();
      viewport.scrollTop = 2.5 * 145;
      sizes.itemSize = 130;
      await nextTick();
      held.resolve([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(rows()).toHaveLength(28);
      expect(offsets()).toStrictEqual([2.5 * 130, 16.5 * 130]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['onScrollTop', 'onScrollBottom'])('reports a slow failed %s once and never moves until a successful retry', async event => {
    expect.assertions(6);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const before = store.calendar;
      const held = Promise.withResolvers<never[]>();
      calendar.mockReturnValueOnce(held.promise);
      scrollTo.mockClear();
      viewport.scrollTop = 0;
      const surface = wrapper.getComponent({ name: 'ListSurface' });
      surface.vm.$emit(event);
      await vi.advanceTimersByTimeAsync(400);
      held.reject(new Error('offline'));
      await vi.advanceTimersByTimeAsync(2000);
      expect(wrapper.findAll('[role=alert]')).toHaveLength(1);
      expect(notify).not.toHaveBeenCalled();
      expect(store.calendar).toBe(before);
      expect(scrollTo).not.toHaveBeenCalled();
      surface.vm.$emit(event);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.calendar).toHaveLength(28);
      expect(offsets()).toStrictEqual(event === 'onScrollTop' ? [14 * 145] : []);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['calendar', 'releases'] as const)('restores a hidden %s prepend at the resized width only after reactivation', async route => {
    expect.assertions(3);
    await useReleasesStore().restoreState();
    const view = route === 'calendar' ? CalendarComponent : ReleasesComponent;
    const active = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (active.value ? h(view) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      const held = Promise.withResolvers<never[]>();
      if (route === 'calendar') calendar.mockReturnValueOnce(held.promise);
      else releases.mockReturnValueOnce(held.promise.then(() => page(1, 0, [])));
      scrollTo.mockClear();
      viewport.scrollTop = 0;
      wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onScrollTop');
      await vi.advanceTimersByTimeAsync(400);
      viewport.scrollTop = 2.5 * 145;
      viewport.dispatchEvent(new Event('scroll'));
      active.value = false;
      viewport.isConnected = false;
      viewport.scrollTop = 0;
      await nextTick();
      sizes.itemSize = 130;
      held.resolve([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(scrollTo).not.toHaveBeenCalled();
      active.value = true;
      viewport.isConnected = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(offsets()).toStrictEqual([16.5 * 130]);
      active.value = false;
      await nextTick();
      active.value = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(scrollTo).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['calendar', 'releases'] as const)('captures the %s position before the shorter list clamps its offset', async route => {
    expect.assertions(2);
    await useReleasesStore().restoreState();
    const wrapper = mount(route === 'calendar' ? CalendarComponent : ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      viewport.scrollTop = 9.5 * 145;
      sizes.itemSize = 130;
      viewport.scrollTop = Math.min(viewport.scrollTop, 14 * 130 + 68 - 640);
      await nextTick();
      expect(viewport.scrollTop).toBe(9.5 * 130);
      sizes.itemSize = 145;
      await nextTick();
      expect(viewport.scrollTop).toBe(9.5 * 145);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['unmount', 'deactivate', 'switch'])('does not apply the earlier page to a stale surface after %s', async mode => {
    expect.assertions(2);
    const active = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (active.value ? h(CalendarComponent) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      const held = Promise.withResolvers<never[]>();
      calendar.mockReturnValueOnce(held.promise);
      scrollTo.mockClear();
      viewport.scrollTop = 0;
      wrapper.getComponent({ name: 'ListSurface' }).vm.$emit('onScrollTop');
      await vi.advanceTimersByTimeAsync(400);
      expect(scrollTo).not.toHaveBeenCalled();
      if (mode === 'unmount') wrapper.unmount();
      if (mode === 'deactivate') active.value = false;
      if (mode === 'switch') user.value = 'next';
      await nextTick();
      held.resolve([]);
      await vi.advanceTimersByTimeAsync(400);
      expect(offsets()).toStrictEqual(mode === 'switch' ? [7 * 145] : []);
    } finally {
      if (mode !== 'unmount') wrapper.unmount();
    }
  });

  it.each(['calendar', 'releases'] as const)('restores the active %s after the profile loads', async route => {
    expect.assertions(5);
    const events = useCalendarStore();
    const films = useReleasesStore();
    await films.restoreState();
    const rows = () => (route === 'calendar' ? events.calendar : films.releases);
    const view = route === 'calendar' ? CalendarComponent : ReleasesComponent;
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => h(view) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(rows()).toHaveLength(14);
      expect(rows().some(row => row.id === 42)).toBeTruthy();
      isAuthenticated.value = false;
      user.value = 'second';
      await nextTick();
      expect(rows()).toHaveLength(0);
      calendar.mockResolvedValue([]);
      releases.mockResolvedValue(page(1, 0, []));
      isAuthenticated.value = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(rows()).toHaveLength(14);
      expect(rows().some(row => row.id === 42)).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it('loads the changed detail level when returning to the cached route', async () => {
    expect.assertions(4);
    const store = useCalendarStore();
    const active = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (active.value ? h(CalendarComponent) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(store.calendar).toHaveLength(14);
      active.value = false;
      await nextTick();
      store.extended = true;
      await nextTick();
      expect(calendar).toHaveBeenCalledTimes(2);
      active.value = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(store.calendar).toHaveLength(14);
      expect(calendar.mock.calls.at(-1)?.[0].extended).toBe('full');
    } finally {
      wrapper.unmount();
    }
  });

  it('ignores repeated selections and preserves committed release rows', async () => {
    expect.assertions(3);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    await store.fetchReleases('end');
    const before = store.releases;
    store.region = 'FR';
    const { releaseType } = store;
    store.releaseType = releaseType;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.releases).toBe(before);
    expect(store.releases).toHaveLength(28);
    expect(releases).toHaveBeenCalledTimes(2);
  });

  it('#461 reports a failed region picker refresh when the saved region still works', async () => {
    expect.assertions(4);
    const store = useReleasesStore();
    await store.restoreState();
    const error = new Error('offline');
    regions.mockRejectedValueOnce(error);
    await Promise.all([store.fetchRegions(), store.fetchReleases()]);
    expect(notify).toHaveBeenCalledExactlyOnceWith('Failed to fetch regions', error);
    expect(store.failed).toBeUndefined();
    expect(store.region).toBe('FR');
    expect(store.releases).toHaveLength(14);
  });

  it('bounds region discovery and recovers without a saved selection', async () => {
    expect.assertions(5);
    const store = useReleasesStore();
    const held = Promise.withResolvers<(typeof france)[]>();
    regions.mockReturnValueOnce(held.promise);
    const settled = Promise.all([store.fetchRegions(), store.fetchReleases()]);
    await vi.advanceTimersByTimeAsync(15001);
    await settled;
    expect(regions).toHaveBeenCalledTimes(1);
    expect(store.regionLoading).toBeFalsy();
    expect(store.loading).toBeFalsy();
    await store.fetchReleases();
    held.resolve([japan]);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.releases).toHaveLength(14);
    expect(releases.mock.calls[0][0].region).toBe('FR');
  });

  it('keeps private boundaries separate from the displayed dates', async () => {
    expect.assertions(2);
    const store = useCalendarStore();
    await store.fetchCalendar();
    store.endCalendar.setDate(6);
    await store.fetchCalendar('end');
    store.startCalendar.setDate(10);
    await store.fetchCalendar('start');
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-06', 42));
    expect(dayKey(store.endCalendar)).toBe('2027-01-17');
  });

  it('invalidates an earlier read when the restored range changes', async () => {
    expect.assertions(2);
    const store = useCalendarStore();
    const held = Promise.withResolvers<{ weeks: number }>();
    restore.mockReturnValueOnce(held.promise);
    const init = store.initCalendarStore();
    await store.fetchCalendar();
    held.resolve({ weeks: 2 });
    await init;
    await store.fetchCalendar();
    await store.fetchCalendar('end');
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-13', 56));
    expect(calendar.mock.calls.at(-1)?.[0].days).toBe(28);
  });

  it('keeps a newer activity invalidation while an older refresh finishes', async () => {
    expect.assertions(4);
    const store = useCalendarStore();
    await store.fetchCalendar();
    await store.fetchCalendar('end');
    const held = Promise.withResolvers<never[]>();
    calendar.mockReturnValueOnce(held.promise);
    const stale = store.fetchCalendar();
    evicted.calendar = true;
    await stale;
    expect(evicted.calendar).toBeTruthy();
    expect(store.calendar.some(row => row.id === 42)).toBeTruthy();
    calendar.mockResolvedValue([]);
    await store.fetchCalendar();
    held.resolve([]);
    expect(evicted.calendar).toBeFalsy();
    expect(store.calendar.some(row => row.id === 42)).toBeFalsy();
  });

  it('applies the newest of two activity changes during a mounted reload', async () => {
    expect.assertions(5);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const held = Promise.withResolvers<(typeof movie)[]>();
      calendar.mockResolvedValueOnce([]).mockReturnValueOnce(held.promise).mockResolvedValue([]);
      activity.calendarRevision += 1;
      evicted.calendar = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(store.loading).toBeTruthy();
      expect(evicted.calendar).toBeTruthy();
      activity.calendarRevision += 1;
      await vi.advanceTimersByTimeAsync(1);
      held.resolve([movie]);
      await vi.advanceTimersByTimeAsync(1);
      expect(evicted.calendar).toBeFalsy();
      expect(store.calendar.some(row => row.id === 42)).toBeFalsy();
      expect(calendar).toHaveBeenCalledTimes(6);
    } finally {
      wrapper.unmount();
    }
  });

  it('repopulates the final profile after two selections in one tick', async () => {
    expect.assertions(2);
    const store = useCalendarStore();
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      user.value = 'second';
      user.value = 'viewer';
      await vi.advanceTimersByTimeAsync(1);
      expect(store.calendar).toHaveLength(14);
      expect(store.calendar.some(row => row.id === 42)).toBeTruthy();
    } finally {
      wrapper.unmount();
    }
  });

  it('does not replace a window with a truncated first page', async () => {
    expect.assertions(2);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    const before = store.releases;
    releases.mockResolvedValueOnce({ data: [] });
    await expect(store.fetchReleases()).rejects.toThrow('Invalid release pagination');
    expect(store.releases).toBe(before);
  });

  it.each(['start', 'end'] as const)('refreshes both pages before extending the %s edge', async edge => {
    expect.assertions(6);
    const store = useCalendarStore();
    await store.fetchCalendar();
    await store.fetchCalendar(edge);
    const first = edge === 'start' ? '2026-12-06' : '2026-12-20';
    const second = edge === 'start' ? '2026-12-20' : '2027-01-03';
    calendar.mockClear();
    await store.fetchCalendar();
    expect(calendar.mock.calls.map(([q]) => q.start_date)).toStrictEqual([first, first, second, second]);
    expect(dates(store.calendar)).toStrictEqual(sequence(first, 28));
    await store.fetchCalendar(edge);
    const final = edge === 'start' ? '2026-11-22' : '2026-12-20';
    expect(dates(store.calendar)).toStrictEqual(sequence(final, 42));
    expect(dayKey(store.startCalendar)).toBe(final);
    expect(dayKey(store.endCalendar)).toBe(sequence(final, 43).at(-1));
    expect(store.calendar.filter(row => row.id === 42)).toHaveLength(1);
  });

  it.each(['shows', 'movies'])('does not replace any interval if %s fails on the last page', async feed => {
    expect.assertions(10);
    const store = useCalendarStore();
    await store.fetchCalendar();
    await store.fetchCalendar('end');
    const before = store.calendar;
    const held = Promise.withResolvers<never[]>();
    evicted.calendar = true;
    calendar.mockImplementation(async (q, type) => (q.start_date === '2027-01-03' && type === feed ? held.promise : []));
    const refreshing = store.fetchCalendar();
    await vi.advanceTimersByTimeAsync(300);
    expect(store.loading).toBeTruthy();
    expect(store.calendar).toBe(before);
    held.reject(new Error('offline'));
    await expect(refreshing).rejects.toThrow('offline');
    expect(store.calendar).toBe(before);
    expect(store.failed).toBe('reload');
    expect(evicted.calendar).toBeTruthy();
    calendar.mockResolvedValue([]);
    await store.fetchCalendar();
    expect(store.failed).toBeUndefined();
    expect(store.calendar.some(row => row.id === 42)).toBeFalsy();
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-20', 28));
    expect(evicted.calendar).toBeFalsy();
  });

  it.each(['start', 'end'] as const)('retries the same failed %s edge in Releases after the loading delay', async edge => {
    expect.assertions(8);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    const held = Promise.withResolvers<never>();
    releases.mockReturnValueOnce(held.promise);
    const next = store.fetchReleases(edge);
    await vi.advanceTimersByTimeAsync(301);
    expect(dayKey(store.startCalendar)).toBe('2026-12-20');
    expect(dayKey(store.endCalendar)).toBe('2027-01-03');
    held.reject(new Error('offline'));
    await expect(next).rejects.toThrow('offline');
    expect(store.failed).toBe(edge);
    expect(dates(store.releases)).toStrictEqual(sequence('2026-12-20', 14));
    await store.fetchReleases(edge);
    expect(releases.mock.calls[2]).toStrictEqual([...releases.mock.calls[1].slice(0, 2), { force: true }]);
    await store.fetchReleases();
    expect(store.failed).toBeUndefined();
    expect(dates(store.releases)).toStrictEqual(sequence(edge === 'start' ? '2026-12-06' : '2026-12-20', 28));
  });

  it.each(['profile', 'sign-out', 'clear'] as const)('clears rows and rejects delayed work after a %s change', async change => {
    expect.assertions(9);
    const store = useCalendarStore();
    const other = useReleasesStore();
    await other.restoreState();
    await store.fetchCalendar();
    await other.fetchReleases();
    const first = Promise.withResolvers<never[]>();
    const second = Promise.withResolvers<never>();
    calendar.mockReturnValueOnce(first.promise);
    releases.mockReturnValueOnce(second.promise);
    const old = Promise.all([store.fetchCalendar('end'), other.fetchReleases('start')]);
    await vi.advanceTimersByTimeAsync(300);
    store.filter = 'Moonrise';
    const reset = {
      profile: () => {
        user.value = 'second';
      },
      'sign-out': () => {
        isAuthenticated.value = false;
      },
      clear: () => {
        store.clearState();
        other.clearState();
      },
    };
    reset[change]();
    expect(store.filter).toBe('');
    expect(store.calendar).toHaveLength(0);
    expect(other.releases).toHaveLength(0);
    expect(store.loading).toBeFalsy();
    expect(other.loading).toBeFalsy();
    first.reject(new Error('late'));
    second.reject(new Error('late'));
    await old;
    expect(notify).not.toHaveBeenCalled();
    expect(store.failed).toBeUndefined();
    expect(other.failed).toBeUndefined();
    expect(store.calendar).toHaveLength(0);
  });

  it('ignores a late response and lets the replacement load immediately', async () => {
    expect.assertions(4);
    const store = useCalendarStore();
    const old = Promise.withResolvers<never[]>();
    calendar.mockReturnValueOnce(old.promise);
    const before = store.fetchCalendar();
    store.clearState(new Date(2027, 0, 20));
    const replacement = Promise.withResolvers<never[]>();
    calendar.mockReturnValueOnce(replacement.promise);
    const current = store.fetchCalendar();
    old.resolve([]);
    await before;
    expect(store.loading).toBeTruthy();
    expect(store.calendar).toHaveLength(0);
    replacement.resolve([]);
    await current;
    expect(dates(store.calendar)).toStrictEqual(sequence('2027-01-13', 14));
    expect(store.loading).toBeFalsy();
  });

  it('bounds an unresponsive refresh without replacing committed rows', async () => {
    expect.assertions(4);
    const store = useCalendarStore();
    await store.fetchCalendar();
    const held = Promise.withResolvers<never[]>();
    calendar.mockReturnValueOnce(held.promise);
    const before = store.calendar;
    const refresh = Promise.allSettled([store.fetchCalendar()]);
    await vi.advanceTimersByTimeAsync(30001);
    await expect(refresh).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }]);
    expect(store.loading).toBeFalsy();
    expect(store.calendar).toBe(before);
    held.resolve([]);
    await store.fetchCalendar();
    expect(store.failed).toBeUndefined();
  });

  it.each([
    page(1, 2, [film], 2),
    page(3, 2, [film], 2),
    page(2, 4, [film], 2),
    page(2, 0, [film], 2),
    page(2, 1.5, [film], 2),
    { data: [], pagination: {} },
  ])('rejects repeated or inconsistent release pagination %#', async broken => {
    expect.assertions(6);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    const before = store.releases;
    releases.mockClear();
    releases.mockResolvedValueOnce(page(1, 2, [film], 2)).mockResolvedValueOnce(broken);
    await expect(store.fetchReleases()).rejects.toThrow(/pagination/u);
    expect(releases.mock.calls.map(([, q]) => q.page)).toStrictEqual([1, 2]);
    expect(store.loading).toBeFalsy();
    expect(store.releases).toBe(before);
    releases.mockResolvedValueOnce(page(1, 2, [], 1)).mockResolvedValueOnce(page(2, 2, [film]));
    await store.fetchReleases();
    expect(releases.mock.calls.map(([, q]) => q.page)).toStrictEqual([1, 2, 1, 2]);
    expect(store.releases.some(row => row.id === 42)).toBeTruthy();
  });

  it.each([
    { reason: 'missing total', pages: [{ data: [], pagination: { page: 1, total_pages: 1 } }] },
    { reason: 'rows without pages', pages: [page(1, 0)] },
    { reason: 'multiple pages for zero results', pages: [page(1, 500, [])] },
    { reason: 'negative total', pages: [page(1, 2, [], -1)] },
    { reason: 'fractional total', pages: [page(1, 2, [], 1.5)] },
    { reason: 'extra rows', pages: [page(1, 2, [film], 0)] },
    { reason: 'changed total', pages: [page(1, 2, [film], 3), page(2, 2, [film], 2)] },
    { reason: 'missing last row', pages: [page(1, 2, [film], 2), page(2, 2, [], 2)] },
    { reason: 'only empty pages', pages: [page(1, 2, [], 2), page(2, 2, [], 2)] },
  ])('#265 preserves the last release window on $reason and retries from page one', async ({ pages }) => {
    expect.assertions(7);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    const before = store.releases;
    releases.mockClear();
    pages.forEach(response => releases.mockResolvedValueOnce(response));
    await expect(store.fetchReleases('start')).rejects.toThrow(/pagination/u);
    expect(store.releases).toBe(before);
    expect(store.loading).toBeFalsy();
    expect(store.failed).toBe('start');
    expect(releases).toHaveBeenCalledTimes(pages.length);
    releases.mockResolvedValueOnce(page(1, 2, [film], 2)).mockResolvedValueOnce(page(2, 2, [film], 2));
    await store.fetchReleases('start');
    expect(releases.mock.calls.slice(pages.length).map(([, query, options]) => [query.page, options.force])).toStrictEqual([
      [1, true],
      [2, true],
    ]);
    expect(dates(store.releases)).toStrictEqual(sequence('2026-12-06', 28));
  });

  it('#512 keeps the last calendar window on an unusable refresh until a confirmed empty retry', async () => {
    expect.assertions(7);
    const store = useCalendarStore();
    await store.fetchCalendar();
    const before = store.calendar;
    calendar.mockImplementation(async (_query, type) => (type === 'movies' ? [{ ...movie, released: '2026-02-31' }] : []));
    await expect(store.fetchCalendar()).rejects.toThrow('No valid calendar entries');
    expect(store.failed).toBe('reload');
    expect(store.calendar).toBe(before);
    calendar.mockResolvedValue([]);
    await store.fetchCalendar();
    expect(calendar.mock.calls.slice(-2).map(([query, type, , options]) => [query.start_date, type, options.force])).toStrictEqual([
      ['2026-12-20', 'shows', true],
      ['2026-12-20', 'movies', true],
    ]);
    expect(store.failed).toBeUndefined();
    expect(store.calendar.some(row => row.id === 42)).toBeFalsy();
    expect(dates(store.calendar)).toStrictEqual(sequence('2026-12-20', 14));
  });

  it.each([
    { zone: 'Europe/Paris', outside: '2026-12-19T22:59:59Z', inside: '2026-12-19T23:00:00Z' },
    { zone: 'America/Los_Angeles', outside: '2027-01-03T08:00:00Z', inside: '2027-01-03T07:59:59Z' },
  ])('#512 excludes extra UTC hours when checking a damaged response in $zone', async ({ zone, outside, inside }) => {
    expect.assertions(5);
    vi.stubEnv('TZ', zone);
    const store = useCalendarStore();
    await store.fetchCalendar();
    const before = store.calendar;
    const extra = { ...airing, first_aired: outside };
    const broken = { ...airing, first_aired: 'invalid' };
    calendar.mockImplementation(async (_query, type) => (type === 'shows' ? [extra, broken] : []));
    await expect(store.fetchCalendar()).rejects.toThrow('No valid calendar entries');
    expect(store.calendar).toBe(before);
    calendar.mockImplementation(async (_query, type) => (type === 'shows' ? [{ ...airing, first_aired: inside }, broken] : []));
    await store.fetchCalendar();
    expect(store.calendar.some(row => row.id === 8)).toBeTruthy();
    calendar.mockImplementation(async (_query, type) => (type === 'shows' ? [extra] : []));
    await store.fetchCalendar();
    expect(store.failed).toBeUndefined();
    expect(store.calendar.some(row => row.id === 8)).toBeFalsy();
  });

  it('#512 offers retry on first load and keeps a valid movie alongside a broken shows feed', async () => {
    expect.assertions(5);
    const store = useCalendarStore();
    const invalid = { ...airing, first_aired: 'invalid' };
    calendar.mockImplementation(async (_query, type) => (type === 'shows' ? [invalid] : []));
    const wrapper = mount(CalendarComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(store.calendar).toHaveLength(0);
      expect(store.failed).toBe('reload');
      calendar.mockImplementation(async (_query, type) => (type === 'shows' ? [invalid] : [movie]));
      await wrapper.get('[role=alert] button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(store.failed).toBeUndefined();
      expect(store.calendar.some(row => row.id === 42)).toBeTruthy();
      expect(offsets()).toStrictEqual([1015]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['start', 'end'] as const)('#512 retries the unchanged %s interval if every release is unusable', async edge => {
    expect.assertions(7);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    const before = store.releases;
    const invalid = page(1, 2, [{ ...film, release_date: '2026-02-31' }]);
    releases.mockResolvedValueOnce(invalid).mockResolvedValueOnce(page(2, 2, [], 1));
    await expect(store.fetchReleases(edge)).rejects.toThrow('No valid movie releases');
    expect(store.failed).toBe(edge);
    expect(store.releases).toBe(before);
    const released = edge === 'start' ? '2026-12-08' : '2027-01-04';
    releases.mockResolvedValueOnce(page(1, 2, invalid.data, 2)).mockResolvedValueOnce(page(2, 2, [{ ...film, id: 43, release_date: released }], 2));
    await store.fetchReleases(edge);
    expect(releases.mock.calls.slice(3)).toStrictEqual(
      releases.mock.calls.slice(1, 3).map(([query, pagination]) => [query, pagination, { force: true }]),
    );
    expect(store.failed).toBeUndefined();
    expect(store.releases.find(row => row.id === 43)?.date).toStrictEqual(new Date(released));
    expect(dates(store.releases)).toStrictEqual(sequence(edge === 'start' ? '2026-12-06' : '2026-12-20', 28));
  });

  it('retries malformed pages at each end independently', async () => {
    expect.assertions(5);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchReleases();
    releases.mockClear();
    releases.mockImplementation(async (_range, _page, options) => (options.force ? page(1, 1, []) : page(1, 2, [], 2)));
    await expect(store.fetchReleases('end')).rejects.toThrow('Invalid release pagination');
    await expect(store.fetchReleases('start')).rejects.toThrow('Invalid release pagination');
    await store.fetchReleases('end');
    await store.fetchReleases('start');
    expect(releases.mock.calls.map(([, p, options]) => [p.page, options.force])).toStrictEqual([
      [1, false],
      [2, false],
      [1, false],
      [2, false],
      [1, true],
      [1, true],
    ]);
    expect(dates(store.releases)).toStrictEqual(sequence('2026-12-06', 42));
    expect(store.failed).toBeUndefined();
  });

  it.each([
    { filter: 'region', itemSize: 130, offset: 910, region: 'JP', release: TmdbMovieReleaseType.Theatrical },
    { filter: 'type', itemSize: 145, offset: 1015, region: 'FR', release: TmdbMovieReleaseType.Digital },
  ])('#510 shows the picked day once the new $filter has loaded', async ({ itemSize, offset, region, release }) => {
    expect.assertions(6);
    sizes.itemSize = itemSize;
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchRegions();
    const picked = new Date(2026, 11, 14);
    store.clearState(picked, false);
    const result = page(1, 1, [{ ...film, release_date: '2026-12-14' }]);
    releases.mockResolvedValue(result);
    const held = Promise.withResolvers<ReturnType<typeof page>>();
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      scrollTo.mockClear();
      viewport.scrollTop = 0;
      releases.mockReturnValueOnce(held.promise);
      store.region = region;
      store.releaseType = release;
      await vi.advanceTimersByTimeAsync(400);
      expect(store.loading).toBeTruthy();
      expect(offsets()).toStrictEqual([]);
      held.resolve(result);
      await vi.advanceTimersByTimeAsync(1);
      expect(releases).toHaveBeenCalledTimes(2);
      expect(releases.mock.calls[1][0]).toMatchObject({ region, release: [release], from: new Date(2026, 11, 7) });
      expect(store.savedCenter).toStrictEqual(picked);
      expect(offsets()).toStrictEqual([offset]);
    } finally {
      held.resolve(result);
      wrapper.unmount();
    }
  });

  it('#510 returns to Today after retrying a failed release type change without pinning the date', async () => {
    expect.assertions(6);
    const store = useReleasesStore();
    await store.restoreState();
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      scrollTo.mockClear();
      releases.mockRejectedValueOnce(new Error('offline'));
      store.releaseType = TmdbMovieReleaseType.Digital;
      await vi.advanceTimersByTimeAsync(1);
      expect(store.failed).toBe('reload');
      expect(offsets()).toStrictEqual([]);
      await wrapper.get('[role=alert] button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(store.failed).toBeUndefined();
      expect(store.savedCenter).toBeUndefined();
      expect(releases).toHaveBeenCalledTimes(3);
      expect(offsets()).toStrictEqual([1015]);
    } finally {
      wrapper.unmount();
    }
  });

  it('#510 loads only the latest release filters when the cached route returns', async () => {
    expect.assertions(4);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchRegions();
    const active = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (active.value ? h(ReleasesComponent) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      active.value = false;
      await nextTick();
      scrollTo.mockClear();
      store.region = 'JP';
      store.releaseType = TmdbMovieReleaseType.Digital;
      await vi.advanceTimersByTimeAsync(1);
      expect(releases).toHaveBeenCalledTimes(1);
      active.value = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(releases).toHaveBeenCalledTimes(2);
      expect(releases.mock.calls[1][0]).toMatchObject({ region: 'JP', release: [TmdbMovieReleaseType.Digital] });
      expect(offsets()).toStrictEqual([1015]);
    } finally {
      wrapper.unmount();
    }
  });

  it('prevents a held page from loading the next region or finishing the old region', async () => {
    expect.assertions(5);
    const store = useReleasesStore();
    await store.restoreState();
    await store.fetchRegions();
    const held = Promise.withResolvers<ReturnType<typeof page>>();
    releases
      .mockResolvedValueOnce(page(1, 3, [film], 3))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(page(1, 0, []));
    const wrapper = mount(ReleasesComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      store.region = 'JP';
      await vi.advanceTimersByTimeAsync(1);
      held.resolve(page(2, 3, [film], 3));
      await vi.advanceTimersByTimeAsync(1);
      expect(releases.mock.calls.map(([q, p]) => [q.region, p.page])).toStrictEqual([
        ['FR', 1],
        ['FR', 2],
        ['JP', 1],
      ]);
      expect(store.releases.some(row => row.id === 42)).toBeFalsy();
      expect(store.releases).toHaveLength(14);
      expect(store.loading).toBeFalsy();
      expect(offsets()).toStrictEqual([1015]);
    } finally {
      held.resolve(page(2, 3, [film], 3));
      wrapper.unmount();
    }
  });
});
