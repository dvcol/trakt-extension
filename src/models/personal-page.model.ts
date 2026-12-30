import { z } from 'zod';

import { episodeSummary, movieSummary, personSummary, seasonSummary, showSummary } from '~/models/media-summary.model';
import { optionalPagination as pagination, matchesPage } from '~/models/pagination.model';

const ids = z.object({ trakt: z.int().positive() });
const media = z.object({ ids });
const date = z.iso.datetime({ offset: true });
// Membership is still valid when Trakt cannot supply its timestamp.
const addedAt = date.optional().catch(undefined);
const listed = {
  id: z.union([z.int().positive(), z.string().regex(/^[1-9]\d*$/u)]),
  listed_at: addedAt,
};

const listRow = z.discriminatedUnion('type', [
  z.object({ ...listed, type: z.literal('movie'), movie: movieSummary }),
  z.object({ ...listed, type: z.literal('show'), show: showSummary }),
  z.object({ ...listed, type: z.literal('season'), season: seasonSummary, show: showSummary }),
  z.object({ ...listed, type: z.literal('episode'), episode: episodeSummary, show: showSummary }),
  z.object({ ...listed, type: z.literal('person'), person: personSummary }),
]);

// Collection rows have no list membership ID. The movie and show collections are separate lists.
const collectedMovie = z
  .object({ collected_at: addedAt, movie: movieSummary })
  .transform(row => ({ ...row, type: 'movie' as const, id: row.movie.ids.trakt }));
const collectedShow = z
  .object({ last_collected_at: addedAt, show: showSummary })
  .transform(row => ({ ...row, type: 'show' as const, id: row.show.ids.trakt }));

const list = z.object({
  ids,
  name: z.string().min(1),
  user: z.object({ username: z.string().trim().min(1), ids: z.object({ slug: z.string().trim().min(1) }).optional() }),
});
const score = z.object({ rating: z.literal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), rated_at: date });
const rating = z.discriminatedUnion('type', [
  score.extend({ type: z.literal('movie'), movie: media }),
  score.extend({ type: z.literal('show'), show: media }),
  score.extend({ type: z.literal('season'), season: media, show: media }),
  score.extend({ type: z.literal('episode'), episode: media, show: media }),
]);
const count = z.int().nonnegative();
const totals = z.object({ watched: count, ratings: count });
const timed = totals.extend({ minutes: count, collected: count });
const statistics = z.object({ movies: timed, episodes: timed, shows: totals, ratings: z.object({ total: count }) });

function matchesMedia(filter?: string | string[]) {
  const requested = typeof filter === 'string' ? [filter] : filter;
  return ({ data }: { data: { type: string }[] }) =>
    !requested?.length || requested.includes('all') || data.every(item => requested.includes(item.type === 'person' ? 'person' : `${item.type}s`));
}

/** Reject repeated entry keys and mismatched cursors before a personal page becomes reusable. */
export function matchesListPage({ page = 1, limit }: { page?: number; limit?: number } = {}) {
  const validPage = matchesPage(page);
  return (response: { pagination?: z.infer<typeof pagination>; data: { type: string; id: string | number }[] }) => {
    if (!validPage(response)) return false;
    const { pageCount = 1, itemCount, limit: received } = response.pagination ?? {};
    if (pageCount <= 1 && itemCount !== undefined && response.data.length !== itemCount) return false;
    if (limit && received !== undefined && received !== limit) return false;
    return new Set(response.data.map(item => `${item.type}:${item.id}`)).size === response.data.length;
  };
}

const listPage = z.object({ data: z.array(listRow), pagination });
const collectionPage = z.object({ data: z.array(z.union([collectedMovie, collectedShow])), pagination });
/** Two collaborators can each own a different list with the same numeric ID. */
function distinctLists(rows: z.infer<typeof list>[]) {
  const keys = rows.map(row => JSON.stringify([row.user.ids?.slug ?? row.user.username, row.ids.trakt]));
  return new Set(keys).size === rows.length;
}

const lists = z.object({ data: z.array(list).refine(distinctLists) });
const scores = z.object({ data: z.array(rating), pagination });

function ratingPage(type?: string, page = 1) {
  return scores.refine(matchesMedia(type)).refine(matchesPage(page));
}

const stats = z.object({ data: statistics });

export type PersonalList = z.infer<typeof list>;
type PersonalListItem = z.infer<typeof listRow> | z.infer<typeof collectedMovie> | z.infer<typeof collectedShow>;
type PersonalRating = z.infer<typeof rating>;
type PersonalStats = z.infer<typeof statistics>;

export {
  rating as personalRating,
  matchesMedia,
  listPage,
  collectionPage,
  lists,
  ratingPage,
  stats,
  type PersonalListItem,
  type PersonalRating,
  type PersonalStats,
};
