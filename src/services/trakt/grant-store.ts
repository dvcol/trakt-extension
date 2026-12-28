import type { SettingsAuth } from '~/models/trakt-service.model';

import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';

type Grant = NonNullable<SettingsAuth['trakt']>;
type Renew = (token: string) => Promise<Grant>;
type SignIn = { current: () => boolean; select: () => Promise<void> };
type Change = (auth: SettingsAuth | undefined) => SettingsAuth | undefined;

const SESSION_TIMEOUT = 15000;

const unsaved = new Map<string, { before: Grant; after: Grant }>();
const authPrefix = 'settings.auth.';
const authKey = (account: string) => authPrefix + encodeURIComponent(account);

const commitLock = (key: string) => `trakt-extension.commit.${key}`;

/** Wait for any cancelled sign-in to finish restoring the previous grant. */
function readAuth(key: string, signal?: AbortSignal) {
  return withStorageLock(commitLock(key), () => storage.sync.get<SettingsAuth>(key), signal);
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
    const pending = unsaved.get(key);
    if (pending && !sameGrant(next?.trakt, pending.before)) unsaved.delete(key);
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

function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^\S+$/u.test(value);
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

class SignInRequired extends Error {}

/** A quota error after rotation leaves us holding the only usable refresh token. Retry the save first. */
async function refresh(key: string, grant: Grant, renew: Renew) {
  const pending = unsaved.get(key);
  const candidate = pending && sameGrant(grant, pending.before) ? pending.after : grant;
  if (candidate === grant) unsaved.delete(key);
  else if (!expired(candidate)) return candidate;
  if (!validToken(candidate.refresh_token)) throw new SignInRequired();
  const next = await renew(candidate.refresh_token);
  if (!validToken(next.refresh_token) || expired(next)) throw new Error('Invalid token response');
  unsaved.set(key, { before: grant, after: next });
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
    unsaved.delete(key);
    return result;
  } catch (error) {
    const latest = await readAuth(key);
    if (sameGrant(latest?.trakt, grant)) throw error;
    unsaved.delete(key);
    return latest;
  }
}

/** Reread inside the rotation lock so a second page uses the first page's saved result. */
async function restoreAuth(account: string, renew: Renew, rejected?: Grant) {
  const key = authKey(account);
  const waiter = new AbortController();
  const task = withStorageLock(
    `trakt-extension.rotate.${key}`,
    async () => {
      const saved = await readAuth(key, waiter.signal);
      if (waiter.signal.aborted) throw new DOMException('Session wait cancelled', 'AbortError');
      if (!saved?.trakt) return saved;
      if (!expired(saved.trakt) && !(rejected && sameGrant(saved.trakt, rejected))) return saved;
      return rotate(account, saved.trakt, renew);
    },
    waiter.signal,
  );
  return withSessionTimeout(task, () => waiter.abort());
}

export type { Grant };
export { authKey, authPrefix, changeAuth, expired, restoreAuth, sameGrant, SignInRequired, validToken, withSessionTimeout };
