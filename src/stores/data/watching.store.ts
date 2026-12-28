import { wait } from '@dvcol/common-utils/common/promise';
import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, ref, watch } from 'vue';

import type { TraktCheckinRequest } from '@dvcol/trakt-http-client/models';

import type { ListScrollItem } from '~/models/list-scroll.model';

import { PollingIntervals } from '~/models/polling.model';
import { listCheckinQuery, viewingMatch, type Watching, type Cancellation } from '~/models/watching.model';

import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useSessionPoll } from '~/stores/composable/use-session-poll';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { useI18n } from '~/utils/i18n.utils';

const WatchingStoreConstants = {
  Store: 'data.watching',
  DefaultPolling: PollingIntervals.ThirtySeconds,
} as const;

type WatchingState = {
  polling?: number;
  override?: boolean;
};

type override = {
  checkin?: boolean;
  cancel?: boolean;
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
  const loading = reactive<override>({});
  const watching = useActiveViewing();

  const polling = ref(WatchingStoreConstants.DefaultPolling);
  const override = ref(true);

  const i18n = useI18n('watching');

  const { isAuthenticated } = useAuthSettingsStoreRefs();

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

  const {
    init: initWatchingStore,
    destroy: destroyWatchingStore,
    refresh: fetchWatching,
  } = useSessionPoll({
    label: 'watching',
    interval: polling,
    restore: restoreState,
    read: (account, signal) => TraktService.checkin.watching(account, undefined, signal),
    apply: data => {
      watching.value = data;
    },
    reset: () => {
      watching.value = undefined;
    },
  });

  const cancel = async (confirmation?: Cancellation) => {
    const action = confirmation?.target.action ?? watching.value?.action ?? 'checkin';
    if (!isAuthenticated.value) {
      Logger.error('Cannot cancel, user is not authenticated');
      return;
    }
    if (loading.cancel) {
      Logger.warn('Already cancelling');
    }

    loading.cancel = true;

    Logger.debug('Cancelling');

    try {
      const response = await TraktService.checkin.cancel(confirmation);
      if (confirmation && (!response || !confirmation.ownsSession())) return false;
      NotificationService.message.success(i18n(`cancel_${action}_success`));
      return true;
    } catch (e) {
      if (confirmation && !confirmation.ownsSession()) return false;
      Logger.error('Failed to cancel');
      NotificationService.error(i18n(`cancel_${action}_failed`), e);
      throw e;
    } finally {
      loading.cancel = false;
      if (!confirmation || confirmation.ownsSession()) await fetchWatching();
    }
  };

  const checkin = async (query: TraktCheckinRequest, _override = override.value) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot check in, user is not authenticated');
      return;
    }
    if (loading.checkin) {
      Logger.warn('Already checking in');
    }

    loading.checkin = true;

    Logger.debug('Checking in', query);

    try {
      await TraktService.checkin.checkin(query);
      NotificationService.message.success(i18n('checkin_success'));
    } catch (e) {
      Logger.error('Failed to check in');
      if (e instanceof Response && e?.status === 409) {
        Logger.warn('Checkin already in progress');
        if (_override) {
          await wait(1000);
          await cancel();
          await wait(1000);
          await checkin(query, false);
        } else {
          NotificationService.error(i18n('checkin_in_progress'), e);
        }
      } else {
        NotificationService.error(i18n('checkin_failed'), e);
        throw e;
      }
    } finally {
      loading.checkin = false;
      await fetchWatching();
    }
  };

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
    cancelling: computed(() => loading.cancel),
    checkingIn: computed(() => loading.checkin),
    loading: computed(() => loading.cancel || loading.checkin),
    initWatchingStore,
    destroyWatchingStore,
    checkin,
    cancel,
    isWatchingListItem,
  };
});

export const useWatchingStoreRefs = () => storeToRefs(useWatchingStore());
