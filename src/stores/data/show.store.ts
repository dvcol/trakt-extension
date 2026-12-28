import { defineStore, storeToRefs } from 'pinia';

import { reactive } from 'vue';

import type { BaseCacheOption } from '@dvcol/base-http-client';
import type { TraktEpisodeExtended, TraktEpisodeShort, TraktSeasonExtended, TraktShowExtended } from '@dvcol/trakt-http-client/models';

import type { ProgressShow } from '~/models/progress-snapshot.model';

import { type SeasonProgress, type ShowProgress, type ShowProgressTypes, ShowProgressType } from '~/models/list-scroll.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useProgressSnapshots } from '~/stores/composable/use-progress-snapshots';
import { useSimklStore, useSimklStoreRefs } from '~/stores/data/simkl.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { parseInstant } from '~/utils/date.utils';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';
import { clearProxy } from '~/utils/vue.utils';

export type ShowSeasons = Record<number, TraktSeasonExtended>;

type ShowDictionary = Record<string, TraktShowExtended>;
type ShowSeasonDictionary = Record<string, ShowSeasons>;
type ShowSeasonEpisodesDictionary = Record<string, Record<number, TraktEpisodeShort[]>>;
type ShowEpisodeDictionary = Record<string, Record<number, Record<number, TraktEpisodeExtended>>>;
type LoadingDictionary = Record<string, boolean>;
type SeasonEpisodesLoadingDictionary = Record<string, Record<number, boolean>>;
type EpisodeLoadingDictionary = Record<string, Record<number, Record<number, boolean>>>;

