import { validToken } from './grant-store';
import { parseGrant } from './token';

import type { TraktGrant } from '@dvcol/trakt-v2';

import { traktClientSettings } from '~/settings/trakt.api';
import { readWithDeadline } from '~/utils/read-deadline';

const codeTimeout = 15_000;
const activationOrigins = new Set(['https://auth.trakt.tv', 'https://trakt.tv']);
const maxTimeout = 2_147_483_647;

type DevicePrompt = {
  userCode: string;
  verificationUrl: string;
  interval: number;
  expiresAt: number;
  lifetime: number;
};

/** The verification path is supplied by Trakt. The code will be appended as one path segment. */
function verificationUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !activationOrigins.has(url.origin) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid device code response');
  }
  return url.origin + url.pathname.replace(/\/$/u, '');
}

/** Keep the grant in this attempt until the caller can verify its profile. */
async function exchangeDevice(signal: AbortSignal, showCode: (prompt: DevicePrompt) => void) {
  const deadline = Date.now() + codeTimeout;
  let candidate: TraktGrant | undefined;
  const { oauth, device } = await readWithDeadline(
    async active => {
      const { createTrakt } = await import('@dvcol/trakt-v2');
      const client = createTrakt({
        clientId: traktClientSettings.client_id,
        redirectUri: traktClientSettings.redirect_uri,
        current: () => candidate,
        async save(grant) {
          candidate = grant;
        },
        async clear() {
          candidate = undefined;
        },
      });
      return { oauth: client.oauth, device: await client.oauth.startDevice(active) };
    },
    signal,
    codeTimeout,
  );

  if (signal.aborted) throw new DOMException('Device sign-in cancelled', 'AbortError');
  if (Date.now() >= deadline) throw new Error('Device code request timed out');
  const { user_code: userCode, expiresAt, expires_in } = device;
  const lifetime = expires_in * 1000;
  const interval = device.interval * 1000;
  if (
    !validToken(userCode) ||
    userCode === '.' ||
    userCode === '..' ||
    !validToken(device.device_code) ||
    !Number.isInteger(expires_in) ||
    !Number.isInteger(device.interval) ||
    lifetime > maxTimeout ||
    interval >= lifetime
  ) {
    throw new Error('Invalid device code response');
  }
  showCode({ userCode, verificationUrl: verificationUrl(device.verification_url), expiresAt, interval, lifetime });
  await readWithDeadline(active => oauth.poll(device, active), signal, expiresAt - Date.now());
  // A suspended page can resume with a reply queued ahead of the expiry timer.
  if (!candidate || Date.now() >= expiresAt) throw new Error('Device code expired');
  return parseGrant(candidate);
}

export { exchangeDevice };
export type { DevicePrompt };
