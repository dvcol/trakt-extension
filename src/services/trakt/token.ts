import { OAuthError, refreshTraktGrant } from '@dvcol/trakt-http-client';

import { expired, providerLifetime, SignInRequired, withSessionTimeout } from './grant-store';

import type { TraktGrant, TraktRenewal } from '@dvcol/trakt-http-client';

import { traktClientSettings } from '~/settings/trakt.api';

/** Keep provider seconds and the local millisecond clock consistent for saved sessions. */
function parseGrant(body: TraktRenewal) {
  const clock = providerLifetime(body);
  if (!clock) throw new Error('Invalid Trakt token response');
  const grant = { ...body, ...clock };
  if (expired(grant)) throw new Error('Invalid Trakt token lifetime');
  return grant;
}

/** Stage the SDK grant in memory until the account store can verify and save it. */
function loginOptions() {
  let candidate: TraktGrant | undefined;
  return {
    clientId: traktClientSettings.client_id,
    redirectUri: traktClientSettings.redirect_uri,
    current: () => candidate,
    async save(grant: TraktGrant) {
      candidate = grant;
    },
    async clear() {
      candidate = undefined;
    },
    approved() {
      if (!candidate) throw new Error('Missing Trakt approval');
      return parseGrant(candidate);
    },
  };
}

/** Bound the account exchange separately from callers that can stop waiting for it. */
async function renewToken(refreshToken: string) {
  const controller = new AbortController();
  const request = refreshTraktGrant({
    clientId: traktClientSettings.client_id,
    redirectUri: traktClientSettings.redirect_uri,
    refreshToken,
    signal: controller.signal,
  });

  try {
    return parseGrant(await withSessionTimeout(request, () => controller.abort()));
  } catch (error) {
    if (error instanceof OAuthError && [400, 401].includes(error.status) && error.message === 'invalid_grant') {
      throw new SignInRequired('Trakt rejected the saved session', { cause: error });
    }
    throw error;
  }
}

export { loginOptions, renewToken };
