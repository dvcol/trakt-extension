import { debounce } from '@dvcol/common-utils/common/debounce';
import { type TraktExtendedRatings, type TraktRatingRequest, TraktRatingType, type TraktRatingTypes } from '@dvcol/trakt-http-client/models';
import { defineStore, storeToRefs } from 'pinia';
import { computed, reactive, ref } from 'vue';

import type { PersonalRating } from '~/models/personal-page.model';

import { episodeIndex } from '~/models/media-summary.model';
import { PageSize } from '~/models/page-size.model';
import { pageLoaded, pageNotLoaded, type StorePagination } from '~/models/pagination.model';

import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { storage } from '~/utils/browser/browser-storage.utils';
import { useI18n } from '~/utils/i18n.utils';
import { ErrorCount, type ErrorDictionary, shouldRetry } from '~/utils/retry.utils';

import { clearProxy } from '~/utils/vue.utils';

type RatingsLoadingDictionary = Partial<Record<TraktRatingTypes, boolean> & { [key: string]: boolean }>;
type RatingsDictionary = Partial<Record<TraktRatingTypes, Record<string, PersonalRating>>>;
type RatingByType = { [Rating in PersonalRating as `${Rating['type']}s`]: Rating };
type RatingsExtendedDictionary<T extends TraktRatingTypes = TraktRatingTypes> = Partial<Record<T, Record<string, TraktExtendedRatings>>>;
type RatingsPaginationDictionary = Partial<Record<TraktRatingTypes, StorePagination>>;
type RatingsExtendedQuery = { id: string | number; season?: number; episode?: number };

function scoreKey(rating: PersonalRating) {
  if (rating.type === 'movie') return rating.movie.ids.trakt;
  if (rating.type === 'show') return rating.show.ids.trakt;
  if (rating.type === 'episode') return `${rating.show.ids.trakt}-${rating.episode.ids.trakt}`;
  return `${rating.show.ids.trakt}-${rating.season.ids.trakt}`;
}

type RatingsState = {
  pageSize: number;
};

const RatingsStoreConstants = {
  Store: 'data.ratings',
} as const;

