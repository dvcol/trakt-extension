import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';

import type { HistoryPlay, HistoryQuery } from '~/models/history-page.model';
import type { HistoryDays, HistoryRange, HistoryTimes, SavedHistoryRange } from '~/models/history-range.model';

import { dayRange, exactRange, restoreRange } from '~/models/history-range.model';
import { PageSize } from '~/models/page-size.model';
import { Logger } from '~/services/logger.service';
import { observeHistoryEdits } from '~/services/trakt/history-edits';
import { TraktService } from '~/services/trakt.service';
import { libraryPreferences } from '~/stores/composable/library-preferences';
import { useHistoryPages } from '~/stores/composable/use-history-pages';
import { useHistoryRemoval } from '~/stores/composable/use-history-removal';
import { useActivityStore } from '~/stores/data/activity.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { compareInstants } from '~/utils/date.utils';
import { useBelowThreshold, useLoadingPlaceholder, useSearchFilter } from '~/utils/store.utils';

function playedLater(play: HistoryPlay, current: HistoryPlay) {
  const difference = compareInstants(play.watched_at, current.watched_at);
  if (difference) return difference > 0;
  const candidate = String(play.id);
  const existing = String(current.id);
  return candidate.length === existing.length ? candidate > existing : candidate.length > existing.length;
}

/** Keep all plays in History while indexing only the latest per media type and Trakt ID. */
function latestPlays(history: readonly HistoryPlay[]) {
  const plays = { movie: new Map<number, HistoryPlay>(), episode: new Map<number, HistoryPlay>() };
  history.forEach(play => {
    const id = play.type === 'movie' ? play.movie.ids.trakt : play.episode.ids.trakt;
    const index = plays[play.type];
    const current = index.get(id);
    if (!current || playedLater(play, current)) index.set(id, play);
  });
  return plays;
}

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
  const { history, pagination, visible, loading, failed, viewActive, read, reset, reconnect, retryHistory, reloadAfterEdit } = useHistoryPages(
    user,
    loadingPlaceholder,
  );
  const latest = computed(() => latestPlays(history.value));
  const ready = ref(false);
  let disposed = false;
  let lifetime: AbortSignal | undefined;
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

  const restoreState = (restored?: HistoryState) => {
    if (!restored) return;
    if (Number.isSafeInteger(restored.pageSize) && restored.pageSize > 0 && restored.pageSize <= PageSize.p1000) pageSize.value = restored.pageSize;
    range.value = restoreRange(restored);
    extended.value = restored.extended === true;
    init.value = restored.init === true;
  };

  const fetchHistory = async (options: HistoryTimes & { page?: number; limit?: number; force?: boolean } = {}): Promise<boolean | undefined> => {
    if (disposed || !isAuthenticated.value) return;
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
    const query: HistoryQuery = {
      pagination: { page, limit },
      start_at: start?.toISOString(),
      end_at: end?.toISOString(),
    };
    if (extended.value) query.extended = 'full';
    // Rebuild local day boundaries after travel, preserving explicit instants and the page that was actually fetched.
    const retry = {
      limit,
      start: options.start && new Date(options.start),
      end: options.end && new Date(options.end),
    };
    return read(query, (effectivePage, force) => fetchHistory({ ...retry, page: effectivePage, force }), options.force);
  };

  const { viewing, canRemoveViewing, removing, removeViewing, cancel } = useHistoryRemoval({
    filtered: filteredHistory,
    history,
    loading,
    failed,
    authenticated: isAuthenticated,
    reload: reloadAfterEdit,
  });

  const clearState = () => {
    revision += 1;
    cancel();
    reset();
    searchHistory.value = '';
    range.value = undefined;
  };

  watch([user, isAuthenticated], clearState, { flush: 'sync' });
  const activity = useActivityStore();
  watch(
    [user, isAuthenticated, ready],
    ([account, signedIn, initialized], _previous, onCleanup) => {
      if (!initialized || !signedIn) return;
      const stop = observeHistoryEdits({ account, isStaging: TraktService.isStaging }, activity.invalidateHistory);
      if (stop) onCleanup(stop);
    },
    { flush: 'sync' },
  );

  function dispose() {
    disposed = true;
    ready.value = false;
    lifetime?.removeEventListener('abort', dispose);
    if (typeof window !== 'undefined') window.removeEventListener('online', reconnect);
    clearState();
  }
  onScopeDispose(dispose);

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
    revision += 1;
    const owner = revision;
    range.value = next;
    try {
      await fetchHistory();
    } finally {
      // The selected filter remains valid offline. Never persist one belonging to a replaced selection.
      if (revision === owner) {
        await saveState().catch(() => Logger.warn('Unable to save History date selection'));
      }
    }
  };

  const getHistory = (id: number, type: HistoryPlay['type']) => computed(() => latest.value[type].get(id));
  const getMovieHistory = (id: number) => getHistory(id, 'movie');
  const getEpisodeHistory = (id: number) => getHistory(id, 'episode');

  watch(
    [pageSize, extended],
    () => {
      if (!ready.value) return;
      searchHistory.value = '';
      refreshHistory();
      saveState().catch(e => Logger.error('Failed to save history preferences', e));
    },
    { flush: 'sync' },
  );

  const initHistoryStore = async (signal?: AbortSignal) => {
    if (disposed || signal?.aborted) return;
    lifetime?.removeEventListener('abort', dispose);
    lifetime = signal;
    signal?.addEventListener('abort', dispose, { once: true });
    const owner = revision;
    const restored = await libraryPreferences<HistoryState>(HistoryStoreConstants.Store, signal);
    if (disposed || signal?.aborted) return;
    if (owner === revision) restoreState(restored);
    ready.value = true;
    if (typeof window !== 'undefined') window.addEventListener('online', reconnect);
    // Initial History is optional. The first route can join this read without holding up startup.
    if (owner === revision && init.value && isAuthenticated.value) refreshHistory();
  };

  return {
    history,
    viewActive,
    loading,
    loadingPlaceholder,
    threshold,
    belowThreshold,
    pagination,
    pageSize,
    fetchHistory,
    refreshHistory,
    failed,
    retryHistory,
    searchHistory,
    filteredHistory,
    historyStart,
    historyEnd,
    setHistoryRange,
    getHistory,
    getMovieHistory,
    getEpisodeHistory,
    viewing,
    canRemoveViewing,
    removing,
    removeViewing,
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
