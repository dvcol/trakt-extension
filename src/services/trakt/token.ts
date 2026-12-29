import { TraktClient } from '@dvcol/trakt-http-client';
import { TraktApiResponseError } from '@dvcol/trakt-http-client/models';

import { expired, providerLifetime, SignInRequired, validToken, withSessionTimeout } from './grant-store';

import type { TraktAuthentication } from '@dvcol/trakt-http-client/models';
import type { TraktGrant } from '@dvcol/trakt-v2';

import { traktClientSettings } from '~/settings/trakt.api';

/** Only accept provider grants with a valid clock and both tokens. */
function parseGrant(body: TraktAuthentication | TraktGrant) {
  const clock = providerLifetime(body);
  if (!clock || !validToken(body?.access_token) || !validToken(body.refresh_token)) throw new Error('Invalid Trakt token response');

  const { access_token, refresh_token, created_at, expires_in, scope, token_type } = body;
  const grant = { access_token, refresh_token, created_at, expires_in, scope, token_type, ...clock };
  if (expired(grant)) throw new Error('Invalid Trakt token lifetime');
  return grant;
}

async function exchangeToken(input: { code: string } | { refresh_token: string }) {
  const { client_id, client_secret, redirect_uri } = traktClientSettings;
  const credentials = { client_id, client_secret, redirect_uri };
  const { token } = new TraktClient({ ...traktClientSettings }).authentication.oAuth;
  const request =
    'code' in input
      ? token.code({ ...credentials, ...input, grant_type: 'authorization_code' })
      : token.refresh({ ...credentials, ...input, grant_type: 'refresh_token' });

  const response = Promise.resolve(request)
    .then(async result => parseGrant(await result.json()))
    .catch(async (error: unknown) => {
      if (error instanceof TraktApiResponseError && [400, 401].includes(error.response.status)) {
        const body: unknown = await error.response.json().catch(() => undefined);
        if (body && typeof body === 'object' && 'error' in body && body.error === 'invalid_grant') throw new SignInRequired();
      }
      throw error;
    });
  return withSessionTimeout(response, () => request.cancel());
}

export { exchangeToken, parseGrant };
