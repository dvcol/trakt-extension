import { expired, sameGrant, type Grant } from './grant-store';
import { checkProfile, ProfileChanged } from './profile-cache';
import { snapshotRequest } from './profile-trakt-client';
import { renewRead } from './session-read';

import type { ProfileClients } from './profile-clients';
import type { ListItemTypes } from '~/models/list.model';

import { Logger } from '~/services/logger.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { readWithDeadline } from '~/utils/read-deadline';

export type SubmitOnce = <Value>(send: () => Promise<Value>) => Promise<Value>;
type ProfileWrite = {
  currentEdit?: () => boolean;
  dispatch: (context: { selected: Grant; signal: AbortSignal; submit: SubmitOnce }) => Promise<unknown>;
  invalidate: (owner: ProfileClients) => Promise<void>;
};

/** Renew only before dispatch. A timeout after sending can mean the server already applied the write. */
export async function writeOnce(owner: ProfileClients, { dispatch, invalidate, currentEdit }: ProfileWrite) {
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
          if (sent || signal.aborted || expired(selected) || !sameGrant(active(), selected) || currentEdit?.() === false) {
            throw new ProfileChanged();
          }
          sent = true;
          return send();
        };
        return dispatch({ selected, signal, submit });
      },
      owner.signal,
      15000,
    );
  } finally {
    if (sent) await invalidate(owner);
  }
}

type Entry = { ids: { trakt: number }; watched_at?: string; collected_at?: string };
/** The wire format accepts a Trakt ID alone. The read models also contain provider IDs and slugs. */
export type ListPayload = Partial<Record<`${ListItemTypes}s`, Entry[]>>;
export type PersonalListPayload = ListPayload & { id: string; list_id: string };
export type ListPost = { operation: 'add' | 'remove' } & (
  | { resource: 'watchlist' | 'favorites' | 'history' | 'collection'; payload: ListPayload }
  | { resource: 'list'; payload: PersonalListPayload }
);

/** Invalidate the submitting profile even after a switch or a lost response. */
function affectedPages({ history, snapshots }: ProfileClients, { resource, payload }: ListPost) {
  if (resource === 'history') {
    return [history, snapshots.upNext, snapshots.stats, 'movies' in payload ? snapshots.watchedMovies : snapshots.watchedShows];
  }
  if (resource === 'collection') {
    return [snapshots.collection, snapshots.stats, 'movies' in payload ? snapshots.collectedMovies : snapshots.collectedShows];
  }
  if (resource === 'list') return [snapshots.listItems, snapshots.lists, snapshots.collaborations];
  return [snapshots[resource]];
}

export function postList(owner: ProfileClients, input: ListPost, currentEdit?: () => boolean) {
  const change = snapshotRequest(input);
  return writeOnce(owner, {
    currentEdit,
    dispatch: ({ signal, submit }) => owner.trakt.postList(change, signal, submit),
    async invalidate(profile) {
      const results = await Promise.allSettled(affectedPages(profile, change).map(page => page.invalidateAfterEdit()));
      if (results.some(result => result.status === 'rejected')) Logger.warn('Unable to invalidate all affected list pages');
    },
  });
}
