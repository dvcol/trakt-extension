import { CacheRetention } from '@dvcol/common-utils/common/cache';
import { SimklClient } from '@dvcol/simkl-http-client';
import { RateLimit } from '@dvcol/trakt-http-client';
import { getActivePinia, type Pinia } from 'pinia';

import { CalendarCache } from './calendar-cache';
import { HistoryCache } from './history-cache';
import { profileCache } from './profile-cache';
import { ProfileSnapshots } from './profile-snapshots';

import type { SimklApiResponse } from '@dvcol/simkl-http-client/models';
import type { SavedTraktGrant, SettingsAuth } from '~/models/trakt-service.model';
import type { TraktChromeCacheStore } from '~/utils/cache.utils';

import { simklClientSettings } from '~/settings/simkl.api';
import { simklUsedApi } from '~/settings/simkl.used.api';
import { productionOrigin, traktClientSettings } from '~/settings/trakt.api';

type ProfileCaches = { trakt: TraktChromeCacheStore<unknown>; simkl: TraktChromeCacheStore<SimklApiResponse> };

type RateBudgets = { anonymous: RateLimit; accounts: Map<string, RateLimit> };
const quotas = new WeakMap<Pinia, RateBudgets>();

/** One app shares a client ID and network route. Changing accounts only changes the authenticated allowance. */
function rateLimits(account: string) {
  const scope = account && getActivePinia();
  if (!scope) return { anonymous: new RateLimit(), authenticated: new RateLimit() };
  const budgets = quotas.get(scope) ?? { anonymous: new RateLimit(), accounts: new Map<string, RateLimit>() };
  const authenticated = budgets.accounts.get(account) ?? new RateLimit();
  budgets.accounts.set(account, authenticated);
  quotas.set(scope, budgets);
  return { anonymous: budgets.anonymous, authenticated };
}

/** Each bound endpoint, including cached progress, belongs to one profile for its entire lifetime. */
export class ProfileClients {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  readonly account: string;
  readonly isStaging = traktClientSettings.endpoint !== productionOrigin;
  readonly caches: ProfileCaches;
  readonly limits;
  private grant: SavedTraktGrant = {};
  readonly calendar: CalendarCache;
  readonly history: HistoryCache;
  readonly snapshots;
  readonly ratingPages;
  private companion = new AbortController();
  simkl: SimklClient;

  constructor(account: string, previous?: ProfileCaches) {
    this.account = account;
    this.caches = {
      trakt: profileCache('trakt', this, previous?.trakt.retention ?? CacheRetention.Week),
      simkl: companionCache(this, previous?.simkl.retention ?? CacheRetention.Week),
    };
    this.limits = rateLimits(account);
    this.simkl = new SimklClient({ ...simklClientSettings, cacheStore: this.caches.simkl }, {}, simklUsedApi);
    this.calendar = new CalendarCache(this);
    this.history = new HistoryCache(this);
    this.ratingPages = {
      movies: new ProfileSnapshots(this, 'ratings-movies'),
      shows: new ProfileSnapshots(this, 'ratings-shows'),
      seasons: new ProfileSnapshots(this, 'ratings-seasons'),
      episodes: new ProfileSnapshots(this, 'ratings-episodes'),
    };
    this.snapshots = {
      movies: new ProfileSnapshots(this, 'movies'),
      people: new ProfileSnapshots(this, 'people'),
      shows: new ProfileSnapshots(this, 'shows'),
      seasons: new ProfileSnapshots(this, 'seasons'),
      episodes: new ProfileSnapshots(this, 'episodes'),
      search: new ProfileSnapshots(this, 'search'),
      movieLookup: new ProfileSnapshots(this, 'movie-lookup'),
      watchlist: new ProfileSnapshots(this, 'watchlist'),
      favorites: new ProfileSnapshots(this, 'favorites'),
      collection: new ProfileSnapshots(this, 'collection'),
      lists: new ProfileSnapshots(this, 'lists'),
      collaborations: new ProfileSnapshots(this, 'collaborations'),
      listItems: new ProfileSnapshots(this, 'list-items'),
      ratings: new ProfileSnapshots(this, 'ratings'),
      publicRatings: new ProfileSnapshots(this, 'public-ratings'),
      stats: new ProfileSnapshots(this, 'stats'),
      upNext: new ProfileSnapshots(this, 'up-next'),
      watchedMovies: new ProfileSnapshots(this, 'movie-watched'),
      collectedMovies: new ProfileSnapshots(this, 'movie-collected'),
      watchedShows: new ProfileSnapshots(this, 'show-watched'),
      collectedShows: new ProfileSnapshots(this, 'show-collected'),
    };
  }

  /** Keep a snapshot of the installed session. Only the account store can replace or renew it. */
  setGrant(grant?: SettingsAuth['trakt']) {
    this.grant = { ...grant };
  }

  get auth(): SettingsAuth {
    return { trakt: { ...this.grant }, simkl: this.simkl.auth };
  }

  get companionSignal() {
    return this.companion.signal;
  }

  changeCompanion(auth: SettingsAuth['simkl']) {
    this.companion.abort();
    this.companion = new AbortController();
    this.caches.simkl = companionCache(this, this.caches.simkl.retention ?? CacheRetention.Week);
    this.simkl = new SimklClient({ ...simklClientSettings, cacheStore: this.caches.simkl }, auth ?? {}, simklUsedApi);
  }

  close() {
    this.companion.abort();
    this.lifetime.abort();
  }
}

function companionCache(profile: ProfileClients, retention: number) {
  return profileCache<SimklApiResponse>(
    'simkl',
    {
      account: profile.account,
      signal: profile.companionSignal,
      get auth() {
        return profile.auth;
      },
    },
    retention,
  );
}
