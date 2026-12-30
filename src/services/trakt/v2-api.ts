import { createTraktApi, HttpError } from '@dvcol/trakt-http-client';

import { expired, validToken, type Grant } from './grant-store';

import { checkProfile, reserveProfileRead } from './profile-cache';
import { isPrivateUserDenial, renewRead } from './session-read';
import { parseLibraryBody, readLibraryBody, readViewingBody } from './viewing-body';

import { readWriteReceipt } from './write-receipt';

import type { CalendarReadOptions } from './calendar-cache';
import type { ProfileClients } from './profile-clients';
import type { ListPayload, ListPost, WriteContext } from './profile-write';
import type { HistoryTitles, Trakt } from '@dvcol/trakt-http-client';
import type { CalendarFeed, CalendarQuery, CalendarVariant } from '~/models/calendar.model';
import type { HistoryQuery } from '~/models/history-page.model';
import type { RatingEdit } from '~/models/rating-edit.model';

import type { useAuthSettingsStore } from '~/stores/settings/auth.store';

import { accountProfile } from '~/models/account.model';
import { activitySnapshot } from '~/models/activity.model';
import { matchesBatch } from '~/models/pagination.model';
import { upNextPage } from '~/models/progress.model';
import { searchType, type SearchQuery } from '~/models/search-result.model';
import { watchingSnapshot, type CheckinPayload } from '~/models/watching.model';

import { ErrorService } from '~/services/error.service';
import { traktClientSettings } from '~/settings/trakt.api';

import { keepActiveView } from '~/utils/active-view';

type ReadContext = { session: ReturnType<typeof useAuthSettingsStore>; renewed: () => boolean };
type ApiRequest<Result> = (client: ReturnType<typeof createTraktApi>) => Promise<Result>;
type LibraryResponse = { status: number; headers: Headers; data: unknown };
type LibraryRequest = (client: ReturnType<typeof createTraktApi>, options: RequestInit) => Promise<LibraryResponse>;
type Cursor = { page: number; limit: number };
type CatalogRequest = (cursor?: Cursor) => LibraryRequest;
type LibraryRead = LibraryRequest | { pages: CatalogRequest };
type RequestContext = ReadContext & { decode?: (response: Response) => Promise<unknown>; fetch?: typeof fetch };

const INVALID_ACCESS = 'Missing or expired Trakt access token';

function checkEndpoint(owner: ProfileClients) {
  if (owner.isStaging) throw new Error('The v2 client requires the production API');
}

