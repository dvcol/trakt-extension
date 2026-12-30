import { isQuotaExceededError, localStorage as extensionLocal, syncStorage } from '@dvcol/web-extension-utils/chrome/storage';
import { z } from 'zod';

import {
  backUpPending,
  checkPending,
  forgetPending,
  protectPending,
  ownerId,
  PendingInAnotherView,
  readBackup,
  rejection,
  removeBackup,
  unsaved,
  rememberRejection,
} from './pending-grant';
import { cachedPages, cacheLock, cachePrefix } from './profile-cache-keys';

import type { SavedTraktGrant, SettingsAuth } from '~/models/trakt-service.model';

import { isAccount } from '~/models/account.model';
import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

type Grant = SavedTraktGrant;
type Renew = (token: string) => Promise<Grant>;
type RestoreOptions = {
  rejected?: Grant;
  signal?: AbortSignal;
};
type SignIn = { current: () => boolean; select: () => Promise<void> };
type Change = (auth: SettingsAuth | undefined) => SettingsAuth | undefined;
type Renewal = { account: string; previous: Grant; next: Grant };

const SESSION_TIMEOUT = 15000;
const RECLAIM_TIMEOUT = 1500;

const providerClock = z.object({
  created_at: z.number().int().positive(),
  expires_in: z.number().int().positive(),
});

/** Convert the provider's original seconds to the millisecond timestamps used by older clients. */
function providerLifetime(grant: unknown) {
  const result = providerClock.safeParse(grant);
  if (!result.success) return;
  const created = result.data.created_at * 1000;
  return { created, expires: created + result.data.expires_in * 1000 };
}

const authPrefix = 'settings.auth.';
const authKey = (account: string) => authPrefix + encodeURIComponent(account);

const commitLock = (key: string) => `trakt-extension.commit.${key}`;

/** The transport and recovery store both require a nonempty token without whitespace. */
function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^\S+$/u.test(value);
}

const token = z.string().refine(validToken);
const replacement = providerClock.partial().extend({
  access_token: token,
  refresh_token: token,
  created: z.int().positive().optional(),
  expires: z.int().positive(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
});
const backup = z.object({ owner: z.string() });
const pendingGrant = z.object({ grant: replacement });

class SignInRequired extends Error {}

/** A renewed session can still be waiting for storage in this window or a sibling. */
function sessionRecovery(account: string, error: unknown) {
  if (error instanceof SignInRequired) return 'sign-in';
  if (error instanceof PendingInAnotherView) return 'other-window';
  if (isAccount(account) && unsaved.has(authKey(account))) return 'unsaved';
  return 'retry';
}

/** Only an explicit invalid_grant response rules out another exchange for this token pair. */
class RejectedGrant extends SignInRequired {}

/** Only resume the exact session that issued the replacement. Never retry a spent token on corrupt data. */
async function recoverPending(key: string, grant: Grant, signal: AbortSignal) {
  const owner = ownerId(key, grant);
  const stored = await readBackup(key, owner, signal);
  if (stored === undefined) return;
  const record = backup.safeParse(stored);
  if (!record.success) throw new SignInRequired('Unreadable Trakt recovery record');
  if (record.data.owner !== owner) {
    removeBackup(key);
    return;
  }
  if (rejection.safeParse(stored).success) throw new RejectedGrant('Trakt rejected the saved session');
  const result = pendingGrant.safeParse(stored);
  if (!result.success) throw new SignInRequired('Unreadable Trakt replacement');
  unsaved.set(key, { before: grant, after: result.data.grant });
}

/** Resolve pending recovery against the same snapshot used for login, logout and rotation. */
function readAuth(key: string, signal: AbortSignal, locks?: LockManagerSnapshot) {
  return withStorageLock(
    commitLock(key),
    async () => {
      const saved = await storage.sync.get<SettingsAuth>(key);
      const pending = unsaved.get(key);
      if (pending && !sameGrant(saved?.trakt, pending.before)) forgetPending(key);
      if (saved?.trakt && !unsaved.has(key)) {
        checkPending(key, saved.trakt, locks);
        await recoverPending(key, saved.trakt, signal);
      }
      return saved;
    },
    signal,
  );
}

/** A login can be cancelled during the browser storage write. Only undo our own grant. */
async function undoSignIn(key: string, grant: Grant, previous?: SettingsAuth) {
  const latest = await storage.sync.get<SettingsAuth>(key);
  if (!latest || !sameGrant(latest.trakt, grant)) return;
  if (previous?.trakt) latest.trakt = previous.trakt;
  else delete latest.trakt;
  if (Object.keys(latest).length) await storage.sync.set(key, latest);
  else await storage.sync.remove(key);
}

/** Serialize only the storage commit. Signing out must not wait for a stuck token request. */
async function changeAuth(account: string, change: Change, login?: SignIn) {
  const key = authKey(account);
  return withStorageLock(commitLock(key), async () => {
    const current = await storage.sync.get<SettingsAuth>(key);
    if (login && !login.current()) throw new DOMException('Sign-in cancelled', 'AbortError');
    const next = change(current);
    if (next === current) return current;
    if (next) await storage.sync.set(key, next);
    else await storage.sync.remove(key);
    if (next?.trakt && login) {
      try {
        await login.select();
      } catch (error) {
        await undoSignIn(key, next.trakt, current);
        throw error;
      }
    }
    if (current?.trakt && !sameGrant(next?.trakt, current.trakt)) {
      forgetPending(key);
      removeBackup(key);
    }
    return next;
  });
}

/** Bound a waiter independently of the underlying storage or provider operation. */
async function withSessionTimeout<Result>(task: Promise<Result>, cancel: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Trakt session timed out'));
      cancel();
    }, SESSION_TIMEOUT);
  });
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
}

