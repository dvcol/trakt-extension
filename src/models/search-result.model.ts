import { z } from 'zod';

import { episodeSummary, movieSummary, personSummary, showSummary } from './media-summary.model';

import { optionalPagination, matchesPage } from './pagination.model';

import type { ListScrollSourceItem } from './list-scroll.model';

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