/** The managed transport only needs the active bearer. The host owns expiry and rotation. */
async function requestApi<Result>(
  owner: ProfileClients,
  signal: AbortSignal | undefined,
  request: ApiRequest<Result>,
  context: RequestContext,
): Promise<Result> {
  checkEndpoint(owner);
  const auth = context.session;
  const current = keepActiveView(() => auth.sessionOwner(owner.signal));

  function active() {
    const grant = auth.auth?.trakt;
    if (!current() || !auth.isAuthenticated || auth.user !== owner.account || !grant) throw new DOMException('Session changed', 'AbortError');
    return grant;
  }

  /** A disconnect before expiry or a delayed 401 must not pause the entire session. */
  function renew(grant: Grant) {
    if (navigator.onLine === false) throw new DOMException('Cannot renew while offline', 'NetworkError');
    return renewRead(auth, grant, signal, owner.signal);
  }

  const initial = active();
  if (signal?.aborted) throw new DOMException('Read cancelled', 'AbortError');
  const { renewed } = context;
  if (!renewed() && expired(initial)) await renew(initial);
  const selected = active();
  if (expired(selected)) throw new Error(INVALID_ACCESS);

  // Keep the rejection and retry allowance local to the read. The store coordinates renewal across all callers.
  let rejected: Grant | undefined;
  const client = createTraktApi({
    clientId: traktClientSettings.client_id,
    limits: owner.limits.authenticated,
    decode: context.decode,
    session: {
      getSignal: () => owner.signal,
      getToken: () => {
        const grant = active();
        // The transport compares the sent token again on 401, even if it just expired.
        if (!grant.access_token || (grant.access_token !== selected.access_token && expired(grant))) {
          throw new Error(INVALID_ACCESS);
        }
        return grant.access_token;
      },
      async refresh() {
        active();
        if (!renewed() && rejected) await renew(rejected);
      },
    },
    async fetch(input, init) {
      // The SDK reserves quota after choosing the bearer. A sibling may have renewed while this GET waited.
      const grant = active();
      const headers = new Headers(init?.headers);
      const rebound = headers.get('authorization') !== `Bearer ${grant.access_token}`;
      if (rebound) {
        if (init?.method !== 'GET' || expired(grant)) throw new DOMException('Grant changed', 'AbortError');
        headers.set('authorization', `Bearer ${grant.access_token}`);
      }
      const send = context.fetch ?? fetch;
      const response = await send(input, { ...init, headers });
      // An owner can deny a shared list to an authenticated viewer. Stop before the SDK retries the 401.
      if (isPrivateUserDenial(response)) throw new HttpError(response);
      if (response.status === 401) {
        rejected = grant;
        // The SDK compares against the original token and will skip its refresh hook for a replacement.
        if (rebound && current() && !signal?.aborted) {
          if (renewed()) throw new HttpError(response);
          await renew(grant);
        }
      }
      return response;
    },
  });

  try {
    const data = await request(client);
    active();
    if (signal?.aborted) throw new DOMException('Read cancelled', 'AbortError');
    return data;
  } catch (error) {
    const denied = rejected;
    if (
      current() &&
      !signal?.aborted &&
      denied &&
      error instanceof HttpError &&
      error.response.status === 401 &&
      !isPrivateUserDenial(error.response)
    ) {
      await keepActiveView(() => auth.rejectRead(denied, error));
    }
    throw error;
  }
}

/** Validate a profile before publishing the identity or saving it on this device. */
async function fetchAccount(client: ReturnType<typeof createTraktApi>, signal: AbortSignal) {
  const response = await client.users.settings(undefined, { signal, cache: 'no-store' });
  const result = accountProfile.safeParse(response.data);
  if (response.status !== 200 || !result.success) throw new Error('Missing Trakt profile');
  return result.data;
}

/** A sign-in has no selected account yet. Never refresh or replace the active grant on its behalf. */
function identifyAccount(grant: Grant, signal: AbortSignal) {
  const client = createTraktApi({
    clientId: traktClientSettings.client_id,
    fetch: fetchTrakt,
    session: {
      getToken: () => grant.access_token,
      getSignal: () => signal,
      async refresh() {
        throw new Error('Trakt could not identify the new account');
      },
    },
  });
  return fetchAccount(client, signal);
}

async function readAccount(owner: ProfileClients, context: ReadContext, signal: AbortSignal) {
  const result = await requestApi(
    owner,
    signal,
    async client => {
      const requestId = await reserveProfileRead(owner, signal);
      const profile = await fetchAccount(client, signal);
      return { profile, requestId };
    },
    {
      ...context,
      async fetch(input, init) {
        await checkProfile(owner, { requireSaved: true });
        if (signal.aborted) throw new DOMException('Profile read cancelled', 'AbortError');
        return fetchTrakt(input, init);
      },
    },
  );
  await checkProfile(owner, { requireSaved: true });
  if (result.profile.user.username !== owner.account) throw new Error('Unexpected Trakt profile');
  return result;
}

function readActivity(owner: ProfileClients, context: ReadContext, signal?: AbortSignal) {
  return requestApi(
    owner,
    signal,
    async client => {
      const response = await client.sync.lastActivities({ signal, cache: 'no-store' });
      if (response.status !== 200) throw new Error('Unexpected Trakt activity status');
      return activitySnapshot.parse(response.data);
    },
    context,
  );
}