export const useRatingsStore = defineStore(RatingsStoreConstants.Store, () => {
  const ratings = reactive<RatingsDictionary>({});
  const extended = reactive<RatingsExtendedDictionary>({});
  const loading = reactive<RatingsLoadingDictionary>({});
  const errors = reactive<ErrorDictionary>({});

  const pageSize = ref(PageSize.p500);
  const paginations = reactive<RatingsPaginationDictionary>({});

  ErrorService.registerDictionary('ratings', errors);

  const i18n = useI18n('rating');

  const saveState = async () =>
    storage.local.set<RatingsState>(RatingsStoreConstants.Store, {
      pageSize: pageSize.value,
    });
  const restoreState = async () => {
    const restored = await storage.local.get<RatingsState>(RatingsStoreConstants.Store);
    if (restored?.pageSize !== undefined) pageSize.value = restored.pageSize;
  };

  const clearState = () => {
    clearProxy(ratings);
    clearProxy(extended);
    clearProxy(loading);
    clearProxy(errors);
    clearProxy(paginations);
  };

  const assignScore = (item: PersonalRating) => {
    const type: TraktRatingTypes = `${item.type}s`;
    ratings[type] ??= {};
    ratings[type][scoreKey(item)] = item;
  };

  const getQuery = (type: TraktRatingTypes) => ({ type, pagination: { page: (paginations[type]?.page ?? 0) + 1, limit: pageSize.value } });

  const fetchRatings = async (type: TraktRatingTypes) => {
    if (loading[type]) {
      Logger.warn('Already fetching ratings', type);
      return;
    }

    if (pageLoaded(paginations[type])) {
      Logger.warn('Already fetched all ratings', type);
      return;
    }

    Logger.debug('Fetching ratings', type);

    loading[type] = true;

    const query = getQuery(type);

    try {
      const { data, pagination } = await TraktService.ratings.get(query);

      data.forEach(assignScore);
      paginations[type] = pagination;
      delete errors[JSON.stringify(query)];
    } catch (error) {
      Logger.error('Failed to fetch ratings', type);
      NotificationService.error(`Failed to fetch ratings '${type}'.`, error);
      errors[JSON.stringify(query)] = ErrorCount.fromDictionary(errors, JSON.stringify(query), error);
      throw error;
    } finally {
      loading[type] = false;
    }
  };

  const updateDictionary = (query: TraktRatingRequest, showId?: number) => {
    const ratedAt = new Date().toISOString();
    query.movies?.forEach(({ ids, rating, rated_at }) =>
      assignScore({ type: 'movie', movie: { ids: { trakt: ids.trakt } }, rating, rated_at: rated_at ?? ratedAt }),
    );
    query.shows?.forEach(({ ids, rating, rated_at }) =>
      assignScore({ type: 'show', show: { ids: { trakt: ids.trakt } }, rating, rated_at: rated_at ?? ratedAt }),
    );
    if (!showId) return;
    const show = { ids: { trakt: showId } };
    query.seasons?.forEach(({ ids, rating, rated_at }) =>
      assignScore({ type: 'season', show, season: { ids: { trakt: ids.trakt } }, rating, rated_at: rated_at ?? ratedAt }),
    );
    query.episodes?.forEach(({ ids, rating, rated_at }) =>
      assignScore({ type: 'episode', show, episode: { ids: { trakt: ids.trakt } }, rating, rated_at: rated_at ?? ratedAt }),
    );
  };

  const addRating = async (type: TraktRatingTypes, query: TraktRatingRequest, showId?: number) => {
    if (loading[type]) {
      Logger.warn('Already fetching or adding ratings', type);
      return;
    }

    Logger.debug('Adding ratings', query);

    loading[type] = true;

    try {
      await TraktService.ratings.add(query);
      updateDictionary(query, showId);
      NotificationService.message.success(i18n('rating_added_success', 'common', 'rating'));
    } catch (error) {
      Logger.error('Failed to add ratings');
      NotificationService.error(i18n('rating_added_error', 'common', 'rating'), error);
      throw error;
    } finally {
      loading[type] = false;
    }
  };

  const removeRating = async (type: TraktRatingTypes, query: TraktRatingRequest, showId?: number) => {
    if (loading[type]) {
      Logger.warn('Already fetching or removing ratings', type);
      return;
    }

    Logger.debug('Removing ratings', query);

    loading[type] = true;

    try {
      await TraktService.ratings.remove(query);
      updateDictionary(query, showId);
      NotificationService.message.success(i18n('rating_remove_success', 'common', 'rating'));
    } catch (error) {
      Logger.error('Failed to remove ratings');
      NotificationService.error(i18n('rating_remove_error', 'common', 'rating'), error);
      throw error;
    } finally {
      loading[type] = false;
    }
  };

  const fetchRating = debounce(async (type: TraktRatingTypes, { id, season, episode }: RatingsExtendedQuery, force?: boolean) => {
    const query = { type, id, season, episode };
    const strQuery = JSON.stringify(query);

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
    if (!query) return !!loading[type];
    return !!loading[JSON.stringify(query)];
  };
  function getRatings<Kind extends TraktRatingTypes>(type: Kind, id: string): RatingByType[Kind] | undefined;
  function getRatings(type: TraktRatingTypes, id: string) {
    return ratings[type]?.[id];
  }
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

  const loadRatings = async (type: TraktRatingTypes, id: string): Promise<PersonalRating | undefined> => {
    while (
      pageNotLoaded(paginations[type]) &&
      !getLoading(type) &&
      !getRatings(type, id) &&
      shouldRetry(errors[JSON.stringify(getQuery(type))], { error: `Ratings for ${type} - ${id.toString()}` })
    ) {
      // eslint-disable-next-line no-await-in-loop
      await fetchRatings(type);
    }

    return getRatings(type, id);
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
    clearState,
    fetchRatings,
    fetchRating,
    getLoading,
    getRatings,
    getRating,
    loadRatings,
    addRating,
    removeRating,
    initListStore,
  };
});

export const useRatingsStoreRefs = () => storeToRefs(useRatingsStore());
