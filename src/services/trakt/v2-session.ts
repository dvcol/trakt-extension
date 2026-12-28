import { z } from 'zod';

import { expired, type Grant, providerClock, providerLifetime, restoreAuth, SignInRequired, validToken } from './grant-store';
import { exchangeToken } from './token';

import type { TraktGrant } from '@dvcol/trakt-v2';

const providerGrant = providerClock.extend({
  access_token: z.string().refine(validToken),
  refresh_token: z.string().refine(validToken),
  token_type: z.string().regex(/^bearer$/iu),
  scope: z.string().refine(scope => scope.trim().length > 0),
});

/** A usable v1 session can remain active when the provider omits fields required by v2. */
class IncompleteGrant extends Error {}

/** A recent exchange already supplied its original clock. Do not spend another refresh token just to retry missing metadata. */
function needsUpgrade(grant: Grant) {
  if (!validToken(grant.refresh_token)) return false;
  const clock = providerLifetime(grant);
  return !clock || clock.created !== grant.created || clock.expires !== grant.expires;
}

/** Hand the client an immutable provider snapshot only after the account's storage commit succeeds. */
async function restoreV2Session(account: string, signal: AbortSignal, rejected?: TraktGrant) {
  const saved = await restoreAuth(account, token => exchangeToken({ refresh_token: token }), { needsUpgrade, signal, rejected });
  if (!saved?.trakt) throw new SignInRequired();
  const result = providerGrant.safeParse(saved.trakt);
  if (!result.success || expired(saved.trakt) || needsUpgrade(saved.trakt)) throw new IncompleteGrant();
  const grant: TraktGrant = result.data;
  return { auth: saved, grant: Object.freeze(grant) };
}

export { IncompleteGrant, restoreV2Session };
