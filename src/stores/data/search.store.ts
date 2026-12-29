import { defineStore, storeToRefs } from 'pinia';

import { computed, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue';

import type { ListScrollSourceItem } from '~/models/list-scroll.model';
import type { StorePagination } from '~/models/pagination.model';
import type { ErrorDictionary } from '~/utils/retry.utils';

import { PageSize } from '~/models/page-size.model';
import { searchRows, searchType, type SearchQuery, type SearchType } from '~/models/search-result.model';
import { ErrorService } from '~/services/error.service';

import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';

import {
  minSearchLength,
  observeSearchHistory,
  recentSearches,
  rememberSearches,
  searchHistoryKey,
  type SearchEdit,
} from '~/services/search-history';
import { TraktService } from '~/services/trakt.service';
import { libraryPreferences } from '~/stores/composable/library-preferences';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount } from '~/utils/retry.utils';
import { defaultDebounceLoadingDelay, useLoadingPlaceholder } from '~/utils/store.utils';
import { clearProxy } from '~/utils/vue.utils';

export type SearchResult = ListScrollSourceItem;

export const SupportedSearchType = searchType.options;
export const DefaultSearchType: SearchType[] = ['show', 'movie'];
export { minSearchLength };

const SearchStoreConstants = {
  Store: 'data.search',
  LocalLast: 'data.search.last',
} as const;

type SearchPreferences = { types?: SearchType[]; query?: boolean; pageSize?: number };

// Bound both waiting for the lock and the storage read holding it. Writes must still finish in order.
function readPreference<T>(key: string, signal?: AbortSignal) {
  return readWithDeadline(
    waiting => withStorageLock(key, () => libraryPreferences<T>(key, waiting), waiting),
    signal ?? new AbortController().signal,
    3000,
  ).catch(() => undefined);
}

