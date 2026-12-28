import { computed, ref, type Ref } from 'vue';

import type { ListScrollItem, ShowProgress } from '~/models/list-scroll.model';

import { episodeIndex } from '~/models/media-summary.model';
import { useHistoryStore } from '~/stores/data/history.store';
import { useMovieStore } from '~/stores/data/movie.store';
import { useShowStore } from '~/stores/data/show.store';
import { parseInstant } from '~/utils/date.utils';

export const useItemPlayed = (
  item?: Ref<ListScrollItem>,
  {
    showPlayed = ref(true),
    showProgress = ref(true),
  }: {
    showPlayed?: Ref<boolean>;
    showProgress?: Ref<boolean>;
  } = {},
) => {
  const { getMovieWatched } = useMovieStore();
  const { getMovieHistory, getEpisodeHistory } = useHistoryStore();
  const { getShowWatchedProgress } = useShowStore();

  const progress = computed<ShowProgress | undefined>(() => {
    if (!showProgress.value && !showPlayed.value) return;
    if (item?.value?.progress) return item.value?.progress;
    if (item?.value?.progressRef) return item.value?.progressRef.value;
    if (!item?.value?.getProgressQuery) return;
    const { id } = item.value?.getProgressQuery() ?? {};
    if (!id) return;
    return getShowWatchedProgress(id);
  });

  const movieHistory = computed(() => {
    if (!showPlayed.value) return;
    const _item = item?.value;
    if (_item?.type !== 'movie') return;
    if (!_item?.meta?.ids?.movie?.trakt) return;
    return getMovieHistory(_item.meta.ids.movie.trakt)?.value;
  });

  const movieWatched = computed(() => {
    if (!showPlayed.value) return;
    const _item = item?.value;
    if (_item?.type !== 'movie') return;
    if (!_item?.meta?.ids?.movie?.trakt) return;
    return getMovieWatched(_item.meta.ids.movie.trakt)?.value;
  });

  const moviePlayed = computed(() => {
    if (!showPlayed.value) return;
    if (movieWatched.value !== undefined) return movieWatched.value?.last_watched_at;
    return movieHistory.value?.watched_at;
  });

  const episodeProgress = computed(() => {
    if (!showPlayed.value) return;
    const _item = item?.value;
    if (_item?.type !== 'episode') return;
    const _progress = progress.value;
    if (!_progress) return;
    const _season = _item.meta?.number?.season;
    const _episode = _item.meta?.number?.episode;
    if (!episodeIndex(_season) || !episodeIndex(_episode)) return;
    return _progress.seasons?.find(s => s.number === _season)?.episodes?.find(e => e.number === _episode);
  });

  const episodeHistory = computed(() => {
    if (!showPlayed.value) return;
    const _item = item?.value;
    if (_item?.type !== 'episode') return;
    if (!_item?.meta?.ids?.episode?.trakt) return;
    return getEpisodeHistory(_item.meta.ids.episode.trakt)?.value;
  });

  const episodePlayed = computed(() => {
    if (!showPlayed.value) return;
    if (episodeProgress.value !== undefined) {
      return {
        date: episodeProgress.value?.date,
        completed: episodeProgress.value?.completed,
      };
    }
    return {
      date: episodeHistory.value?.watched_at,
      completed: !!episodeHistory.value,
    };
  });

  const played = computed(() => {
    if (!showPlayed.value) return false;
    if (item?.value?.type === 'movie') return !!moviePlayed.value;
    if (item?.value?.type !== 'episode') return false;
    return episodePlayed.value?.completed;
  });

  const date = computed(() => {
    if (!played.value) return;
    if (item?.value?.type === 'movie') {
      if (!moviePlayed.value) return;
      return parseInstant(moviePlayed.value)?.toLocaleString();
    }
    if (!episodePlayed.value?.date) return;
    return new Date(episodePlayed.value?.date).toLocaleString();
  });

  return { progress, played, date };
};

export const useItemCollected = (item?: Ref<ListScrollItem>, showCollected: Ref<boolean> = ref(true)) => {
  const { getMovieCollected } = useMovieStore();
  const { getShowCollectionProgress } = useShowStore();

  /** A collection entry can be confirmed even when Trakt has no collection time. */
  const entry = computed(() => {
    if (!showCollected.value) return;
    const row = item?.value;
    if (row?.type === 'movie') {
      const id = row.meta?.ids?.movie?.trakt;
      if (!id) return;
      const movie = getMovieCollected(id).value;
      if (movie) return { completed: true, date: parseInstant(movie.collected_at) };
      return;
    }
    if (row?.type !== 'episode') return;
    const { season, episode } = row.meta?.number ?? {};
    if (!episodeIndex(season) || !episodeIndex(episode)) return;
    const id = row.getProgressQuery?.()?.id;
    if (!id) return;
    const progress = getShowCollectionProgress(id);
    return progress?.seasons?.find(s => s.number === season)?.episodes?.find(e => e.number === episode);
  });

  const collected = computed(() => entry.value?.completed === true);
  const date = computed(() => (collected.value ? entry.value?.date?.toLocaleString() : undefined));

  return { collected, date };
};
