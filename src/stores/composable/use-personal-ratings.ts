import { TraktRatingType } from '@dvcol/trakt-http-client/models';
import { onScopeDispose, reactive, shallowReactive, watch, type Ref } from 'vue';

import type { TraktRatingRequest, TraktRatingTypes } from '@dvcol/trakt-http-client/models';
import type { PersonalRating } from '~/models/personal-page.model';

import { ErrorService } from '~/services/error.service';
import { NotificationService } from '~/services/notification.service';
import { snapshotRequest } from '~/services/trakt/profile-trakt-client';
import { TraktService } from '~/services/trakt.service';
import { useAuthSettingsStoreRefs } from '~/stores/settings/auth.store';
import { useI18n } from '~/utils/i18n.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { ErrorCount, type ErrorDictionary, shouldRetry } from '~/utils/retry.utils';
import { clearProxy } from '~/utils/vue.utils';

type RatingsDictionary = Partial<Record<TraktRatingTypes, Record<string, PersonalRating>>>;
type RatingByType = { [Rating in PersonalRating as `${Rating['type']}s`]: Rating };

// One lookup can finish a stable feed. An expanding feed must not extend its original end.
const LOOKUP_TIMEOUT = 15_000;
type Cursor = { page: number; total: number };

function scoreKey(rating: PersonalRating) {
  if (rating.type === 'movie') return rating.movie.ids.trakt;
  if (rating.type === 'show') return rating.show.ids.trakt;
  if (rating.type === 'episode') return `${rating.show.ids.trakt}-${rating.episode.ids.trakt}`;
  return `${rating.show.ids.trakt}-${rating.season.ids.trakt}`;
}

