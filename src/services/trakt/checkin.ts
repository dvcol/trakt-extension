import { checkProfile, ProfileChanged } from './profile-cache';
import { writeOnce, type SubmitOnce } from './profile-write';

import type { ProfileClients } from './profile-clients';

import {
  checkinRequest,
  checkinConflict,
  matchesViewing,
  type Cancellation,
  type CheckinPayload,
  type PlaybackCommand,
  type Watching,
} from '~/models/watching.model';
import { Logger } from '~/services/logger.service';
import { readWithDeadline } from '~/utils/read-deadline';

/** Scope cache invalidation to the dispatched write even if the user has since selected another account. */
async function invalidatePlayback(owner: ProfileClients, includeHistory: boolean) {
  const { upNext, watchedMovies, watchedShows } = owner.snapshots;
  const changes = [upNext.invalidateAfterEdit(), watchedMovies.invalidateAfterEdit(), watchedShows.invalidateAfterEdit()];
  if (includeHistory) changes.push(owner.history.invalidateAfterEdit());
  const results = await Promise.allSettled(changes);
  if (results.some(result => result.status === 'rejected')) Logger.warn('Unable to invalidate all playback data');
}

/** A stopped command must not submit through a new profile, even when it has the same username. */
function checkCommand(owner: ProfileClients, scope: PlaybackCommand) {
  if (scope.signal.aborted || owner.account !== scope.account) throw new ProfileChanged();
}

/** Capture one media identity before any session renewal or quota wait. */
export async function startViewing(owner: ProfileClients, query: CheckinPayload, scope: PlaybackCommand) {
  checkCommand(owner, scope);
  const start = checkinRequest.parse(query);
  return writeOnce(owner, {
    currentEdit: () => !scope.signal.aborted,
    invalidate: profile => invalidatePlayback(profile, true),
    async dispatch(context) {
      const { writeCheckin } = await import('./v2-api');
      const response = await writeCheckin(owner, context, { start });
      if (!response) return;
      // The response can arrive long before the conflict body. Keep both inside the final ownership check.
      const body: unknown = await readWithDeadline(() => response.json(), context.signal, 3000).catch(() => undefined);
      return { response, expiresAt: checkinConflict.safeParse(body).data?.expires_at };
    },
  });
}

class ViewingChanged extends Error {}

type CancelRequest = {
  confirmation?: Cancellation;
  scope: PlaybackCommand;
  read: (signal: AbortSignal) => Promise<Watching | undefined>;
};

/** DELETE has no play ID. Check the provider after the quota wait and keep the preference lock only until dispatch. */
export async function cancelViewing(owner: ProfileClients, { confirmation, scope, read }: CancelRequest) {
  checkCommand(owner, scope);
  if (!confirmation || owner.account !== confirmation.account) return false;
  const current = () => !scope.signal.aborted && confirmation.current() && confirmation.ownsSession();
  try {
    await writeOnce(owner, {
      currentEdit: current,
      invalidate: profile => invalidatePlayback(profile, false),
      async dispatch(context) {
        const { writeCheckin } = await import('./v2-api');
        const submit: SubmitOnce = async send => {
          await checkProfile(owner, { requireSaved: true });
          if (!current() || context.signal.aborted) throw new ViewingChanged();
          const latest = await read(context.signal);
          if (!current() || !matchesViewing(confirmation.target, latest)) throw new ViewingChanged();
          if (!confirmation.withReplacement) return context.submit(send);
          // A preference change during the ownership lookup must win. Recheck ownership inside the lock too.
          await checkProfile(owner, { requireSaved: true });
          const dispatched = await confirmation.withReplacement(context.signal, () => context.submit(async () => ({ response: send() })));
          if (!dispatched) throw new ViewingChanged();
          return dispatched.response;
        };
        return writeCheckin(owner, { ...context, submit }, { cancel: true });
      },
    });
    return true;
  } catch (error) {
    if (error instanceof ViewingChanged) return false;
    throw error;
  }
}
