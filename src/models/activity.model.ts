import { z } from 'zod';

const timestamp = z.iso.datetime({ offset: true });
const events = z.record(z.string(), timestamp.nullable()).nullish();

/** Keep optional groups across client versions and accept missing events for accounts without activity. */
const activitySnapshot = z.object({
  all: timestamp,
  account: events,
  collaborations: events,
  comments: events,
  episodes: events,
  favorites: events,
  lists: events,
  movies: events,
  notes: events,
  recommendations: events,
  saved_filters: events,
  seasons: events,
  shows: events,
  watchlist: events,
});

type Activity = z.infer<typeof activitySnapshot>;
type Group = Exclude<keyof Activity, 'all'>;
type EventTime =
  | 'watched_at'
  | 'collected_at'
  | 'watchlisted_at'
  | 'hidden_at'
  | 'updated_at'
  | 'rated_at'
  | 'settings_at'
  | 'dropped_at'
  | 'favorited_at';

/** Compare both sides of each consumed field. New and removed groups invalidate the same resources. */
function activityChanges(previous: Activity, next: Activity) {
  function changed(field: EventTime, ...groups: Group[]) {
    return groups.some(group => {
      const before = previous[group]?.[field];
      const after = next[group]?.[field];
      if (!before || !after) return Boolean(before || after);
      return Date.parse(before) !== Date.parse(after);
    });
  }

  const showProgress = changed('watched_at', 'episodes') || changed('hidden_at', 'shows', 'seasons') || changed('dropped_at', 'shows');
  const movieProgress = changed('watched_at', 'movies') || changed('hidden_at', 'movies');
  const showCollection = changed('collected_at', 'episodes');
  const movieCollection = changed('collected_at', 'movies');
  const watchlist = changed('updated_at', 'watchlist') || changed('watchlisted_at', 'episodes', 'seasons', 'shows', 'movies');
  const ratings = changed('rated_at', 'movies', 'shows', 'seasons', 'episodes');
  const history = showProgress || movieProgress;
  const collection = showCollection || movieCollection;
  return {
    showProgress,
    movieProgress,
    history,
    watchlist,
    showCollection,
    movieCollection,
    ratings,
    lists: changed('updated_at', 'collaborations', 'lists'),
    favorites: changed('updated_at', 'favorites') || changed('favorited_at', 'movies', 'shows'),
    account: changed('settings_at', 'account'),
    calendar: history || collection || watchlist,
    stats: history || collection || ratings,
  };
}

export type { Activity };
export { activitySnapshot, activityChanges };
