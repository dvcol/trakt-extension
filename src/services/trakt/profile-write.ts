import { expired, sameGrant, type Grant } from './grant-store';
import { checkProfile, ProfileChanged } from './profile-cache';
import { announceProfileEdit, namedListTopic } from './profile-edits';
import { renewRead } from './session-read';
import { snapshotRequest } from './snapshot-request';

import type { ProfileClients } from './profile-clients';
import type { ListItemTypes } from '~/models/list.model';
import type { RatingKind } from '~/models/rating.model';

import { ratingOutcome, type RatingEdit } from '~/models/rating-edit.model';
import { Logger } from '~/services/logger.service';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';
import { readWithDeadline } from '~/utils/read-deadline';

export type SubmitOnce = <Value>(send: () => Promise<Value>) => Promise<Value>;
export type WriteContext = { selected: Grant; signal: AbortSignal; submit: SubmitOnce };
type ProfileWrite<Result> = {
  currentEdit?: () => boolean;
  dispatch: (context: WriteContext) => Promise<Result>;
} & (
  | { invalidate: (owner: ProfileClients) => Promise<void> }
  // Rating edits defer invalidation to the store until any returning viewer's active lookup finishes.
  | { reconcile: (error: unknown) => undefined }
);

/** Renew only before dispatch. A timeout after sending can mean the server already applied the write. */
export async function writeOnce<Result>(owner: ProfileClients, write: ProfileWrite<Result>) {
  const { dispatch, currentEdit } = write;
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
  // A submitted rating may still settle after switching away and back. Keep only its bounded receipt alive.
  const lifetime = new AbortController();
  const close = () => {
    if (!sent || 'invalidate' in write) lifetime.abort();
  };
  owner.signal.addEventListener('abort', close, { once: true });
  try {
    return await readWithDeadline(
      async signal => {
        const initial = active();
        if (expired(initial)) await renewRead(session, initial, signal, owner.signal);
        const selected = { ...active() };
        const submit: SubmitOnce = async send => {
          // Call this after the quota wait, immediately before sending.
          await checkProfile(owner, { requireSaved: true });
          if (sent || signal.aborted || expired(selected) || !sameGrant(active(), selected) || currentEdit?.() === false) {
            throw new ProfileChanged();
          }
          sent = true;
          return send();
        };
        return dispatch({ selected, signal, submit });
      },
      lifetime.signal,
      15_000,
    );
  } catch (error) {
    if (sent && 'reconcile' in write) return write.reconcile(error);
    throw error;
  } finally {
    owner.signal.removeEventListener('abort', close);
    if (sent && 'invalidate' in write) {
      await write.invalidate(owner);
      // Even if the response was lost, a signed-out view must not publish or refresh the result.
      await checkProfile(owner, { requireSaved: true });
    }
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
    async dispatch(context) {
      const { writeList } = await import('./v2-api');
      return writeList(owner, context, change);
    },
    async invalidate(profile) {
      const results = await Promise.allSettled(affectedPages(profile, change).map(page => page.invalidateAfterEdit()));
      if (change.resource === 'watchlist' || change.resource === 'favorites') announceProfileEdit(profile, change.resource);
      if (change.resource === 'list') announceProfileEdit(profile, namedListTopic(change.payload));
      if (results.some(result => result.status === 'rejected')) Logger.warn('Unable to invalidate all affected list pages');
    },
  });
}

// Mixed pages contain every edit. Only interrupt a typed lookup when its feed changed.
export function ratingSnapshots(profile: ProfileClients, type?: RatingKind) {
  const pages = type ? [profile.ratingPages[type]] : Object.values(profile.ratingPages);
  return [profile.snapshots.ratings, ...pages];
}

async function invalidateRatings(profile: ProfileClients, type: RatingKind) {
  const invalidations = ratingSnapshots(profile, type).map(snapshot => snapshot.invalidateAfterEdit());
  const outcomes = await Promise.allSettled(invalidations);
  if (outcomes.some(result => result.status === 'rejected')) Logger.warn('Failed to invalidate personal ratings');
}

/** The ratings store controls when an in-flight lookup can safely give way to a fresh score. */
export async function editRating(profile: ProfileClients, change: RatingEdit, currentEdit: () => boolean) {
  const { action, type } = change;
  const raw = await writeOnce(profile, {
    currentEdit,
    async dispatch(context) {
      const { postRating } = await import('./v2-api');
      return postRating(profile, context, action);
    },
    reconcile(error) {
      // A timeout or server error can arrive after the write was applied. A client rejection is definitive.
      if (error instanceof Error && 'response' in error && error.response instanceof Response) {
        const { status } = error.response;
        if (status >= 400 && status < 500 && status !== 408) throw error;
      }
    },
  });
  const result = ratingOutcome(change, raw);
  // A late ambiguous response can overlap the new view's authoritative GET.
  // Let the store finish that page before expiring this original account's snapshots.
  const invalidate = async () => {
    await invalidateRatings(profile, type);
    if (currentEdit()) await checkProfile(profile, { requireSaved: true });
  };
  return { result, invalidate };
}
