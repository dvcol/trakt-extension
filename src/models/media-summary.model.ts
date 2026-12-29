import { z } from 'zod';

// A Trakt ID identifies the media. External providers do not cover every release.
const externalId = z.int().positive().optional().catch(undefined);
const text = z.string().optional().catch(undefined);
const ids = z.looseObject({
  trakt: z.int().positive(),
  slug: text,
  imdb: text,
  tvdb: externalId,
  tmdb: externalId,
});
const title = {
  ids,
  title: z.string().refine(value => value.trim().length > 0),
  year: z.int().optional().catch(undefined),
  genres: z.array(z.string()).optional().catch(undefined),
};

const seasonSummary = z.looseObject({ ids, number: z.int().nonnegative(), first_aired: text, title: text });
const personSummary = z.looseObject({ ids, name: z.string().trim().min(1) });
const movieSummary = z.looseObject({ ...title, released: text });
const showSummary = z.looseObject({ ...title, first_aired: text });
const episodeSummary = z.looseObject({
  ids,
  season: z.int().nonnegative(),
  number: z.int().nonnegative(),
  title: z
    .string()
    .nullish()
    .transform(value => value ?? undefined),
  first_aired: text,
  episode_type: text,
  runtime: z.int().optional().catch(undefined),
});

/** Season and episode numbers can be zero, including specials and pilots. */
function episodeIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export type MediaIds = z.infer<typeof ids>;
type SeasonSummary = z.infer<typeof seasonSummary>;
type PersonSummary = z.infer<typeof personSummary>;
type MovieSummary = z.infer<typeof movieSummary>;
type ShowSummary = z.infer<typeof showSummary>;
type EpisodeSummary = z.infer<typeof episodeSummary>;

export {
  seasonSummary,
  personSummary,
  type SeasonSummary,
  type PersonSummary,
  movieSummary,
  showSummary,
  episodeSummary,
  episodeIndex,
  type MovieSummary,
  type ShowSummary,
  type EpisodeSummary,
};
