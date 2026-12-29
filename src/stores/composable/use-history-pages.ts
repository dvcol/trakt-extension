import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';

import type { StorePagination } from '~/models/pagination.model';

import { type HistoryPlay, type HistoryQuery, validHistoryPage } from '~/models/history-page.model';
import { Logger } from '~/services/logger.service';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { TraktService } from '~/services/trakt.service';
import { usePageNotice } from '~/stores/composable/use-page-notice';
import { useActivityStore } from '~/stores/data/activity.store';
import { useI18n } from '~/utils/i18n.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { defaultDebounceLoadingDelay } from '~/utils/store.utils';

type Reload = (page?: number, force?: boolean) => Promise<boolean | undefined>;

const READ_TIMEOUT = 15_000;

/** One selection owns the committed pages. Only its current request can publish new rows or errors. */
export function useHistoryPages(user: Ref<string>, placeholders: Ref<HistoryPlay[]>) {
  const activity = useActivityStore();
  const history = ref<HistoryPlay[]>([]);
  const pagination = ref<StorePagination>({});
  const loading = ref(false);
  const retry = shallowRef<{ page?: number; reload: Reload }>();
  const failed = computed(() => !!retry.value);
  const { viewActive, report } = usePageNotice(retry);
  const i18n = useI18n('history');
  const pendingRows = ref<'replace' | 'append'>();
  const visible = computed(() => {
    if (pendingRows.value === 'append') return [...history.value, ...placeholders.value];
    if (pendingRows.value === 'replace') return placeholders.value;
    return history.value;
  });

  let selection: string | undefined;
  let lastPage = 0;
  let reloadSelection: Reload | undefined;
  let pending:
    | { reconnected?: boolean; key: string; controller: AbortController; timer: ReturnType<typeof setTimeout>; task: Promise<boolean | undefined> }
    | undefined;

  const cancel = () => {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.controller.abort();
    pending = undefined;
    pendingRows.value = undefined;
    loading.value = false;
  };
  const reset = () => {
    cancel();
    selection = undefined;
    reloadSelection = undefined;
    lastPage = 0;
    retry.value = undefined;
    history.value = [];
    pagination.value = {};
  };

  onScopeDispose(cancel);
  watch(() => activity.historyRevision, cancel, { flush: 'sync' });

  const read = async (input: HistoryQuery, reload: Reload, afterEdit = false): Promise<boolean | undefined> => {
    const { start_at: start, end_at: end, extended } = input;
    const limit = input.pagination?.limit;
    const scope = JSON.stringify([user.value, start, end, limit, extended]);
    const invalidated = afterEdit || Boolean(activity.evicted.history);
    const page = invalidated || scope !== selection ? undefined : input.pagination?.page;
    const force = invalidated || (scope === selection && retry.value !== undefined && (retry.value.page || 1) === (page || 1));
    const append = !!page && page > 1;
    const key = JSON.stringify([scope, page || 1, activity.historyRevision, force]);
    if (!afterEdit && pending?.key === key) return pending.task;
    if (append && (pending || page !== lastPage + 1 || (pagination.value.pageCount !== undefined && page > pagination.value.pageCount))) return;

    if (selection !== scope) {
      reset();
      selection = scope;
    } else cancel();
    reloadSelection = reload;
    const query = { ...input, pagination: { page, limit } };
    const controller = new AbortController();
    loading.value = true;
    const timer = setTimeout(() => {
      if (!failed.value) pendingRows.value = append ? 'append' : 'replace';
    }, defaultDebounceLoadingDelay);

    const load = async () => {
      try {
        const loaded = new Map(append ? history.value.map(play => [play.id, play] as const) : []);
        const response = await readWithDeadline(signal => TraktService.history(query, force, signal, loaded), controller.signal, READ_TIMEOUT);
        if (controller.signal.aborted) return;
        if (!validHistoryPage(response, query, loaded)) throw new Error('Unexpected History page');
        const received = response.pagination?.page ?? (page || 1);
        if (append) {
          // Commit only validated rows. A later page may be the first to identify how a play was recorded.
          response.data.forEach(row => {
            const previous = loaded.get(row.id);
            if (!previous) loaded.set(row.id, row);
            else if (!previous.action && row.action) loaded.set(row.id, { ...previous, action: row.action });
          });
          history.value = [...loaded.values()];
        } else history.value = response.data;
        retry.value = undefined;
        pagination.value = response.pagination ?? {};
        lastPage = received;
        activity.evicted.history = false;
        return append;
      } catch (error) {
        if (controller.signal.aborted) return;
        // A different view changed the snapshot. Its page boundaries may no longer match ours.
        if (error instanceof SnapshotInvalidated) {
          retry.value = { reload };
          return;
        }
        retry.value = { page, reload };
        if (pending?.controller === controller && pending.reconnected) {
          cancel();
          return reload(page);
        }
        Logger.error('Failed to fetch history');
        report(i18n('load'));
        throw error;
      } finally {
        if (pending?.controller === controller) {
          clearTimeout(timer);
          pending = undefined;
          pendingRows.value = undefined;
          loading.value = false;
        }
      }
    };
    const task = load();
    pending = { key, controller, timer, task };
    return task;
  };
  // Page numbers shift after a removal. Start again with the same bounds and page size.
  async function reloadAfterEdit() {
    return reloadSelection?.(undefined, true);
  }

  /** Both the retry button and reconnect must use the failed page and its original bounds. */
  function retryHistory() {
    if (pending || !retry.value) return;
    return retry.value.reload(retry.value.page).catch(() => Logger.warn('Unable to retry History'));
  }

  function reconnect() {
    if (pending) {
      // The offline response can still be in flight when the browser signals recovery.
      pending.reconnected = true;
      return;
    }
    return retryHistory();
  }

  return { history, pagination, visible, loading, failed, viewActive, reset, read, reconnect, retryHistory, reloadAfterEdit };
}
