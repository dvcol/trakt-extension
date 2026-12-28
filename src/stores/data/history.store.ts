import { TraktApiExtended } from '@dvcol/trakt-http-client/models';

import { defineStore, storeToRefs } from 'pinia';
import { computed, reactive, ref, shallowRef, watch } from 'vue';

import type { TraktHistory, TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';

import type { HistoryDays, HistoryRange, HistoryTimes, SavedHistoryRange } from '~/models/history-range.model';
import type { StorePagination } from '~/models/pagination.model';
import type { ErrorDictionary } from '~/utils/retry.utils';

import { dayRange, exactRange, restoreRange } from '~/models/history-range.model';
import { PageSize } from '~/models/page-size.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useActivityStore } from '~/stores/data/activity.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { debounceLoading, useBelowThreshold, useLoadingPlaceholder, useSearchFilter } from '~/utils/store.utils';
import { clearProxy } from '~/utils/vue.utils';

type IdDictionary = Record<string, TraktHistory>;

type HistoryDictionary = {
  movie?: IdDictionary;
  episode?: IdDictionary;
};

const HistoryStoreConstants = {
  Store: 'data.history',
} as const;

type HistoryState = SavedHistoryRange & {
  pageSize: number;
  extended: boolean;
  init: boolean;
};

export const useHistoryStore = defineStore(HistoryStoreConstants.Store, () => {
  const firstLoad = ref(true);
  const loading = ref(true);
  const pageSize = ref(PageSize.p100);
  const history = ref<TraktHistory[]>([]);
  const historyDictionary = reactive<HistoryDictionary>({});
  const pagination = ref<StorePagination>({});
  const extended = ref(false);
  const init = ref(false);

  const searchHistory = ref('');

  const range = shallowRef<HistoryRange>();
  const historyStart = computed(() => range.value?.start);
  const historyEnd = computed(() => range.value?.end);

  const threshold = ref(4);

  const historyErrors = reactive<ErrorDictionary>({});
  ErrorService.registerDictionary('history', historyErrors);

  const saveState = async () =>
    storage.local.set<HistoryState>(HistoryStoreConstants.Store, {
      pageSize: pageSize.value,
      historyDays: range.value?.days ?? (historyStart.value || historyEnd.value ? 'instant' : undefined),
      historyStart: historyStart.value?.getTime(),
      historyEnd: historyEnd.value?.getTime(),
      extended: extended.value,
      init: init.value,
    });

  const restoreState = async () => {
    const restored = await storage.local.get<HistoryState>(HistoryStoreConstants.Store);

    if (restored?.pageSize !== undefined) pageSize.value = restored.pageSize;
    range.value = restoreRange(restored);
    if (restored?.extended) extended.value = restored.extended;
    if (restored?.init) init.value = restored.init;
  };

  const clearState = () => {
    history.value = [];
    pagination.value = {};
    searchHistory.value = '';
    range.value = undefined;
    clearProxy(historyErrors);
    clearProxy(historyDictionary);
  };

  const belowThreshold = useBelowThreshold(threshold, pagination);
  const loadingPlaceholder = useLoadingPlaceholder<TraktHistory>(pageSize);
  const filteredHistory = useSearchFilter(history, searchHistory, 'watched_at');

  const { isAuthenticated } = useAuthSettingsStoreRefs();
  const { evicted } = useActivityStore();
  const fetchHistory = async (options: HistoryTimes & { page?: number; limit?: number } = {}) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch history, user is not authenticated');
      return;
    }
    if (!firstLoad.value && loading.value) {
      Logger.warn('Already fetching history');
      return;
    }
    let { page } = options;
    const { limit = pageSize.value } = options;
    if (range.value?.days) {
      const current = dayRange(range.value.days);
      if (current?.start?.getTime() !== historyStart.value?.getTime() || current?.end?.getTime() !== historyEnd.value?.getTime()) {
        range.value = current;
        page = undefined;
      }
    }
    const times = exactRange({ start: options.start ?? historyStart.value, end: options.end ?? historyEnd.value });
    if (!times) return;
    const { start, end } = times;
    if (firstLoad.value) firstLoad.value = false;

    Logger.debug('Fetching History', { page, limit, start, end });
    loading.value = true;
    const { clearLoading } = debounceLoading(history, loadingPlaceholder, { clear: !page });
    const query: TraktHistoryGetQuery = {
      pagination: { page, limit },
      start_at: start?.toISOString(),
      end_at: end?.toISOString(),
    };
    if (extended.value) query.extended = TraktApiExtended.Full;
    try {
      const response = await TraktService.history(query);
      pagination.value = response.pagination ?? {};
      history.value = page ? [...history.value.filter(h => h.id >= 0), ...response.data] : response.data;
      delete historyErrors[JSON.stringify(query)];
      evicted.history = false;
    } catch (e) {
      Logger.error('Failed to fetch history');
      NotificationService.error('Failed to fetch history', e);
      history.value = history.value.filter(h => h.id >= 0);
      throw e;
    } finally {
      clearLoading();
      loading.value = false;
    }
  };

  const setHistoryRange = async (selection: HistoryDays | HistoryTimes = {}) => {
    const next = 'first' in selection ? dayRange(selection) : exactRange(selection);
    if (!next || (!next.start && !next.end && !historyStart.value && !historyEnd.value)) return;
    range.value = next;
    await fetchHistory();
    await saveState();
  };

  const getHistory = (id: number, type: TraktHistory['type']) => computed(() => historyDictionary[type]?.[id]);
  const getMovieHistory = (id: number) => getHistory(id, 'movie');
  const getEpisodeHistory = (id: number) => getHistory(id, 'episode');

  const initHistoryStore = async (signal?: AbortSignal) => {
    await restoreState();
    if (signal?.aborted) return;

    watch(pageSize, async () => {
      await fetchHistory();
      searchHistory.value = '';
      await saveState();
    });

    watch(history, newHistory => {
      clearProxy(historyDictionary);
      newHistory?.forEach(h => {
        if (h.type === 'movie' && 'movie' in h) {
          if (!historyDictionary.movie) historyDictionary.movie = {};
          historyDictionary.movie[h.movie.ids.trakt] = h;
        } else if (h.type === 'episode' && 'episode' in h) {
          if (!historyDictionary.episode) historyDictionary.episode = {};
          historyDictionary.episode[h.episode.ids.trakt] = h;
        }
      });
    });

    if (!init.value) return;
    if (!isAuthenticated.value) return;
    await fetchHistory();
  };

  return {
    history,
    loading,
    loadingPlaceholder,
    threshold,
    belowThreshold,
    pagination,
    pageSize,
    fetchHistory,
    searchHistory,
    filteredHistory,
    historyStart,
    historyEnd,
    setHistoryRange,
    getHistory,
    getMovieHistory,
    getEpisodeHistory,
    clearState,
    initHistoryStore,
    extended: computed({
      get: () => extended.value,
      set: (value: boolean) => {
        extended.value = value;
        saveState().catch(e => Logger.error('Failed to save history extended state', e));
      },
    }),
    init: computed({
      get: () => init.value,
      set: (value: boolean) => {
        init.value = value;
        saveState().catch(e => Logger.error('Failed to save history init state', e));
        if (value) return fetchHistory();
      },
    }),
  };
});

export const useHistoryStoreRefs = () => storeToRefs(useHistoryStore());
