import { getIntlRegion, getNavigatorRegion } from '@dvcol/common-utils/common/intl';
import {
  type TmdbConfigurationCounty,
  TmdbMovieReleaseType,
  type TmdbMovieReleaseTypes,
  type TmdbMovieShort,
  type TmdbPaginatedData,
} from '@dvcol/tmdb-http-client/models';
import { defineStore, storeToRefs } from 'pinia';

import { computed, ref, watch, onScopeDispose } from 'vue';

import type { CalendarItem } from '~/stores/composable/use-calendar';

import { dayKey, releaseDay, validCenter, validWeeks } from '~/models/calendar-day.model';
import { ListScrollItemType } from '~/models/list-scroll.model';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useCalendarWindow, type CalendarDirection } from '~/stores/composable/use-calendar-window';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const validRegion = (value: unknown): value is TmdbConfigurationCounty =>
  !!value &&
  typeof value === 'object' &&
  'iso_3166_1' in value &&
  typeof value.iso_3166_1 === 'string' &&
  /^[A-Z]{2}$/u.test(value.iso_3166_1) &&
  (!('english_name' in value) || typeof value.english_name === 'string') &&
  (!('native_name' in value) || typeof value.native_name === 'string');

const ReleasesStoreConstants = {
  Store: 'data.releases',
} as const;

type ReleaseState = {
  date?: number;
  weeks: number;
  center?: number;
  centerDay?: string;
  region?: TmdbConfigurationCounty;
  releaseType: TmdbMovieReleaseTypes;
};

const parseData = ({
  payload,
  startDate,
  endDate,
}: {
  payload: TmdbPaginatedData<TmdbMovieShort>;
  startDate: Date;
  endDate: Date;
}): CalendarItem[] => {
  const entries: CalendarItem[] = [];
  payload.data.forEach(movie => {
    const released = releaseDay(movie?.release_date);
    if (!released || !Number.isSafeInteger(movie.id) || movie.id < 1) return;
    // A re-release may carry the original premiere date outside the queried range.
    const date = new Date(Math.max(startDate.getTime(), Math.min(endDate.getTime(), released.getTime())));
    const entry = {
      ...movie,
      date,
      // A regional re-release keeps its displayed day across time zone changes.
      released: dayKey(date),
      type: ListScrollItemType.Movie,
      title: movie.title,
      content: movie.overview,
      getPosterQuery: () => ({
        type: ListScrollItemType.Movie,
        id: movie.id,
      }),
      tags: [],
    };
    entries.push(entry);
  });
  const skipped = payload.data.length - entries.length;
  if (skipped) Logger.warn('Skipped invalid movie releases', { count: skipped });
  return entries;
};

