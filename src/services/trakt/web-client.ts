import { createTrakt, OAuthError } from '@dvcol/trakt-http-client';
import { z } from 'zod';

import type { OAuthAttemptStore, Trakt, TraktOptions } from '@dvcol/trakt-http-client';

const exchanges = new Map<string, AbortController>();
const invalidated = new Set<string>();
const commits = new Map<string, Promise<void>>();
const randomValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const authorization = z.object({
  clientId: z.string().min(1),
  redirectUri: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  state: randomValue,
  verifier: randomValue,
  owner: z.string().optional(),
});

type WebOptions = Omit<TraktOptions, 'attempts'>;
type WebOAuth = Pick<Trakt['oauth'], keyof Trakt['oauth']>;
type WebClient = Omit<Trakt, 'oauth'> & { oauth: WebOAuth };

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

/** A private follower still fires if another listener stops propagation on the caller's signal. */
function followCaller(caller: AbortSignal) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([caller]);
  return new Request('data:,', { signal: caller }).signal;
}

/** A second client can start a login or sign out while an earlier callback waits for the server. */
function ownExchange(key: string, caller?: AbortSignal) {
  const active = exchanges.get(key);
  if (active && !active.signal.aborted) throw new OAuthError(400, 'invalid_callback');
  const controller = new AbortController();
  const cancellation = caller && followCaller(caller);
  const cancel = () => controller.abort(cancellation?.reason);
  if (cancellation?.aborted) cancel();
  else cancellation?.addEventListener('abort', cancel, { once: true });
  exchanges.set(key, controller);
  window.addEventListener('pagehide', cancel, { once: true });

  return {
    signal: controller.signal,
    release() {
      cancellation?.removeEventListener('abort', cancel);
      window.removeEventListener('pagehide', cancel);
      if (exchanges.get(key) === controller) exchanges.delete(key);
    },
  };
}

/** Keep the verifier for one same-tab redirect, separate from saved grants and cross-device sync. */
function redirectAttempts(key: string, owner?: string): OAuthAttemptStore {
  const forget = () => {
    invalidated.add(key);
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
    clear() {
      exchanges.get(key)?.abort();
      forget();
    },
    save(attempt) {
      sessionStorage.setItem(key, JSON.stringify({ ...attempt, owner }));
    },
    consume(state) {
      if (invalidated.has(key)) {
        forget();
        return;
      }
      const saved = sessionStorage.getItem(key);
      if (saved === null) return;
      let raw: unknown;
      try {
        raw = JSON.parse(saved);
      } catch {
        forget();
        return;
      }

      const result = authorization.safeParse(raw);
      if (result.success && result.data.state !== state) return;
      // The SDK validates the app, redirect and lifetime before using the consumed verifier.
      forget();
      if (owner && result.data?.owner !== owner) return;
      return result.data;
    },
  };
}

/** Key attempts by the exact callback and client registered for this page. */
export function attemptKey({ clientId, redirectUri }: Pick<WebOptions, 'clientId' | 'redirectUri'>) {
  return `trakt-extension.oauth.attempt.v1.${JSON.stringify([clientId, redirectUri])}`;
}

/** Provider denial ends only the matching sign-in attempt. */
export function discardWebAttempt(options: WebOptions, state: string) {
  redirectAttempts(attemptKey(options)).consume(state);
}

export function createWebTrakt(options: WebOptions, loginOwner?: string): WebClient {
  const redirect = new URL(options.redirectUri);
  if (redirect.protocol !== 'https:' || redirect.username || redirect.password || options.redirectUri.includes('#')) {
    throw new TypeError('Expected an HTTPS redirect');
  }
  const key = attemptKey(options);
  const attempts = redirectAttempts(key, loginOwner);
  let exchanging: AbortSignal | undefined;
  let revoking = false;

  /** Do not let a new write from this client wait on its own logout. */
  function ensureActive() {
    if (revoking) throw new OAuthError(400, 'session_changed');
  }

  const client = createTrakt({
    ...options,
    attempts: {
      ...attempts,
      clear() {
        // Logout already cleared its own attempt before joining the write queue.
        if (!revoking) attempts.clear();
      },
    },
    async save(grant) {
      ensureActive();
      const owner = exchanging;
      const previous = options.current()?.refresh_token;
      await commitGrant(key, async () => {
        if (owner?.aborted) throw new DOMException('Login cancelled', 'AbortError');
        // A refresh can wait behind a login on a different client after the SDK checked ownership.
        if (!owner && previous !== options.current()?.refresh_token) throw new OAuthError(400, 'session_changed');
        await options.save(grant);
      });
    },
  });
  const { oauth } = client;

  /** Both interactive flows can replace an account. Refreshes can only update their original grant. */
  async function login(run: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal) {
    ensureActive();
    const owner = ownExchange(key, signal);
    exchanging = owner.signal;
    try {
      await run(owner.signal);
      if (owner.signal.aborted) throw new DOMException('Login cancelled', 'AbortError');
    } finally {
      if (exchanging === owner.signal) exchanging = undefined;
      owner.release();
    }
  }

  /** Clear the current redirect immediately. A later login can start while durable writes drain. */
  async function logout(signal?: AbortSignal) {
    try {
      attempts.clear();
    } finally {
      await commitGrant(key, () => oauth.revoke(signal));
    }
  }

  const browser: WebOAuth = {
    authorize() {
      ensureActive();
      return oauth.authorize();
    },
    async startDevice(signal) {
      ensureActive();
      return oauth.startDevice(signal);
    },
    poll: (device, signal) => login(active => oauth.poll(device, active), signal),
    exchange: (code, state, signal) => login(active => oauth.exchange(code, state, active), signal),
    async refresh(signal) {
      ensureActive();
      await oauth.refresh(signal);
    },
    async revoke(signal) {
      if (signal?.aborted) return oauth.revoke(signal);
      ensureActive();
      revoking = true;
      try {
        await logout(signal);
      } finally {
        revoking = false;
      }
    },
  };
  return { ...client, oauth: browser };
}
