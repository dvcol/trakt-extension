import { computed, reactive, ref, shallowReactive, shallowRef, type Ref } from 'vue';

import type { AnyList, ListEntity, ListTypes } from '~/models/list.model';
import type { StorePagination } from '~/models/pagination.model';
import type { PersonalListItem } from '~/models/personal-page.model';

import { ListType } from '~/models/list.model';
import { matchesListPage } from '~/models/personal-page.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useActivityStore } from '~/stores/data/activity.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';
import { useLoadingPlaceholder } from '~/utils/store.utils';
import { clearProxy } from '~/utils/vue.utils';

type ListQuery = { page?: number; limit?: number; list?: ListEntity };
type ReadOptions = { force?: boolean } & ({ updateState?: true; signal?: never } | { updateState: false; signal?: AbortSignal });
type ListSource = {
  activeList: Ref<ListEntity>;
  pageSize: Ref<number>;
  record: (list: ListEntity, rows: PersonalListItem[]) => void;
};
type PageQuery = {
  list: ListEntity;
  user: string;
  page: number;
  limit: number;
  force: boolean;
  key: string;
};
type PageRequest = PageQuery & { controller: AbortController; replacement?: Promise<boolean> };
type Pending = {
  request: PageRequest;
  panels: number;
  task: Promise<boolean>;
};

const READ_TIMEOUT = 15_000;
const PLACEHOLDER_DELAY = 1000;

function fetchPage({ list, user, page, limit, force }: PageRequest, signal: AbortSignal) {
  const pagination = { page, limit };
  if (list.type === ListType.Watchlist) return TraktService.watchlist({ pagination }, force, signal);
  if (list.type === ListType.Favorites) return TraktService.favorites({ pagination }, force, signal);
  if (list.type === ListType.Collection && list.scope) {
    const query = { pagination, type: list.scope };
    return TraktService.collection(query, force, signal);
  }
  return TraktService.list({ pagination, id: user, list_id: String(list.id) }, force, signal);
}

