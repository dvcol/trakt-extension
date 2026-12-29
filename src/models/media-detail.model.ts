import { z } from 'zod';

import { episodeSummary, movieSummary, personSummary, seasonSummary, showSummary } from './media-summary.model';

const text = z.string().optional().catch(undefined);
const count = z.int().nonnegative().optional().catch(undefined);
const day = z.iso.date().optional().catch(undefined);
const aired = z.iso.datetime({ offset: true }).optional().catch(undefined);
const details = {
  overview: text,
  rating: z.number().min(0).max(10).optional().catch(undefined),
  votes: count,
};
const title = { ...details, runtime: count, country: text, status: text };
const movie = movieSummary.extend({ ...title, released: day, tagline: text });
const show = showSummary.extend({ ...title, network: text, first_aired: aired });
const season = seasonSummary.extend({ ...details, network: text, aired_episodes: count, episode_count: count, first_aired: aired });
const episode = episodeSummary.extend({ ...details, title: z.string().nullish(), first_aired: aired });
const person = personSummary.extend({
  birthday: day,
  death: day,
  birthplace: text,
  biography: text,
  homepage: text,
  known_for_department: text,
  social_ids: z.object({ facebook: text, instagram: text, twitter: text, wikipedia: text }).optional().catch(undefined),
});

/** A numeric route always identifies a Trakt record, even when a different title has a numeric slug. */
function matchesId(id: string) {
  return ({ ids }: { ids: MovieDetail['ids'] }) => {
    if (/^\d+$/u.test(id)) return String(ids.trakt) === id;
    return ids.slug === id || ids.imdb === id;
  };
}

/** Both the picker position and the Trakt identity must identify a single row. */
function distinctPositions(rows: { number: number; ids: { trakt: number } }[]) {
  return new Set(rows.map(row => row.number)).size === rows.length && new Set(rows.map(row => row.ids.trakt)).size === rows.length;
}

const mediaDetails = {
  movie: (id: string) => movie.refine(matchesId(id)),
  show: (id: string) => show.refine(matchesId(id)),
  person: (id: string) => person.refine(matchesId(id)),
  seasons: z.array(season).refine(distinctPositions),
  episodes: (seasonNumber: number) => z.array(episode.extend({ season: z.literal(seasonNumber) })).refine(distinctPositions),
  episode: (seasonNumber: number, number: number) => episode.extend({ season: z.literal(seasonNumber), number: z.literal(number) }),
};

type MovieDetail = z.infer<typeof movie>;
type PersonDetail = z.infer<typeof person>;
type ShowDetail = z.infer<typeof show>;
type SeasonDetail = z.infer<typeof season>;
type EpisodeDetail = z.infer<typeof episode>;

export { mediaDetails, type MovieDetail, type PersonDetail, type ShowDetail, type SeasonDetail, type EpisodeDetail };
