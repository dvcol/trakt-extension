import { onScopeDispose, reactive, shallowReactive, watch } from 'vue';

import type { BaseCacheOption } from '@dvcol/base-http-client';

import { Logger } from '~/services/logger.service';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';
import { clearProxy } from '~/utils/vue.utils';

const READ_TIMEOUT = 15_000;

type PendingRead = {
  controller: AbortController;
  task?: Promise<true | undefined>;
  refresh?: BaseCacheOption;
  reconnected?: boolean;
  input?: BaseCacheOption;
  joined?: boolean;
};

type ResourceKey = string | readonly [string, ...number[]];

/** Tuple positions keep a show's seasons and episodes independent, including zero. */
function resourceKey(address: ResourceKey) {
  return typeof address === 'string' ? address : JSON.stringify(address);
}

type ResourceSource<Snapshot, Address> = {
  label: string;
  /** A progress edit needs a replacement read. Manual detail eviction cancels every queued reader. */
  retryAfterEdit?: boolean;
  read: (address: Address, options: BaseCacheOption, signal: AbortSignal) => Promise<Snapshot>;
  notify?: (error: unknown, address: Address) => void;
  published?: (value: Snapshot, options: BaseCacheOption) => void;
};

/** Share in-flight reads and skip stale completions across view resets, profile switches and reconnects. */
export function useResourceSnapshots<Snapshot, Address extends ResourceKey = string>({
  label,
  retryAfterEdit = false,
  read,
  notify,
  published,
}: ResourceSource<Snapshot, Address>) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const snapshots = shallowReactive(new Map<string, Snapshot>());
  const pending = shallowReactive(new Map<string, PendingRead>());
  const errors = reactive<ErrorDictionary>({});
  const failed = new Map<string, Address>();
  let disposed = false;
  let lifetime: AbortSignal | undefined;

  function clear() {
    const previous = [...pending.values()];
    pending.clear();
    snapshots.clear();
    failed.clear();
    clearProxy(errors);
    previous.forEach(request => request.controller.abort());
  }

  watch([user, isAuthenticated], clear, { flush: 'sync' });

  async function requestSnapshot(address: Address, options: BaseCacheOption = {}) {
    if (disposed || !isAuthenticated.value) return;
    const id = resourceKey(address);
    const active = pending.get(id);
    if (active) {
      // A mutation can finish while the previous read is still in flight. Fetch again once its cache write drains.
      active.joined = true;
      if (options.force) active.refresh = { ...options };
      else if (
        !active.input?.force &&
        !active.refresh?.force &&
        options.retention !== undefined &&
        options.retention < (active.refresh?.retention ?? active.input?.retention ?? Infinity)
      ) {
        // A consumer asking for fresher data must not inherit a more permissive cache hit.
        active.refresh = { ...options };
      }
      return active.task;
    }

    const request: PendingRead = { controller: new AbortController() };
    const { signal } = request.controller;
    const current = () => !signal.aborted && pending.get(id) === request;

    const run = async (input: BaseCacheOption): Promise<true | undefined> => {
      if (!current()) return;
      let continuing = false;
      try {
        request.reconnected = false;
        request.input = input;
        request.joined = false;
        try {
          const next = await readWithDeadline(readSignal => read(address, input, readSignal), signal, READ_TIMEOUT);
          if (!current()) return;
          if (!request.refresh) {
            snapshots.set(id, next);
            if (!current()) return;
            failed.delete(id);
            delete errors[id];
            if (current() && !request.refresh) {
              published?.(next, input);
              return true;
            }
          }
        } catch (error) {
          if (!current()) return;
          if (error instanceof SnapshotInvalidated) {
            if (!retryAfterEdit || !request.joined) return;
            request.refresh ??= { ...input, force: true };
          }
          // An offline request may settle after the browser is already online again.
          if (request.reconnected) request.refresh ??= { ...input, force: true };
          if (!request.refresh) {
            Logger.error(`Failed to fetch ${label}`, id);
            failed.set(id, address);
            errors[id] = ErrorCount.fromDictionary(errors, id, error);
            if (!current()) return;
            notify?.(error, address);
            if (!request.refresh) throw error;
          }
        }
        if (!current() || !request.refresh) return;
        const queued = request.refresh;
        request.refresh = undefined;
        continuing = true;
        return run(queued);
      } finally {
        if (!continuing && current()) pending.delete(id);
      }
    };

    pending.set(id, request);
    const input = failed.has(id) ? { ...options, force: true } : { ...options };
    request.task = run(input);
    return request.task;
  }

  async function load(id: Address, options?: BaseCacheOption) {
    await requestSnapshot(id, options);
  }

  /** A cancelled load settles quietly. A write needs positive confirmation that its replacement was published. */
  async function refresh(id: Address) {
    return (await requestSnapshot(id, { force: true })) === true;
  }

  function retry() {
    pending.forEach(request => {
      request.reconnected = true;
    });
    failed.forEach((address, id) => {
      if (!pending.has(id)) load(address).catch(() => Logger.warn(`Unable to refresh ${label}`));
    });
  }

  function dispose() {
    disposed = true;
    lifetime?.removeEventListener('abort', dispose);
    if (typeof window !== 'undefined') window.removeEventListener('online', retry);
    clear();
  }

  function init(signal?: AbortSignal) {
    if (signal?.aborted) return dispose();
    if (disposed) return;
    lifetime?.removeEventListener('abort', dispose);
    lifetime = signal;
    signal?.addEventListener('abort', dispose, { once: true });
    if (typeof window !== 'undefined') window.addEventListener('online', retry);
  }

  onScopeDispose(dispose);
  return {
    get: (id: Address) => snapshots.get(resourceKey(id)),
    loading: (id: Address) => pending.has(resourceKey(id)),
    errors,
    clear,
    load,
    refresh,
    init,
  };
}
