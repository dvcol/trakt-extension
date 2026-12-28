import { TraktRatingType } from '@dvcol/trakt-http-client/models';
import { onScopeDispose, reactive, shallowReactive, watch, type Ref } from 'vue';

import type { TraktRatingRequest, TraktRatingTypes } from '@dvcol/trakt-http-client/models';
import type { PersonalRating } from '~/models/personal-page.model';

import { prepareRatingEdit, RatingCoverage } from '~/models/rating-edit.model';
import { ErrorService } from '~/services/error.service';
import { Logger } from '~/services/logger.service';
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
  const lookups = new Map<TraktRatingTypes, Set<Promise<unknown>>>();
  const coverage = new Map<TraktRatingTypes, RatingCoverage>();
  const unconfirmed = new Map<TraktRatingTypes, Set<string>>();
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

  function resetPages(type: TraktRatingTypes, preserveScores = false) {
    const previous = lifetimes[type];
    lifetimes[type] = new AbortController();
    cursors.delete(type);
    pending.delete(type);
    coverage.delete(type);
    lookups.delete(type);
    if (!preserveScores) {
      unconfirmed.delete(type);
      delete ratings[type];
    }
    previous.abort();
  }
  function resetAll() {
    Object.values(TraktRatingType).forEach(type => resetPages(type));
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
    const key = String(scoreKey(item));
    ratings[type][key] = item;
    unconfirmed.get(type)?.delete(key);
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
    return track(pending, type, async signal => {
      const write = edits.get(type);
      // A write can change the next page, even when it edits another title in this feed.
      if (write) {
        try {
          await readWithDeadline(() => Promise.allSettled([write]), signal, LOOKUP_TIMEOUT);
        } catch (error) {
          if (signal.aborted) return;
          NotificationService.error(`Failed to fetch ratings '${type}'.`, error);
          throw error;
        }
      }
      if (signal.aborted) return;
      const cursor = cursors.get(type);
      if (cursor && cursor.page >= cursor.total) return;
      const page = (cursor?.page ?? 0) + 1;
      const query = { type, pagination: { page, limit: pageSize.value } };
      const key = JSON.stringify(query);
      shouldRetry(errors[key], { error: `Ratings for ${type} page ${page}` });
      try {
        const stale = unconfirmed.get(type);
        const { data, pagination } = await TraktService.ratings.get(query, signal, !!stale?.size);
        if (signal.aborted) return;
        if (pagination && pagination.page !== page) throw new Error('Invalid ratings response');
        if (stale?.size) {
          const seen = coverage.get(type) ?? new RatingCoverage();
          seen.include(
            data.map(item => String(scoreKey(item))),
            pagination,
          );
          coverage.set(type, seen);
        }
        data.forEach(assignScore);
        const total = pagination?.pageCount ?? page;
        cursors.set(type, { page, total });
        if (stale && (!stale.size || page >= total)) {
          coverage.delete(type);
          stale.forEach(id => {
            delete ratings[type]?.[id];
          });
          unconfirmed.delete(type);
        }
        delete errors[key];
      } catch (error) {
        if (signal.aborted) return;
        if (unconfirmed.get(type)?.size) {
          cursors.delete(type);
          coverage.delete(type);
        }
        errors[key] = ErrorCount.fromDictionary(errors, key, error);
        NotificationService.error(`Failed to fetch ratings '${type}'.`, error);
        throw error;
      }
    });
  }

  function loadRatings(type: TraktRatingTypes, id: string) {
    // One title lookup can span several shared page requests.
    const active = lookups.get(type) ?? new Set<Promise<unknown>>();
    lookups.set(type, active);
    const lookup = findRating(type, id).finally(() => active.delete(lookup));
    active.add(lookup);
    return lookup;
  }

  async function findRating(type: TraktRatingTypes, id: string): Promise<PersonalRating | undefined> {
    const { signal } = lifetimes[type];
    const deadline = performance.now() + LOOKUP_TIMEOUT;
    let lastPage: number | undefined;
    while (!signal.aborted && isAuthenticated.value) {
      const score = getRatings(type, id);
      // A pending edit may move the last page. Take its bound from the first post-edit read.
      const cursor = edits.has(type) ? undefined : cursors.get(type);
      if ((score && !unconfirmed.get(type)?.has(id)) || (cursor && cursor.page >= cursor.total)) return score;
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

  function markUnconfirmed(type: TraktRatingTypes, keys: string[]) {
    cursors.delete(type);
    coverage.delete(type);
    const stale = unconfirmed.get(type) ?? new Set<string>();
    keys.forEach(key => stale.add(key));
    unconfirmed.set(type, stale);
  }

  /** Let the returning viewer finish the whole lookup, including titles joining a shared page. */
  function refreshOnReturn(type: TraktRatingTypes, viewer: string, keys: string[], invalidate?: () => Promise<void>): Promise<void> | undefined {
    if (lifetimes[type].signal.aborted || viewer !== user.value || !isAuthenticated.value) return invalidate?.();
    const current = new Set(lookups.get(type));
    const page = pending.get(type);
    const write = edits.get(type);
    if (page) current.add(page);
    if (write) current.add(write);
    if (current.size) {
      Promise.allSettled(current)
        .then(() => refreshOnReturn(type, viewer, keys, invalidate))
        .catch(() => Logger.warn('Failed to expire saved ratings'));
      return;
    }
    // Reserve the feed while its cache changes. The mounted panel will recheck only the edited keys.
    resetPages(type, true);
    markUnconfirmed(type, keys);
    if (invalidate) return track(edits, type, invalidate);
  }

  async function edit(type: TraktRatingTypes, request: TraktRatingRequest, remove: boolean, showId?: number) {
    if (!isAuthenticated.value || lifetimes[type].signal.aborted || pending.has(type) || edits.has(type)) return;
    const viewer = user.value;
    const origin = selection;
    const reread: string[] = [];
    await track(edits, type, async () => {
      try {
        const change = prepareRatingEdit(type, snapshotRequest(request), remove, showId);
        const { result, invalidate } = await TraktService.ratings.edit(change);
        const changed = result.status === 'unknown' ? Array.from(change.targets.values()) : result.accepted;
        const keys = changed.map(target => target.key);
        if (origin !== selection) {
          if (keys.length) await refreshOnReturn(type, viewer, keys, invalidate);
          return;
        }

        if (keys.length) {
          await invalidate();
          if (origin !== selection) {
            await refreshOnReturn(type, viewer, keys);
            return;
          }
          cursors.delete(type);
          coverage.delete(type);
        }
        if (result.status === 'unknown') {
          markUnconfirmed(type, keys);
          reread.push(...keys);
          NotificationService.message.warning(i18n('rating_unconfirmed', 'common', 'rating'));
          return;
        }
        result.accepted.forEach(({ key, score }) => {
          if (score) assignScore(score);
          else delete ratings[type]?.[key];
          unconfirmed.get(type)?.delete(key);
        });
        if (result.status === 'rejected') throw result.missing;
        NotificationService.message.success(i18n(remove ? 'rating_remove_success' : 'rating_added_success', 'common', 'rating'));
      } catch (error) {
        if (origin !== selection) return;
        NotificationService.error(i18n(remove ? 'rating_remove_error' : 'rating_added_error', 'common', 'rating'), error);
        throw error;
      }
    });
    // Release the editor before reading. A failed read is retried independently of the POST.
    if (origin === selection && reread.length) await Promise.allSettled(reread.map(key => loadRatings(type, key)));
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
