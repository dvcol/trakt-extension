import { defineStore, storeToRefs } from 'pinia';

import type { BaseCacheOption } from '@dvcol/base-http-client';
import type { SeasonDetail } from '~/models/media-detail.model';

import type { ProgressShow } from '~/models/progress-snapshot.model';

import { type SeasonProgress, type ShowProgress, type ShowProgressTypes, ShowProgressType } from '~/models/list-scroll.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useResourceSnapshots } from '~/stores/composable/use-resource-snapshots';
import { useSimklStore, useSimklStoreRefs } from '~/stores/data/simkl.store';
import { parseInstant } from '~/utils/date.utils';

export type ShowSeasons = Record<number, SeasonDetail>;

const watchProgressToListProgress = (progress: ProgressShow, id: string | number, type: ShowProgressTypes): ShowProgress => {
  const watched = type === ShowProgressType.Watched;
  let completed: ShowProgress['completed'] = 0;
  let aired: ShowProgress['aired'] = 0;
  let lastAired: ShowProgress['lastAired'];

  const result = {
    id,
    ...progress,
    type,
    date: parseInstant(watched ? progress.last_watched_at : progress.last_collected_at),
    seasons: progress.seasons.map(season => {
      if (season.number > 0) {
        if (season.completed) completed += season.completed;
        if (season.aired) aired += season.aired;
      }

      const _season: SeasonProgress = {
        ...season,
        percentage: season.aired ? ((season.completed ?? 0) / season.aired) * 100 : 0,
        finished: !!season.aired && season.completed === season.aired,
      };

      _season.episodes = season.episodes.map(episode => {
        const date = episode.completed ? parseInstant(watched ? episode.last_watched_at : episode.collected_at) : undefined;
        if (date && (!_season.date || date > _season.date)) _season.date = date;
        return { ...episode, date };
      });

      if (_season.aired && (!lastAired || _season.number > lastAired.number)) lastAired = _season;

      return _season;
    }),
  };
  return {
    ...result,
    completed,
    aired,
    percentage: aired ? ((completed ?? 0) / aired) * 100 : 0,
    finished: !!aired && completed === aired,
    lastAired,
  };
};

