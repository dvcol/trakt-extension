import { writeOnce } from './profile-write';
import { projectGrant } from './v2-session';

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
    owner.snapshots.onDeck.invalidateAfterEdit(),
  ]);
  if (effects.some(effect => effect.status === 'rejected')) Logger.warn('Unable to invalidate all viewing data');
}

/** Renewal is only safe before sending. Neither client may replay a write or switch transports after dispatch. */
export async function removeViewing(owner: ProfileClients, payload: unknown, enabled: boolean) {
  const {
    ids: [id],
  } = singleViewing.parse(payload);
  return writeOnce(owner, {
    invalidate,
    async dispatch({ selected, signal, submit }) {
      const grant = enabled && projectGrant(selected);
      if (grant) {
        const { postRemoval } = await import('./v2-api');
        return postRemoval(owner, grant.access_token, String(id), signal, submit);
      }
      return owner.trakt.removeViewing(id, signal, submit);
    },
  });
}