export const useSearchStore = defineStore(SearchStoreConstants.Store, () => {
  const types = ref<SearchType[]>([...DefaultSearchType]);
  const query = ref(false);
  const search = ref('');

  const searchErrors = reactive<ErrorDictionary>({});
  ErrorService.registerDictionary('search', searchErrors);

  const pageSize = ref(PageSize.p100);
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const confirmed = shallowRef<{ owner: string; pagination: StorePagination; rows: SearchResult[] }>();
  const pagination = computed(() => confirmed.value?.pagination ?? {});
  const active = shallowRef<{ key: string; controller: AbortController }>();
  const failedRequest = shallowRef<{ key: string; request: SearchQuery }>();
  const failed = computed(() => !!failedRequest.value);
  const loading = computed(() => !!active.value);
  const idle = computed(() => !confirmed.value && !loading.value && !failed.value);
  const loadingPlaceholder = useLoadingPlaceholder<SearchResult>(pageSize);
  const showPlaceholder = ref(false);
  const searchResults = computed(() => {
    const rows = confirmed.value?.rows ?? [];
    return showPlaceholder.value ? [...rows, ...loadingPlaceholder.value] : rows;
  });

  let lifetime: AbortSignal | undefined;
  let disposed = false;
  let ready = false;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stopRequest() {
    clearTimeout(timer);
    showPlaceholder.value = false;
    active.value?.controller.abort();
    active.value = undefined;
  }

  function resetResults() {
    revision += 1;
    stopRequest();
    failedRequest.value = undefined;
    confirmed.value = undefined;
  }

  const history = ref<Set<string>>(new Set());

  let historyOwner = new AbortController();
  let stopObserving: (() => void) | undefined;
  let historyRevision = 0;
  let localWrite: { titles: readonly string[]; signal: AbortSignal } | undefined;

  function sameTitles(titles: readonly string[], value: unknown) {
    return Array.isArray(value) && value.length === titles.length && titles.every((title, index) => title === value[index]);
  }

  function historyChanged(value: unknown) {
    // A view handles its own save, including cancellation. Other events can arrive before its notification.
    if (localWrite && sameTitles(localWrite.titles, value)) {
      localWrite = undefined;
      return;
    }
    return refreshHistory();
  }

  // Notifications can arrive late. Read the committed array instead of replaying the event payload.
  async function refreshHistory() {
    if (disposed) return;
    const pending = localWrite;
    const { signal } = historyOwner;
    historyRevision += 1;
    const request = historyRevision;
    try {
      const saved = await readWithDeadline(() => storage.local.get<unknown>(searchHistoryKey), signal, 3000);
      if (pending?.signal.aborted && sameTitles(pending.titles, saved)) return;
      if (!signal.aborted && request === historyRevision) history.value = new Set(recentSearches(saved));
    } catch {
      if (!signal.aborted) Logger.warn('Unable to refresh search history');
    }
  }

  let blur: ReturnType<typeof setTimeout> | undefined;
  const blurred: SearchEdit[] = [];

  function takeBlurred() {
    clearTimeout(blur);
    blur = undefined;
    return blurred.splice(0);
  }

  function cancelHistory() {
    takeBlurred();
    historyOwner.abort();
    historyOwner = new AbortController();
  }

  // A cleared field must win over an earlier write already waiting for storage.
  const saveSearch = (value: string) =>
    withStorageLock(SearchStoreConstants.LocalLast, async () => {
      if (value.length < minSearchLength) await storage.local.remove(SearchStoreConstants.LocalLast);
      else await storage.local.set(SearchStoreConstants.LocalLast, { value, date: Date.now() });
    }).catch(() => Logger.warn('Unable to save the last search'));

  async function saveHistory(values: SearchEdit[]) {
    const { signal } = historyOwner;
    let started: number | undefined;
    let writing: readonly string[] | undefined;
    try {
      const entries = await rememberSearches(values, signal, (titles, previous) => {
        started = historyRevision;
        writing = titles;
        // Chrome may omit the title notification when only the timestamps change.
        localWrite = sameTitles(titles, previous) ? undefined : { titles, signal };
      });
      if (entries && !signal.aborted) {
        if (started === historyRevision) {
          historyRevision += 1;
          history.value = new Set(entries);
        } else {
          // A notification raced this save. The stored value decides whether it was a new edit or a removal.
          await refreshHistory();
        }
        return true;
      }
    } catch (error) {
      if (localWrite?.titles === writing) localWrite = undefined;
      if (!signal.aborted) Logger.warn('Unable to save search history', error);
    }
  }

  async function addToHistory(value = search.value) {
    if (disposed || !isAuthenticated.value || value.trim().length < minSearchLength) return;
    return saveHistory([{ value: value.trim(), at: Date.now() }, ...takeBlurred()]);
  }

  const selectionVersion = ref(0);
  let selection: { value: string; saved: ReturnType<typeof addToHistory> } | undefined;

  // Restore the original order when blurs from several views overlap.
  async function recordBlur(value: string, submission?: ReturnType<typeof addToHistory>) {
    const title = value.trim();
    if (disposed || !isAuthenticated.value || title.length < minSearchLength) return;
    const { signal } = historyOwner;
    const edit = { value: title, at: Date.now() };
    const saved = submission ?? (selection?.value === title ? selection.saved : undefined);
    if (saved && (await saved)) return;
    if (signal.aborted) return;
    blurred.unshift(edit);
    blur ??= setTimeout(() => saveHistory(takeBlurred()), 3000);
  }

  const clearState = () => {
    selection = undefined;
    cancelHistory();
    search.value = '';
    types.value = [...DefaultSearchType];
    query.value = false;
    resetResults();
    history.value = new Set();
    clearProxy(searchErrors);
  };

  function saveState() {
    const preferences = { types: [...types.value], query: query.value, pageSize: pageSize.value };
    return withStorageLock(SearchStoreConstants.Store, () => storage.local.set(SearchStoreConstants.Store, preferences));
  }

  async function restoreState(signal?: AbortSignal) {
    const started = revision;
    const restoring = history.value;
    const [state, savedHistory, last] = await Promise.all([
      readPreference<SearchPreferences>(SearchStoreConstants.Store, signal),
      readPreference<string[]>(searchHistoryKey, signal),
      readPreference<{ value: string; date: number }>(SearchStoreConstants.LocalLast, signal),
    ]);
    if (disposed || signal?.aborted || revision !== started) return;

    if (Array.isArray(state?.types) && state.types.every(type => SupportedSearchType.includes(type))) types.value = state.types;
    query.value = state?.query === true;
    if (state?.pageSize && Number.isSafeInteger(state.pageSize) && state.pageSize > 0 && state.pageSize <= PageSize.p1000)
      pageSize.value = state.pageSize;
    if (restoring === history.value) history.value = new Set(recentSearches(savedHistory));

    if (
      typeof last?.value === 'string' &&
      last.value.trim().length >= minSearchLength &&
      typeof last.date === 'number' &&
      new Date(last.date).toDateString() === new Date().toDateString()
    )
      search.value = last.value;
  }

  const fetchSearchResults = async ({ page, limit = pageSize.value }: { page?: number; limit?: number } = {}, value = search.value) => {
    if (disposed || !isAuthenticated.value) return false;
    const text = value?.trim() ?? '';
    if (text.length < minSearchLength) {
      resetResults();
      return false;
    }

    const owner = JSON.stringify([user.value, text, query.value, types.value, limit]);
    const append = page !== undefined && page > 1;
    const current = confirmed.value;
    if (append) {
      const cursor = current?.pagination;
      if (loading.value || current?.owner !== owner || !cursor?.page || !cursor.pageCount || page !== cursor.page + 1 || page > cursor.pageCount)
        return false;
    }
    const request: SearchQuery = { type: [...types.value], escape: !query.value, query: text, pagination: { page, limit } };
    const key = JSON.stringify(request);
    if (active.value?.key === key) return false;

    stopRequest();
    if (current?.owner !== owner) confirmed.value = undefined;
    if (failedRequest.value?.key !== key) failedRequest.value = undefined;
    const controller = new AbortController();
    active.value = { key, controller };
    if (!failed.value && (append || !confirmed.value)) {
      timer = setTimeout(() => {
        showPlaceholder.value = true;
      }, defaultDebounceLoadingDelay);
    }

    try {
      const response = await readWithDeadline(signal => TraktService.search(request, signal), controller.signal, 15000);
      if (controller.signal.aborted) return false;
      const data = searchRows(response.data);
      failedRequest.value = undefined;
      delete searchErrors[key];
      confirmed.value = {
        owner,
        pagination: response.pagination ?? {},
        rows: append && current ? [...current.rows, ...data] : data,
      };
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      failedRequest.value = { key, request };
      Logger.error('Failed to fetch search query');
      NotificationService.error('Failed to fetch search query', error);
      searchErrors[key] = ErrorCount.fromDictionary(searchErrors, key, error);
      throw error;
    } finally {
      if (active.value?.controller === controller) stopRequest();
    }
  };

  /** Resume the failed page on retry, Enter or reactivation. Keep a pending page in flight. */
  async function refreshSearch() {
    if (loading.value) return false;
    const previous = failedRequest.value?.request;
    return fetchSearchResults(previous?.pagination, previous?.query).catch(() => false);
  }

  /** A context-menu selection goes to recents without changing the last typed search for the next launch. */
  function selectText(value: string) {
    if (disposed || !ready || !isAuthenticated.value) return;
    selection = { value, saved: addToHistory(value) };
    selectionVersion.value += 1;
    if (search.value === value) fetchSearchResults().catch(() => false);
    else search.value = value;
  }

  function dispose() {
    disposed = true;
    stopObserving?.();
    stopObserving = undefined;
    cancelHistory();
    lifetime?.removeEventListener('abort', dispose);
    resetResults();
  }
  onScopeDispose(dispose);
  watch(
    [user, isAuthenticated],
    () => {
      cancelHistory();
      selection = undefined;
      resetResults();
    },
    { flush: 'sync' },
  );
  watch([search, pageSize, types, query], resetResults, { deep: true, flush: 'sync' });

  // Keep the watchers in Pinia's scope, including when restoration is asynchronous.
  watch(
    search,
    async value => {
      if (!ready || disposed) return;
      if (selection?.value !== value) selection = undefined;
      await Promise.all([selection ? undefined : saveSearch(value?.trim() ?? ''), fetchSearchResults().catch(() => false)]);
    },
    { flush: 'sync' },
  );
  watch(
    [pageSize, types, query],
    async () => {
      if (!ready || disposed) return;
      await Promise.all([fetchSearchResults().catch(() => false), saveState().catch(() => Logger.warn('Unable to save search preferences'))]);
    },
    { deep: true, flush: 'sync' },
  );

  const initSearchStore = async (signal?: AbortSignal) => {
    if (disposed || ready || signal?.aborted) return;
    lifetime = signal;
    lifetime?.addEventListener('abort', dispose, { once: true });
    try {
      stopObserving ??= observeSearchHistory(historyChanged);
    } catch {
      Logger.warn('Unable to watch search history');
    }
    await restoreState(signal);
    if (!disposed) ready = true;
  };

  return {
    types,
    query,
    search,
    history,
    selectionVersion,
    selectText,
    addToHistory,
    recordBlur,
    clearState,
    initSearchStore,
    fetchSearchResults,
    refreshSearch,
    idle,
    failed,
    searchResults,
    loading,
    pageSize,
    pagination,
  };
});

export const useSearchStoreRefs = () => storeToRefs(useSearchStore());
