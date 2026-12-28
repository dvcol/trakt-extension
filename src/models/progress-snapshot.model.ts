import { z } from 'zod';

import { movieSummary } from '~/models/media-summary.model';

const date = z.string().nullish().catch(undefined);
const count = z.int().nonnegative();
const film = z.object({ movie: movieSummary, last_watched_at: date, collected_at: date });
const episodes = z.object({ number: count, completed: z.boolean(), last_watched_at: date, collected_at: date });

function uniqueNumbers(rows: readonly { number: number }[]) {
  return new Set(rows.map(row => row.number)).size === rows.length;
}

const season = z.object({
  number: count,
  title: z.string().nullish(),
  aired: count.default(0),
  completed: count.default(0),
  episodes: z.array(episodes).refine(uniqueNumbers),
});
const series = z.object({
  last_watched_at: date,
  last_collected_at: date,
  seasons: z.array(season).refine(uniqueNumbers),
});

const movies = z.object({ data: z.array(film).refine(rows => new Set(rows.map(row => row.movie.ids.trakt)).size === rows.length) });
const show = z.object({ data: series });

type ProgressMovie = z.infer<typeof film>;
type ProgressShow = z.infer<typeof series>;
type ProgressSeason = z.infer<typeof season>;
type ProgressEpisode = z.infer<typeof episodes>;

/** The same validation runs before a network reply is saved and when a saved reply is read. */
export function parseMovieProgress(value: unknown) {
  return movies.safeParse(value).data;
}

export function parseShowProgress(value: unknown) {
  return show.safeParse(value).data;
}

export type { ProgressMovie, ProgressShow, ProgressSeason, ProgressEpisode };
