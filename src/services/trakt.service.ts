import { type BaseCacheOption, type CacheResponse } from '@dvcol/base-http-client';

import { CacheRetention } from '@dvcol/common-utils/common/cache';
import { DateUtils } from '@dvcol/common-utils/common/date';
import { TmdbClient } from '@dvcol/tmdb-http-client';

import {
  type TmdbApiResponse,
  type TmdbConfigurationCounty,
  type TmdbDiscoverMovieQuery,
  type TmdbMovieReleaseTypes,
  type TmdbMovieShort,
  type TmdbPaginatedData,
  type TmdbParamPagination,
} from '@dvcol/tmdb-http-client/models';
import { TraktClient } from '@dvcol/trakt-http-client';

import { TraktApiExtended, TraktApiResponseError } from '@dvcol/trakt-http-client/models';

import { createTab } from '@dvcol/web-extension-utils/chrome/tabs';

import type { JsonWriterOptions } from '@dvcol/common-utils/common/save';

import type { CancellablePromise } from '@dvcol/common-utils/http/fetch';
import type { SimklUserSettings } from '@dvcol/simkl-http-client/models';
import type {
  TraktAuthenticationApprove,
  TraktApiParamsPagination,
  TraktCollectionGetQuery,
  TraktCollectionRequest,
  TraktDeviceAuthentication,
  TraktEpisodeExtended,
  TraktEpisodeShort,
  TraktFavoriteGetQuery,
  TraktFavoriteRequest,
  TraktHistoryGetQuery,
  TraktHistoryRemovedRequest,
  TraktHistoryRequest,
  TraktIdLookup,
  TraktListItemsGetQuery,
  TraktMovieExtended,
  TraktPersonExtended,
  TraktRatingTypes,
  TraktSearch,
  TraktSeasonExtended,
  TraktShowExtended,
  TraktSyncRatingRequest,
  TraktSyncRequest,
  TraktUserListItemAddedRequest,
  TraktUserListItemRemoveRequest,
  TraktWatchlistGetQuery,
} from '@dvcol/trakt-http-client/models';

import type { ZodType } from 'zod';
import type { CalendarQuery, CalendarFeed, CalendarVariant } from '~/models/calendar.model';
import type { HistoryId, LoadedHistory } from '~/models/history-page.model';
import type { ImagePayload } from '~/models/poster.model';
import type { RatingEdit } from '~/models/rating-edit.model';
import type { SettingsAuth, UserSetting } from '~/models/trakt-service.model';
import type { ProfileSnapshots, SnapshotSource } from '~/services/trakt/profile-snapshots';
import type { ReadContext, ReadResult } from '~/services/trakt/v2-api';

import { airingWindow, dayKey } from '~/models/calendar-day.model';
import { matchesListPage, matchesMedia, listPage, lists, ratingPage, stats, collectionPage } from '~/models/personal-page.model';
import { parseMovieProgress, parseShowProgress } from '~/models/progress-snapshot.model';
import { parseOnDeck } from '~/models/progress.model';
import { publicRating, type PublicRatingRequest } from '~/models/public-rating.model';
import { ratingOutcome } from '~/models/rating-edit.model';
import { searchPage } from '~/models/search-result.model';
import { matchesViewing, watchingSnapshot, type Cancellation, type CheckinPayload, type PlaybackCommand } from '~/models/watching.model';
import { ErrorService } from '~/services/error.service';
import { LoadingBarService } from '~/services/loading-bar.service';
import { Logger } from '~/services/logger.service';
import { expired, validToken, withSessionTimeout } from '~/services/trakt/grant-store';
import { removeViewing } from '~/services/trakt/history-removal';
import { checkProfile, clearProfileCache, ProfileChanged, readProfile, removeLegacyCaches } from '~/services/trakt/profile-cache';
import { ProfileClients } from '~/services/trakt/profile-clients';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { isCheckinConflict, MANAGED_CHECKIN, snapshotRequest } from '~/services/trakt/profile-trakt-client';
import { isSessionRejection, readSession, renewRead } from '~/services/trakt/session-read';
import { DeviceClient, exchangeToken } from '~/services/trakt/token';
import { readViewingBody } from '~/services/trakt/viewing-body';
import { tmdbClientSettings } from '~/settings/tmdb.api';
import { tmdbUsedApi } from '~/settings/tmdb.used.api';
import { traktUsedApi } from '~/settings/trakt-used.api';
import { traktClientSettings } from '~/settings/trakt.api';
import { useAppStateStore } from '~/stores/app-state.store';
import { useSimklStore } from '~/stores/data/simkl.store';
import { type SaveLogin, useAuthSettingsStore } from '~/stores/settings/auth.store';
import { useExtensionSettingsStore } from '~/stores/settings/extension.store';
import { useUserSettingsStore } from '~/stores/settings/user.store';
import { CachePrefix, TraktChromeCacheStore } from '~/utils/cache.utils';
import { readWithDeadline } from '~/utils/read-deadline';
import { cancellablePaginatedWriteJson, fetchOnDeck, getSessionUser } from '~/utils/trakt-service.utils';

// The v1 client copies request options into its call event. Symbol keys stay out of HTTP headers and serialized cache keys.
const MANAGED_READ = Symbol('session read');
function readOptions(options: Pick<RequestInit, 'cache'> = {}) {
  return { ...options, [MANAGED_READ]: true };
}

type SnapshotResponse = Pick<Response, 'json' | 'text' | 'status' | 'headers'> & { pagination?: unknown };
type SnapshotRequest = (options: ReturnType<typeof readOptions>) => CancellablePromise<SnapshotResponse>;
type DecodeBody = (response: SnapshotResponse) => Promise<unknown>;
type SnapshotOptions = {
  decode?: DecodeBody;
  readV2?: (signal: AbortSignal, context: ReadContext) => Promise<ReadResult<unknown>>;
};

type PersonalRead<Value extends object> = {
  source: keyof ProfileClients['snapshots'];
  snapshots?: ProfileSnapshots;
  query: object;
  listPageNumber?: number;
  schema: ZodType<Value>;
  signal?: AbortSignal;
  request: (client: TraktClient, options: ReturnType<typeof readOptions>) => ReturnType<SnapshotRequest>;
  force?: boolean;
  retention?: number;
};

// Mixed pages contain every edit. Only interrupt a typed lookup when its feed changed.
function ratingSnapshots(profile: ProfileClients, type?: TraktRatingTypes) {
  const pages = type ? [profile.ratingPages[type]] : Object.values(profile.ratingPages);
  return [profile.snapshots.ratings, ...pages];
}