function sameGrant(left: SettingsAuth['trakt'], right: Grant) {
  return left?.refresh_token === right.refresh_token && left?.access_token === right.access_token;
}

function expired(grant: Grant) {
  const { expires } = grant;
  return (
    !validToken(grant.access_token) ||
    expires === undefined ||
    !Number.isSafeInteger(expires) ||
    !Number.isFinite(new Date(expires).getTime()) ||
    expires <= Date.now()
  );
}

/** A quota error after rotation leaves us holding the only usable refresh token. Retry the save first. */
async function refresh(key: string, grant: Grant, renew: Renew) {
  const pending = unsaved.get(key);
  const candidate = pending && sameGrant(grant, pending.before) ? pending.after : grant;
  if (candidate === grant) forgetPending(key);
  else if (!expired(candidate)) return candidate;
  if (!validToken(candidate.refresh_token)) throw new SignInRequired();
  const next = await renew(candidate.refresh_token);
  if (!validToken(next.refresh_token) || expired(next)) throw new Error('Invalid token response');
  if (pending && candidate === pending.after) pending.after = next;
  else unsaved.set(key, { before: grant, after: next });
  return next;
}

/** Recheck ownership and merge the latest companion data on both attempts. */
function commitRenewal({ account, previous, next }: Renewal, signal?: AbortSignal) {
  return changeAuth(account, current => {
    if (signal?.aborted) throw new DOMException('Session save expired', 'AbortError');
    if (!current || !sameGrant(current.trakt, previous)) return current;
    return { ...current, trakt: next };
  });
}

/** Leave logout free while waiting for the cache. Keep queued writers out until the save finishes. */
async function saveRenewal(renewal: Renewal) {
  try {
    return await commitRenewal(renewal);
  } catch (error) {
    if (syncStorage || extensionLocal || !isQuotaExceededError(error)) throw error;
    const prefix = cachePrefix('trakt', renewal.account);
    const retry = async (signal: AbortSignal) => {
      const filter = cachedPages(prefix);
      const pages = await storage.local.getAll<Record<string, unknown>>(filter);
      if (signal.aborted || !Object.keys(pages).length) throw error;
      const saved = await storage.sync.get<SettingsAuth>(authKey(renewal.account));
      if (signal.aborted || !sameGrant(saved?.trakt, renewal.previous)) throw error;
      await storage.local.removeAll(filter);
      return commitRenewal(renewal, signal);
    };
    return readWithDeadline(signal => withStorageLock(cacheLock(prefix), () => retry(signal), signal), new AbortController().signal, RECLAIM_TIMEOUT);
  }
}

/** Never install a response into a different session or replace an explicit logout. */
async function rotate(account: string, grant: Grant, renew: Renew) {
  const key = authKey(account);
  try {
    const next = await refresh(key, grant, renew);
    const result = await saveRenewal({ account, previous: grant, next });
    forgetPending(key);
    return result;
  } catch (error) {
    const rejected = error instanceof RejectedGrant;
    if (!rejected) await protectPending(key);
    return withStorageLock(commitLock(key), async () => {
      if (!rejected) await backUpPending(key);
      let latest: SettingsAuth | undefined;
      try {
        latest = await storage.sync.get<SettingsAuth>(key);
      } catch (readError) {
        if (!rejected) throw readError;
        await rememberRejection(key, grant, 'unknown');
        throw error;
      }
      if (sameGrant(latest?.trakt, grant)) {
        if (rejected) await rememberRejection(key, grant, 'matched');
        throw error;
      }
      if (unsaved.has(key)) removeBackup(key);
      forgetPending(key);
      return latest;
    });
  }
}

/** Reread inside the rotation lock so a second page uses the first page's saved result. */
async function restoreAuth(account: string, renew: Renew, { rejected, signal = new AbortController().signal }: RestoreOptions = {}) {
  const key = authKey(account);
  async function restore(waiter: AbortSignal) {
    // Inspect pending writes first. A sign-out or replacement can commit while the lock query is in flight.
    const locks = await navigator.locks?.query();
    const saved = await readAuth(key, waiter, locks);
    if (!saved?.trakt) return saved;
    if (waiter.aborted) throw new DOMException('Session wait cancelled', 'AbortError');
    const grant: Grant = { ...saved.trakt };
    if (grant.created === undefined && grant.expires === undefined) Object.assign(grant, providerLifetime(grant));
    const denied = rejected && sameGrant(grant, rejected);
    if (unsaved.has(key) || expired(grant) || denied) return rotate(account, grant, renew);
    return { ...saved, trakt: grant };
  }
  // Detach cancelled callers immediately. Once dispatched the exchange must finish saving.
  return readWithDeadline(waiter => withStorageLock(`trakt-extension.rotate.${key}`, () => restore(waiter), waiter), signal, SESSION_TIMEOUT);
}

export type { Grant };
export {
  authKey,
  authPrefix,
  changeAuth,
  expired,
  providerLifetime,
  RejectedGrant,
  restoreAuth,
  sameGrant,
  sessionRecovery,
  SignInRequired,
  validToken,
  withSessionTimeout,
};
