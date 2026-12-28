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
const singleViewing = z.strictObject({ ids: z.tuple([historyId]) });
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

type LoadedHistory = ReadonlyMap<HistoryId, HistoryPlay>;

/** Compare actual instants, keeping precision beyond the milliseconds stored by Date. */
function comparePlayTime(left: string, right: string) {
  const difference = Date.parse(left) - Date.parse(right);
  if (difference !== 0) return difference;
  const fraction = (timestamp: string) => timestamp.match(/\.(\d+)/u)?.[1].replace(/0+$/u, '') ?? '';
  const next = fraction(left);
  const previous = fraction(right);
  if (next === previous) return 0;
  return next > previous ? 1 : -1;
}

/** A title or poster may change between pages. One ID must still refer to the same viewing. */
function sameViewing(left: HistoryPlay, right: HistoryPlay) {
  if (comparePlayTime(left.watched_at, right.watched_at) !== 0) return false;
  if (left.action && right.action && left.action !== right.action) return false;
  if (left.type === 'movie') return right.type === 'movie' && left.movie.ids.trakt === right.movie.ids.trakt;
  return (
    right.type === 'episode' &&
    left.episode.ids.trakt === right.episode.ids.trakt &&
    left.show.ids.trakt === right.show.ids.trakt &&
    left.episode.season === right.episode.season &&
    left.episode.number === right.episode.number
  );
}

function validOverlap(data: readonly HistoryPlay[], loaded?: LoadedHistory) {
  if (!loaded?.size || !data.length) return true;
  if (!data.some(row => !loaded.has(row.id))) return false;
  return data.every(row => {
    const previous = loaded.get(row.id);
    return !previous || sameViewing(previous, row);
  });
}

function validHistoryPage({ data, pagination: meta }: HistoryPage, query: TraktHistoryGetQuery, loaded?: LoadedHistory) {
  const page = query.pagination?.page || 1;
  const limit = query.pagination?.limit;
  if (!Array.isArray(data) || (limit && data.length > limit)) return false;
  if (new Set(data.map(row => row.id)).size !== data.length) return false;
  if (!validOverlap(data, loaded)) return false;
  if (!meta) return true;
  if (meta.page !== page || (limit && meta.limit && meta.limit !== limit)) return false;
  if (meta.pageCount === 0) return page === 1 && data.length === 0;
  return meta.pageCount >= page && (!meta.limit || data.length <= meta.limit);
}

/** Check the same wire contract for saved responses and live pages before either can become visible. */
function parseHistoryPage(value: unknown, query: TraktHistoryGetQuery, loaded?: LoadedHistory) {
  const parsed = historyPage.safeParse(value);
  if (parsed.success && validHistoryPage(parsed.data, query, loaded)) return parsed.data;
}

export {
  historyId,
  singleViewing,
  comparePlayTime,
  parseHistoryPage,
  validHistoryPage,
  type HistoryId,
  type HistoryPage,
  type HistoryPlay,
  type LoadedHistory,
};