async function invalidateRatings(profile: ProfileClients, type: TraktRatingTypes) {
  const invalidations = ratingSnapshots(profile, type).map(snapshot => snapshot.invalidateAfterEdit());
  const outcomes = await Promise.allSettled(invalidations);
  if (outcomes.some(result => result.status === 'rejected')) Logger.warn('Failed to invalidate personal ratings');
}

/** Keep cancellation active until the response body has finished loading. */
async function loadSnapshot(createRequest: SnapshotRequest, signal: AbortSignal, decode?: DecodeBody) {
  const request = createRequest(readOptions({ cache: 'no-store' }));
  const cancel = () => request.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const response = await request;
    const data: unknown = await (decode ? decode(response) : response.json());
    const { pagination } = response;
    /** A missing count header becomes zero in v1 when other pagination headers exist. */
    if (
      pagination &&
      typeof pagination === 'object' &&
      'itemCount' in pagination &&
      pagination.itemCount === 0 &&
      !response.headers.has('X-Pagination-Item-Count')
    ) {
      return { data, pagination: { ...pagination, itemCount: undefined } };
    }
    return { data, pagination };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** Bind the initiating session before cache lookup. Only a cache miss needs a live grant. */
function snapshotRead(owner: ProfileClients, createRequest: SnapshotRequest, { decode, readV2 }: SnapshotOptions = {}): SnapshotSource {
  const session = useAuthSettingsStore();
  if (session.user !== owner.account || owner.signal.aborted) throw new ProfileChanged();
  const initial = session.auth?.trakt;
  let renewed = false;
  return {
    reconcile: async signal => {
      if (!initial || !session.isAuthenticated || owner.signal.aborted) throw new ProfileChanged();
      renewed = await renewRead(session, initial, signal, owner.signal);
    },
    load: async signal => {
      if (readV2) {
        const result = await readV2(signal, { session, renewed });
        if ('data' in result) return result.data;
        renewed = result.renewed;
      }
      return readSession(() => loadSnapshot(createRequest, signal, decode), signal, { lifetime: owner.signal, session, renewed });
    },
  };
}

const shouldEvict = (cache?: CacheResponse<unknown>, date?: string | number | Date): boolean => {
  // no cache skip
  if (!cache?.evict) return false;
  // cached today skip
  if (cache?.current?.cachedAt) {
    const _cachedAt = new Date(cache.current.cachedAt).toLocaleDateString();
    const _today = new Date().toLocaleDateString();
    if (_cachedAt === _today) return false;
  }
  // no date, force evict
  if (date === undefined) return true;
  // date in the future, force evict
  return new Date(date) > new Date();
};

async function readPosterResponse(request: CancellablePromise<{ json: () => Promise<ImagePayload> }>, signal: AbortSignal) {
  const cancel = () => request.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const response = await request;
    return await response.json();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

type SettingsAndAuth = { auth: SettingsAuth; settings: { trakt: UserSetting; simkl?: SimklUserSettings } };
type Retention = Record<keyof SettingsAuth, number>;

/** Scope cache invalidation to the dispatched write even if the user has since selected another account. */
async function invalidatePlayback(owner: ProfileClients, includeHistory: boolean) {
  const { onDeck, watchedMovies, watchedShows } = owner.snapshots;
  const changes = [onDeck.invalidateAfterEdit(), watchedMovies.invalidateAfterEdit(), watchedShows.invalidateAfterEdit()];
  if (includeHistory) changes.push(owner.history.invalidateAfterEdit());
  const results = await Promise.allSettled(changes);
  // Legacy SDK cleanup can stall in browser storage. The new snapshots already have bounded invalidation.
  owner.trakt.shows.progress.watched.cached.evict().catch(() => Logger.warn('Unable to evict legacy episode progress'));
  owner.trakt.sync.watched.cached.evict().catch(() => Logger.warn('Unable to evict legacy movie progress'));
  if (includeHistory) owner.trakt.sync.history.get.cached.evict().catch(() => Logger.warn('Unable to evict legacy history'));
  if (results.some(result => result.status === 'rejected')) Logger.warn('Unable to invalidate all playback data');
}

export class TraktService {
  private static profile = new ProfileClients('');
  private static tmdbCache = new TraktChromeCacheStore<TmdbApiResponse>({ prefix: CachePrefix.Tmdb, retention: CacheRetention.Year });
  private static tmdbClient = new TmdbClient({ ...tmdbClientSettings, cacheStore: this.tmdbCache }, {}, tmdbUsedApi);
  private static listeners?: { stop: () => void };

  private static get traktClient() {
    return this.profile.trakt;
  }
  private static get simklClient() {
    return this.profile.simkl;
  }

  static get auth(): SettingsAuth {
    return {
      trakt: this.traktClient.auth,
      simkl: this.simklClient.auth,
      tmdb: this.tmdbClient.auth,
    };
  }

  static get isStaging() {
    return this.traktClient.isStaging;
  }

  static changeUser(account: string) {
    this.profile.close();
    this.listeners?.stop();
    this.profile = new ProfileClients(account, this.profile.caches);
    if (this.listeners) this.listeners.stop = this.subscribe();
  }

  static changeCompanion(auth: SettingsAuth['simkl']) {
    this.listeners?.stop();
    this.profile.changeCompanion(auth);
    if (this.listeners) this.listeners.stop = this.subscribe();
  }

  private static readPersonal<Value extends object>({
    source,
    snapshots,
    query,
    listPageNumber,
    request,
    schema,
    force,
    retention,
    signal: lifetime,
  }: PersonalRead<Value>) {
    const { profile } = this;
    const session = useAuthSettingsStore();
    if (!session.isAuthenticated || !session.auth?.trakt) throw new ProfileChanged();
    const read = snapshotRead(profile, options => request(profile.trakt, options));
    const listKey = JSON.stringify({ ...query, pagination: undefined });
    const pages = listPageNumber === undefined ? undefined : { key: listKey, first: listPageNumber === 1 };
    return readWithDeadline(
      signal =>
        (snapshots ?? profile.snapshots[source]).read({
          ...read,
          signal,
          pages,
          key: JSON.stringify(query),
          force,
          retention,
          parse: value => schema.safeParse(value).data,
          error: `Invalid ${source} response`,
        }),
      lifetime ?? profile.signal,
      15_000,
    );
  }

  static async getUserSettings(client: TraktClient = this.traktClient) {
    const request = client.users.settings();
    return withSessionTimeout(
      Promise.resolve(request).then(response => response.json()),
      () => request.cancel(),
    );
  }

  static changeRetention({ trakt, tmdb, simkl }: Retention) {
    if (trakt !== undefined) this.profile.caches.trakt.retention = trakt;
    if (tmdb !== undefined) this.tmdbCache.retention = tmdb;
    if (simkl !== undefined) this.profile.caches.simkl.retention = simkl;
  }

  static async renewGrant(token: string): Promise<NonNullable<SettingsAuth['trakt']>> {
    return exchangeToken({ refresh_token: token });
  }

  /** Only install a completed restore. An unchanged session needs no profile lookup or write. */
  static async importAuthentication({ trakt, tmdb, simkl }: SettingsAuth = {}) {
    if (trakt && expired(trakt)) throw new Error('Expired Trakt grant');
    this.simklClient.importAuthentication(simkl ?? {});
    this.tmdbClient.importAuthentication(tmdb ?? {});
    await this.traktClient.importAuthentication(trakt ?? {});
  }

  static async approve(params: TraktAuthenticationApprove = {}) {
    const url = this.traktClient
      .redirectToAuthenticationUrl(params)
      .replace(`${traktClientSettings.corsProxy}/${traktClientSettings.corsPrefix}`, traktClientSettings.endpoint);
    if (useAppStateStore().isModal) return createTab({ url });
    window.location.href = url;
  }

  private static async finishLogin(trakt: NonNullable<SettingsAuth['trakt']>, save: SaveLogin) {
    if (expired(trakt) || !validToken(trakt.refresh_token)) throw new Error('Invalid sign-in response');
    const candidate = new TraktClient({ ...traktClientSettings }, trakt, traktUsedApi);
    const profile = await this.getUserSettings(candidate);
    await save(trakt, { ...profile, isStaging: candidate.isStaging });
  }

  static async login(code: string, signal?: AbortSignal) {
    const save = useAuthSettingsStore().beginLogin(signal);
    const trakt = await exchangeToken({ code });
    return this.finishLogin(trakt, save);
  }

  static async loginDevice(signal: AbortSignal, showCode: (code: TraktDeviceAuthentication) => void) {
    const save = useAuthSettingsStore().beginLogin(signal);
    const client = new DeviceClient({ ...traktClientSettings });
    const code = await client.getDeviceCode();
    if (signal.aborted) return;
    showCode(code);
    const pending = client.pollWithDeviceCode(code);
    signal.addEventListener('abort', pending.cancel, { once: true });
    try {
      await pending;
      if (!signal.aborted) await this.finishLogin(client.auth, save);
    } finally {
      signal.removeEventListener('abort', pending.cancel);
    }
  }

  static async logout(account = useAuthSettingsStore().user) {
    const auth = useAuthSettingsStore();
    const profiles = useUserSettingsStore();
    await auth.setAuth(undefined, account);
    await clearProfileCache('trakt', account);
    await profiles.setUserSetting(undefined, account);
  }

  static async loadingBar<T>(
    query: Promise<T> | CancellablePromise<T>,
    { sessionRead, checkin, signal }: { sessionRead?: boolean; checkin?: boolean; signal?: AbortSignal } = {},
  ) {
    const { loadingHysteresis } = useExtensionSettingsStore();
    if (loadingHysteresis >= 0) LoadingBarService.start(loadingHysteresis);
    try {
      await query;
      if (loadingHysteresis >= 0) LoadingBarService.finish();
    } catch (error) {
      if (
        signal?.aborted ||
        ('signal' in query && query.signal.aborted) ||
        (sessionRead && isSessionRejection(error)) ||
        (checkin && isCheckinConflict(error))
      ) {
        if (loadingHysteresis >= 0) LoadingBarService.finish();
        return;
      }
      if (loadingHysteresis >= 0) LoadingBarService.error();
      ErrorService.registerError(error);
    }
  }

  static listen() {
    this.listeners?.stop();
    const listeners = { stop: this.subscribe() };
    this.listeners = listeners;
    return () => {
      if (this.listeners !== listeners) return;
      this.profile.close();
      listeners.stop();
      this.listeners = undefined;
    };
  }

  private static subscribe() {
    const { signal, companionSignal } = this.profile;
    const subs = [
      this.traktClient.onAuthChange(async () => {
        Logger.debug('TraktClient.onAuthChange');
      }),
      this.traktClient.onCall(async call => {
        Logger.debug('TraktClient.onCall');
        const { init } = call.request;
        await this.loadingBar(call.query, { signal, sessionRead: !!init && MANAGED_READ in init, checkin: !!init && MANAGED_CHECKIN in init });
      }),
      this.simklClient.onAuthChange(async () => {
        Logger.debug('SimklClient.onAuthChange');
      }),
      this.simklClient.onCall(async call => {
        Logger.debug('SimklClient.onCall');
        await this.loadingBar(call.query, { signal: companionSignal });
      }),
      this.tmdbClient.onAuthChange(async () => {
        Logger.debug('TmdbClient.onAuthChange');
      }),
      this.tmdbClient.onCall(async call => {
        Logger.debug('TmdbClient.onCall');
        try {
          await call.query;
        } catch (error) {
          ErrorService.registerError(error);
        }
      }),
    ];
    return () => subs.forEach(sub => sub());
  }

  static async tmdbConfiguration(signal?: AbortSignal, force = false) {
    const request = this.tmdbClient.v3.configuration.details.cached(undefined, undefined, { force });
    const cancel = () => request.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const response = await request;
      return await response.json();
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  // Pinia persists selected artwork. SDK caching here would let an abandoned response overwrite a newer selection.
  static posters = {
    movie(movie_id: string | number, signal: AbortSignal) {
      return readPosterResponse(TraktService.tmdbClient.v3.movies.images({ movie_id }), signal);
    },

    show(series_id: string | number, signal: AbortSignal) {
      return readPosterResponse(TraktService.tmdbClient.v3.shows.images({ series_id }), signal);
    },

    season(series_id: string | number, season_number: number, signal: AbortSignal) {
      return readPosterResponse(TraktService.tmdbClient.v3.seasons.images({ series_id, season_number }), signal);
    },

    episode(series_id: string | number, season_number: number, episode_number: number, signal: AbortSignal) {
      return readPosterResponse(TraktService.tmdbClient.v3.episodes.images({ series_id, season_number, episode_number }), signal);
    },

    person(person_id: string | number, signal: AbortSignal) {
      return readPosterResponse(TraktService.tmdbClient.v3.people.images({ person_id }), signal);
    },
  };

  static async history(query: TraktHistoryGetQuery, force?: boolean, signal?: AbortSignal, loaded?: LoadedHistory) {
    const owner = TraktService.profile;
    const input = snapshotRequest(query);
    // The full feed and filtered history use different routes. Never silently drop a filter.
    const options: SnapshotOptions = { decode: readViewingBody };
    if (import.meta.env.VITE_TRAKT_V2_HISTORY === 'true' && !TraktService.isStaging && input.type === undefined && input.id === undefined) {
      options.readV2 = async (lifetime, context) => {
        const { readHistory } = await import('./trakt/v2-api');
        return readHistory(owner, input, lifetime, context);
      };
    }
    const source = snapshotRead(owner, init => owner.trakt.sync.history.get(input, init), options);
    return owner.history.read(input, source, force, signal, loaded);
  }

  static async watchlist(query: TraktWatchlistGetQuery, force?: boolean, signal?: AbortSignal) {
    const input = snapshotRequest(query);
    return TraktService.readPersonal({
      source: 'watchlist',
      query: input,
      listPageNumber: input.pagination?.page ?? 1,
      schema: listPage.refine(matchesMedia(input.type)).refine(matchesListPage(input.pagination)),
      signal,
      force,
      request: (client, options) => client.sync.watchlist.get(input, options),
    });
  }

  static async favorites(query: TraktFavoriteGetQuery, force?: boolean, signal?: AbortSignal) {
    const input = snapshotRequest(query);
    return TraktService.readPersonal({
      source: 'favorites',
      query: input,
      listPageNumber: input.pagination?.page ?? 1,
      schema: listPage.refine(matchesMedia(input.type)).refine(matchesListPage(input.pagination)),
      signal,
      force,
      request: (client, options) => client.sync.favorites.get(input, options),
    });
  }

  static async collection(query: TraktCollectionGetQuery & TraktApiParamsPagination, force?: boolean, signal?: AbortSignal) {
    const input = snapshotRequest(query);
    return TraktService.readPersonal({
      source: 'collection',
      query: input,
      listPageNumber: input.pagination?.page ?? 1,
      schema: collectionPage.refine(matchesMedia(input.type)).refine(matchesListPage(input.pagination)),
      signal,
      force,
      request: (client, options) => client.sync.collection.get(input, options),
    });
  }

  static async lists(userId: string, collaboration?: boolean) {
    const query = { id: userId };
    const response = await TraktService.readPersonal({
      source: collaboration ? 'collaborations' : 'lists',
      query,
      schema: lists,
      request: (client, options) => (collaboration ? client.users.lists.collaborations(query, options) : client.users.lists.get(query, options)),
    });
    return response.data;
  }

  static async list(query: TraktListItemsGetQuery, force?: boolean, signal?: AbortSignal) {
    const input = snapshotRequest(query);
    return TraktService.readPersonal({
      source: 'listItems',
      query: input,
      listPageNumber: input.pagination?.page ?? 1,
      schema: listPage.refine(matchesMedia(input.type)).refine(matchesListPage(input.pagination)),
      signal,
      force,
      request: (client, options) => client.users.list.items.get(input, options),
    });
  }

  static async calendar(query: CalendarQuery, type: CalendarFeed = 'shows', variant?: CalendarVariant, { force = false } = {}): Promise<unknown[]> {
    const input = type === 'shows' ? { ...query, ...airingWindow(query.start_date, query.days) } : { ...query };
    const owner = TraktService.profile;
    let renewed = false;
    if (import.meta.env.VITE_TRAKT_V2_CALENDAR === 'true' && !TraktService.isStaging) {
      const lifetime = owner.calendar.signal;
      const { readCalendar } = await import('./trakt/v2-api');
      const result = await readCalendar(owner, input, type, lifetime, type === 'shows' ? variant : undefined);
      if ('data' in result) return result.data;
      renewed = result.renewed;
    }
    return readSession(
      async () => {
        return readProfile(owner, async () => {
          const client = owner.trakt;
          if (type === 'movies') {
            const response = await client.calendars.my.movies.cached(input, readOptions({ cache: 'reload' }), { force });
            return response.json();
          }
          if (variant === 'new') {
            const response = await client.calendars.my.shows.new.cached(input, readOptions({ cache: 'reload' }), { force });
            return response.json();
          }
          if (variant === 'premieres') {
            const response = await client.calendars.my.shows.premieres.cached(input, readOptions({ cache: 'reload' }), { force });
            return response.json();
          }
          if (variant === 'finales') {
            const response = await client.calendars.my.shows.finales.cached(input, readOptions({ cache: 'reload' }), { force });
            return response.json();
          }
          const response = await client.calendars.my.shows.get.cached(input, readOptions({ cache: 'reload' }), { force });
          return response.json();
        });
      },
      undefined,
      { renewed, lifetime: owner.signal },
    );
  }

  static async search(query: TraktSearch, signal: AbortSignal) {
    const { profile } = TraktService;
    const input = snapshotRequest(query);
    const schema = searchPage(input.pagination?.page);
    // Search is public. Rejection must not renew or invalidate the user's session.
    return profile.snapshots.search.read({
      load: active =>
        loadSnapshot(
          options => profile.trakt.search.text(input, options),
          active,
          async response => {
            if (response.status !== 200) throw new Error('Incomplete search response');
            return readViewingBody(response);
          },
        ),
      signal,
      key: JSON.stringify(input),
      retention: CacheRetention.Day,
      parse: value => schema.safeParse(value).data,
      error: 'Invalid search response',
    });
  }

  static progress = {
    async onDeck() {
      const { profile } = TraktService;
      return readWithDeadline(
        async signal => {
          const sessionUser = await getSessionUser();
          const result = await profile.snapshots.onDeck.read({
            key: JSON.stringify(sessionUser ?? null),
            parse: parseOnDeck,
            retention: CacheRetention.Hour * 2,
            error: 'Invalid On Deck response',
            signal,
            load: async active => {
              const call = fetchOnDeck(sessionUser, active);
              const [response] = await Promise.all([call, TraktService.loadingBar(call, { signal: active })]);
              return response;
            },
          });
          return result.data;
        },
        profile.signal,
        15000,
      ).catch((error: unknown) => {
        if (profile.signal.aborted) throw new ProfileChanged();
        throw error;
      });
    },

    show: {
      async watched(showId: string | number, options?: BaseCacheOption, signal?: AbortSignal) {
        const { profile } = TraktService;
        const result = await profile.snapshots.watchedShows.read({
          key: String(showId),
          parse: parseShowProgress,
          ...snapshotRead(profile, init => profile.trakt.shows.progress.watched({ id: showId, specials: true, count_specials: true }, init)),
          error: 'Invalid show watched progress',
          force: options?.force,
          retention: options?.retention,
          signal,
        });
        return result.data;
      },
      async collection(showId: string | number, options?: BaseCacheOption, signal?: AbortSignal) {
        const { profile } = TraktService;
        const result = await profile.snapshots.collectedShows.read({
          key: String(showId),
          parse: parseShowProgress,
          ...snapshotRead(profile, init => profile.trakt.shows.progress.collection({ id: showId, specials: true, count_specials: true }, init)),
          error: 'Invalid show collection progress',
          force: options?.force,
          retention: options?.retention,
          signal,
        });
        return result.data;
      },
    },
    movie: {
      async watched(force?: boolean, signal?: AbortSignal) {
        const { profile } = TraktService;
        const result = await profile.snapshots.watchedMovies.read({
          key: 'all',
          parse: parseMovieProgress,
          ...snapshotRead(profile, init => profile.trakt.sync.watched({ type: 'movies' }, init)),
          error: 'Invalid movie watched progress',
          force,
          signal,
        });
        return result.data;
      },
      async collection(force?: boolean, signal?: AbortSignal) {
        const { profile } = TraktService;
        const result = await profile.snapshots.collectedMovies.read({
          key: 'all',
          parse: parseMovieProgress,
          ...snapshotRead(profile, init => profile.trakt.sync.collection.get({ type: 'movies' }, init)),
          error: 'Invalid movie collection progress',
          force,
          signal,
        });
        return result.data;
      },
    },
  };

  static show = {
    async summary(id: string | number, force?: boolean) {
      const response = await TraktService.traktClient.shows.summary.cached({ id, extended: TraktApiExtended.Full }, undefined, { force });
      const data = await response.json();
      if (shouldEvict(response?.cache, data?.first_aired)) response.cache?.evict?.();
      return data as TraktShowExtended;
    },

    async season(id: string | number, season: number, force?: boolean) {
      const response = await TraktService.traktClient.seasons.season.cached({ id, season }, undefined, { force });
      const data = await response.json();
      if (data.some(e => shouldEvict(response?.cache, e?.first_aired))) response.cache?.evict?.();
      return data as TraktEpisodeShort[];
    },

    async seasons(id: string | number, force?: boolean) {
      const response = await TraktService.traktClient.seasons.summary.cached({ id, extended: TraktApiExtended.Full }, undefined, { force });
      const data = await response.json();
      if (data.some(s => shouldEvict(response?.cache, s?.first_aired))) response.cache?.evict?.();
      return data as TraktSeasonExtended[];
    },

    async episode({ id, season, episode }: { id: string | number; season: number; episode: number }, force?: boolean) {
      const response = await TraktService.traktClient.episodes.summary.cached({ id, season, episode, extended: TraktApiExtended.Full }, undefined, {
        force,
      });
      const data = await response.json();
      if (shouldEvict(response?.cache, data?.first_aired)) response.cache?.evict?.();
      return data as TraktEpisodeExtended;
    },
  };

  static async movie(id: string | number, force?: boolean) {
    const response = await this.traktClient.movies.summary.cached({ id, extended: TraktApiExtended.Full }, undefined, { force });
    const data = await response.json();
    if (shouldEvict(response?.cache, data?.released)) response.cache?.evict?.();
    return data as TraktMovieExtended;
  }

  static async person(id: string | number, force?: boolean) {
    const response = await this.traktClient.people.summary.cached({ id, extended: TraktApiExtended.Full }, undefined, { force });
    return response.json() as Promise<TraktPersonExtended>;
  }

  static async activity(signal?: AbortSignal) {
    const owner = this.profile;
    let renewed = false;
    if (import.meta.env.VITE_TRAKT_V2_ACTIVITY === 'true' && !this.isStaging) {
      const { readActivity } = await import('./trakt/v2-api');
      const result = await readActivity(owner, signal);
      if (owner.signal.aborted || signal?.aborted) throw new DOMException('Activity cancelled', 'AbortError');
      if ('data' in result) return result.data;
      renewed = result.renewed;
    }
    return readSession(
      async () => {
        const request = owner.trakt.sync.lastActivities(undefined, readOptions());
        const cancel = () => request.cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          const response = await request;
          return await response.json();
        } finally {
          signal?.removeEventListener('abort', cancel);
        }
      },
      signal,
      { renewed, lifetime: owner.signal },
    );
  }

  static add = {
    async watchlist(payload: TraktSyncRequest) {
      const response = await TraktService.traktClient.sync.watchlist.add(payload);
      TraktService.evict.watchlist().catch(err => Logger.error('Failed to evict watchlist cache', { payload, err }));
      return response.json();
    },

    async list(payload: TraktUserListItemAddedRequest) {
      const response = await TraktService.traktClient.users.list.items.add(payload);
      TraktService.evict.list().catch(err => Logger.error('Failed to evict list cache', { payload, err }));
      return response.json();
    },

    async history(payload: TraktHistoryRequest) {
      const response = await TraktService.traktClient.sync.history.add(payload);
      TraktService.evict.history().catch(err => Logger.error('Failed to evict history cache', { payload, err }));
      if ('movies' in payload) TraktService.evict.progress.movie().catch(err => Logger.error('Failed to evict movie cache', { payload, err }));
      else TraktService.evict.progress.show().catch(err => Logger.error('Failed to evict progress cache', { payload, err }));
      return response.json();
    },

    async collection(payload: TraktCollectionRequest) {
      const response = await TraktService.traktClient.sync.collection.add(payload);
      if ('movies' in payload) TraktService.evict.collection.movie().catch(err => Logger.error('Failed to evict movie cache', { payload, err }));
      else TraktService.evict.collection.show().catch(err => Logger.error('Failed to evict show cache', { payload, err }));
      return response.json();
    },

    async favorites(payload: TraktFavoriteRequest) {
      const response = await TraktService.traktClient.sync.favorites.add(payload);
      TraktService.evict.favorites().catch(err => Logger.error('Failed to evict favorites cache', { payload, err }));
      return response.json();
    },
  };

  static remove = {
    async watchlist(payload: TraktSyncRequest) {
      const response = await TraktService.traktClient.sync.watchlist.remove(payload);
      TraktService.evict.watchlist().catch(err => Logger.error('Failed to evict watchlist cache', { payload, err }));
      return response.json();
    },

    async list(payload: TraktUserListItemRemoveRequest) {
      const response = await TraktService.traktClient.users.list.items.remove(payload);
      TraktService.evict.list().catch(err => Logger.error('Failed to evict list cache', { payload, err }));
      return response.json();
    },

    async history(payload: TraktHistoryRemovedRequest | { ids: [HistoryId] }) {
      if ('ids' in payload)
        return removeViewing(TraktService.profile, payload, import.meta.env.VITE_TRAKT_V2_HISTORY === 'true' && !TraktService.isStaging);
      const response = await TraktService.traktClient.sync.history.remove(payload);
      TraktService.evict.history().catch(err => Logger.error('Failed to evict history cache', { payload, err }));
      if ('movies' in payload) TraktService.evict.progress.movie().catch(err => Logger.error('Failed to evict movie cache', { payload, err }));
      else TraktService.evict.progress.show().catch(err => Logger.error('Failed to evict show cache', { payload, err }));
      return response.json();
    },

    async collection(payload: TraktSyncRequest) {
      const response = await TraktService.traktClient.sync.collection.remove(payload);
      if ('movies' in payload) TraktService.evict.collection.movie().catch(err => Logger.error('Failed to evict movie cache', { payload, err }));
      else TraktService.evict.collection.show().catch(err => Logger.error('Failed to evict show cache', { payload, err }));
      return response.json();
    },

    async favorites(payload: TraktFavoriteRequest) {
      const response = await TraktService.traktClient.sync.favorites.remove(payload);
      TraktService.evict.favorites().catch(err => Logger.error('Failed to evict favorites cache', { payload, err }));
      return response.json();
    },
  };

  static releases = {
    movie: async (
      options?: { from: Date; to: Date; release: TmdbMovieReleaseTypes[]; region?: string },
      query: TmdbDiscoverMovieQuery & TmdbParamPagination = {},
      { force = false } = {},
    ): Promise<TmdbPaginatedData<TmdbMovieShort>> => {
      query.region = options?.region ?? query.region;
      query['release_date.gte'] = options?.from ? dayKey(options.from) : (query['release_date.gte'] ?? dayKey(DateUtils.previous(7)));
      query['release_date.lte'] = options?.to ? dayKey(options.to) : (query['release_date.lte'] ?? dayKey(DateUtils.next(7)));
      query.with_release_type = options?.release ?? query.with_release_type;
      if (!query.with_release_type) throw new Error('Release type is required for movie releases');
      const response = await TraktService.tmdbClient.v3.discover.movie.cached(query, undefined, { retention: CacheRetention.Week, force });
      return response.json();
    },
  };

  static providers = {
    regions: async ({ force = false } = {}): Promise<TmdbConfigurationCounty[]> => {
      const response = await TraktService.tmdbClient.v3.providers.regions.cached(undefined, undefined, { force });
      return response.json();
    },
  };

  static lookup = async (query: TraktIdLookup) => {
    const response = await TraktService.traktClient.search.id.cached(query);
    return response.json();
  };

  static checkin = {
    /** Another mounted view can replace the HTTP client without changing this view's Pinia state. */
    lifetime: (account: string) => {
      const owner = TraktService.profile;
      if (account === owner.account && !owner.signal.aborted) return owner.signal;
    },
    watching: async (id: string, extended?: boolean, signal?: AbortSignal) => {
      const owner = TraktService.profile;
      let renewed = false;
      if (import.meta.env.VITE_TRAKT_V2_WATCHING === 'true' && !TraktService.isStaging) {
        const { readWatching } = await import('./trakt/v2-api');
        const result = await readWatching(owner, id, extended, signal);
        if (owner.signal.aborted || signal?.aborted) throw new DOMException('Watching cancelled', 'AbortError');
        if ('data' in result) return result.data;
        renewed = result.renewed;
      }
      return readSession(
        async () => {
          const request = owner.trakt.users.watching(
            { id, extended: extended ? TraktApiExtended.Full : undefined },
            readOptions({ cache: 'no-store' }),
          );
          const cancel = () => request.cancel();
          signal?.addEventListener('abort', cancel, { once: true });
          try {
            const response = await request;
            if (response.status === 204) return;
            if (response.status !== 200) throw new Error('Unexpected Trakt watching status');
            return watchingSnapshot.parse(await readViewingBody(response));
          } finally {
            signal?.removeEventListener('abort', cancel);
          }
        },
        signal,
        { renewed, lifetime: owner.signal },
      );
    },
    checkin: async (query: CheckinPayload, scope: PlaybackCommand) => {
      const owner = TraktService.profile;
      if (scope.signal.aborted || owner.account !== scope.account) throw new ProfileChanged();
      const input = snapshotRequest(query);
      let sent = false;
      try {
        return await readWithDeadline(
          signal =>
            owner.trakt.startViewing(input, signal, async send => {
              await checkProfile(owner, { requireSaved: true });
              if (sent || scope.signal.aborted || signal.aborted || owner.signal.aborted || owner !== TraktService.profile)
                throw new ProfileChanged();
              sent = true;
              return send();
            }),
          owner.signal,
          15000,
        );
      } finally {
        if (sent) await invalidatePlayback(owner, true);
      }
    },
    cancel: async (confirmation: Cancellation | undefined, scope: PlaybackCommand) => {
      const owner = TraktService.profile;
      if (scope.signal.aborted || owner.account !== scope.account) throw new ProfileChanged();
      if (!confirmation) return false;
      const { account, target } = confirmation;
      const current = () => !scope.signal.aborted && owner === TraktService.profile && confirmation.current();
      let sent = false;
      try {
        return await readWithDeadline(
          signal =>
            owner.trakt.cancelViewing(signal, async send => {
              if (signal.aborted || owner.signal.aborted || account !== owner.account || !current()) return;
              const latest = await TraktService.checkin.watching(account, undefined, signal);
              if (!matchesViewing(target, latest)) return;
              const dispatch = async () => {
                await checkProfile(owner, { requireSaved: true });
                if (signal.aborted || owner.signal.aborted || !current()) return;
                sent = true;
                // Keep the lock only through dispatch. Network time must never block a preference edit.
                return { response: send() };
              };
              if (!confirmation.withReplacement) return (await dispatch())?.response;
              // A profile may have changed during the GET, or while waiting for an earlier switch edit.
              await checkProfile(owner, { requireSaved: true });
              return (await confirmation.withReplacement(signal, dispatch))?.response;
            }),
          owner.signal,
          15000,
        );
      } finally {
        if (sent) await invalidatePlayback(owner, false);
      }
    },
  };

  static ratings = {
    edit: async (change: RatingEdit) => {
      const { profile } = TraktService;
      const { action, type } = change;
      const endpoint = profile.trakt.sync.ratings;
      let raw: unknown;
      try {
        const response = action.operation === 'remove' ? await endpoint.remove(action.query) : await endpoint.add(action.query);
        raw = await response.json();
      } catch (error) {
        // A transport failure may have happened after the provider committed the edit.
        if (error instanceof TraktApiResponseError || isSessionRejection(error)) throw error;
      }
      const result = ratingOutcome(change, raw);
      // A late ambiguous response can overlap the new view's authoritative GET.
      // Let the store finish that page before expiring this original account's snapshots.
      const invalidate = () => invalidateRatings(profile, type);
      return { result, invalidate };
    },

    get: async (query: TraktSyncRatingRequest, signal?: AbortSignal, force?: boolean) => {
      const input = snapshotRequest(query);
      return TraktService.readPersonal({
        source: 'ratings',
        snapshots: input.type && input.type !== 'all' ? TraktService.profile.ratingPages[input.type] : undefined,
        query: input,
        // A reconciliation may need multiple pages to validate the result. Never save a partial scan.
        retention: force ? 0 : undefined,
        schema: ratingPage(input.type, input.pagination?.page),
        signal,
        force,
        request: (client, options) => client.sync.ratings.get(input, options),
      });
    },

    summary: async (query: PublicRatingRequest, force: boolean | undefined, signal: AbortSignal) => {
      const { profile } = TraktService;
      const client = profile.trakt;
      const params = { id: query.id, extended: TraktApiExtended.All };
      const request: SnapshotRequest = options => {
        switch (query.type) {
          case 'movies':
            return client.movies.ratings(params, options);
          case 'shows':
            return client.shows.ratings(params, options);
          case 'seasons':
            return client.seasons.ratings({ ...params, season: query.season }, options);
          case 'episodes':
            return client.episodes.ratings({ ...params, season: query.season, episode: query.episode }, options);
          default:
            throw new Error('Unsupported public rating type');
        }
      };
      // These endpoints never send a user grant. A rejected public GET must not renew the session.
      const read = () =>
        profile.snapshots.publicRatings.read({
          load: active => loadSnapshot(request, active),
          key: JSON.stringify(query),
          force,
          signal,
          retention: CacheRetention.Day,
          parse: value => publicRating.safeParse(value).data,
          error: 'Invalid public rating response',
        });
      try {
        return (await read()).data;
      } catch (error) {
        // Activity may invalidate the first read of a mounted panel. Retry once within its deadline.
        if (!(error instanceof SnapshotInvalidated) || signal.aborted || profile.signal.aborted) throw error;
        return (await read()).data;
      }
    },
  };

  static stats = {
    user: async (username: string) => {
      const query = { id: username };
      const response = await TraktService.readPersonal({
        source: 'stats',
        query,
        schema: stats,
        retention: CacheRetention.Day,
        request: (client, options) => client.users.stats(query, options),
      });
      return response.data;
    },
  };

  static simkl = {
    settings: async () => {
      const response = await this.simklClient.user.settings();
      return response.json();
    },
    authorize: () => {
      const url = this.simklClient.resolveAuthorizeUrl();
      if (useAppStateStore().isModal) return createTab({ url });
      window.location.href = url;
    },
    login: async (code: string): Promise<SettingsAndAuth> => {
      const simkl = await this.simklClient.exchangeCodeForToken({ code });
      const settings = { trakt: useUserSettingsStore().userSetting, simkl: useSimklStore().userSetting };
      if (simkl.access_token && simkl.access_token !== useAuthSettingsStore().auth?.simkl?.access_token) await useSimklStore().fetchUserSettings();
      await useAuthSettingsStore().setAuth({ simkl });
      return { auth: { simkl }, settings };
    },
    logout: async (account = useAuthSettingsStore().user) => {
      const session = useAuthSettingsStore();
      const profiles = useSimklStore();
      await session.setAuth({ simkl: null }, account);
      await profiles.setUserSetting(undefined, account);
    },
    show: async (id: string | number, extended?: boolean, force?: boolean) => {
      const response = await this.simklClient.show.id.cached({ id, extended }, undefined, { force });
      const data = await response.json();
      if (shouldEvict(response?.cache, data?.first_aired)) response.cache?.evict?.();
      return data;
    },
    anime: async (id: string | number, extended?: boolean, force?: boolean) => {
      const response = await this.simklClient.anime.id.cached({ id, extended }, undefined, { force });
      const data = await response.json();
      if (shouldEvict(response?.cache, data?.first_aired)) response.cache?.evict?.();
      return data;
    },
    movie: async (id: string | number, extended?: boolean, force?: boolean) => {
      const response = await this.simklClient.movie.id.cached({ id, extended }, undefined, { force });
      const data = await response.json();
      if (shouldEvict(response?.cache, data?.released)) response.cache?.evict?.();
      return data;
    },
  };

  static evict = {
    tmdb: async () => TraktService.tmdbClient.clearCache(),
    trakt: async () => {
      const owner = TraktService.profile;
      return Promise.all([
        owner.calendar.clear(),
        owner.history.clear(async () => owner.trakt.clearCache()),
        ...Object.values(owner.snapshots).map(snapshot => snapshot.clear()),
        ...Object.values(owner.ratingPages).map(snapshot => snapshot.clear()),
      ]);
    },
    simkl: async () => TraktService.simklClient.clearCache(),
    images: () =>
      Promise.all([
        TraktService.tmdbClient.v3.configuration.details.cached.evict(),
        TraktService.tmdbClient.v3.movies.images.cached.evict(),
        TraktService.tmdbClient.v3.shows.images.cached.evict(),
        TraktService.tmdbClient.v3.seasons.images.cached.evict(),
        TraktService.tmdbClient.v3.episodes.images.cached.evict(),
        TraktService.tmdbClient.v3.people.images.cached.evict(),
      ]),
    releases: () =>
      Promise.all([
        TraktService.tmdbClient.v3.discover.movie.cached.evict(),
        TraktService.tmdbClient.v3.providers.regions.cached.evict(),
        TraktService.traktClient.search.id.cached.evict(),
      ]),
    history: () => Promise.all([TraktService.profile.history.clear(), TraktService.traktClient.sync.history.get.cached.evict()]),
    watchlist: () => Promise.all([TraktService.profile.snapshots.watchlist.clear(), TraktService.traktClient.sync.watchlist.get.cached.evict()]),
    favorites: () => Promise.all([TraktService.profile.snapshots.favorites.clear(), TraktService.traktClient.sync.favorites.get.cached.evict()]),
    movies: () => TraktService.traktClient.movies.summary.cached.evict(),
    people: () => TraktService.traktClient.people.summary.cached.evict(),
    shows: () => TraktService.traktClient.shows.summary.cached.evict(),
    seasons: () => Promise.all([TraktService.traktClient.seasons.summary.cached.evict(), TraktService.traktClient.seasons.season.cached.evict()]),
    episodes: () => TraktService.traktClient.episodes.summary.cached.evict(),
    search: () => Promise.all([TraktService.profile.snapshots.search.clear(), TraktService.traktClient.search.text.cached.evict()]),
    list: () => Promise.all([TraktService.profile.snapshots.listItems.clear(), TraktService.traktClient.users.list.items.get.cached.evict()]),
    lists: () =>
      Promise.all([
        TraktService.profile.snapshots.lists.clear(),
        TraktService.profile.snapshots.collaborations.clear(),
        TraktService.traktClient.users.lists.get.cached.evict(),
        TraktService.traktClient.users.lists.collaborations.cached.evict(),
        TraktService.evict.list(),
      ]),
    calendar: () =>
      Promise.all([
        TraktService.profile.calendar.clear(),
        TraktService.traktClient.calendars.my.movies.cached.evict(),
        TraktService.traktClient.calendars.my.shows.new.cached.evict(),
        TraktService.traktClient.calendars.my.shows.premieres.cached.evict(),
        TraktService.traktClient.calendars.my.shows.finales.cached.evict(),
        TraktService.traktClient.calendars.my.shows.get.cached.evict(),
      ]),
    progress: {
      all: () =>
        Promise.all([
          TraktService.profile.snapshots.onDeck.clear(),
          TraktService.profile.snapshots.watchedShows.clear(),
          TraktService.traktClient.shows.progress.watched.cached.evict(),
          TraktService.profile.snapshots.watchedMovies.clear(),
          TraktService.traktClient.sync.watched.cached.evict(),
        ]),
      show: () =>
        Promise.all([
          // Progress on deck
          TraktService.profile.snapshots.onDeck.clear(),
          // Progress for watched episodes
          TraktService.profile.snapshots.watchedShows.clear(),
          TraktService.traktClient.shows.progress.watched.cached.evict(),
        ]),
      movie: () =>
        Promise.all([
          // Progress on deck
          TraktService.profile.snapshots.onDeck.clear(),
          // Progress for watched episodes
          TraktService.profile.snapshots.watchedMovies.clear(),
          TraktService.traktClient.sync.watched.cached.evict(),
        ]),
      deck: () => TraktService.profile.snapshots.onDeck.clear(),
    },
    collection: {
      all: () => Promise.all([TraktService.evict.collection.show(), TraktService.profile.snapshots.collectedMovies.clear()]),
      show: () =>
        Promise.all([
          // List of collected items
          TraktService.profile.snapshots.collection.clear(),
          TraktService.traktClient.sync.collection.get.cached.evict(),
          // Collection progress for shows
          TraktService.profile.snapshots.collectedShows.clear(),
          TraktService.traktClient.shows.progress.collection.cached.evict(),
        ]),
      movie: () =>
        Promise.all([
          TraktService.profile.snapshots.collection.clear(),
          TraktService.profile.snapshots.collectedMovies.clear(),
          TraktService.traktClient.sync.collection.get.cached.evict(),
        ]),
    },
    scores: () =>
      Promise.all([
        ...ratingSnapshots(TraktService.profile).map(snapshot => snapshot.clear()),
        TraktService.traktClient.sync.ratings.get.cached.evict(),
      ]),
    ratings: () =>
      Promise.all([
        TraktService.evict.scores(),
        TraktService.profile.snapshots.publicRatings.clear(),
        TraktService.traktClient.shows.ratings.cached.evict(),
        TraktService.traktClient.seasons.ratings.cached.evict(),
        TraktService.traktClient.episodes.ratings.cached.evict(),
        TraktService.traktClient.movies.ratings.cached.evict(),
      ]),
    stats: () => Promise.all([TraktService.profile.snapshots.stats.clear(), TraktService.traktClient.users.stats.cached.evict()]),
    settings: () => TraktService.traktClient.users.settings.cached.evict(),
    clean: () =>
      Promise.all([
        removeLegacyCaches(),
        TraktService.profile.caches.trakt.clean(),
        TraktService.profile.caches.simkl.clean(),
        TraktService.tmdbCache.clean(),
      ]),
  };

  static export = {
    history: ({ payload, writer }: { payload?: TraktHistoryGetQuery; writer?: JsonWriterOptions } = {}) =>
      cancellablePaginatedWriteJson(TraktService.traktClient.sync.history.get, payload, writer),
    watchlist: ({ payload, writer }: { payload?: TraktWatchlistGetQuery; writer?: JsonWriterOptions } = {}) =>
      cancellablePaginatedWriteJson(TraktService.traktClient.sync.watchlist.get, payload, writer),
    collection: ({ payload, writer }: { payload?: TraktCollectionGetQuery; writer?: JsonWriterOptions } = {}) =>
      cancellablePaginatedWriteJson(TraktService.traktClient.sync.collection.get, payload, writer),
    favorites: ({ payload, writer }: { payload?: TraktFavoriteGetQuery; writer?: JsonWriterOptions } = {}) =>
      cancellablePaginatedWriteJson(TraktService.traktClient.sync.favorites.get, payload, writer),
    list: ({ payload, writer }: { payload: TraktListItemsGetQuery; writer?: JsonWriterOptions }) =>
      cancellablePaginatedWriteJson(TraktService.traktClient.users.list.items.get, payload, writer),
  };
}
