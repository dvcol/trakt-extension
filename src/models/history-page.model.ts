import { z } from 'zod';

import type { TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';

import { episodeSummary, movieSummary, showSummary } from '~/models/media-summary.model';
import { pageMetadata } from '~/models/pagination.model';

// The client uses positive signed 64-bit IDs. Reject rounded legacy numbers so the page can be reloaded.
const maximumId = '9223372036854775807';
const decimalId = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/u)
  .refine(value => value.length < maximumId.length || value <= maximumId)
  .transform(value => {
    // Normalize safe IDs to match older snapshots. A large ID must keep its exact decimal spelling.
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) ? numeric : value;
  });
const historyId = z.union([z.int().positive(), decimalId]);
type HistoryId = z.infer<typeof historyId>;

const play = {
  id: historyId,
  watched_at: z.iso.datetime({ offset: true }),
  action: z.enum(['scrobble', 'checkin', 'watch']).optional(),
};
const historyPlay = z.discriminatedUnion('type', [
  z.object({ ...play, type: z.literal('movie'), movie: movieSummary }),
  z.object({ ...play, type: z.literal('episode'), episode: episodeSummary, show: showSummary }),
]);

const historyPage = z.object({ data: z.array(historyPlay), pagination: pageMetadata.optional() });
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

export { parseHistoryPage, validHistoryPage, type HistoryId, type HistoryPage, type HistoryPlay };