/** Keep the visible page independent from membership lookups in details panels. */
export function useListPages({ activeList, pageSize, record }: ListSource) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const { evicted } = useActivityStore();
  const rows = ref<AnyList[]>([]);
  const pagination = ref<StorePagination>({});
  const placeholders = useLoadingPlaceholder<AnyList>(pageSize);
  const showingPlaceholders = ref(false);
  const visible = computed(() => (showingPlaceholders.value ? [...rows.value, ...placeholders.value] : rows.value));
  const failed = ref(false);
  const errors = reactive<Partial<Record<ListTypes, ErrorDictionary>>>({});
  ErrorService.registerDictionary('list', errors);
  const pending = shallowReactive(new Map<string, Pending>());
  const foreground = shallowRef<Pending>();
  let selection: string | undefined;
  let disposed = false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  function detach() {
    clearTimeout(timer);
    showingPlaceholders.value = false;
    const previous = foreground.value;
    foreground.value = undefined;
    if (previous?.panels === 0) previous.request.controller.abort();
  }

  function reset() {
    detach();
    pending.forEach(entry => entry.request.controller.abort());
    pending.clear();
    selection = undefined;
    rows.value = [];
    pagination.value = {};
    failed.value = false;
    clearProxy(errors);
  }

  function dispose() {
    disposed = true;
  }

  /** A closed panel releases only its own interest in the shared read. */
  async function subscribe(entry: Pending, lifetime?: AbortSignal) {
    entry.panels += 1;
    if (!lifetime) return entry.task;
    return new Promise<boolean>((resolve, reject) => {
      const cancel = () => {
        entry.panels -= 1;
        if (!entry.panels && foreground.value !== entry) entry.request.controller.abort();
        resolve(false);
      };
      lifetime.addEventListener('abort', cancel, { once: true });
      entry.task.then(resolve, reject).finally(() => lifetime.removeEventListener('abort', cancel));
    });
  }

  async function load(request: PageRequest) {
    const { list, key, page, limit, controller } = request;
    const current = () => foreground.value?.request === request;
    try {
      const response = await readWithDeadline(signal => fetchPage(request, signal), controller.signal, READ_TIMEOUT);
      if (controller.signal.aborted) return request.replacement ?? false;
      if (!matchesListPage({ page, limit })(response)) throw new Error('Unexpected list page');
      if (current() && page > 1) {
        const confirmed = new Set(rows.value.map(item => `${item.type}:${item.id}`));
        if (response.data.some(item => confirmed.has(`${item.type}:${item.id}`))) throw new Error('Overlapping list pages');
      }
      delete errors[list.type]?.[key];
      record(list, response.data);
      if (current()) {
        rows.value = page > 1 ? [...rows.value, ...response.data] : response.data;
        pagination.value = response.pagination ?? {};
        failed.value = false;
        evicted.watchlist = false;
      }
      return true;
    } catch (error) {
      if (controller.signal.aborted) return request.replacement ?? false;
      if (current()) failed.value = true;
      const dictionary = errors[list.type] ?? {};
      dictionary[key] = ErrorCount.fromDictionary(dictionary, key, error);
      errors[list.type] = dictionary;
      NotificationService.error(`Failed to fetch list '${list.name}'`, error);
      throw error;
    } finally {
      if (pending.get(key)?.request === request) pending.delete(key);
      if (current()) {
        clearTimeout(timer);
        showingPlaceholders.value = false;
        foreground.value = undefined;
      }
    }
  }

  /** A forced lookup upgrades the transport for every subscriber, including any panel that stays open. */
  function requestPage(input: PageQuery) {
    const entry = pending.get(input.key);
    const prior = entry?.request;
    if (entry && prior && !prior.controller.signal.aborted) {
      if (input.force && !prior.force) {
        entry.request = { ...input, controller: new AbortController() };
        entry.task = load(entry.request);
        prior.replacement = entry.task;
        prior.controller.abort();
      }
      return entry;
    }
    const request = { ...input, controller: new AbortController() };
    const next = { request, task: load(request), panels: 0 };
    pending.set(input.key, next);
    return next;
  }

  async function fetchListItems(
    { page = 1, limit = pageSize.value, list = activeList.value }: ListQuery = {},
    { updateState = true, force = false, signal }: ReadOptions = {},
  ): Promise<boolean> {
    if (disposed || !isAuthenticated.value || signal?.aborted) return false;
    const view = JSON.stringify([user.value, list.type, String(list.id), list.owner?.username, list.scope, limit]);
    const replacing = updateState && selection !== view;
    const requested = replacing ? 1 : page || 1;
    const key = JSON.stringify([view, requested]);
    const query = { key, list, page: requested, limit, user: user.value, force };
    if (!updateState) return subscribe(requestPage(query), signal);
    const reload = force || (!replacing && failed.value);
    const current = foreground.value;
    if (current?.request.key === key && !current.request.controller.signal.aborted) return requestPage({ ...query, force: reload }).task;
    if (requested > 1 && (current || requested !== (pagination.value.page ?? 0) + 1 || requested > (pagination.value.pageCount ?? 0))) return false;

    detach();
    if (replacing) {
      failed.value = false;
      selection = view;
      rows.value = [];
      pagination.value = {};
    }
    const request = requestPage({ ...query, force: reload });
    foreground.value = request;
    if (requested > 1 || !rows.value.length) {
      timer = setTimeout(() => {
        showingPlaceholders.value = true;
      }, PLACEHOLDER_DELAY);
    }
    return request.task;
  }

  async function fetchAll(lists: ListEntity[], query?: Omit<ListQuery, 'list'> & { signal?: AbortSignal }, force?: boolean) {
    await Promise.all(
      lists.map(list => fetchListItems({ list, page: query?.page, limit: query?.limit }, { updateState: false, signal: query?.signal, force })),
    );
  }

  /** Lifecycle and scroll callbacks have no caller to consume a rejected read. */
  async function refreshList(query?: ListQuery, options?: ReadOptions) {
    try {
      return await fetchListItems(query, options);
    } catch {
      Logger.warn('Unable to refresh list');
      return false;
    }
  }

  const busy = (match: (list: ListEntity) => boolean) => Array.from(pending.values()).some(entry => match(entry.request.list));
  const isListLoading = (id: ListEntity['id']) => computed(() => busy(list => String(list.id) === String(id)));
  const readingType = (type: ListTypes) => busy(list => list.type === type);
  const loading = computed(() => Boolean(foreground.value));
  return {
    visible,
    rows,
    pagination,
    placeholders,
    failed,
    loading,
    isListLoading,
    readingType,
    fetchListItems,
    fetchAll,
    refreshList,
    reset,
    dispose,
  };
}
