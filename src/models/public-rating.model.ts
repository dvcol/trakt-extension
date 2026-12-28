import { z } from 'zod';

import { episodeIndex } from './media-summary.model';

import type { TraktRatingTypes } from '@dvcol/trakt-http-client/models';

type RatingQuery = { id: string | number; season?: number; episode?: number };

type PublicRatingRequest =
  | { type: 'movies' | 'shows'; id: string }
  | { type: 'seasons'; id: string; season: number }
  | { type: 'episodes'; id: string; season: number; episode: number };

/** Use the same coordinates for the panel, in-flight work, persistent snapshot and request. */
function ratingRequest(type: TraktRatingTypes, { id, season, episode }: RatingQuery): PublicRatingRequest | undefined {
  const identity = String(id);
  if (type === 'movies' || type === 'shows') return { type, id: identity };
  if (!episodeIndex(season)) return;
  if (type === 'seasons') return { type, id: identity, season };
  if (type === 'episodes' && episodeIndex(episode)) return { type, id: identity, season, episode };
}

const voteCount = z.int().nonnegative();
const primary = z.object({ rating: z.number().min(0).max(10), votes: voteCount });
const provider = z.object({ rating: primary.shape.rating, votes: voteCount.nullish().transform(value => value ?? undefined) });
const percentage = provider.extend({ rating: z.number().min(0).max(100) });
type PublicRatings = { trakt: z.infer<typeof primary> } & Record<string, { rating: number; votes?: number }>;

const extended = z.looseObject({ trakt: primary }).transform(({ trakt, ...others }): PublicRatings => {
  // Secondary providers can be absent, null, or give a percentage without a vote count.
  const entries = Object.entries(others).flatMap(([name, value]) => {
    const schema = name === 'rotten_tomatoes' || name === 'metascore' ? percentage : provider;
    const score = schema.safeParse(value);
    return score.success ? [[name, score.data] as const] : [];
  });
  return { trakt, ...Object.fromEntries(entries) };
});

const publicRating = z.object({
  data: z.union([
    extended,
    primary.extend({ trakt: z.never().optional() }).transform(({ rating, votes }): PublicRatings => ({ trakt: { rating, votes } })),
  ]),
});

export { ratingRequest, publicRating, type RatingQuery, type PublicRatingRequest, type PublicRatings };
