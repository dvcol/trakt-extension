import { z } from 'zod';

import type { TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';

import { episodeSummary, movieSummary, showSummary } from '~/models/media-summary.model';

const play = {
  id: z.number().positive().refine(Number.isInteger),
  watched_at: z.iso.datetime({ offset: true }),
  action: z.enum(['scrobble', 'checkin', 'watch']).optional(),
};
const historyPlay = z.discriminatedUnion('type', [
  z.object({ ...play, type: z.literal('movie'), movie: movieSummary }),
  z.object({ ...play, type: z.literal('episode'), episode: episodeSummary, show: showSummary }),
]);

const pageNumber = z.int().positive();
const count = z.int().nonnegative();
const pagination = z.object({
  page: pageNumber,
  pageCount: count,
  // The legacy client fills in nulls when the service omits pagination headers.
  itemCount: count.nullish().transform(value => value ?? undefined),
  limit: pageNumber.nullish().transform(value => value ?? undefined),
});

const historyPage = z.object({ data: z.array(historyPlay), pagination: pagination.optional() });
type HistoryPage = z.infer<typeof historyPage>;
type HistoryPlay = z.infer<typeof historyPlay>;

function validHistoryPage({ data, pagination: meta }: HistoryPage, query: TraktHistoryGetQuery) {
  const page = query.pagination?.page || 1;
  const limit = query.pagination?.limit;
  if (!Array.isArray(data) || (limit && data.length > limit)) return false;
  if (new Set(data.map(row => row.id)).size !== data.length) return false;
  if (!meta) return true;
  if (meta.page !== page || (limit && meta.limit && meta.limit !== limit)) return false;
  if (meta.pageCount === 0) return page === 1 && data.length === 0;
  return meta.pageCount >= page && (!meta.limit || data.length <= meta.limit);
}

/** Check the same wire contract for saved responses and live pages before either can become visible. */
function parseHistoryPage(value: unknown, query: TraktHistoryGetQuery) {
  const parsed = historyPage.safeParse(value);
  if (parsed.success && validHistoryPage(parsed.data, query)) return parsed.data;
}

class HistoryInvalidated extends Error {}

export { parseHistoryPage, validHistoryPage, HistoryInvalidated, type HistoryPage, type HistoryPlay };
