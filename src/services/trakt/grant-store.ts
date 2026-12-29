import { z } from 'zod';

import { backUpPending, checkPending, forgetPending, protectPending, ownerId, readBackup, removeBackup, unsaved } from './pending-grant';

import type { SettingsAuth } from '~/models/trakt-service.model';

import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

type Grant = NonNullable<SettingsAuth['trakt']> & { upgradeDeclined?: boolean };
type Renew = (token: string) => Promise<Grant>;
type RestoreOptions = {
  rejected?: Grant;
  needsUpgrade?: (grant: Grant) => boolean;
  signal?: AbortSignal;
};
type SignIn = { current: () => boolean; select: () => Promise<void> };
type Change = (auth: SettingsAuth | undefined) => SettingsAuth | undefined;

const SESSION_TIMEOUT = 15000;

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
const backup = z.object({ owner: z.string(), grant: z.unknown() });

class SignInRequired extends Error {}

/** Only resume the exact session that issued the replacement. Never retry a spent token on corrupt data. */
async function recoverPending(key: string, grant: Grant, signal: AbortSignal) {
  const stored = await readBackup(key, signal);
  if (stored === undefined) return;
  const record = backup.safeParse(stored);
  if (!record.success) throw new SignInRequired('Unreadable Trakt recovery record');
  if (record.data.owner !== ownerId(key, grant)) {
    removeBackup(key);
    return;
  }
  const result = replacement.safeParse(record.data.grant);
  if (!result.success) throw new SignInRequired('Unreadable Trakt replacement');
  unsaved.set(key, { before: grant, after: result.data });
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

/** Never install a response into a different session or replace an explicit logout. */
async function rotate(account: string, grant: Grant, renew: Renew) {
  const key = authKey(account);
  try {
    const next = await refresh(key, grant, renew);
    const result = await changeAuth(account, current => {
      if (!current || !sameGrant(current.trakt, grant)) return current;
      return { ...current, trakt: next };
    });
    forgetPending(key);
    return result;
  } catch (error) {
    await protectPending(key);
    return withStorageLock(commitLock(key), async () => {
      await backUpPending(key);
      const latest = await storage.sync.get<SettingsAuth>(key);
      if (sameGrant(latest?.trakt, grant)) throw error;
      if (unsaved.has(key)) removeBackup(key);
      forgetPending(key);
      return latest;
    });
  }
}

/** An optional upgrade can be declined while the current access token remains valid. */
async function upgrade(account: string, grant: Grant, renew: Renew) {
  try {
    return await rotate(account, grant, renew);
  } catch (error) {
    if (!(error instanceof SignInRequired) || expired(grant)) throw error;
    return changeAuth(account, current => {
      if (!current?.trakt || !sameGrant(current.trakt, grant)) return current;
      const fallback: Grant = { ...current.trakt, upgradeDeclined: true };
      return { ...current, trakt: fallback };
    });
  }
}

/** Reread inside the rotation lock so a second page uses the first page's saved result. */
async function restoreAuth(account: string, renew: Renew, { rejected, needsUpgrade, signal = new AbortController().signal }: RestoreOptions = {}) {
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
    if (grant.upgradeDeclined !== true && needsUpgrade?.(grant)) return upgrade(account, grant, renew);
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
  providerClock,
  providerLifetime,
  restoreAuth,
  sameGrant,
  SignInRequired,
  validToken,
  withSessionTimeout,
};
