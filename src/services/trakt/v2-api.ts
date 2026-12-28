import { createTraktApi, HttpError } from '@dvcol/trakt-v2';

import { expired, type Grant } from './grant-store';
import { waitForRenewal } from './session-read';
import { IncompleteGrant, projectGrant, providerSnapshot } from './v2-session';

import type { ProfileClients } from './profile-clients';

import { activitySnapshot } from '~/models/activity.model';
import { watchingSnapshot } from '~/models/watching.model';

import { traktClientSettings } from '~/settings/trakt.api';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';

type ReadResult<Result> = { data: Result } | { renewed: boolean };

/** Choose the adapter before dispatch. Never turn a failed v2 read into a second v1 request. */
async function read<Result>(
  owner: ProfileClients,
  signal: AbortSignal | undefined,
  request: (client: ReturnType<typeof createTraktApi>) => Promise<Result>,
): Promise<ReadResult<Result>> {
  const auth = useAuthSettingsStore();
  const current = auth.sessionOwner(owner.signal);

  function active() {
    const grant = auth.auth?.trakt;
    if (!current() || !auth.isAuthenticated || auth.user !== owner.account || !grant) throw new DOMException('Session changed', 'AbortError');
    return grant;
  }

  const initial = active();
  if (signal?.aborted) throw new DOMException('Read cancelled', 'AbortError');
  if (!providerSnapshot(initial)) return { renewed: false };
  const renewed = expired(initial);
  if (renewed) await waitForRenewal(auth.renewSession(initial), signal, owner.signal);
  const limits = await owner.trakt.limits();
  const selected = projectGrant(active());
  if (!selected) return { renewed };

  // Keep the rejection and retry allowance local to the read. The store coordinates renewal across all callers.
  let rejected: Grant | undefined;
  const client = createTraktApi({
    clientId: traktClientSettings.client_id,
    limits,
    session: {
      getSignal: () => owner.signal,
      getToken: () => {
        const grant = active();
        // The transport compares the sent token again on 401, even if it just expired.
        if (grant.access_token === selected.access_token) return selected.access_token;
        const next = projectGrant(grant);
        if (!next) throw new IncompleteGrant();
        return next.access_token;
      },
      async refresh() {
        active();
        if (!renewed && rejected) await auth.renewSession(rejected);
      },
    },
    async fetch(input, init) {
      // The token can change while either client waits for a slot.
      const grant = active();
      if (new Headers(init?.headers).get('authorization') !== `Bearer ${grant.access_token}`) throw new DOMException('Grant changed', 'AbortError');
      const response = await fetch(input, init);
      if (response.status === 401) rejected = grant;
      return response;
    },
  });

  try {
    const data = await request(client);
    active();
    if (signal?.aborted) throw new DOMException('Read cancelled', 'AbortError');
    return { data };
  } catch (error) {
    if (current() && !signal?.aborted && rejected && error instanceof HttpError && error.response.status === 401) {
      await auth.rejectRead(rejected, error);
    }
    throw error;
  }
}

function readActivity(owner: ProfileClients, signal?: AbortSignal) {
  return read(owner, signal, async client => {
    const response = await client.sync.lastActivities({ signal });
    if (response.status !== 200) throw new Error('Unexpected Trakt activity status');
    return activitySnapshot.parse(response.data);
  });
}

/** An empty check-in clears the previous item. A malformed response must leave it untouched. */
function readWatching(owner: ProfileClients, id: string, extended?: boolean, signal?: AbortSignal) {
  return read(owner, signal, async client => {
    const params = extended ? { extended: 'full' } : undefined;
    const response = await client.users.watching(id, params, { signal });
    if (response.status === 204) return;
    if (response.status !== 200) throw new Error('Unexpected Trakt watching status');
    return watchingSnapshot.parse(response.data);
  });
}

export { readActivity, readWatching };