/** An empty check-in clears the previous item. A malformed response must leave it untouched. */
function readWatching(owner: ProfileClients, context: ReadContext, id: string, extended?: boolean, signal?: AbortSignal) {
  return requestApi(
    owner,
    signal,
    async client => {
      const params = extended ? { extended: 'full' as const } : undefined;
      const response = await client.users.watching(id === owner.account ? 'me' : id, params, { signal, cache: 'no-store' });
      if (response.status === 204) return;
      if (response.status !== 200) throw new Error('Unexpected Trakt watching status');
      return watchingSnapshot.parse(response.data);
    },
    { ...context, decode: readViewingBody },
  );
}

type CalendarRead = {
  owner: ProfileClients;
  lifetime: AbortSignal;
  context: ReadContext;
  query: CalendarQuery;
  type: CalendarFeed;
  variant?: CalendarVariant;
  options: CalendarReadOptions;
};

function readCalendar({ owner, lifetime, context, query, type, variant, options }: CalendarRead) {
  return requestApi(
    owner,
    lifetime,
    client => {
      if (lifetime.aborted) throw new DOMException('Calendar cancelled', 'AbortError');
      return owner.calendar.read(
        type,
        query,
        variant,
        async signal => {
          const params = query.extended ? { extended: query.extended } : undefined;
          const endpoints = {
            movies: client.calendars.movies,
            shows: client.calendars.shows,
            new: client.calendars.newShows,
            premieres: client.calendars.seasonPremieres,
            finales: client.calendars.finales,
          };
          const endpoint = endpoints[variant ?? type];
          const response = await endpoint('my', query.start_date, query.days, params, { signal, cache: 'no-store' });
          if (response.status !== 200 || !Array.isArray(response.data)) throw new Error('Invalid Trakt calendar response');
          return response.data;
        },
        options,
      );
    },
    context,
  );
}

/** Keep the PWA's configured API proxy so pagination and private-user headers remain visible across origins. */
function fetchTrakt(input: RequestInfo | URL, init?: RequestInit) {
  const { corsProxy, corsPrefix } = traktClientSettings;
  if (!corsProxy) return fetch(input, init);
  const endpoint = new URL(input instanceof Request ? input.url : input);
  const proxy = new URL(corsProxy);
  proxy.pathname = corsPrefix ? `/${corsPrefix}${endpoint.pathname}` : endpoint.pathname;
  proxy.search = endpoint.search;
  return fetch(proxy, init);
}

/** Public reads share the app quota but follow the requesting profile's cancellation. */
function publicApi(owner: ProfileClients) {
  checkEndpoint(owner);
  return createTraktApi({
    clientId: traktClientSettings.client_id,
    limits: owner.limits.anonymous,
    decode: readViewingBody,
    fetch: fetchTrakt,
    session: {
      getSignal: () => owner.signal,
      getToken: () => undefined,
      async refresh() {
        throw new Error('Public reads cannot refresh a session');
      },
    },
  });
}

/** The SDK accepts each non-repeating permutation as a literal path. */
function isSearchPath(path: string): path is NonNullable<Parameters<Trakt['search']['query']>[0]> {
  const types = path.split(',');
  return types.length === new Set(types).size && types.every(type => searchType.safeParse(type).success);
}

const SEARCH_OPERATORS = /[+&|!{}[\]()^"~*?:/\\-]/gu;

/** Send all selected media types in one request so Trakt ranks and paginates them together. */
async function readSearch(owner: ProfileClients, input: SearchQuery, signal: AbortSignal): Promise<unknown> {
  const path = input.type.length ? [...new Set(input.type)].join(',') : null;
  if (path !== null && !isSearchPath(path)) throw new TypeError('Invalid search types');
  const query = input.escape ? input.query.replace(SEARCH_OPERATORS, '\\$&') : input.query;
  const { search } = publicApi(owner);
  const response = await search.query(path, { query, ...input.pagination }, { signal, cache: 'no-store' });
  if (response.status !== 200) throw new Error('Incomplete search response');
  return { data: response.data, pagination: paginationHeaders(response.headers, 'Invalid search pagination') };
}

/** Only request movies because the same TMDB number can also identify a show. */
async function readMovieLookup(owner: ProfileClients, tmdb: number, signal: AbortSignal): Promise<unknown> {
  const { search } = publicApi(owner);
  const response = await search.lookup('tmdb', String(tmdb), { type: 'movie' }, { signal, cache: 'no-store' });
  if (response.status !== 200) throw new Error('Incomplete movie lookup');
  return { data: response.data };
}

/** Let each snapshot schema validate the cursor. Some endpoints omit counts. */
function paginationHeaders(headers: Headers, error: string) {
  function count(header: string) {
    const value = headers.get(header);
    if (value === null) return;
    if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) throw new Error(error);
    return Number(value);
  }
  const page = count('X-Pagination-Page');
  const pageCount = count('X-Pagination-Page-Count');
  const itemCount = count('X-Pagination-Item-Count');
  const limit = count('X-Pagination-Limit');
  if (page === undefined && pageCount === undefined && itemCount === undefined && limit === undefined) return;
  return { page, pageCount, itemCount, limit };
}

