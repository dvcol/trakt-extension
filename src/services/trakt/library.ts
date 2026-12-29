import type { LibraryRead, LibraryRequest } from './v2-api';
import type { ListEntity } from '~/models/list.model';
import type { PersonalRating } from '~/models/personal-page.model';
import type { PublicRatingRequest } from '~/models/public-rating.model';

import { listAddress, ListType } from '~/models/list.model';

type Page = { pagination?: { page?: number; limit?: number }; extended?: 'full' };
type HistoryFilter = { type?: 'movies' | 'shows' | 'episodes'; start_at?: string; end_at?: string };
type ExportSource = ListEntity | { type: 'history'; filter: HistoryFilter };
type MoviesAndShows = 'movies' | 'shows';
type Media = MoviesAndShows | 'seasons' | 'episodes';
type Sort = 'rank' | 'added' | 'released' | 'title';
type WatchlistQuery = Page & { type?: Media; sort?: Sort };
type FavoritesQuery = Page & { type?: MoviesAndShows; sort?: Sort };
type CollectionQuery = Page & { type: MoviesAndShows };
type ListItemType = Media | 'person';
type ListItemsQuery = Page & { id: string; list_id: string; type?: ListItemType | ListItemType[] };
type RatingsQuery = Page & { type?: Media | 'all'; rating?: PersonalRating['rating'] };

/** Preserve Trakt's mixed ranking when the caller leaves the type unset. */
function rankedList(source: 'watchlist' | 'favorites', { type, sort, pagination, extended }: WatchlistQuery): LibraryRequest {
  if (sort && !type) throw new TypeError('Sorting requires a list type');
  const params = { ...pagination, extended };
  return ({ sync }, options) => {
    if (source === 'watchlist') {
      if (!type) return sync.watchlistAll(params, options);
      if (sort) return sync.watchlistSorted(type, sort, params, options);
      return sync.watchlistByType(type, params, options);
    }
    if (!type) return sync.favoritesAll(params, options);
    if (sort) return sync.favoritesSorted(type, sort, params, options);
    return sync.favoritesByType(type, params, options);
  };
}

/** Personal lists support paginated results. Trakt returns collaborations as a single catalog. */
function listCatalog(user: string, collaboration?: boolean): LibraryRead {
  if (collaboration) return ({ users }, options) => users.listsCollaborations(user, undefined, options);
  return {
    pages:
      cursor =>
      ({ users }, options) =>
        users.listsPersonal(user, cursor, options),
  };
}

/** The generic collection route supports numeric pagination for both movies and shows. */
function collection({ type, pagination, extended }: CollectionQuery): LibraryRequest {
  return ({ sync }, options) => sync.collectionAll(type, { ...pagination, extended }, options);
}

const listTypes = { movies: 'movie', shows: 'show', seasons: 'season', episodes: 'episode', person: 'person' } as const;

/** Shared lists use the owner's slug. The viewer supplies only the authorization. */
function listItems({ id, list_id: listId, type, pagination, extended }: ListItemsQuery): LibraryRequest {
  const selected = type === undefined ? [] : [type].flat();
  const filter = selected.map(item => listTypes[item]).join(',') || undefined;
  return ({ users }, options) => users.listsListItems(id, listId, { ...pagination, type: filter, extended }, options);
}

/** Choose the export route once the viewer has selected a destination. */
function exportRequest(list: ExportSource, pagination: { page: number; limit: number }): LibraryRequest {
  const query = { extended: 'full', pagination } as const;
  switch (list.type) {
    case ListType.History: {
      const { type, start_at: start, end_at: end } = 'filter' in list ? list.filter : {};
      const params = { ...pagination, extended: query.extended, start_at: start, end_at: end };
      return ({ sync }, options) => {
        if (type) return sync.historyByType(type, params, options);
        return sync.historyAll(params, options);
      };
    }
    case ListType.Favorites:
    case ListType.Watchlist:
      return rankedList(list.type, query);
    case ListType.Collection:
      if (!list.scope) throw new Error('Missing collection type');
      return collection({ ...query, type: list.scope });
    case ListType.List:
    case ListType.Collaboration:
      return listItems({ ...query, ...listAddress(list) });
    default:
      throw new Error('Unsupported export type');
  }
}

/** A numeric rating filter occupies the segment after the media type. */
function personalRatings({ type, rating, pagination, extended }: RatingsQuery): LibraryRequest {
  const params = { ...pagination, extended };
  return ({ sync }, options) => {
    if (rating !== undefined) return sync.ratingsGet(type ?? 'all', String(rating), params, options);
    if (!type || type === 'all') return sync.ratingsAll(params, options);
    return sync.ratingsByType(type, params, options);
  };
}

/** Keep zero-valued season and episode coordinates for specials. */
function publicRatings(query: PublicRatingRequest): LibraryRequest {
  const params = { extended: 'all' } as const;
  return ({ movies, shows }, options) => {
    switch (query.type) {
      case 'movies':
        return movies.ratings(query.id, params, options);
      case 'shows':
        return shows.ratings(query.id, params, options);
      case 'seasons':
        return shows.seasonRatings(query.id, query.season, params, options);
      case 'episodes':
        return shows.episodeRatings(query.id, query.season, query.episode, params, options);
      default:
        throw new TypeError('Unsupported public rating type');
    }
  };
}

export {
  collection,
  exportRequest,
  listCatalog,
  listItems,
  personalRatings,
  publicRatings,
  rankedList,
  type ExportSource,
  type WatchlistQuery,
  type FavoritesQuery,
  type CollectionQuery,
  type ListItemsQuery,
  type RatingsQuery,
};
