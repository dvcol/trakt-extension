import { createTraktApi, HttpError } from '@dvcol/trakt-v2';

import { expired, type Grant } from './grant-store';
import { renewRead } from './session-read';
import { IncompleteGrant, projectGrant, providerSnapshot } from './v2-session';
import { readViewingBody } from './viewing-body';

import type { SubmitOnce } from './history-removal';
import type { ProfileClients } from './profile-clients';
import type { TraktHistoryGetQuery } from '@dvcol/trakt-http-client/models';
import type { CalendarFeed, CalendarQuery, CalendarVariant } from '~/models/calendar.model';

import { activitySnapshot } from '~/models/activity.model';
import { readRemovalBody } from '~/models/history-removal.model';
import { watchingSnapshot } from '~/models/watching.model';

import { ErrorService } from '~/services/error.service';
import { traktClientSettings } from '~/settings/trakt.api';
import { useAuthSettingsStore } from '~/stores/settings/auth.store';

import { keepActiveView } from '~/utils/active-view';

type ReadContext = { session: ReturnType<typeof useAuthSettingsStore>; renewed: boolean };
type ReadResult<Result> = { data: Result } | { renewed: boolean };

/** Choose the adapter before dispatch. Never turn a failed v2 read into a second v1 request. */
async function read<Result>(
  owner: ProfileClients,
  signal: AbortSignal | undefined,
  request: (client: ReturnType<typeof createTraktApi>) => Promise<Result>,
  context?: Partial<ReadContext> & { decode?: (response: Response) => Promise<unknown> },
): Promise<ReadResult<Result>> {
  const auth = context?.session ?? useAuthSettingsStore();
  const current = keepActiveView(() => auth.sessionOwner(owner.signal));

  function active() {
    const grant = auth.auth?.trakt;
    if (!current() || !auth.isAuthenticated || auth.user !== owner.account || !grant) throw new DOMException('Session changed', 'AbortError');
    return grant;
  }

  const initial = active();
  if (signal?.aborted) throw new DOMException('Read cancelled', 'AbortError');
  let renewed = context?.renewed ?? false;
  if (!providerSnapshot(initial)) return { renewed };
  if (!renewed && expired(initial)) renewed = await renewRead(auth, initial, signal, owner.signal);
  const limits = await owner.trakt.limits();
  const selected = projectGrant(active());
  if (!selected) return { renewed };

  // Keep the rejection and retry allowance local to the read. The store coordinates renewal across all callers.
  let rejected: Grant | undefined;
  const client = createTraktApi({
    clientId: traktClientSettings.client_id,
    limits,
    decode: context?.decode,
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
        if (!renewed && rejected) await renewRead(auth, rejected, signal, owner.signal);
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
    const denied = rejected;
    if (current() && !signal?.aborted && denied && error instanceof HttpError && error.response.status === 401) {
      await keepActiveView(() => auth.rejectRead(denied, error));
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
  return read(
    owner,
    signal,
    async client => {
      const params = extended ? { extended: 'full' } : undefined;
      const response = await client.users.watching(id, params, { signal, cache: 'no-store' });
      if (response.status === 204) return;
      if (response.status !== 200) throw new Error('Unexpected Trakt watching status');
      return watchingSnapshot.parse(response.data);
    },
    { decode: readViewingBody },
  );
}

function readCalendar(owner: ProfileClients, query: CalendarQuery, type: CalendarFeed, lifetime: AbortSignal, variant?: CalendarVariant) {
  return read(owner, lifetime, client => {
    if (lifetime.aborted) throw new DOMException('Calendar cancelled', 'AbortError');
    return owner.calendar.read(type, query, variant, async signal => {
      const params = query.extended ? { extended: query.extended } : undefined;
      const endpoints = {
        movies: client.calendars.movies,
        shows: client.calendars.shows,
        new: client.calendars.newShows,
        premieres: client.calendars.seasonPremieres,
        finales: client.calendars.finales,
      };
      const endpoint = endpoints[variant ?? type];
      const response = await endpoint('my', query.start_date, query.days, params, { signal });
      if (response.status !== 200 || !Array.isArray(response.data)) throw new Error('Invalid Trakt calendar response');
      return response.data;
    });
  });
}

/** Reject partial headers and non-decimal values before the snapshot schema checks ranges and page identity. */
function pagination(headers: Headers, requested: boolean) {
  function count(header: string) {
    const value = headers.get(header);
    if (value === null) return;
    if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) throw new Error('Invalid Trakt pagination');
    return Number(value);
  }
  const page = count('X-Pagination-Page');
  const pageCount = count('X-Pagination-Page-Count');
  const itemCount = count('X-Pagination-Item-Count');
  const limit = count('X-Pagination-Limit');
  if (!requested && page === undefined && pageCount === undefined && itemCount === undefined && limit === undefined) return;
  if (page === undefined || pageCount === undefined || itemCount === undefined || limit === undefined) throw new Error('Invalid Trakt pagination');
  return { page, pageCount, itemCount, limit };
}

function readHistory(owner: ProfileClients, query: TraktHistoryGetQuery, signal: AbortSignal, context: ReadContext): Promise<ReadResult<unknown>> {
  return read(
    owner,
    signal,
    async client => {
      const params = {
        start_at: query.start_at,
        end_at: query.end_at,
        extended: query.extended,
        page: query.pagination?.page,
        limit: query.pagination?.limit,
      };
      const response = await client.users.historyAll('me', params, { signal, cache: 'no-store' }).catch((error: unknown) => {
        // The v2 transport does not emit v1 call events. Keep only the status, never the response or the query.
        if (!signal.aborted && !owner.signal.aborted) {
          if (error instanceof HttpError && error.response.status !== 401) {
            ErrorService.registerError(new Error(`Trakt History returned HTTP ${error.response.status}`));
          } else if (error instanceof TypeError) ErrorService.registerError(new Error('Trakt History request failed'));
        }
        throw error;
      });
      if (response.status !== 200) throw new Error('Unexpected Trakt history status');
      return { data: response.data, pagination: pagination(response.headers, !!query.pagination) };
    },
    { ...context, decode: readViewingBody },
  );
}

/** A selected viewing has exactly one attempt. Reconciliation belongs to a subsequent read. */
async function postRemoval(owner: ProfileClients, token: string, id: string, signal: AbortSignal, submit: SubmitOnce): Promise<unknown> {
  const client = createTraktApi({
    clientId: traktClientSettings.client_id,
    limits: await owner.trakt.limits(),
    decode: readRemovalBody,
    session: {
      getSignal: () => owner.signal,
      getToken: () => token,
      async refresh() {
        throw new Error('Cannot replay a History removal');
      },
    },
    fetch: (input, init) => submit(() => fetch(input, init)),
  });
  const response = await client.history.remove([id], signal);
  if (response.status !== 200) throw new Error('Unexpected Trakt removal status');
  return response.data;
}

export { postRemoval, readActivity, readWatching, readCalendar, readHistory, type ReadContext, type ReadResult };