/** Reads that continue across pages require a complete cursor whenever pagination is present. */
function pagination(headers: Headers, requested: boolean) {
  const meta = paginationHeaders(headers, 'Invalid Trakt pagination');
  if (!requested && !meta) return;
  const { page, pageCount, itemCount, limit } = meta ?? {};
  if (page === undefined || pageCount === undefined || itemCount === undefined || limit === undefined) throw new Error('Invalid Trakt pagination');
  return { page, pageCount, itemCount, limit };
}

/** Record one sanitized error after retries. Never retain the original request, headers or query. */
function reportReadFailure(error: unknown, area: string, owner: ProfileClients, signal: AbortSignal) {
  if (signal.aborted || owner.signal.aborted) return;
  if (error instanceof HttpError && error.response.status !== 401) {
    ErrorService.registerError(new Error(`Trakt ${area} returned HTTP ${error.response.status}`));
  } else if (error instanceof TypeError) ErrorService.registerError(new Error(`Trakt ${area} request failed`));
}

/** Follow a stable cursor until every entry can be published together. A server may return the full catalog without pagination. */
async function readAllPages(load: (cursor?: Cursor) => Promise<LibraryResponse>, options: { limit?: number; error: string }) {
  const data: unknown[] = [];
  let total: number | undefined;
  let { limit } = options;
  let cursor = limit ? { page: 1, limit } : undefined;
  for (let page = 1; ; page += 1) {
    // Each next cursor depends on the preceding page.
    // eslint-disable-next-line no-await-in-loop
    const { headers, data: rows } = await load(cursor);
    const fullPage = limit !== undefined && Array.isArray(rows) && rows.length >= limit;
    const info = pagination(headers, page > 1 || fullPage);
    if (!info) return { data: rows };
    if (!Array.isArray(rows) || !matchesBatch(info, { page, limit, total, received: rows.length })) {
      throw new Error(options.error);
    }
    total ??= info.itemCount;
    limit ??= info.limit;
    rows.forEach(row => data.push(row));
    if (data.length === total) return { data };
    cursor = { page: page + 1, limit };
  }
}

/** Only complete GETs can replace a validated profile snapshot. */
async function readLibrary(owner: ProfileClients, signal: AbortSignal, context: ReadContext, request: LibraryRead): Promise<unknown> {
  return requestApi(
    owner,
    signal,
    async client => {
      async function load(page: LibraryRequest) {
        const response = await page(client, { signal, cache: 'no-store' }).catch((error: unknown) => {
          reportReadFailure(error, 'library', owner, signal);
          throw error;
        });
        if (response.status !== 200) throw new Error('Incomplete library response');
        return response;
      }
      if ('pages' in request) return readAllPages(cursor => load(request.pages(cursor)), { error: 'Invalid catalog pagination' });
      const { data, headers } = await load(request);
      const cursor = paginationHeaders(headers, 'Invalid library pagination');
      return cursor ? { data, pagination: cursor } : { data };
    },
    { ...context, decode: readLibraryBody, fetch: fetchTrakt },
  );
}

