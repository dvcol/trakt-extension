import { debounce } from '@dvcol/common-utils/common/debounce';
import { type TraktExtendedRatings, TraktRatingType, type TraktRatingTypes } from '@dvcol/trakt-http-client/models';
import { defineStore, storeToRefs } from 'pinia';
import { computed, reactive, ref } from 'vue';

import { episodeIndex } from '~/models/media-summary.model';
import { PageSize } from '~/models/page-size.model';

import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { usePersonalRatings } from '~/stores/composable/use-personal-ratings';
import { storage } from '~/utils/browser/browser-storage.utils';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';

import { clearProxy } from '~/utils/vue.utils';

type RatingsLoadingDictionary = Partial<Record<string, boolean>>;
type RatingsExtendedDictionary<T extends TraktRatingTypes = TraktRatingTypes> = Partial<Record<T, Record<string, TraktExtendedRatings>>>;
type RatingsExtendedQuery = { id: string | number; season?: number; episode?: number };

function ratingKey(type: TraktRatingTypes, { id, season, episode }: RatingsExtendedQuery) {
  return JSON.stringify({ type, id, season, episode });
}

type RatingsState = {
  pageSize: number;
};

const RatingsStoreConstants = {
  Store: 'data.ratings',
} as const;

export const useRatingsStore = defineStore(RatingsStoreConstants.Store, () => {
  const extended = reactive<RatingsExtendedDictionary>({});
  const loading = reactive<RatingsLoadingDictionary>({});
  const errors = reactive<ErrorDictionary>({});

  const pageSize = ref(PageSize.p500);
  const personal = usePersonalRatings(pageSize);

  ErrorService.registerDictionary('ratings', errors);

  const saveState = async () =>
    storage.local.set<RatingsState>(RatingsStoreConstants.Store, {
      pageSize: pageSize.value,
    });
  const restoreState = async () => {
    const restored = await storage.local.get<RatingsState>(RatingsStoreConstants.Store);
    if (restored?.pageSize !== undefined) pageSize.value = restored.pageSize;
  };

  const clearState = () => {
    personal.clear();
    clearProxy(extended);
    clearProxy(loading);
    clearProxy(errors);
  };

  const fetchRating = debounce(async (type: TraktRatingTypes, { id, season, episode }: RatingsExtendedQuery, force?: boolean) => {
    const query = { type, id, season, episode };
    const strQuery = ratingKey(type, query);

    if (loading[strQuery]) {
      Logger.warn('Already fetching rating', query);
      return;
    }

    Logger.debug('Fetching rating', query);

    loading[strQuery] = true;

    try {
      if (!extended[type]) extended[type] = {};

      switch (type) {
        case TraktRatingType.Movies:
          extended[type][id] = await TraktService.ratings.movie(id, force);
          break;
        case TraktRatingType.Shows:
          extended[type][id] = await TraktService.ratings.show(id, force);
          break;
        case TraktRatingType.Seasons:
          if (!episodeIndex(season)) return Logger.error('Season is required for season ratings', query);
          extended[type][`${id}-${season}`] = await TraktService.ratings.season(id, season, force);
          break;
        case TraktRatingType.Episodes:
          if (!episodeIndex(season) || !episodeIndex(episode)) return Logger.error('Season and episode are required for episode ratings', query);
          extended[type][`${id}-${season}-${episode}`] = await TraktService.ratings.episode(id, season, episode, force);
          break;
        default:
          Logger.error('Invalid rating type', query);
      }
    } catch (error) {
      Logger.error('Failed to fetch rating', query);
      NotificationService.error(`Failed to fetch rating '${type}'.`, error);
      errors[strQuery] = ErrorCount.fromDictionary(errors, strQuery, error);
      throw error;
    } finally {
      loading[strQuery] = false;
    }
  });

  const getLoading = (type: TraktRatingTypes, query?: RatingsExtendedQuery) => {
    if (!query) return personal.isLoading(type);
    return !!loading[ratingKey(type, query)];
  };
  const getRating = <T extends TraktRatingTypes, R = TraktExtendedRatings>(type: T, { id, season, episode }: RatingsExtendedQuery): R | undefined => {
    switch (type) {
      case TraktRatingType.Movies:
        return extended[type]?.[id] as R;
      case TraktRatingType.Shows:
        return extended[type]?.[id] as R;
      case TraktRatingType.Seasons:
        return extended[type]?.[`${id}-${season}`] as R;
      case TraktRatingType.Episodes:
        return extended[type]?.[`${id}-${season}-${episode}`] as R;
      default:
        return undefined;
    }
  };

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
