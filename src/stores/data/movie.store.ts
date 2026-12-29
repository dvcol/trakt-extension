import { defineStore, storeToRefs } from 'pinia';

import { computed, ref, watch, onScopeDispose } from 'vue';

import type { ProgressMovie } from '~/models/progress-snapshot.model';

import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
import { NotificationService } from '~/services/notification.service';
import { TraktService } from '~/services/trakt.service';
import { libraryPreferences } from '~/stores/composable/library-preferences';
import { useResourceSnapshots } from '~/stores/composable/use-resource-snapshots';
import { useSimklStore, useSimklStoreRefs } from '~/stores/data/simkl.store';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { storage } from '~/utils/browser/browser-storage.utils';

function movieSnapshot(rows: readonly ProgressMovie[]) {
  return new Map(rows.map(row => [String(row.movie.ids.trakt), row]));
}

type MovieState = {
  init: boolean;
};

const MovieStoreConstants = {
  Store: 'data.movie',
};

export const useMovieStore = defineStore(MovieStoreConstants.Store, () => {
  const { simklEnabled } = useSimklStoreRefs();
  const { fetchMovie: fetchSimklMovie } = useSimklStore();
  const movies = useResourceSnapshots({
    label: 'movie',
    read: (id, options, signal) => TraktService.movie(id, options.force, signal),
    notify: (error, id) => NotificationService.error(`Failed to fetch movie '${id}'.`, error),
    published(movie, options) {
      if (!simklEnabled.value || !movie.ids.imdb) return;
      fetchSimklMovie(movie.ids.imdb, options.force).catch(() => Logger.warn('Unable to fetch Simkl movie'));
    },
  });
  const watched = useResourceSnapshots({
    retryAfterEdit: true,
    label: 'watched movies',
    read: async (_id, options, signal) => movieSnapshot(await TraktService.progress.movie.watched(options.force, signal)),
    notify: error => NotificationService.error('Failed to fetch watched movies', error),
  });
  const collected = useResourceSnapshots({
    retryAfterEdit: true,
    label: 'collected movies',
    read: async (_id, options, signal) => movieSnapshot(await TraktService.progress.movie.collection(options.force, signal)),
    notify: error => NotificationService.error('Failed to fetch collected movies', error),
  });
  const init = ref(false);

  const loadingWatched = computed(() => watched.loading('all'));
  const loadingCollected = computed(() => collected.loading('all'));

  ErrorService.registerDictionary('movie', { movies: movies.errors, watched: watched.errors, collected: collected.errors });

  const saveState = async () =>
    storage.local.set<MovieState>(MovieStoreConstants.Store, {
      init: init.value,
    });

  let revision = 0;
  const cancelRestore = () => {
    revision += 1;
  };

  const clearProgressState = () => {
    watched.clear();
    collected.clear();
  };

  const clearState = () => {
    cancelRestore();
    movies.clear();
    clearProgressState();
  };

  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  watch([user, isAuthenticated], cancelRestore, { flush: 'sync' });
  onScopeDispose(cancelRestore);
  const fetchMovie = (id: string | number, force?: boolean) => movies.load(String(id), { force });
  const getMovieLoading = (id: string | number) => computed(() => movies.loading(String(id)));
  const getMovie = (id: string | number) => computed(() => movies.get(String(id)));

  const fetchMovieWatched = (force?: boolean) => watched.load('all', { force });
  const fetchMovieCollected = (force?: boolean) => collected.load('all', { force });
  const getMovieCollected = (id: string | number) => computed(() => collected.get('all')?.get(String(id)));
  const getMovieWatched = (id: string | number) => computed(() => watched.get('all')?.get(String(id)));

  const preload = () => {
    if (!isAuthenticated.value) return;
    // The snapshots report their own failures and retry independently on reconnect.
    fetchMovieWatched().catch(() => Logger.warn('Unable to preload watched movies'));
    fetchMovieCollected().catch(() => Logger.warn('Unable to preload collected movies'));
  };

  const initMovieStore = async (signal?: AbortSignal) => {
    if (signal?.aborted) return;
    movies.init(signal);
    watched.init(signal);
    collected.init(signal);
    const owner = revision;
    const restored = await libraryPreferences<MovieState>(MovieStoreConstants.Store, signal);
    if (signal?.aborted || owner !== revision) return;
    init.value = restored?.init === true;
    if (init.value) preload();
  };

  return {
    initMovieStore,
    clearState,
    clearProgressState,
    fetchMovie,
    getMovie,
    getMovieLoading,
    fetchMovieWatched,
    refreshMovieWatched: () => watched.refresh('all'),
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
        if (value) preload();
      },
    }),
  };
});

export const useMovieStoreRefs = () => storeToRefs(useMovieStore());