/** Keep the original JSON for file output, including fields outside the UI models and exact integer tokens. */
function readExportPage(owner: ProfileClients, signal: AbortSignal, context: ReadContext, request: LibraryRequest) {
  return requestApi(
    owner,
    signal,
    async client => {
      const response = await request(client, { signal, cache: 'no-store' });
      if (response.status !== 200 || typeof response.data !== 'string') throw new Error('Incomplete export response');
      return { body: response.data.trim(), data: parseLibraryBody(response.data), pagination: pagination(response.headers, false) };
    },
    { ...context, decode: response => response.text(), fetch: fetchTrakt },
  );
}

/** Public details and ratings never consume the account's refresh token. */
async function readPublic(owner: ProfileClients, signal: AbortSignal, request: LibraryRequest): Promise<unknown> {
  const client = publicApi(owner);
  const response = await request(client, { signal, cache: 'no-store' });
  if (response.status !== 200) throw new Error('Incomplete public response');
  return { data: response.data };
}

function readUpNext(owner: ProfileClients, signal: AbortSignal, context: ReadContext) {
  return requestApi(
    owner,
    signal,
    client =>
      readAllPages(
        async cursor => {
          const response = await client.sync.progressUpNextStandard({ extended: 'full', ...cursor }, { signal, cache: 'no-store' });
          if (response.status !== 200) throw new Error('Unexpected Trakt Up Next status');
          const rows = upNextPage.safeParse(response.data).data;
          if (!rows) throw new Error('Invalid Up Next response');
          return { ...response, data: rows };
        },
        { limit: 100, error: 'Inconsistent Up Next pagination' },
      ),
    { ...context, decode: readViewingBody },
  );
}

function readHistory(owner: ProfileClients, query: HistoryQuery, signal: AbortSignal, context: ReadContext): Promise<unknown> {
  return requestApi(
    owner,
    signal,
    async client => {
      const params = {
        start_at: query.start_at,
        end_at: query.end_at,
        // History accepts only the full expansion, even when an older caller supplies it as a list.
        extended: Array.isArray(query.extended) ? query.extended[0] : query.extended,
        page: query.pagination?.page,
        limit: query.pagination?.limit,
      };
      const options = { signal, cache: 'no-store' } as const;
      const load = () => {
        if (query.type === 'seasons' && !query.id) throw new Error('Season history requires a season ID');
        if (query.id !== undefined) {
          if (!query.type || !query.id.trim()) throw new Error('Incomplete History filter');
          // Keep the raw page until the store has checked for conflicting and repeated play IDs.
          return client.users.historyTypedItem('me', query.type, query.id, params, options);
        }
        if (!query.type) return client.users.historyAll('me', params, options);
        const byType = { movies: client.users.historyMovies, episodes: client.users.historyEpisodes, shows: client.users.historyShows };
        return byType[query.type]('me', params, options);
      };
      const response = await load().catch((error: unknown) => {
        reportReadFailure(error, 'History', owner, signal);
        throw error;
      });
      if (response.status !== 200) throw new Error('Unexpected Trakt history status');
      return { data: response.data, pagination: pagination(response.headers, !!query.pagination) };
    },
    { ...context, decode: readViewingBody },
  );
}

/** Reserve quota before the host's final grant check. No write can trigger a session retry. */
function writeApi(owner: ProfileClients, { selected, signal, submit }: WriteContext, options?: Pick<RequestContext, 'fetch' | 'decode'>) {
  const send = options?.fetch ?? fetchTrakt;
  checkEndpoint(owner);
  const token = selected.access_token;
  if (!validToken(token)) throw new Error('Missing Trakt authorization');
  return createTraktApi({
    clientId: traktClientSettings.client_id,
    limits: owner.limits.authenticated,
    decode: options?.decode ?? readWriteReceipt,
    session: {
      getSignal: () => signal,
      getToken: () => token,
      async refresh() {
        throw new Error('Cannot replay a Trakt write');
      },
    },
    fetch: (input, init) => submit(() => send(input, init)),
  });
}

/** The check-in status acknowledges the write. Never wait for a 201 body before refreshing Watching. */
async function discardAcknowledgement(response: Response) {
  if (response.body && !response.body.locked) response.body.cancel().catch(() => undefined);
}

