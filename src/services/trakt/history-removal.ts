import { writeOnce } from './profile-write';

import type { ProfileClients } from './profile-clients';

import { singleViewing } from '~/models/history-page.model';
import { Logger } from '~/services/logger.service';

/** An ID carries no media type. An interrupted POST may already have changed any of these snapshots. */
async function invalidate(owner: ProfileClients) {
  const effects = await Promise.allSettled([
    owner.history.invalidateAfterEdit(),
    owner.snapshots.watchedMovies.invalidateAfterEdit(),
    owner.snapshots.watchedShows.invalidateAfterEdit(),
    owner.snapshots.stats.invalidateAfterEdit(),
    owner.snapshots.upNext.invalidateAfterEdit(),
  ]);
  if (effects.some(effect => effect.status === 'rejected')) Logger.warn('Unable to invalidate all viewing data');
}

/** Renewal is only safe before sending. Never replay a write after dispatch. */
export async function removeViewing(owner: ProfileClients, payload: unknown, currentEdit?: () => boolean) {
  const {
    ids: [id],
  } = singleViewing.parse(payload);
  return writeOnce(owner, {
    currentEdit,
    invalidate,
    async dispatch(context) {
      const { postRemoval } = await import('./v2-api');
      return postRemoval(owner, context, String(id));
    },
  });
}
