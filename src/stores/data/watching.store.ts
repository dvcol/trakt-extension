import { wait } from '@dvcol/common-utils/common/promise';
import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, ref } from 'vue';

import type { TraktCheckinRequest } from '@dvcol/trakt-http-client/models';

import type { Watching } from '~/models/watching.model';

import { type ListScrollItem, ListScrollItemType } from '~/models/list-scroll.model';
import { PollingIntervals } from '~/models/polling.model';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useSessionPoll } from '~/stores/composable/use-session-poll';
import { isWatchingMovie, isWatchingShow } from '~/stores/composable/use-watching.js';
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

export const useWatchingStore = defineStore(WatchingStoreConstants.Store, () => {
  const loading = reactive<override>({});
  const watching = ref<Watching>();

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

  const cancel = async (action: Watching['action'] = watching.value?.action ?? 'checkin') => {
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
      await TraktService.checkin.cancel();
      NotificationService.message.success(i18n(`cancel_${action}_success`));
    } catch (e) {
      Logger.error('Failed to cancel');
      NotificationService.error(i18n(`cancel_${action}_failed`), e);
      throw e;
    } finally {
      loading.cancel = false;
      await fetchWatching();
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

  const isWatchingListItem = (item?: ListScrollItem) => {
    if (!item) return false;
    if (!watching.value) return false;
    if (isWatchingShow(watching.value) && item.type === ListScrollItemType.Episode) {
      return watching.value.episode?.ids.trakt === item?.id;
    }
    if (isWatchingMovie(watching.value) && item.type === ListScrollItemType.Movie) {
      return watching.value.movie?.ids.trakt === item?.id;
    }
    return false;
  };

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
    isWatching: computed(() => watching.value?.expires_at && new Date(watching.value.expires_at).getTime() > Date.now()),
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
