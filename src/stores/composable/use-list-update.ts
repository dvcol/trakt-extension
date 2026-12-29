import type { HistoryPlay } from '~/models/history-page.model';

import { type AddOrRemoveIds, DefaultListId, DefaultLists, type ListItemTypes, ListType } from '~/models/list.model';
import { Logger } from '~/services/logger.service';
import { useHistoryStore } from '~/stores/data/history.store';
import { useListStore } from '~/stores/data/list.store';
import { useMovieStore } from '~/stores/data/movie.store';
import { useShowStore } from '~/stores/data/show.store';

export type AddOrRemoveQuery = {
  itemIds: AddOrRemoveIds;
  itemType: ListItemTypes;
  remove?: boolean;
  viewing?: HistoryPlay;
  showId?: number | string;
  date?: string | number | Date;
};

export const useWatchedUpdates = () => {
  const { addToOrRemoveFromList } = useListStore();
  const { fetchMovieWatched, refreshMovieWatched, fetchMovieCollected } = useMovieStore();
  const { fetchShowProgress, refreshShowProgress, fetchShowCollectionProgress } = useShowStore();
  const { fetchHistory, removeViewing } = useHistoryStore();

  const fetchWatched = async ({ itemType, showId }: Pick<AddOrRemoveQuery, 'itemType' | 'showId'>, force?: boolean) => {
    if (itemType === 'movie') await fetchMovieWatched(force);
    if (showId) await fetchShowProgress(showId.toString(), { force });
  };

  const addOrRemovePlayed = async (query: AddOrRemoveQuery) => {
    const { itemIds, itemType, remove, showId, date = new Date() } = query;
    if ('viewing' in query) {
      const play = query.viewing;
      if (!remove || !play) return;
      return removeViewing(play, () => (play.type === 'movie' ? refreshMovieWatched() : refreshShowProgress(String(play.show.ids.trakt))));
    }
    const outcome = await addToOrRemoveFromList({
      list: {
        id: DefaultListId.History,
        type: ListType.History,
        name: 'list_type__history',
      },
      itemType,
      itemIds,
      date,
      remove,
    });
    if (!outcome) return;
    const reads = await Promise.allSettled([fetchWatched({ itemType, showId }, true), fetchHistory({ force: true })]);
    if (reads.some(read => read.status === 'rejected')) Logger.warn('Unable to refresh progress or History after editing History');
  };

  const fetchCollection = async ({ itemType, showId }: Pick<AddOrRemoveQuery, 'itemType' | 'showId'>, force?: boolean) => {
    if (itemType === 'movie') await fetchMovieCollected(force);
    if (showId) await fetchShowCollectionProgress(showId.toString(), { force });
  };

  const addOrRemoveCollected = async ({ itemIds, itemType, remove, showId, date = new Date() }: AddOrRemoveQuery) => {
    const outcome = await addToOrRemoveFromList({
      list: itemType === 'movie' ? DefaultLists.MovieCollection : DefaultLists.ShowCollection,
      itemType,
      itemIds,
      date,
      remove,
    });
    if (!outcome) return;
    try {
      await fetchCollection({ itemType, showId }, true);
    } catch {
      Logger.warn('Unable to refresh progress after editing the collection');
    }
  };

  return { addOrRemovePlayed, addOrRemoveCollected, fetchWatched, fetchCollection };
};
