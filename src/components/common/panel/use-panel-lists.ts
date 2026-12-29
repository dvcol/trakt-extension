import { computed, watch } from 'vue';

import { listKey, matchesListPreference } from '~/models/list.model';
import { Logger } from '~/services/logger.service';
import { useListStore } from '~/stores/data/list.store';
import { useListsStoreRefs } from '~/stores/data/lists.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useExtensionSettingsStoreRefs } from '~/stores/settings/extension.store';

/** The panel may mount before discovery finishes. Only read lists the current viewer can still select. */
export function usePanelLists(force = false) {
  const { myLists } = useListsStoreRefs();
  const { loadLists, loadListsPageSize } = useExtensionSettingsStoreRefs();
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const { fetchAll } = useListStore();
  const selected = computed(() => myLists.value.filter(list => loadLists.value.some(preference => matchesListPreference(preference, list))));
  watch(
    [user, isAuthenticated, loadListsPageSize, () => JSON.stringify(selected.value.map(listKey))],
    ([, authenticated, limit], _, cleanup) => {
      if (!authenticated || !selected.value.length) return;
      const request = new AbortController();
      cleanup(() => request.abort());
      fetchAll(selected.value, { limit, signal: request.signal }, force).catch(() => Logger.warn('Unable to prefetch panel lists'));
    },
    { immediate: true },
  );
}