/** Personal scores, page cursors and work in flight belong to one selected session. */
export function usePersonalRatings(pageSize: Ref<number>) {
  const { user, isAuthenticated } = useAuthSettingsStoreRefs();
  const ratings = reactive<RatingsDictionary>({});
  const errors = reactive<ErrorDictionary>({});
  const pending = shallowReactive(new Map<TraktRatingTypes, Promise<void>>());
  const edits = shallowReactive(new Map<TraktRatingTypes, Promise<void>>());
  const cursors = new Map<TraktRatingTypes, Cursor>();
  const i18n = useI18n('rating');
  const lifetimes = shallowReactive({
    movies: new AbortController(),
    shows: new AbortController(),
    seasons: new AbortController(),
    episodes: new AbortController(),
  });
  let selection = 0;
  ErrorService.registerDictionary('personalRatings', errors);

  function resetPages(type: TraktRatingTypes) {
    const previous = lifetimes[type];
    lifetimes[type] = new AbortController();
    cursors.delete(type);
    pending.delete(type);
    delete ratings[type];
    previous.abort();
  }
  function resetAll() {
    Object.values(TraktRatingType).forEach(resetPages);
    clearProxy(errors);
  }
  function clear() {
    selection += 1;
    edits.clear();
    resetAll();
  }
  watch([user, isAuthenticated], clear, { flush: 'sync' });
  watch(pageSize, resetAll, { flush: 'sync' });
  onScopeDispose(() => {
    clear();
    Object.values(lifetimes).forEach(lifetime => lifetime.abort());
  });

  const assignScore = (item: PersonalRating) => {
    const type: TraktRatingTypes = `${item.type}s`;
    ratings[type] ??= {};
    ratings[type][scoreKey(item)] = item;
  };

  function getRatings<Kind extends TraktRatingTypes>(type: Kind, id: string): RatingByType[Kind] | undefined;
  function getRatings(type: TraktRatingTypes, id: string) {
    return ratings[type]?.[id];
  }

  function track(tasks: Map<TraktRatingTypes, Promise<void>>, type: TraktRatingTypes, run: (signal: AbortSignal) => Promise<void>) {
    const { signal } = lifetimes[type];
    const task = run(signal).finally(() => {
      if (tasks.get(type) === task) tasks.delete(type);
    });
    tasks.set(type, task);
    return task;
  }

  async function fetchRatings(type: TraktRatingTypes) {
    if (!isAuthenticated.value || lifetimes[type].signal.aborted) return;
    const running = pending.get(type);
    if (running) return running;
    const cursor = cursors.get(type);
    if (cursor && cursor.page >= cursor.total) return;
    const page = (cursor?.page ?? 0) + 1;
    const query = { type, pagination: { page, limit: pageSize.value } };
    const key = JSON.stringify(query);
    shouldRetry(errors[key], { error: `Ratings for ${type} page ${page}` });
    return track(pending, type, async signal => {
      try {
        const write = edits.get(type);
        // Wait for this profile's cache eviction. An edit failure belongs to the editor alone.
        if (write) await readWithDeadline(() => Promise.allSettled([write]), signal, LOOKUP_TIMEOUT);
        if (signal.aborted) return;
        const { data, pagination } = await TraktService.ratings.get(query, signal);
        if (signal.aborted) return;
        if (pagination && pagination.page !== page) throw new Error('Invalid ratings response');
        data.forEach(assignScore);
        cursors.set(type, { page, total: pagination?.pageCount ?? page });
        delete errors[key];
      } catch (error) {
        if (signal.aborted) return;
        errors[key] = ErrorCount.fromDictionary(errors, key, error);
        NotificationService.error(`Failed to fetch ratings '${type}'.`, error);
        throw error;
      }
    });
  }

  async function loadRatings(type: TraktRatingTypes, id: string): Promise<PersonalRating | undefined> {
    const { signal } = lifetimes[type];
    const deadline = performance.now() + LOOKUP_TIMEOUT;
    let lastPage: number | undefined;
    while (!signal.aborted && isAuthenticated.value) {
      const score = getRatings(type, id);
      const cursor = cursors.get(type);
      if (score || (cursor && cursor.page >= cursor.total)) return score;
      lastPage ??= cursor?.total;
      if ((cursor && lastPage !== undefined && cursor.page >= lastPage) || performance.now() >= deadline) {
        const error = new Error('Rating lookup stopped before the last page');
        NotificationService.error(`Failed to fetch ratings '${type}'.`, error);
        throw error;
      }
      // Each title checks its own score after the shared page finishes.
      // eslint-disable-next-line no-await-in-loop
      await fetchRatings(type);
    }
  }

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

  async function edit(type: TraktRatingTypes, request: TraktRatingRequest, remove: boolean, showId?: number) {
    if (!isAuthenticated.value || lifetimes[type].signal.aborted || pending.has(type) || edits.has(type)) return;
    const query = snapshotRequest(request);
    const viewer = user.value;
    const origin = selection;
    return track(edits, type, async () => {
      try {
        const counts = remove ? (await TraktService.ratings.remove(query)).deleted : await TraktService.ratings.add(query);
        if (origin !== selection) {
          // A returning viewer may have loaded the pre-edit snapshot. Refresh only the changed feed.
          if (counts?.[type] > 0 && !lifetimes[type].signal.aborted && viewer === user.value && isAuthenticated.value) resetPages(type);
          return;
        }
        updateDictionary(query, showId);
        NotificationService.message.success(i18n(remove ? 'rating_remove_success' : 'rating_added_success', 'common', 'rating'));
      } catch (error) {
        if (origin !== selection) return;
        NotificationService.error(i18n(remove ? 'rating_remove_error' : 'rating_added_error', 'common', 'rating'), error);
        throw error;
      }
    });
  }

  return {
    pageLifetime: (type: TraktRatingTypes) => lifetimes[type].signal,
    clear,
    fetchRatings,
    getRatings,
    loadRatings,
    isLoading: (type: TraktRatingTypes) => pending.has(type) || edits.has(type),
    addRating: (type: TraktRatingTypes, query: TraktRatingRequest, showId?: number) => edit(type, query, false, showId),
    removeRating: (type: TraktRatingTypes, query: TraktRatingRequest, showId?: number) => edit(type, query, true, showId),
  };
}
