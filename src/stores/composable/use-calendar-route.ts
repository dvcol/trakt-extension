import { onActivated, onBeforeMount, onDeactivated, watch, type Ref } from 'vue';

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
  invalidation?: Ref<number>;
  scrolledOut?: Ref<boolean>;
};

/** Keep a cached route detached while hidden, then load the current profile once it is ready. */
export function useCalendarRoute({ center, rows, loading, reload, refresh, invalidation, scrolledOut }: Options) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  let active = true;
  const canLoad = () => active && isAuthenticated.value && !loading.value;
  /** The store records and reports read failures. DOM and lifecycle callbacks have no consumer for a rejected read. */
  const run = async (request: () => Promise<unknown>) => {
    if (!canLoad()) return;
    try {
      await request();
    } catch {
      Logger.debug('Calendar route update failed');
    }
  };
  const load = () => run(reload);

  // Mount the virtual list in its loading state so the first scroll has a target.
  onBeforeMount(load);
  onDeactivated(() => {
    active = false;
  });
  onActivated(() => {
    if (active) return;
    active = true;
    if (!rows.value.length || invalidation?.value) return load();
  });
  watch([user, isAuthenticated], load, { flush: 'sync' });
  watch(() => dayKey(center.value), load);
  if (invalidation)
    watch(invalidation, dirty => {
      if (dirty && !scrolledOut?.value) return load();
    });

  useActiveAndDocumentVisible({
    onVisible: () => run(refresh),
  });
  return { run };
}
