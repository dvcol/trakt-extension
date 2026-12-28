import { defineStore, storeToRefs } from 'pinia';

import { computed, ref, watch } from 'vue';

import type { ListScrollItem } from '~/models/list-scroll.model';

import { PollingIntervals } from '~/models/polling.model';
import { listCheckinQuery, viewingMatch, type Watching, type Cancellation, type CheckinPayload, type RefreshProgress } from '~/models/watching.model';

import { Logger } from '~/services/logger.service';
import { TraktService } from '~/services/trakt.service';
import { useSessionPoll } from '~/stores/composable/use-session-poll';
import { useWatchingCommands } from '~/stores/composable/use-watching-commands';
import { storage } from '~/utils/browser/browser-storage.utils';

const WatchingStoreConstants = {
  Store: 'data.watching',
  DefaultPolling: PollingIntervals.ThirtySeconds,
} as const;

type WatchingState = {
  polling?: number;
  override?: boolean;
};

// Browser timers use a signed 32-bit delay. Recheck long viewings without wrapping to a short timeout.
const maxTimerDelay = 2_147_483_647;

/** Keep the bar, detail panels and row actions on the same active viewing, even when polling stops. */
function useActiveViewing() {
  const watching = ref<Watching>();
  watch(
    [watching, () => watching.value?.expires_at],
    ([current, expiration], _, onCleanup) => {
      if (!current) return;
      const deadline = expiration ? Date.parse(expiration) : Number.NaN;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const recheck = () => {
        if (watching.value !== current) return;
        clearTimeout(timer);
        const remaining = deadline - Date.now();
        if (remaining > 0) timer = setTimeout(recheck, Math.min(remaining, maxTimerDelay));
        else watching.value = undefined;
      };

      document.addEventListener('visibilitychange', recheck);
      window.addEventListener('pageshow', recheck);
      window.addEventListener('focus', recheck);
      onCleanup(() => {
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', recheck);
        window.removeEventListener('pageshow', recheck);
        window.removeEventListener('focus', recheck);
      });
      recheck();
    },
    { flush: 'sync' },
  );
  return watching;
}

export const useWatchingStore = defineStore(WatchingStoreConstants.Store, () => {
  const watching = useActiveViewing();

  const polling = ref(WatchingStoreConstants.DefaultPolling);
  const override = ref(true);

  const saveState = () =>
    storage.local.set<WatchingState>(WatchingStoreConstants.Store, {
      polling: polling.value,
      override: override.value,
    });

  const restoreState = async (signal: AbortSignal) => {
    const restored = await storage.local.get<WatchingState>(WatchingStoreConstants.Store);

    if (signal.aborted) return;
    if (restored?.polling !== undefined) polling.value = restored.polling;
    if (restored?.override) override.value = restored.override;
  };

  const unconfirmed = ref(false);
  const poll = useSessionPoll({
    label: 'watching',
    interval: polling,
    restore: restoreState,
    profile: account => TraktService.checkin.lifetime(account),
    read: (account, signal) => TraktService.checkin.watching(account, undefined, signal),
    apply: data => {
      watching.value = data;
      unconfirmed.value = false;
    },
    reset,
  });

  // Interrupted reads also leave playback unknown. Only a fresh response can unlock another write.
  const commands = useWatchingCommands(watching, async () => {
    unconfirmed.value = true;
    try {
      await poll.refreshAfterWrite();
    } finally {
      if (unconfirmed.value) watching.value = undefined;
    }
  });
  function reset() {
    commands.reset();
    watching.value = undefined;
    unconfirmed.value = false;
  }
  const stale = computed(() => unconfirmed.value && !commands.loading.value);
  const cancel = (confirmation?: Cancellation, refresh?: RefreshProgress) =>
    poll.stopped() || stale.value ? Promise.resolve(false) : commands.cancel(confirmation, refresh);
  const checkin = (query: CheckinPayload, replace = override.value, refresh?: RefreshProgress) =>
    poll.stopped() || stale.value ? Promise.resolve(false) : commands.checkin(query, replace, refresh);

  const isWatchingListItem = (item?: ListScrollItem) => viewingMatch(watching.value, listCheckinQuery(item)) === 'current';

  return {
    watching,
    polling: computed({
      get: () => polling.value,
      set: (value: number = WatchingStoreConstants.DefaultPolling) => {
        polling.value = value;
        saveState().catch(e => Logger.error('Failed to save watching state', e));
      },
    }),
    override: computed({
      get: () => override.value,
      set: (value: boolean) => {
        override.value = value;
        saveState().catch(e => Logger.error('Failed to save watching state', e));
      },
    }),
    isWatching: computed(() => watching.value !== undefined),
    stale,
    refreshing: poll.loading,
    cancelling: commands.cancelling,
    checkingIn: commands.checkingIn,
    loading: commands.loading,
    initWatchingStore: poll.init,
    destroyWatchingStore: poll.destroy,
    fetchWatching: poll.refresh,
    checkin,
    cancel,
    isWatchingListItem,
  };
});

export const useWatchingStoreRefs = () => storeToRefs(useWatchingStore());
