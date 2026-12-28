import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, ref } from 'vue';

import type { TraktMovieExtended } from '@dvcol/trakt-http-client/models';

import type { ProgressMovie } from '~/models/progress-snapshot.model';

import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { useProgressSnapshots } from '~/stores/composable/use-progress-snapshots';
import { useSimklStore, useSimklStoreRefs } from '~/stores/data/simkl.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';
import { ErrorCount, type ErrorDictionary } from '~/utils/retry.utils';
import { clearProxy } from '~/utils/vue.utils';

type MovieDictionary = Record<string, TraktMovieExtended>;

function movieSnapshot(rows: readonly ProgressMovie[]) {
  return new Map(rows.map(row => [String(row.movie.ids.trakt), row]));
}

type LoadingDictionary = Record<string, boolean>;

type MovieState = {
  init: boolean;
};

const MovieStoreConstants = {
  Store: 'data.movie',
};

export const useMovieStore = defineStore(MovieStoreConstants.Store, () => {
  const movies = reactive<MovieDictionary>({});
  const watched = useProgressSnapshots({
    label: 'watched movies',
    read: async (_id, options, signal) => movieSnapshot(await TraktService.progress.movie.watched(options.force, signal)),
    notify: error => NotificationService.error('Failed to fetch watched movies', error),
  });
  const collected = useProgressSnapshots({
    label: 'collected movies',
    read: async (_id, options, signal) => movieSnapshot(await TraktService.progress.movie.collection(options.force, signal)),
    notify: error => NotificationService.error('Failed to fetch collected movies', error),
  });
  const init = ref(false);

  const loading = reactive<LoadingDictionary>({});
  const loadingWatched = computed(() => watched.loading('all'));
  const loadingCollected = computed(() => collected.loading('all'));

  const movieErrors = reactive<ErrorDictionary>({});
  ErrorService.registerDictionary('movie', { movies: movieErrors, watched: watched.errors, collected: collected.errors });

  const saveState = async () =>
    storage.local.set<MovieState>(MovieStoreConstants.Store, {
      init: init.value,
    });

  const restoreState = async () => {
    const restored = await storage.local.get<MovieState>(MovieStoreConstants.Store);

    if (restored?.init !== undefined) init.value = restored.init;
  };

  const clearProgressState = () => {
    watched.clear();
    collected.clear();
  };

  const clearState = () => {
    clearProxy(movies);
    clearProxy(loading);
    clearProgressState();
    clearProxy(movieErrors);
  };

  const { simklEnabled } = useSimklStoreRefs();
  const { fetchMovie: fetchSimklMovie } = useSimklStore();
  const { isAuthenticated } = useAuthSettingsStoreRefs();
  const fetchMovie = async (id: string | number, force?: boolean) => {
    if (!isAuthenticated.value) {
      Logger.error('Cannot fetch movie, user is not authenticated');
      return;
    }
    if (loading[id]) {
      Logger.warn('Already fetching movie', id);
      return;
    }

    Logger.debug('Fetching movie', id);

    loading[id] = true;

    try {
      movies[id] = await TraktService.movie(id, force);
      if (simklEnabled.value && movies[id]?.ids?.imdb) await fetchSimklMovie(movies[id].ids.imdb, force);
      delete movieErrors[id.toString()];
    } catch (error) {
      Logger.error('Failed to fetch movie', id);
      NotificationService.error(`Failed to fetch movie '${id}'.`, error);
      movieErrors[id.toString()] = ErrorCount.fromDictionary(movieErrors, id.toString(), error);
      throw error;
    } finally {
      loading[id] = false;
    }
  };

  const getMovieLoading = (id: string | number) => computed(() => loading[id.toString()]);
  const getMovie = (id: string | number) => computed(() => movies[id.toString()]);

  const fetchMovieWatched = (force?: boolean) => watched.load('all', { force });
  const fetchMovieCollected = (force?: boolean) => collected.load('all', { force });
  const getMovieCollected = (id: string | number) => computed(() => collected.get('all')?.get(String(id)));
  const getMovieWatched = (id: string | number) => computed(() => watched.get('all')?.get(String(id)));

  const initMovieStore = async (signal?: AbortSignal) => {
    watched.init(signal);
    collected.init(signal);
    if (signal?.aborted) return;
    await restoreState();
    if (signal?.aborted) return;

    if (!init.value) return;
    if (!isAuthenticated.value) return;
    await Promise.all([fetchMovieWatched(), fetchMovieCollected()]);
  };

  return {
    initMovieStore,
    clearState,
    clearProgressState,
    fetchMovie,
    getMovie,
    getMovieLoading,
    fetchMovieWatched,
    getMovieWatched,
    loadingWatched,
    fetchMovieCollected,
    getMovieCollected,
    loadingCollected,
    clearMovieWatchedProgress: watched.clear,
    init: computed({
      get: () => init.value,
      set: (value: boolean) => {
        init.value = value;
        saveState().catch(e => Logger.error('Failed to save movie init state', e));
        if (value) return Promise.all([fetchMovieWatched(), fetchMovieCollected()]);
      },
    }),
  };
});

export const useMovieStoreRefs = () => storeToRefs(useMovieStore());