type SeasonEpisodesErrorDictionary = Record<string, Record<number, ErrorCount>>;
type EpisodeErrorDictionary = Record<string, Record<number, Record<number, ErrorCount>>>;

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
  const shows = reactive<ShowDictionary>({});
  const showsSeasons = reactive<ShowSeasonDictionary>({});
  const showsSeasonEpisodes = reactive<ShowSeasonEpisodesDictionary>({});
  const showsEpisodes = reactive<ShowEpisodeDictionary>({});
  const watched = useProgressSnapshots({
    label: 'show progress',
    read: (id, options, signal) => TraktService.progress.show.watched(id, options, signal),
  });
  const collected = useProgressSnapshots({
    label: 'show collection progress',
    read: (id, options, signal) => TraktService.progress.show.collection(id, options, signal),
  });

  const showsLoading = reactive<LoadingDictionary>({});
  const showsSeasonsLoading = reactive<LoadingDictionary>({});
  const showsSeasonEpisodesLoading = reactive<SeasonEpisodesLoadingDictionary>({});
  const showsEpisodesLoading = reactive<EpisodeLoadingDictionary>({});
  const showsError = reactive<ErrorDictionary>({});
  const showsSeasonsError = reactive<ErrorDictionary>({});
  const showsSeasonEpisodesError = reactive<SeasonEpisodesErrorDictionary>({});
  const showsEpisodesError = reactive<EpisodeErrorDictionary>({});
  ErrorService.registerDictionary('show', {
    shows: showsError,
    seasons: showsSeasonsError,
    seasonEpisodes: showsSeasonEpisodesError,
    episodes: showsEpisodesError,
    watched: watched.errors,
    collected: collected.errors,
  });

  const clearProgressState = () => {
    watched.clear();
    collected.clear();
  };

  const clearState = () => {
    clearProxy(shows);
    clearProxy(showsSeasons);
    clearProxy(showsSeasonEpisodes);
    clearProxy(showsEpisodes);

    clearProxy(showsLoading);
    clearProxy(showsSeasonsLoading);
    clearProxy(showsSeasonEpisodesLoading);
    clearProxy(showsEpisodesLoading);

    clearProxy(showsError);
    clearProxy(showsSeasonsError);
    clearProxy(showsSeasonEpisodesError);
    clearProxy(showsEpisodesError);

    clearProgressState();
  };

  const { simklEnabled } = useSimklStoreRefs();
  const { fetchShow: fetchSimklShow, fetchAnime: fetchSimklAnime } = useSimklStore();
  const { isAuthenticated } = useAuthSettingsStoreRefs();
  const fetchShow = async (id: string, force?: boolean) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch show, user is not authenticated');
      return;
    }
    if (showsLoading[id]) {
      Logger.warn('Already fetching show', id);
      return;
    }

    Logger.debug('Fetching Show', id);

    showsLoading[id] = true;
    try {
      shows[id] = await TraktService.show.summary(id, force);

      if (simklEnabled.value && shows[id].ids.imdb) {
        if (shows[id].genres.includes('anime')) await fetchSimklAnime(shows[id].ids.imdb, force);
        else await fetchSimklShow(shows[id].ids.imdb, force);
      }

      delete showsError[id];
    } catch (e) {
      Logger.error('Failed to fetch show', id);
      NotificationService.error(`Failed to fetch show '${id}'.`, e);
      showsError[id] = ErrorCount.fromDictionary(showsError, id, e);
      throw e;
    } finally {
      showsLoading[id] = false;
    }
  };

  const fetchShowProgress = (id: string, options?: BaseCacheOption) => watched.load(id, options);
  const fetchShowCollectionProgress = (id: string, options?: BaseCacheOption) => collected.load(id, options);

  const fetchShowSeasons = async (id: string, force?: boolean) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch show seasons, user is not authenticated');
      return;
    }
    if (showsSeasonsLoading[id]) {
      Logger.warn('Already fetching show seasons', id);
      return;
    }

    Logger.debug('Fetching Show Seasons', id);

    showsSeasonsLoading[id] = true;
    try {
      const seasons = await TraktService.show.seasons(id, force);
      showsSeasons[id] = seasons.reduce<ShowSeasonDictionary[number]>((acc, season) => {
        acc[season.number] = season;
        return acc;
      }, {});
      delete showsSeasonsError[id];
    } catch (e) {
      Logger.error('Failed to fetch show seasons', id);
      NotificationService.error(`Failed to fetch show seasons '${id}'.`, e);
      showsSeasonsError[id] = ErrorCount.fromDictionary(showsSeasonsError, id, e);
      throw e;
    } finally {
      showsSeasonsLoading[id] = false;
    }
  };

  const fetchShowSeasonEpisodes = async (id: string, season: number, force?: boolean) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch show season episodes, user is not authenticated');
      return;
    }
    if (showsSeasonEpisodesLoading[id]?.[season]) {
      Logger.warn('Already fetching show season episodes', id, season);
      return;
    }

    Logger.debug('Fetching Show Season Episodes', id, season);

    if (!showsSeasonEpisodesLoading[id]) showsSeasonEpisodesLoading[id] = {};
    showsSeasonEpisodesLoading[id][season] = true;
    try {
      const episodes = await TraktService.show.season(id, season, force);
      if (!showsSeasonEpisodes[id]) showsSeasonEpisodes[id] = {};
      showsSeasonEpisodes[id][season] = episodes;
      delete showsSeasonEpisodesError[id]?.[season];
    } catch (e) {
      Logger.error('Failed to fetch show season episodes', id, season);
      NotificationService.error(`Failed to fetch show season episodes '${id}', season '${season}'.`, e);
      showsSeasonEpisodesError[id] = {
        ...showsSeasonEpisodesError[id],
        [season]: ErrorCount.fromDictionary(showsSeasonEpisodesError[id], season, e),
      };
      throw e;
    } finally {
      showsSeasonEpisodesLoading[id][season] = false;
    }
  };

  const fetchShowEpisode = async (id: string, season: number, episode: number, force?: boolean) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch show episodes, user is not authenticated');
      return;
    }
    if (showsEpisodesLoading[id]?.[season]?.[episode]) {
      Logger.warn('Already fetching show episodes', id, season, episode);
      return;
    }

    Logger.debug('Fetching Show Episodes', id, season, episode);

    if (!showsEpisodesLoading[id]) showsEpisodesLoading[id] = {};
    if (!showsEpisodesLoading[id][season]) showsEpisodesLoading[id][season] = {};
    showsEpisodesLoading[id][season][episode] = true;
    try {
      if (!showsEpisodes[id]) showsEpisodes[id] = {};
      if (!showsEpisodes[id][season]) showsEpisodes[id][season] = {};
      showsEpisodes[id][season][episode] = await TraktService.show.episode({ id, season, episode }, force);
      delete showsEpisodesError[id]?.[season]?.[episode];
    } catch (e) {
      Logger.error('Failed to fetch show episodes', id, season, episode);
      NotificationService.error(`Failed to fetch show episodes '${id}', season '${season}', episode '${episode}'.`, e);
      showsEpisodesError[id] = {
        ...showsEpisodesError[id],
        [season]: {
          ...showsEpisodesError[id]?.[season],
          [episode]: ErrorCount.fromDictionary(showsEpisodesError[id]?.[season], episode, e),
        },
      };
      throw e;
    } finally {
      showsEpisodesLoading[id][season][episode] = false;
    }
  };

  const getShowLoading = (id: number | string) => showsLoading[id.toString()];
  const getShow = (id: number | string) => {
    if (showsLoading[id.toString()]) return undefined;
    return shows[id.toString()];
  };

  const getSeasonsLoading = (id: number | string) => showsSeasonsLoading[id.toString()];
  const getShowSeasons = (id: number | string) => {
    if (showsSeasonsLoading[id.toString()]) return undefined;
    return showsSeasons[id.toString()];
  };

  const getSeasonEpisodesLoading = (id: number | string, season: number) => showsSeasonEpisodesLoading[id.toString()]?.[season];
  const getShowSeasonEpisodes = (id: number | string, season: number) => {
    if (showsSeasonEpisodesLoading[id.toString()]?.[season]) return undefined;
    return showsSeasonEpisodes[id.toString()]?.[season];
  };

  const getEpisodesLoading = (id: number | string, season: number, episode: number) => showsEpisodesLoading[id.toString()]?.[season]?.[episode];
  const getShowEpisode = ({ id, season, episode }: { id: number | string; season: number; episode: number }) => {
    if (showsEpisodesLoading[id.toString()]?.[season]?.[episode]) return undefined;
    return showsEpisodes[id.toString()]?.[season]?.[episode];
  };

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
