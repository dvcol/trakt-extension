import { createTrakt } from '@dvcol/trakt-v2';
import { z } from 'zod';

import type { Trakt, TraktOptions } from '@dvcol/trakt-v2';

const ATTEMPT_LIFETIME = 15 * 60 * 1000;
const exchanges = new Map<string, AbortController>();
const invalidated = new Set<string>();
const commits = new Map<string, Promise<void>>();
const randomValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const authorization = z.object({
  clientId: z.string().min(1),
  redirectUri: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  state: randomValue,
  verifier: randomValue,
});

type WebOptions = Omit<TraktOptions, 'attempts'>;

/** An abort cannot undo a write already in progress. Drain it before the next login or logout reads the grant. */
async function commitGrant(key: string, change: () => Promise<void>) {
  const previous = commits.get(key);
  async function commit() {
    // The previous caller receives its own storage error. A rejected write must not block a later logout.
    await Promise.allSettled(previous ? [previous] : []);
    await change();
  }
  const pending = commit();
  commits.set(key, pending);
  try {
    await pending;
  } finally {
    if (commits.get(key) === pending) commits.delete(key);
  }
}

/** A second client can start a login or sign out while an earlier callback waits for the server. */
function ownExchange(key: string) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  exchanges.set(key, controller);
  window.addEventListener('pagehide', cancel, { once: true });

  return {
    signal: controller.signal,
    release() {
      window.removeEventListener('pagehide', cancel);
      if (exchanges.get(key) === controller) exchanges.delete(key);
    },
  };
}

/** Keep the verifier for one same-tab redirect, separate from saved grants and cross-device sync. */
function redirectAttempts({ clientId, redirectUri }: WebOptions): NonNullable<TraktOptions['attempts']> {
  const key = `trakt-extension.oauth.attempt.v1.${JSON.stringify([clientId, redirectUri])}`;
  const clear = () => {
    invalidated.add(key);
    exchanges.get(key)?.abort();
    try {
      sessionStorage.removeItem(key);
    } catch (error) {
      // Discard the verifier across reloads if writes still work. Otherwise remember the failed cleanup in this document.
      sessionStorage.setItem(key, '');
      throw error;
    }
    invalidated.delete(key);
  };

  return {
    clear,
    commit: change => commitGrant(key, change),
    consume() {
      clear();
      return ownExchange(key);
    },
    save({ state, verifier }) {
      clear();
      sessionStorage.setItem(key, JSON.stringify({ clientId, redirectUri, createdAt: Date.now(), state, verifier }));
    },
    current() {
      if (invalidated.has(key)) {
        clear();
        return;
      }
      const saved = sessionStorage.getItem(key);
      if (saved === null) return;
      let raw: unknown;
      try {
        raw = JSON.parse(saved);
      } catch {
        clear();
        return;
      }

      const result = authorization.safeParse(raw);
      if (!result.success) {
        clear();
        return;
      }
      const attempt = result.data;
      const age = Date.now() - attempt.createdAt;
      if (age < 0 || age >= ATTEMPT_LIFETIME) {
        clear();
        return;
      }
      if (attempt.clientId !== clientId || attempt.redirectUri !== redirectUri) return;
      return { state: attempt.state, verifier: attempt.verifier };
    },
  };
}

export function createWebTrakt(options: WebOptions): Trakt {
  const redirect = new URL(options.redirectUri);
  if (redirect.protocol !== 'https:' || redirect.username || redirect.password || options.redirectUri.includes('#')) {
    throw new TypeError('Expected an HTTPS redirect');
  }
  return createTrakt({ ...options, attempts: redirectAttempts(options) });
}
