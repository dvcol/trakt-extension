import type { AccountProfile } from './account.model';
import type { SimklClientAuthentication } from '@dvcol/simkl-http-client/models';
import type { TmdbClientAuthentication } from '@dvcol/tmdb-http-client/models';

/** Saved profiles can predate the provider's original clock and scope fields. */
export type SavedTraktGrant = {
  access_token?: string;
  refresh_token?: string;
  created?: number;
  expires?: number;
  created_at?: number;
  expires_in?: number;
  token_type?: string;
  scope?: string;
};

export type SettingsAuth = {
  trakt?: SavedTraktGrant | null;
  simkl?: SimklClientAuthentication | null;
  tmdb?: TmdbClientAuthentication | null;
};

export type UserSetting = (AccountProfile | Record<string, never>) & { isStaging?: boolean };
