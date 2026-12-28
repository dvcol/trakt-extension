import { onScopeDispose, ref, watch } from 'vue';

import type { Ref } from 'vue';

import { Logger } from '~/services/logger.service';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { createConnectionStatus } from '~/utils/browser/connection-status.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { useDocumentVisible } from '~/utils/store.utils';

type PollOptions<T> = {
  label: string;
  interval: Ref<number>;
  restore: (signal: AbortSignal) => Promise<void>;
  read: (account: string, signal: AbortSignal) => Promise<T>;
  apply: (data: T, account: string) => void | Promise<void>;
  reset?: () => void;
  cleanup?: () => void;
  initialWhenDisabled?: boolean;
};

const pollTimeout = 15000;
const settingsTimeout = 3000;

/** Own exactly one scheduler and one foreground read for this view and account. */
export function useSessionPoll<T>(options: PollOptions<T>) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const loading = ref(false);
  let lifetime = new AbortController();
  let active: { task: Promise<void>; controller: AbortController } | undefined;
  let failed = false;
  const connection = createConnectionStatus();

  function cancelRead() {
    active?.controller.abort();
    active = undefined;
    loading.value = false;
  }

  function refresh(): Promise<void> {
    if (!isAuthenticated.value || !user.value || lifetime.signal.aborted) return Promise.resolve();
    if (active) return active.task;
    const owner = user.value;
    const controller = new AbortController();
    const { signal } = controller;
    const release = watch([user, isAuthenticated], cancelRead, { flush: 'sync' });
    const task = async () => {
      loading.value = true;
      try {
        const data = await readWithDeadline(request => options.read(owner, request), signal, pollTimeout);
        if (signal.aborted) return;
        failed = false;
        return options.apply(data, owner);
      } catch (error) {
        if (signal.aborted) return;
        failed = true;
        throw error;
      } finally {
        release();
        if (active?.controller === controller) {
          active = undefined;
          loading.value = false;
        }
      }
    };
    active = { controller, task: task() };
    return active.task;
  }

  function update() {
    if (!connection.online || document.hidden || lifetime.signal.aborted || !isAuthenticated.value) return;
    refresh().catch(() => Logger.warn(`Unable to update ${options.label}`));
  }

  function subscribe(signal: AbortSignal) {
    let interval: ReturnType<typeof setInterval> | undefined;
    let suspended = false;
    function reconcile(reason: 'start' | 'interval' | 'resume' = 'resume') {
      clearInterval(interval);
      suspended = document.hidden;
      if (!connection.recheck() || suspended || !isAuthenticated.value || signal.aborted) {
        cancelRead();
        return;
      }
      if (options.interval.value > 0) interval = setInterval(update, options.interval.value);
      if (reason === 'resume' || options.interval.value > 0 || (reason === 'start' && options.initialWhenDisabled)) update();
    }
    // Focus and page restoration can follow visibility and connectivity in either order.
    function resume() {
      if (document.hidden) return;
      const previous = connection.online;
      if (suspended || connection.recheck() !== previous) reconcile();
    }
    function disconnect() {
      connection.update(false);
      clearInterval(interval);
      failed = true;
      cancelRead();
    }
    function reconnect() {
      if (connection.online && !failed) return;
      connection.update(true);
      reconcile();
    }
    const session = ref(0);
    const stopProfile = watch(
      [user, isAuthenticated],
      () => {
        session.value += 1;
        cancelRead();
        failed = false;
        options.reset?.();
        clearInterval(interval);
      },
      { flush: 'sync' },
    );
    const stopSchedule = watch(session, () => reconcile());
    const stopInterval = watch(options.interval, () => reconcile('interval'));
    const unsubscribe = useDocumentVisible({ onVisibilityChange: () => reconcile() });
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('offline', disconnect);
    window.addEventListener('online', reconnect);
    signal.addEventListener(
      'abort',
      () => {
        clearInterval(interval);
        stopProfile();
        stopSchedule();
        stopInterval();
        unsubscribe();
        window.removeEventListener('focus', resume);
        window.removeEventListener('pageshow', resume);
        window.removeEventListener('offline', disconnect);
        window.removeEventListener('online', reconnect);
      },
      { once: true },
    );
    connection.update(navigator.onLine !== false);
    reconcile('start');
  }

  function destroy() {
    lifetime.abort();
    cancelRead();
    failed = false;
    options.reset?.();
    options.cleanup?.();
  }
  onScopeDispose(destroy);

  async function init(signal?: AbortSignal) {
    destroy();
    if (signal?.aborted) return;
    lifetime = new AbortController();
    const current = lifetime.signal;
    signal?.addEventListener('abort', destroy, { once: true });
    current.addEventListener('abort', () => signal?.removeEventListener('abort', destroy), { once: true });
    try {
      await readWithDeadline(options.restore, current, settingsTimeout);
    } catch {
      if (!current.aborted) Logger.warn(`Unable to restore ${options.label} preferences`);
    }
    if (!current.aborted) subscribe(current);
  }

  return { init, destroy, refresh, loading };
}
