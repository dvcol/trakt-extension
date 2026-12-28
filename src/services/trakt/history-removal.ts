import { expired, sameGrant } from './grant-store';
import { checkProfile, ProfileChanged } from './profile-cache';
import { renewRead } from './session-read';
import { projectGrant } from './v2-session';

import type { ProfileClients } from './profile-clients';

import { singleViewing } from '~/models/history-page.model';
import { Logger } from '~/services/logger.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { readWithDeadline } from '~/utils/read-deadline';

export type SubmitOnce = <T>(send: () => Promise<T>) => Promise<T>;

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
  const session = useAuthSettingsStore();
  const current = session.sessionOwner(owner.signal);
  function active() {
    const grant = session.auth?.trakt;
    if (!current() || !session.isAuthenticated || session.user !== owner.account || !grant || !sameGrant(owner.auth.trakt, grant)) {
      throw new ProfileChanged();
    }
    return grant;
  }

  let sent = false;
  try {
    return await readWithDeadline(
      async signal => {
        const initial = active();
        if (expired(initial)) await renewRead(session, initial, signal, owner.signal);
        const selected = { ...active() };
        const submit: SubmitOnce = async send => {
          // Both adapters call this after the quota wait, immediately before sending.
          await checkProfile(owner, { requireSaved: true });
          if (sent || signal.aborted || expired(selected) || !sameGrant(active(), selected)) throw new ProfileChanged();
          sent = true;
          return send();
        };
        const grant = enabled && projectGrant(selected);
        if (grant) {
          const { postRemoval } = await import('./v2-api');
          return postRemoval(owner, grant.access_token, String(id), signal, submit);
        }
        return owner.trakt.removeViewing(id, signal, submit);
      },
      owner.signal,
      15000,
    );
  } finally {
    if (sent) await invalidate(owner);
  }
}
