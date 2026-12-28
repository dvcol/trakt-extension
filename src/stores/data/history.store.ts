import { TraktApiExtended } from '@dvcol/trakt-http-client/models';

import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue';

import type { TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';

import type { HistoryPlay } from '~/models/history-page.model';
import type { HistoryDays, HistoryRange, HistoryTimes, SavedHistoryRange } from '~/models/history-range.model';

import { dayRange, exactRange, restoreRange } from '~/models/history-range.model';
import { PageSize } from '~/models/page-size.model';
import { Logger } from '~/services/logger.service';
import { useHistoryPages } from '~/stores/composable/use-history-pages';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { useBelowThreshold, useLoadingPlaceholder, useSearchFilter } from '~/utils/store.utils';
import { clearProxy } from '~/utils/vue.utils';

type IdDictionary = Record<string, HistoryPlay>;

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
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const pageSize = ref(PageSize.p100);
  const loadingPlaceholder = useLoadingPlaceholder<HistoryPlay>(pageSize);
  const { history, pagination, visible, loading, failed, read, reset } = useHistoryPages(user, loadingPlaceholder);
  const historyDictionary = reactive<HistoryDictionary>({});
  let ready = false;
  let revision = 0;
  const extended = ref(false);
  const init = ref(false);

  const searchHistory = ref('');

  const range = shallowRef<HistoryRange>();
  const historyStart = computed(() => range.value?.start);
  const historyEnd = computed(() => range.value?.end);

  const threshold = ref(4);

  const canLoad = useBelowThreshold(threshold, pagination);
  const belowThreshold = computed(() => !failed.value && canLoad.value);
  const filteredHistory = useSearchFilter(visible, searchHistory, 'watched_at');

  const saveState = async () =>
    storage.local.set<HistoryState>(HistoryStoreConstants.Store, {
      pageSize: pageSize.value,
      historyDays: range.value?.days ?? (historyStart.value || historyEnd.value ? 'instant' : undefined),
      historyStart: historyStart.value?.getTime(),
      historyEnd: historyEnd.value?.getTime(),
      extended: extended.value,
      init: init.value,
    });

  const restoreState = async (signal?: AbortSignal) => {
    const owner = revision;
    const restored = await storage.local.get<HistoryState>(HistoryStoreConstants.Store);
    if (signal?.aborted || owner !== revision) return;

    if (restored?.pageSize !== undefined) pageSize.value = restored.pageSize;
    range.value = restoreRange(restored);
    if (restored?.extended) extended.value = restored.extended;
    if (restored?.init) init.value = restored.init;
  };

  const clearState = () => {
    revision += 1;
    reset();
    searchHistory.value = '';
    range.value = undefined;
    clearProxy(historyDictionary);
  };

  watch([user, isAuthenticated], clearState, { flush: 'sync' });
  onScopeDispose(clearState);

  const fetchHistory = async (options: HistoryTimes & { page?: number; limit?: number } = {}) => {
    if (!isAuthenticated.value) return;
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
    const query: TraktHistoryGetQuery = {
      pagination: { page, limit },
      start_at: start?.toISOString(),
      end_at: end?.toISOString(),
    };
    if (extended.value) query.extended = TraktApiExtended.Full;
    return read(query);
  };

  // UI and lifecycle callbacks have no caller to consume a rejected read.
  const refreshHistory = async (options?: { page?: number }) => {
    try {
      return (await fetchHistory(options)) === true;
    } catch {
      Logger.debug('History refresh failed');
      return false;
    }
  };

  const setHistoryRange = async (selection: HistoryDays | HistoryTimes = {}) => {
    const next = 'first' in selection ? dayRange(selection) : exactRange(selection);
    if (!next || (!next.start && !next.end && !historyStart.value && !historyEnd.value)) return;
    range.value = next;
    await fetchHistory();
    if (range.value === next) await saveState();
  };

  const getHistory = (id: number, type: HistoryPlay['type']) => computed(() => historyDictionary[type]?.[id]);
  const getMovieHistory = (id: number) => getHistory(id, 'movie');
  const getEpisodeHistory = (id: number) => getHistory(id, 'episode');

  watch(
    [pageSize, extended],
    () => {
      if (!ready) return;
      searchHistory.value = '';
      refreshHistory();
      saveState().catch(e => Logger.error('Failed to save history preferences', e));
    },
    { flush: 'sync' },
  );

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

  const initHistoryStore = async (signal?: AbortSignal) => {
    if (signal?.aborted) return;
    signal?.addEventListener('abort', clearState, { once: true });
    await restoreState(signal);
    if (signal?.aborted) return;
    ready = true;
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
    refreshHistory,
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
    extended,
    init: computed({
      get: () => init.value,
      set: (value: boolean) => {
        init.value = value;
        saveState().catch(e => Logger.error('Failed to save history init state', e));
        if (value) return refreshHistory();
      },
    }),
  };
});

export const useHistoryStoreRefs = () => storeToRefs(useHistoryStore());
