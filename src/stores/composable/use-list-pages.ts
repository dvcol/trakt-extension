import { computed, reactive, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue';

import type { AnyList, ListEntity, ListTypes } from '~/models/list.model';
import type { StorePagination } from '~/models/pagination.model';
import type { PersonalListItem } from '~/models/personal-page.model';

import { ListType, isNamedList, listKey, listAddress } from '~/models/list.model';
import { matchesListPage } from '~/models/personal-page.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { SnapshotInvalidated, SnapshotValidationError } from '~/services/trakt/profile-snapshots';
import { isPrivateUserDenial } from '~/services/trakt/session-read';
import { TraktService } from '~/services/trakt.service';
import { usePageNotice } from '~/stores/composable/use-page-notice';
import { useActivityStore } from '~/stores/data/activity.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useI18n } from '~/utils/i18n.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';
import { useLoadingPlaceholder } from '~/utils/store.utils';
import { clearProxy } from '~/utils/vue.utils';

type ListQuery = { page?: number; limit?: number; list?: ListEntity };
type ReadOptions = { force?: boolean; cleared?: Promise<unknown> } & (
  | { updateState?: true; signal?: never }
  | { updateState: false; signal?: AbortSignal }
);
type MembershipQuery = { list: ListEntity; limit?: number };
type ListSource = {
  activeList: Ref<ListEntity>;
  pageSize: Ref<number>;
  denied: (list: ListEntity) => void;
  memberships: ReadonlyMap<string, MembershipQuery>;
  record: (snapshot: { list: ListEntity; limit: number; rows: PersonalListItem[]; complete: boolean; merge: boolean }) => void;
};
type PageQuery = {
  list: ListEntity;
  page: number;
  limit: number;
  force: boolean;
  cleared?: Promise<unknown>;
  key: string;
  identity: string;
};
type PageRequest = PageQuery & { order: number; partial?: number; controller: AbortController; replacement?: Promise<boolean> };
type Pending = {
  request: PageRequest;
  panels: number;
  task: Promise<boolean>;
};

const READ_TIMEOUT = 15_000;
const PLACEHOLDER_DELAY = 1000;

function fetchPage({ list, page, limit, force }: PageRequest, signal: AbortSignal) {
  const pagination = { page, limit };
  if (list.type === ListType.Watchlist) return TraktService.watchlist({ pagination }, force, signal);
  if (list.type === ListType.Favorites) return TraktService.favorites({ pagination }, force, signal);
  if (list.type === ListType.Collection && list.scope) {
    const query = { pagination, type: list.scope };
    return TraktService.collection(query, force, signal);
  }
  return TraktService.list({ pagination, ...listAddress(list) }, force, signal);
}

/** Keep the visible page independent from membership lookups in details panels. */
export function useListPages({ activeList, pageSize, record, denied, memberships }: ListSource) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const i18n = useI18n('list');
  const activity = useActivityStore();
  const { evicted } = activity;
  const rows = ref<PersonalListItem[]>([]);
  let sequence = 0;
  const pagination = ref<StorePagination>({});
  const placeholders = useLoadingPlaceholder<AnyList>(pageSize);
  const showingPlaceholders = ref(false);
  const visible = computed(() => (showingPlaceholders.value ? [...rows.value, ...placeholders.value] : rows.value));
  const failure = shallowRef<{ page: number; changed: boolean }>();
  const { viewActive, report } = usePageNotice(failure);
  const errors = reactive<Partial<Record<ListTypes, ErrorDictionary>>>({});
  ErrorService.registerDictionary('list', errors);
  const pending = shallowReactive(new Map<string, Pending>());
  const foreground = shallowRef<Pending>();
  let selection: { identity: string; limit: number; stale?: boolean } | undefined;
  const refreshes = new Map<string, { order: number; limit?: number }>();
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
    refreshes.clear();
    selection = undefined;
    rows.value = [];
    pagination.value = {};
    failure.value = undefined;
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

  /** Reconcile concurrent page sizes for one list. A complete snapshot retires older reads and any obsolete continuation. */
  function reconcile(request: PageRequest, complete: boolean) {
    pending.forEach(({ request: other }) => {
      if (other === request || other.identity !== request.identity) return;
      if (!complete) {
        other.partial = Math.max(other.partial ?? 0, request.order);
        return;
      }
      if (other.order > request.order && other.page === 1) return;
      other.replacement = Promise.resolve(true);
      other.controller.abort();
      if (foreground.value?.request === other) detach();
    });
  }

  async function load(request: PageRequest) {
    const { list, key, page, limit, controller } = request;
    const current = () => foreground.value?.request === request;
    try {
      // Reserve the shared read immediately, but wait for the new cache revision before dispatch.
      if (request.cleared) {
        await request.cleared;
        if (controller.signal.aborted) return request.replacement ?? false;
      }
      const response = await readWithDeadline(signal => fetchPage(request, signal), controller.signal, READ_TIMEOUT);
      if (controller.signal.aborted) return request.replacement ?? false;
      if (!matchesListPage({ page, limit })(response)) throw new SnapshotValidationError('Unexpected list page');
      const append = current() && page > 1;
      const { pageCount = 1, itemCount } = response.pagination ?? {};
      if (append) {
        const previous = pagination.value;
        if (previous.pageCount !== pageCount || previous.itemCount !== itemCount) throw new SnapshotValidationError('List changed between pages');
        const confirmed = new Set(rows.value.map(item => `${item.type}:${item.id}`));
        if (response.data.some(item => confirmed.has(`${item.type}:${item.id}`))) throw new SnapshotValidationError('Overlapping list pages');
      }
      const confirmedRows = append ? [...rows.value, ...response.data] : response.data;
      /** Only the foreground has a contiguous prefix. A standalone last page cannot prove absence. */
      const complete = (page === 1 || append) && page >= pageCount;
      if (append && complete && itemCount !== undefined && confirmedRows.length !== itemCount) throw new SnapshotValidationError('Incomplete list');
      delete errors[list.type]?.[key];
      const selected = selection?.identity === request.identity;
      /** An older complete response can render the requested view, but cannot disprove newer positive evidence. */
      const newerPartial = (request.partial ?? 0) > request.order;
      if (!current() && complete && newerPartial) return false;
      const authoritative = complete && !newerPartial;
      const refresh = refreshes.get(request.identity);
      if (page === 1 && refresh?.order === request.order) refresh.limit = limit;
      reconcile(request, authoritative);
      // A partial membership check alone cannot disprove a previously observed entry.
      const merge = !authoritative && (request.partial !== undefined || !current() || !!selection?.stale);
      record({ list, limit, rows: confirmedRows, complete: authoritative, merge });
      if (current() || (selected && authoritative)) {
        if (selection) selection.stale = false;
        rows.value = confirmedRows;
        pagination.value = response.pagination ?? {};
        failure.value = undefined;
        evicted.watchlist = false;
      }
      return true;
    } catch (error) {
      if (controller.signal.aborted) return request.replacement ?? false;
      const response = error instanceof Error && 'response' in error ? error.response : undefined;
      const deniedAccess = response instanceof Response && (isPrivateUserDenial(response) || [403, 404].includes(response.status));
      // A panel can discover lost access to the selected list. Forgetting it also installs a retry.
      let hasRetry = current();
      if (list.type === ListType.Collaboration && deniedAccess) {
        hasRetry = selection?.identity === request.identity;
        forget(list);
        denied(list);
      } else if (hasRetry) {
        // A stale prefix cannot be joined to a new page. Network failures can resume where they stopped.
        const restart = error instanceof SnapshotInvalidated || error instanceof SnapshotValidationError;
        if (restart) cancelReads(request.identity, request);
        failure.value = { page, changed: restart && page > 1 };
      }
      const dictionary = errors[list.type] ?? {};
      dictionary[key] = ErrorCount.fromDictionary(dictionary, key, error);
      errors[list.type] = dictionary;
      if (hasRetry) report(i18n('load'));
      else NotificationService.error(i18n('membership_failed'), error);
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

  /** Order transports across queries without relying on the wall clock or arrival order. */
  function begin(input: PageQuery): PageRequest {
    sequence += 1;
    if (input.force && input.page === 1) refreshes.set(input.identity, { order: sequence });
    return { ...input, order: sequence, controller: new AbortController() };
  }

  /** A forced lookup upgrades the transport for every subscriber, including any panel that stays open. */
  function requestPage(input: PageQuery) {
    const entry = pending.get(input.key);
    const prior = entry?.request;
    if (entry && prior && !prior.controller.signal.aborted) {
      if (input.force && !prior.force) {
        entry.request = begin(input);
        entry.task = load(entry.request);
        prior.replacement = entry.task;
        prior.controller.abort();
      }
      return entry;
    }
    const request = begin(input);
    const next = { request, task: load(request), panels: 0 };
    pending.set(input.key, next);
    return next;
  }

  const listIdentity = (list: ListEntity) => JSON.stringify([user.value, listKey(list), list.scope]);

  /** A pending membership read may already be forced but still predate an edit or a page conflict. */
  function cancelReads(identity: string, except?: PageRequest) {
    pending.forEach(({ request }) => {
      if (request === except || request.identity !== identity) return;
      request.controller.abort();
      if (foreground.value?.request === request) detach();
    });
  }

  function forget(list: ListEntity) {
    const identity = listIdentity(list);
    cancelReads(identity);
    refreshes.delete(identity);
    if (selection?.identity !== identity) return;
    detach();
    rows.value = [];
    pagination.value = {};
    failure.value = { page: 1, changed: false };
  }

  async function fetchListItems(
    { page = 1, limit = pageSize.value, list = activeList.value }: ListQuery = {},
    { updateState = true, force = false, signal, cleared }: ReadOptions = {},
  ): Promise<boolean> {
    if (disposed || !isAuthenticated.value || signal?.aborted) return false;
    const identity = listIdentity(list);
    const replacing = updateState && (selection?.identity !== identity || selection.limit !== limit);
    // A wider membership page can confirm entries but cannot advance the selected page size.
    const restart = updateState && selection?.identity === identity && selection.stale;
    const requested = replacing || restart ? 1 : page || 1;
    const key = JSON.stringify([identity, limit, requested]);
    /** A refresh can leave stale cache entries for other page sizes and later pages. */
    const refresh = refreshes.get(identity);
    const fresh = refresh !== undefined && (requested > 1 || refresh.limit !== limit);
    const recovering = selection?.identity === identity && !!failure.value;
    const reload = list.type === ListType.Collaboration || force || fresh || recovering || !!restart;
    const query = { key, identity, list, page: requested, limit, force: reload, cleared };
    if (!updateState) return subscribe(requestPage(query), signal);
    const current = foreground.value;
    if (current?.request.key === key && !current.request.controller.signal.aborted) return requestPage(query).task;
    if (requested > 1 && (current || requested !== (pagination.value.page ?? 0) + 1 || requested > (pagination.value.pageCount ?? 0))) return false;

    detach();
    if (replacing) {
      failure.value = undefined;
      selection = { identity, limit };
      rows.value = [];
      pagination.value = {};
    }
    const request = requestPage(query);
    foreground.value = request;
    if (!failure.value && (requested > 1 || !rows.value.length)) {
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

  /** A panel and the visible page share membership. Refresh each affected owner once, including a pending first read. */
  function refreshMemberships({
    affected,
    cleared,
    stale,
  }: {
    affected: (list: ListEntity) => boolean;
    cleared?: Promise<unknown>;
    stale?: (list: ListEntity) => void;
  }) {
    if (disposed || !isAuthenticated.value) return;
    const loaded = new Map<string, MembershipQuery>();
    memberships.forEach(known => loaded.set(listIdentity(known.list), known));
    pending.forEach(({ request }) => {
      if (request.controller.signal.aborted) return;
      const previous = loaded.get(request.identity);
      if (!previous?.limit || request.limit > previous.limit) loaded.set(request.identity, request);
    });
    loaded.forEach(({ list, limit }, identity) => {
      if (!affected(list)) return;
      stale?.(list);
      cancelReads(identity);
      const options = { force: true, cleared };
      if (selection?.identity === identity) {
        selection.stale = true;
        // A peer edit must repair the visible page and its retry, even after a wider panel lookup.
        if (stale || !limit || limit <= selection.limit) return refreshList({ list, limit: selection.limit }, options);
      }
      return refreshList({ list, limit }, { ...options, updateState: false });
    });
  }

  watch(
    () => activity.listChanges,
    changes => {
      if (!changes) return;
      refreshMemberships({
        cleared: changes.cleared,
        affected(list) {
          if (list.type === ListType.Watchlist || list.type === ListType.Favorites) return changes[list.type];
          return changes.lists && isNamedList(list);
        },
      });
    },
    { flush: 'sync' },
  );

  /** A retry belongs to the current selection and must bypass the page that failed validation. */
  async function retryList() {
    if (!failure.value || foreground.value || selection?.identity !== listIdentity(activeList.value)) return false;
    const page = failure.value.changed || evicted.watchlist ? 1 : failure.value.page;
    return refreshList({ page, limit: selection.limit }, { force: true });
  }

  /** A read that started before the POST cannot reconcile its receipt, even if it was already forced. */
  async function reconcileEdit(list: ListEntity, required: boolean) {
    const identity = listIdentity(list);
    cancelReads(identity);
    if (selection?.identity === identity) {
      await refreshList({ list, limit: selection.limit }, { force: true });
    } else if (required && list.type !== ListType.Collection) {
      await refreshList({ list }, { force: true, updateState: false });
    }
  }

  const busy = (match: (list: ListEntity) => boolean) => Array.from(pending.values()).some(entry => match(entry.request.list));
  const isListLoading = (id: ListEntity['id']) => computed(() => busy(list => listKey(list) === String(id)));
  const readingType = (type: ListTypes) => busy(list => list.type === type);
  const loading = computed(() => Boolean(foreground.value));
  return {
    visible,
    rows,
    pagination,
    placeholders,
    failure,
    viewActive,
    loading,
    isListLoading,
    readingType,
    fetchListItems,
    fetchAll,
    refreshList,
    retryList,
    refreshMemberships,
    reconcileEdit,
    forget,
    reset,
    dispose,
  };
}