/** Only POST 409 can start the explicit replacement flow. Keep its unread response for the expiry check. */
async function writeCheckin(owner: ProfileClients, context: WriteContext, change: { start: CheckinPayload } | { cancel: true }) {
  const { checkin } = writeApi(owner, context, { decode: discardAcknowledgement });
  const options = { cache: 'no-store' } as const;
  try {
    if ('start' in change) {
      const result = await checkin.start(change.start, options);
      if (result.status !== 201) throw new Error('Unexpected Trakt check-in status');
      return;
    }
    const result = await checkin.delete(options);
    if (result.status !== 204) throw new Error('Unexpected Trakt cancellation status');
  } catch (error) {
    if (error instanceof HttpError) {
      if ('start' in change && error.response.status === 409) return error.response;
      ErrorService.registerError(new Error(`Trakt check-in returned HTTP ${error.response.status}`));
    }
    throw error;
  }
}

/** A selected viewing has exactly one attempt. Reconciliation belongs to a subsequent read. */
async function postRemoval(owner: ProfileClients, context: WriteContext, id: string): Promise<unknown> {
  const client = writeApi(owner, context, { fetch });
  const response = await client.history.removePlays([id]);
  if (response.status !== 200) throw new Error('Unexpected Trakt removal status');
  return response.data;
}

/** Narrow the group without rebuilding the request. The SDK rejects extra filters and duplicate IDs. */
function isTitleGroup(payload: ListPayload): payload is HistoryTitles {
  const entries = Object.entries(payload);
  return entries.length === 1 && ['movies', 'shows', 'seasons', 'episodes'].includes(entries[0][0]) && Array.isArray(entries[0][1]);
}

/** Route one list edit. Owner and list identifiers belong in the path only. */
async function writeList(owner: ProfileClients, context: WriteContext, change: ListPost): Promise<unknown> {
  const { sync, history, users } = writeApi(owner, context);
  const options = { cache: 'no-store' } as const;
  const add = change.operation === 'add';
  function send() {
    const { resource, payload } = change;
    switch (resource) {
      case 'list': {
        const { id, list_id: listId, ...body } = payload;
        if (!id.trim() || !listId.trim()) throw new TypeError('Missing list address');
        if (add) return users.listsListAdd(id, listId, body, options);
        return users.listsListRemove(id, listId, body, options);
      }
      case 'history':
        if (add) return history.add(payload, options);
        if (!isTitleGroup(payload)) throw new TypeError('Expected one History title group');
        return history.removeTitles(payload);
      case 'watchlist':
        if (add) return sync.watchlistAdd(payload, options);
        return sync.watchlistRemove(payload, options);
      case 'collection':
        if (add) return sync.collectionAdd(payload, options);
        return sync.collectionRemove(payload, options);
      case 'favorites':
        if (add) return sync.favoritesAdd(payload, options);
        return sync.favoritesRemove(payload, options);
      default:
        throw new TypeError('Unexpected list edit');
    }
  }
  const response = await send();
  if (response.status !== 200 && !(add && response.status === 201)) throw new Error('Unexpected Trakt list status');
  return response.data;
}

/** An edit requires a complete receipt for the selected operation. */
async function postRating(owner: ProfileClients, context: WriteContext, action: RatingEdit['action']): Promise<unknown> {
  const { sync } = writeApi(owner, context);
  const options = { cache: 'no-store' } as const;
  if (action.operation === 'remove') {
    const response = await sync.ratingsRemove(action.query, options);
    if (response.status === 200) return response.data;
    return;
  }
  const response = await sync.ratingsAdd(action.query, options);
  // Accept complete 200 receipts as well as the documented 201.
  if (response.status === 201 || response.status === 200) return response.data;
}

export {
  writeCheckin,
  writeList,
  postRating,
  postRemoval,
  identifyAccount,
  readAccount,
  readActivity,
  readWatching,
  readCalendar,
  readHistory,
  readLibrary,
  readExportPage,
  readPublic,
  readMovieLookup,
  readSearch,
  readUpNext,
  type LibraryRequest,
  type LibraryRead,
  type ReadContext,
};
