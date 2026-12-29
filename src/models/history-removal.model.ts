import { z } from 'zod';

import { historyId, type HistoryPlay } from '~/models/history-page.model';

const empty = z.array(z.unknown()).max(0).nullish();
const receipt = z.strictObject({
  deleted: z.strictObject({ movies: z.int().nonnegative(), episodes: z.int().nonnegative() }),
  not_found: z.strictObject({
    ids: z.array(historyId).max(1).nullish(),
    movies: empty,
    shows: empty,
    seasons: empty,
    episodes: empty,
  }),
});

/** An unambiguous receipt must account for exactly the selected viewing, with no contradictory totals. */
export function removalOutcome(play: HistoryPlay, response: unknown) {
  const result = receipt.safeParse(response);
  if (!result.success) return 'unknown';
  const { deleted, not_found } = result.data;
  if (!deleted.movies && !deleted.episodes) {
    return not_found.ids?.[0] === play.id ? 'rejected' : 'unknown';
  }
  if (not_found.ids?.length || deleted.movies + deleted.episodes !== 1) return 'unknown';
  return (play.type === 'movie' ? deleted.movies : deleted.episodes) === 1 ? 'confirmed' : 'unknown';
}