export const useReleasesStore = defineStore(ReleasesStoreConstants.Store, () => {
  const weeks = ref(1);

  const regionLoading = ref(true);
  // A navbar refresh is optional when a validated region is already available.
  const regionRequest = ref<'pending' | 'retrying' | 'failed'>();
  let retryRegions = false;
  const lifetime = new AbortController();
  onScopeDispose(() => lifetime.abort());
  let discovering: Promise<void> | undefined;
  const regions = ref<TmdbConfigurationCounty[]>([]);
  const region = ref<TmdbConfigurationCounty | undefined>();
  const releaseType = ref<TmdbMovieReleaseTypes>(TmdbMovieReleaseType.Theatrical);

  const coverage = useCalendarWindow({
    source: 'releases',
    weeks,
    read: async ({ startDate, endDate }, signal, retry) => {
      const query = { from: startDate, to: endDate, region: region.value?.iso_3166_1, release: [releaseType.value] };
      const entries: CalendarItem[] = [];
      let receivedRows = 0;
      let totalPages = 1;
      let totalResults = 0;
      for (let page = 1; page <= totalPages; page += 1) {
        // eslint-disable-next-line no-await-in-loop -- validate each page before requesting its successor
        const payload = await TraktService.releases.movie(query, { page }, { force: retry });
        if (signal.aborted) throw new DOMException('Releases cancelled', 'AbortError');
        const { page: received, total_pages: pages, total_results: results } = payload.pagination ?? {};
        if (received !== page || pages === undefined || !Number.isSafeInteger(pages) || pages < 0 || pages > 500) {
          throw new Error('Invalid release pagination');
        }
        // TMDB counts raw rows, including duplicates and movies with unusable dates.
        receivedRows += payload.data.length;
        if (results === undefined || !Number.isSafeInteger(results) || results < receivedRows) throw new Error('Invalid release pagination');
        if ((pages === 0 && results !== 0) || (pages > 1 && results === 0)) throw new Error('Invalid release pagination');
        if (page > 1 && (totalPages !== pages || totalResults !== results)) throw new Error('Release pagination changed');
        totalPages = pages;
        totalResults = results;
        entries.push(...parseData({ payload, startDate, endDate }));
      }
      if (receivedRows !== totalResults) throw new Error('Incomplete release pagination');
      // A later page may still contain valid releases for this interval.
      if (receivedRows && !entries.length) throw new TypeError('No valid movie releases');
      return entries;
    },
  });
  const { center, savedCenter, today, syncDay, replacing } = coverage;
  const { items: releases, startCalendar, endCalendar } = coverage;
  const loadingRegion = computed(() => regionRequest.value === 'pending' || regionRequest.value === 'retrying');
  const loading = computed(() => loadingRegion.value || coverage.loading.value);
  const progress = computed(() => (loadingRegion.value ? 'reload' : coverage.progress.value));
  const failed = computed(() => {
    if (regionRequest.value === 'failed' || regionRequest.value === 'retrying') return 'reload';
    return coverage.failed.value;
  });
  watch(
    center,
    () => {
      regionRequest.value = undefined;
    },
    { flush: 'sync' },
  );
  const reset = () => {
    regionRequest.value = undefined;
    coverage.reset();
  };

  const saveState = async () =>
    storage.local.set<ReleaseState>(ReleasesStoreConstants.Store, {
      center: savedCenter.value?.getTime(),
      centerDay: savedCenter.value && dayKey(savedCenter.value),
      weeks: weeks.value,
      region: region.value,
      releaseType: releaseType.value,
    });

  const clearState = (date?: Date, save = true) => {
    if (date && !validCenter(date, weeks.value)) return;
    if (!date) reset();
    coverage.select(date);
    if (!save) return;
    saveState().catch(e => Logger.error('Failed to save calendar state', e));
  };

  const restoreState = async () => {
    const { signal } = coverage;
    const restored = await storage.local.get<ReleaseState>(ReleasesStoreConstants.Store);
    if (signal.aborted) return;
    reset();

    if (restored && validWeeks(restored.weeks)) {
      weeks.value = restored.weeks;
    }
    region.value = validRegion(restored?.region) ? restored.region : undefined;
    if (restored?.releaseType) releaseType.value = restored.releaseType;
    // Older versions only saved an instant. Preserve it for rollback.
    if (typeof restored?.center === 'number') clearState(releaseDay(restored.centerDay) ?? new Date(restored.center), false);
  };

  const getLocaleRegion = () => {
    const locale = getIntlRegion() || getNavigatorRegion();
    if (!regions.value?.length) return;
    if (locale) return regions.value.find(r => r.iso_3166_1 === locale) ?? regions.value[0];
    return regions.value[0];
  };

  /** Both the navbar and the view can request regions on first mount. */
  const fetchRegions = () => {
    if (discovering) return discovering;
    regionLoading.value = true;
    discovering = readWithDeadline(() => TraktService.providers.regions({ force: retryRegions }), lifetime.signal, 15000)
      .then(data => {
        if (lifetime.signal.aborted) return;
        if (!Array.isArray(data) || !data.length || !data.every(validRegion)) throw new Error('Invalid release regions');
        retryRegions = false;
        regions.value = data;
        if (!region.value) region.value = getLocaleRegion();
      })
      .catch(error => {
        if (lifetime.signal.aborted) return;
        retryRegions = true;
        Logger.error('Failed to fetch regions');
        // A required lookup already has a retry in the view. A picker refresh can fail independently.
        if (!regionRequest.value) NotificationService.error('Failed to fetch regions', error);
      })
      .finally(() => {
        regionLoading.value = false;
        discovering = undefined;
      });
    return discovering;
  };

  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  watch(user, () => clearState(), { flush: 'sync' });
  watch(
    isAuthenticated,
    active => {
      if (!active) {
        reset();
      }
    },
    { flush: 'sync' },
  );
  const fetchReleases = async (mode: CalendarDirection = 'reload') => {
    syncDay();
    if (loadingRegion.value) return false;
    const { signal } = coverage;
    if (!region.value) {
      // Keep the failed action mounted through region discovery and the first page it unlocks.
      regionRequest.value = regionRequest.value === 'failed' ? 'retrying' : 'pending';
      await fetchRegions();
      if (signal.aborted) return false;
    }
    if (!region.value) {
      regionRequest.value = 'failed';
      return false;
    }
    try {
      return !!(await coverage.fetchWindow(mode)) && !signal.aborted;
    } finally {
      if (!signal.aborted) regionRequest.value = undefined;
    }
  };

  /** A changed region or release type replaces the window without discarding the picked day. */
  function updateSelection() {
    reset();
    coverage.reselect();
    saveState().catch(error => Logger.error('Failed to save release settings', error));
  }

  const initReleasesStore = async () => {
    await restoreState();
  };

  return {
    clearState,
    saveState,
    restoreState,
    loading,
    progress,
    failed,
    releases,
    startCalendar,
    endCalendar,
    fetchReleases,
    fetchRegions,
    center,
    savedCenter,
    today,
    syncDay,
    replacing,
    regionLoading,
    regions,
    region: computed<string | undefined>({
      get: () => region.value?.iso_3166_1,
      set: (value?: string) => {
        if (value && value === region.value?.iso_3166_1) return;
        const next = regions.value?.find(r => r.iso_3166_1 === value) ?? getLocaleRegion();
        if (!next || next.iso_3166_1 === region.value?.iso_3166_1) return;
        region.value = next;
        updateSelection();
      },
    }),
    releaseType: computed({
      get: () => releaseType.value,
      set: (value: TmdbMovieReleaseTypes) => {
        if (releaseType.value === value) return;
        releaseType.value = value;
        updateSelection();
      },
    }),
    initReleasesStore,
  };
});

export const useReleasesStoreRefs = () => storeToRefs(useReleasesStore());
