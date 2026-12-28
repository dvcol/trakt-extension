import { onActivated, onBeforeMount, onDeactivated, onScopeDispose, watch, type Ref } from 'vue';

import { Logger } from '~/services/logger.service';
import { useWatchingStoreRefs } from '~/stores/data/watching.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';

import { createConnectionStatus } from '~/utils/browser/connection-status.utils';

type ListRefresh = {
  refresh: () => Promise<unknown> | undefined;
  scrolled: Ref<boolean>;
  panelOpen: Ref<boolean>;
};

/** Defer playback and foreground refreshes until replacing the first page is safe. */
export function usePlaybackRefresh({ refresh, scrolled, panelOpen }: ListRefresh) {
  const { isWatching } = useWatchingStoreRefs();
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  let active = false;
  const connection = createConnectionStatus();
  let pending = false;

  function flush() {
    if (!active || !pending || scrolled.value || panelOpen.value || !isAuthenticated.value) return;
    if (!connection.recheck() || document.hidden) return;
    pending = false;
    refresh()?.catch(() => Logger.warn('Unable to refresh list after playback'));
  }
  function visibility() {
    if (document.hidden) pending = true;
    else flush();
  }
  function disconnect() {
    connection.update(false);
  }
  function reconnect() {
    connection.update(true);
    flush();
  }
  function activate() {
    if (active) return;
    active = true;
    connection.update(navigator.onLine !== false);
    pending = document.hidden;
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('focus', flush);
    window.addEventListener('pageshow', flush);
    window.addEventListener('offline', disconnect);
    window.addEventListener('online', reconnect);
  }
  function deactivate() {
    active = false;
    pending = false;
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('focus', flush);
    window.removeEventListener('pageshow', flush);
    window.removeEventListener('offline', disconnect);
    window.removeEventListener('online', reconnect);
  }

  onBeforeMount(activate);
  onActivated(activate);
  onDeactivated(deactivate);
  onScopeDispose(deactivate);
  watch([isWatching, user, isAuthenticated], ([, owner, signedIn], [, previous, wasSignedIn]) => {
    pending = active && signedIn && wasSignedIn && owner === previous;
    flush();
  });
  watch([scrolled, panelOpen], flush);
}
