import { z } from 'zod';

import { episodeSummary, movieSummary, personSummary, showSummary } from './media-summary.model';

import { optionalPagination, matchesPage } from './pagination.model';

import type { ListScrollSourceItem } from './list-scroll.model';

export const searchType = z.enum(['episode', 'show', 'movie', 'person']);
export type SearchType = z.infer<typeof searchType>;
export type SearchQuery = {
  type: SearchType[];
  escape: boolean;
  query: string;
  pagination: { page?: number; limit: number };
};

/** A TMDB release can only open a panel when the matches agree on a single Trakt movie. */
export function movieLookup(tmdb: number) {
  const ids = z.object({ trakt: z.int().positive(), tmdb: z.literal(tmdb).nullish() });
  const hit = z.object({ type: z.literal('movie'), movie: z.object({ ids }) });
  return z.object({ data: z.array(hit).refine(rows => rows.every(row => row.movie.ids.trakt === rows[0].movie.ids.trakt)) });
}

const searchHit = z.discriminatedUnion('type', [
  z.object({ type: z.literal('movie'), movie: movieSummary }),
  z.object({ type: z.literal('show'), show: showSummary }),
  z.object({ type: z.literal('episode'), episode: episodeSummary, show: showSummary }),
  z.object({ type: z.literal('person'), person: personSummary }),
]);

function mediaId(item: z.infer<typeof searchHit>) {
  switch (item.type) {
    case 'movie':
      return item.movie.ids.trakt;
    case 'show':
      return item.show.ids.trakt;
    case 'episode':
      return item.episode.ids.trakt;
    default:
      return item.person.ids.trakt;
  }
}

/** A broken search hit must not discard its valid neighbors or acquire a made-up route ID. */
export function searchRows(input: unknown): ListScrollSourceItem[] {
  if (!Array.isArray(input)) throw new TypeError('Invalid search response');
  return input.flatMap(value => {
    const hit = searchHit.safeParse(value);
    if (!hit.success) return [];
    return [{ ...hit.data, id: mediaId(hit.data) }];
  });
}

export function searchPage(page = 1) {
  return z.object({ data: z.array(z.unknown()), pagination: optionalPagination }).refine(matchesPage(page));
}
