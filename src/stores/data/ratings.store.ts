import { type TraktRatingTypes } from '@dvcol/trakt-http-client/models';
import { defineStore, storeToRefs } from 'pinia';
import { computed, onScopeDispose, reactive, ref, shallowReactive, watch } from 'vue';

import { PageSize } from '~/models/page-size.model';
import { ratingRequest, type RatingQuery, type PublicRatings } from '~/models/public-rating.model';

import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { TraktService } from '~/services/trakt.service';
import { usePersonalRatings } from '~/stores/composable/use-personal-ratings';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';

import { clearProxy } from '~/utils/vue.utils';

type PendingRating = { forced: boolean; done: Promise<void> };

type RatingsState = {
  pageSize: number;
};

const RatingsStoreConstants = {
  Store: 'data.ratings',
} as const;

export const useRatingsStore = defineStore(RatingsStoreConstants.Store, () => {
  const extended = shallowReactive(new Map<string, PublicRatings>());
  const pending = shallowReactive(new Map<string, PendingRating>());
  let lifetime = new AbortController();
  const errors = reactive<ErrorDictionary>({});

  const pageSize = ref(PageSize.p500);
  const personal = usePersonalRatings(pageSize);
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();

  ErrorService.registerDictionary('ratings', errors);

  const saveState = async () =>
    storage.local.set<RatingsState>(RatingsStoreConstants.Store, {
      pageSize: pageSize.value,
    });
  const restoreState = async () => {
    const restored = await storage.local.get<RatingsState>(RatingsStoreConstants.Store);
    if (restored?.pageSize !== undefined) pageSize.value = restored.pageSize;
  };

  function cancelPublicReads() {
    lifetime.abort();
    pending.clear();
    clearProxy(errors);
  }

  // Confirmed scores are public. Pending reads still belong to the profile that started them.
  watch(
    [user, isAuthenticated],
    () => {
      cancelPublicReads();
      lifetime = new AbortController();
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => {
    cancelPublicReads();
    extended.clear();
  });

  function clearState() {
    personal.clear();
    cancelPublicReads();
    extended.clear();
    lifetime = new AbortController();
  }

  async function fetchRating(type: TraktRatingTypes, query: RatingQuery, force?: boolean) {
    const { signal } = lifetime;
    const request = ratingRequest(type, query);
    if (!request || signal.aborted) return;
    const key = JSON.stringify(request);
    const previous = pending.get(key);
    if (previous && (!force || previous.forced)) return previous.done;

    const load = async () => {
      // A force refresh cannot be satisfied by a cache hit. Queue one behind an ordinary read.
      if (previous) await Promise.allSettled([previous.done]);
      if (signal.aborted) return;
      try {
        const rating = await readWithDeadline(active => TraktService.ratings.summary(request, force, active), signal, 15_000);
        if (signal.aborted) return;
        extended.set(key, rating);
        delete errors[key];
      } catch (error) {
        if (signal.aborted || error instanceof SnapshotInvalidated) return;
        errors[key] = ErrorCount.fromDictionary(errors, key, error);
        NotificationService.error(`Failed to fetch rating '${type}'.`, error);
        throw error;
      }
    };

    const done = Promise.resolve()
      .then(load)
      .finally(() => {
        if (pending.get(key)?.done === done) pending.delete(key);
      });
    pending.set(key, { forced: !!force, done });
    return done;
  }

  function getLoading(type: TraktRatingTypes, query?: RatingQuery) {
    if (!query) return personal.isLoading(type);
    const request = ratingRequest(type, query);
    return !!request && pending.has(JSON.stringify(request));
  }

  function getRating(type: TraktRatingTypes, query: RatingQuery) {
    const request = ratingRequest(type, query);
    return request && extended.get(JSON.stringify(request));
  }

  const initListStore = async () => {
    await restoreState();
  };

  return {
    pageSize: computed({
      get: () => pageSize.value,
      set: (value: number) => {
        pageSize.value = value;
        saveState().catch(err => Logger.error('Failed to save ratings settings', { value, err }));
      },
    }),
    pageLifetime: personal.pageLifetime,
    clearState,
    fetchRatings: personal.fetchRatings,
    fetchRating,
    getLoading,
    getRatings: personal.getRatings,
    getRating,
    loadRatings: personal.loadRatings,
    addRating: personal.addRating,
    removeRating: personal.removeRating,
    initListStore,
  };
});

export const useRatingsStoreRefs = () => storeToRefs(useRatingsStore());