export const useShowStore = defineStore('data.show', () => {
  const { simklEnabled } = useSimklStoreRefs();
  const { fetchShow: fetchSimklShow, fetchAnime: fetchSimklAnime } = useSimklStore();
  const shows = useResourceSnapshots({
    label: 'show',
    read: (id, options, signal) => TraktService.show.summary(id, options.force, signal),
    notify: (error, id) => NotificationService.error(`Failed to fetch show '${id}'.`, error),
    published(show, options) {
      if (!simklEnabled.value || !show.ids.imdb) return;
      const fetchDetails = show.genres?.includes('anime') ? fetchSimklAnime : fetchSimklShow;
      fetchDetails(show.ids.imdb, options.force).catch(() => Logger.warn('Unable to fetch Simkl show'));
    },
  });
  const seasons = useResourceSnapshots({
    label: 'show seasons',
    async read(id, options, signal): Promise<ShowSeasons> {
      const entries = await TraktService.show.seasons(id, options.force, signal);
      return Object.fromEntries(entries.map(season => [season.number, season]));
    },
    notify: (error, id) => NotificationService.error(`Failed to fetch show seasons '${id}'.`, error),
  });
  const seasonEpisodes = useResourceSnapshots({
    label: 'season episodes',
    read: ([id, season]: [string, number], options, signal) => TraktService.show.season(id, season, options.force, signal),
    notify: (error, [id, season]) => NotificationService.error(`Failed to fetch show '${id}', season '${season}'.`, error),
  });
  const episodes = useResourceSnapshots({
    label: 'episode',
    read: ([id, season, episode]: [string, number, number], options, signal) =>
      TraktService.show.episode({ id, season, episode }, options.force, signal),
    notify: (error, [id, season, episode]) =>
      NotificationService.error(`Failed to fetch show '${id}', season '${season}', episode '${episode}'.`, error),
  });
  const watched = useResourceSnapshots({
    retryAfterEdit: true,
    label: 'show progress',
    read: (id, options, signal) => TraktService.progress.show.watched(id, options, signal),
  });
  const collected = useResourceSnapshots({
    retryAfterEdit: true,
    label: 'show collection progress',
    read: (id, options, signal) => TraktService.progress.show.collection(id, options, signal),
  });

  ErrorService.registerDictionary('show', {
    shows: shows.errors,
    seasons: seasons.errors,
    seasonEpisodes: seasonEpisodes.errors,
    episodes: episodes.errors,
    watched: watched.errors,
    collected: collected.errors,
  });

  const clearProgressState = () => {
    watched.clear();
    collected.clear();
  };

  const clearState = () => {
    shows.clear();
    seasons.clear();
    seasonEpisodes.clear();
    episodes.clear();
    clearProgressState();
  };

  const fetchShow = (id: string, force?: boolean) => shows.load(id, { force });
  const fetchShowProgress = (id: string, options?: BaseCacheOption) => watched.load(id, options);
  const fetchShowCollectionProgress = (id: string, options?: BaseCacheOption) => collected.load(id, options);
  const fetchShowSeasons = (id: string, force?: boolean) => seasons.load(id, { force });
  const fetchShowSeasonEpisodes = (id: string, season: number, force?: boolean) => seasonEpisodes.load([id, season], { force });
  const fetchShowEpisode = (id: string, season: number, episode: number, force?: boolean) => episodes.load([id, season, episode], { force });

  const getShowLoading = (id: number | string) => shows.loading(String(id));
  const getShow = (id: number | string) => shows.get(String(id));
  const getSeasonsLoading = (id: number | string) => seasons.loading(String(id));
  const getShowSeasons = (id: number | string) => seasons.get(String(id));
  const getSeasonEpisodesLoading = (id: number | string, season: number) => seasonEpisodes.loading([String(id), season]);
  const getShowSeasonEpisodes = (id: number | string, season: number) => seasonEpisodes.get([String(id), season]);
  const getEpisodesLoading = (id: number | string, season: number, episode: number) => episodes.loading([String(id), season, episode]);
  const getShowEpisode = ({ id, season, episode }: { id: number | string; season: number; episode: number }) =>
    episodes.get([String(id), season, episode]);

  const getShowProgressLoading = (id: number | string) => watched.loading(String(id));
  const getShowWatchedProgress = (id: number | string) => {
    const progress = watched.get(String(id));
    if (!progress) return undefined;
    return watchProgressToListProgress(progress, id, ShowProgressType.Watched);
  };

  const getShowCollectionLoading = (id: number | string) => collected.loading(String(id));
  const getShowCollectionProgress = (id: number | string) => {
    const progress = collected.get(String(id));
    if (!progress) return undefined;
    return watchProgressToListProgress(progress, id, ShowProgressType.Collection);
  };

  const initShowStore = (signal?: AbortSignal) => {
    shows.init(signal);
    seasons.init(signal);
    seasonEpisodes.init(signal);
    episodes.init(signal);
    watched.init(signal);
    collected.init(signal);
  };

  return {
    initShowStore,
    clearState,
    clearProgressState,
    getShow,
    fetchShow,
    fetchShowProgress,
    refreshShowProgress: watched.refresh,
    fetchShowCollectionProgress,
    getShowLoading,
    getShowSeasons,
    fetchShowSeasons,
    getSeasonsLoading,
    getShowSeasonEpisodes,
    fetchShowSeasonEpisodes,
    getSeasonEpisodesLoading,
    getShowEpisode,
    fetchShowEpisode,
    getEpisodesLoading,
    getShowWatchedProgress,
    getShowProgressLoading,
    getShowCollectionProgress,
    getShowCollectionLoading,
    clearShowWatchedProgress: watched.clear,
  };
});

export const useShowStoreRefs = () => storeToRefs(useShowStore());
