import { onActivated, onBeforeMount, onDeactivated, onScopeDispose, watch, type Ref } from 'vue';

import type { CalendarDirection, CalendarEdge } from './use-calendar-window';

import { dayKey } from '~/models/calendar-day.model';
import { Logger } from '~/services/logger.service';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useActiveAndDocumentVisible } from '~/utils/store.utils';

type Options = {
  center: Ref<Date>;
  rows: Ref<readonly unknown[]>;
  loading: Ref<boolean>;
  reload: () => Promise<void>;
  refresh: () => Promise<unknown>;
  edges: Record<CalendarEdge, () => Promise<void>>;
  filter?: Ref<string>;
  invalidation?: Ref<number>;
  scrolledOut?: Ref<boolean>;
};

/** Keep a cached route detached while hidden, then load the current profile once it is ready. */
export function useCalendarRoute({ center, rows, loading, reload, refresh, edges, filter, invalidation, scrolledOut }: Options) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  let active = true;
  type Demand = { edge?: CalendarEdge };
  let demand: Demand | undefined;
  const onPendingScroll = (edge?: CalendarEdge) => {
    if (demand) demand.edge = edge;
  };
  const cancel = () => {
    demand = undefined;
  };
  const canLoad = () => active && isAuthenticated.value && !loading.value;
  /** The store records and reports read failures. DOM and lifecycle callbacks have no consumer for a rejected read. */
  const run = async (request: () => Promise<unknown>, direction: CalendarDirection = 'reload'): Promise<void> => {
    if (!canLoad()) return;
    const pending: Demand = {};
    demand = direction === 'reload' ? undefined : pending;
    try {
      await request();
    } catch {
      Logger.debug('Calendar route update failed');
    }
    // Wait for the prepend compensation before capturing the opposite edge’s anchor.
    if (demand !== pending) return;
    cancel();
    const next = pending.edge;
    if (next && next !== direction) await run(edges[next], next);
  };
  const load = () => run(reload);

  // Mount the virtual list in its loading state so the first scroll has a target.
  onBeforeMount(load);
  const detach = () => {
    active = false;
    cancel();
  };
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
    active = true;
    if (!rows.value.length || invalidation?.value) return load();
  });
  watch([user, isAuthenticated], load, { flush: 'sync' });
  watch(() => dayKey(center.value), load);
  if (invalidation)
    watch(invalidation, dirty => {
      if (!dirty) return;
      cancel();
      if (!scrolledOut?.value) return load();
    });

  useActiveAndDocumentVisible({
    onVisible: () => run(refresh),
  });
  return { run, onPendingScroll };
}
