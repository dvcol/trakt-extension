import { onActivated, onBeforeMount, onDeactivated, onScopeDispose, ref, watch, type Ref } from 'vue';

import type { CalendarDirection, CalendarEdge } from './use-calendar-window';

import { Logger } from '~/services/logger.service';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { createConnectionStatus } from '~/utils/browser/connection-status.utils';

type Options = {
  center: Ref<Date>;
  syncDay: () => void;
  replacing: Ref<boolean>;
  rows: Ref<readonly unknown[]>;
  loading: Ref<boolean>;
  failed: Ref<CalendarDirection | undefined>;
  reload: () => Promise<void>;
  refresh: () => Promise<unknown>;
  edges: Record<CalendarEdge, () => Promise<void>>;
  filter?: Ref<string>;
  invalidation?: Ref<number>;
  waitingForActivity?: Ref<boolean>;
  scrolledOut?: Ref<boolean>;
};

/** Keep a cached route detached while hidden, then load the current profile once it is ready. */
export function useCalendarRoute(options: Options) {
  const { center, syncDay, replacing, rows, loading, failed, reload, refresh, edges, filter, invalidation, scrolledOut } = options;
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const connection = createConnectionStatus();
  const reconnected = ref(false);
  let active = false;
  type Demand = { edge?: CalendarEdge };
  let demand: Demand | undefined;
  const onPendingScroll = (edge?: CalendarEdge) => {
    if (demand) demand.edge = edge;
    else if (edge && options.waitingForActivity?.value && active && !document.hidden && !filter?.value) demand = { edge };
  };
  const cancel = () => {
    demand = undefined;
  };
  const canLoad = () => active && !document.hidden && !filter?.value && isAuthenticated.value && !loading.value;
  /** The store records and reports read failures. DOM and lifecycle callbacks have no consumer for a rejected read. */
  const run = async (request: () => Promise<unknown>, direction: CalendarDirection = 'reload', interrupted?: CalendarEdge): Promise<void> => {
    if (!canLoad()) return;
    reconnected.value = false;
    connection.recheck();
    const pending: Demand = { edge: direction === 'reload' ? interrupted : direction };
    // A refresh keeps the current dates scrollable. A new selection has no usable edges yet.
    demand = replacing.value || !rows.value.length ? undefined : pending;
    try {
      await request();
    } catch {
      // After a failed refresh, retry the same dates before extending the window.
      if (direction === 'reload' && demand === pending) cancel();
      Logger.debug('Calendar route update failed');
    }
    // Wait for scroll compensation and keep an interrupted edge until cache eviction finishes.
    if (demand !== pending || loading.value) return;
    cancel();
    const next = pending.edge;
    if (next && next !== direction) await run(edges[next], next);
  };
  const load = () => run(reload);

  /** A reconnect can arrive before an interrupted read settles. Only retry a failed full window. */
  const reconnect = () => {
    if (connection.online) return;
    connection.update(true);
    reconnected.value = true;
  };
  const disconnect = () => {
    connection.update(false);
    reconnected.value = false;
  };
  watch([reconnected, loading], ([ready, busy]) => {
    if (!ready || busy) return;
    reconnected.value = false;
    if (failed.value === 'reload') return run(refresh);
  });

  // Timers can be suspended indefinitely in an installed PWA. Recheck the civil day on wake.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let suspended = false;
  const schedule = () => {
    clearTimeout(timer);
    suspended = document.hidden;
    if (!active || suspended) return;
    syncDay();
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    timer = setTimeout(schedule, midnight.getTime() - now.getTime());
  };
  const visible = () => {
    schedule();
    if (document.hidden) return cancel();
    return run(refresh);
  };
  /** A clock or network change during suspension may only be observable on focus. */
  const focus = () => {
    if (document.hidden) return;
    if (suspended) return visible();
    const wasOnline = connection.online;
    if (connection.recheck() && !wasOnline) reconnected.value = true;
    schedule();
  };
  const show = (event: PageTransitionEvent) => {
    if (event.persisted) visible();
  };
  const attach = () => {
    active = true;
    connection.update(navigator.onLine !== false);
    window.addEventListener('offline', disconnect);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pageshow', show);
    window.addEventListener('focus', focus);
    schedule();
  };
  const detach = () => {
    active = false;
    reconnected.value = false;
    window.removeEventListener('offline', disconnect);
    window.removeEventListener('online', reconnect);
    cancel();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('pageshow', show);
    window.removeEventListener('focus', focus);
  };
  onBeforeMount(() => {
    attach();
    return load();
  });
  onDeactivated(detach);
  onScopeDispose(detach);
  if (filter) watch(filter, cancel, { flush: 'sync' });
  watch(
    () => rows.value.length === 0,
    empty => {
      if (empty) cancel();
    },
    { flush: 'sync' },
  );
  onActivated(() => {
    if (active) return;
    attach();
    if (!rows.value.length || replacing.value || invalidation?.value) return load();
  });
  watch([user, isAuthenticated], load, { flush: 'sync' });
  watch(center, () => {
    cancel();
    return load();
  });
  if (invalidation)
    watch([invalidation, () => !!filter?.value, () => !!scrolledOut?.value], ([dirty, filtering, away], [previous]) => {
      if (!dirty) return;
      const edge = demand?.edge;
      if (dirty !== previous) cancel();
      if (filtering) return;
      // A new day supersedes the old viewport. Refreshing the same dates keeps the last scroll.
      if (replacing.value) return load();
      if (!away) return run(refresh, 'reload', edge);
      if (edge && dirty !== previous) return run(edges[edge], edge);
    });

  return { run, onPendingScroll };
}
