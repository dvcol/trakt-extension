import { defineStore, storeToRefs } from 'pinia';
import { computed, ref, watch } from 'vue';

import type { CalendarReadOptions } from '~/services/trakt/calendar-cache';

import { dayKey, localCalendarWindow, releaseDay, validCenter, validWeeks } from '~/models/calendar-day.model';
import { parseCalendar, type CalendarQuery, type CalendarEvent } from '~/models/calendar.model';
import { Logger } from '~/services/logger.service';
import { TraktService } from '~/services/trakt.service';
import { useCalendarWindow, type CalendarDirection } from '~/stores/composable/use-calendar-window';
import { useActivityStore } from '~/stores/data/activity.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { useSearchFilter } from '~/utils/store.utils';

const CalendarStoreConstants = {
  Store: 'data.calendar',
} as const;

type CalendarState = {
  center?: number;
  centerDay?: string;
  weeks: number;
  extended?: boolean;
};

export const fetchCalendarData = async (query: CalendarQuery, options: CalendarReadOptions = {}): Promise<CalendarEvent[]> => {
  const [shows, movies] = await Promise.all([
    TraktService.calendar(query, 'shows', undefined, options),
    TraktService.calendar(query, 'movies', undefined, options),
  ]);
  const { items, skipped } = parseCalendar(shows, movies);
  if (skipped) {
    Logger.warn('Skipped invalid calendar entries', { count: skipped });
    // An airing in the extra UTC hours cannot rescue a damaged local interval.
    const { first, end } = localCalendarWindow(query.start_date, query.days);
    if (!items.some(({ date }) => date >= first && date < end)) throw new TypeError('No valid calendar entries');
  }
  return items;
};

export const useCalendarStore = defineStore(CalendarStoreConstants.Store, () => {
  const extended = ref(false);

  const weeks = ref(1);

  const filter = ref('');
  const filterReset = ref(0);
  const resetFilter = () => {
    filter.value = '';
    // A pending edit may not have reached the store yet, even if the filter is empty.
    filterReset.value += 1;
  };
  const coverage = useCalendarWindow({
    source: 'calendar',
    canRead: () => !filter.value,
    weeks,
    read: ({ startDate, days, revision }, _signal, retry) => {
      const query: CalendarQuery = { start_date: dayKey(startDate), days };
      if (extended.value) query.extended = 'full';
      return fetchCalendarData(query, { force: retry, revision });
    },
  });
  const { center, savedCenter, today, syncDay, replacing } = coverage;
  const { items: calendar, startCalendar, endCalendar, failed } = coverage;

  const saveState = async () => {
    return storage.local.set<CalendarState>(CalendarStoreConstants.Store, {
      center: savedCenter.value?.getTime(),
      centerDay: savedCenter.value && dayKey(savedCenter.value),
      weeks: weeks.value,
      extended: extended.value,
    });
  };

  const clearState = (date?: Date, save = true) => {
    if (date && !validCenter(date, weeks.value)) return;
    if (!date) {
      coverage.reset();
      resetFilter();
    }
    coverage.select(date);
    if (!save) return;
    saveState().catch(e => Logger.error('Failed to save calendar state', e));
  };

  const restoreState = async () => {
    const { signal } = coverage;
    const restored = await storage.local.get<CalendarState>(CalendarStoreConstants.Store);
    if (signal.aborted) return;
    coverage.reset();

    if (restored && validWeeks(restored.weeks)) {
      weeks.value = restored.weeks;
    }
    if (restored?.extended) extended.value = restored.extended;
    // Older versions only saved an instant. Preserve it for rollback.
    if (typeof restored?.center === 'number') clearState(releaseDay(restored.centerDay) ?? new Date(restored.center), false);
  };

  const { isAuthenticated, user } = useAuthSettingsStoreRefs();
  const activity = useActivityStore();
  const { evicted } = activity;
  const waitingForActivity = computed(() => activity.clearingCalendar && evicted.calendar);
  const loading = computed(() => waitingForActivity.value || coverage.loading.value);
  const progress = computed(() => (evicted.calendar && loading.value ? 'reload' : coverage.progress.value));
  const invalidation = computed(() => (evicted.calendar && !activity.clearingCalendar ? activity.calendarRevision + 1 : 0));
  watch(
    () => activity.clearingCalendar,
    clearing => {
      if (!clearing || !coverage.loading.value) return;
      coverage.cancel();
      // Even if the poll fails, a cancelled read still needs a replacement.
      evicted.calendar = true;
    },
    { flush: 'sync' },
  );
  // Detach private data even while the route is inactive or its view is unmounted.
  watch(user, () => clearState(), { flush: 'sync' });
  watch(
    isAuthenticated,
    active => {
      if (active) return;
      resetFilter();
      coverage.reset();
    },
    { flush: 'sync' },
  );

  // A refresh that started before the activity signal cannot acknowledge the newer data.
  watch(
    invalidation,
    dirty => {
      if (dirty) coverage.cancel();
    },
    { flush: 'sync' },
  );

  const fetchCalendar = async (mode: CalendarDirection = 'reload') => {
    syncDay();
    if (!isAuthenticated.value || filter.value) return false;
    if (activity.clearingCalendar) {
      evicted.calendar = true;
      return false;
    }
    const { signal } = coverage;
    if (!(await coverage.fetchWindow(mode)) || signal.aborted) return false;
    if (mode === 'reload') evicted.calendar = false;
    return true;
  };

  const filteredCalendar = useSearchFilter(calendar, filter, 'date');

  const initCalendarStore = async () => {
    await restoreState();
  };

  return {
    initCalendarStore,
    fetchCalendar,
    clearState,
    loading,
    progress,
    failed,
    invalidation,
    waitingForActivity,
    calendar,
    center,
    savedCenter,
    today,
    syncDay,
    replacing,
    startCalendar,
    endCalendar,
    filter,
    filterReset,
    filteredCalendar,
    extended: computed({
      get: () => extended.value,
      set: (value: boolean) => {
        if (extended.value === value) return;
        extended.value = value;
        coverage.reset();
        evicted.calendar = true;
        saveState().catch(e => Logger.error('Failed to save calendar extended state', e));
      },
    }),
  };
});

export const useCalendarStoreRefs = () => storeToRefs(useCalendarStore());
