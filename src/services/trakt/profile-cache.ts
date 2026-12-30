import { authKey, expired, sameGrant, validToken } from './grant-store';

import type { StorageAreaWrapper } from '@dvcol/web-extension-utils/chrome/storage';
import type { SettingsAuth } from '~/models/trakt-service.model';

import { Logger } from '~/services/logger.service';
import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { TraktChromeCacheStore } from '~/utils/cache.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const CACHE_TIMEOUT = 1500;

type Provider = 'trakt' | 'simkl';

type Owner = {
  account: string;
  signal: AbortSignal;
  readonly auth: SettingsAuth;
};

/** These prefixes are also used as regular expressions by the Chrome cache and its quota handler. */
function cachePrefix(provider: Provider, account: string) {
  const name = encodeURIComponent(account).replace(/[.*()]/gu, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${provider}-profile:${name}`;
}

function cacheLock(prefix: string) {
  return `trakt-extension.cache.${prefix}`;
}

const pendingCleanup = new Set<string>();
const cleanupKey = (prefix: string) => `cache-cleanup:${prefix}`;

/** Access to the old namespace stays disabled through a restart until removal succeeds. */
async function purge(prefix: string) {
  await storage.local.removeAll(`^${prefix}:`);
  await storage.local.remove(cleanupKey(prefix));
  pendingCleanup.delete(prefix);
}

async function usable(prefix: string) {
  try {
    if (pendingCleanup.has(prefix) || (await storage.local.get(cleanupKey(prefix)))) await purge(prefix);
    return true;
  } catch {
    return false;
  }
}

/** Clear only the specified account, even if a different profile is active by the time logout completes. */
async function clearProfileCache(provider: Provider, account: string) {
  const prefix = cachePrefix(provider, account);
  pendingCleanup.add(prefix);
  try {
    await readWithDeadline(
      async signal => {
        // A stalled read may own the lock past the logout deadline. A restart must still see the marker.
        try {
          await storage.local.set(cleanupKey(prefix), true);
        } catch {
          Logger.warn('Unable to persist the cache cleanup marker');
        }
        await withStorageLock(cacheLock(prefix), () => purge(prefix), signal);
      },
      new AbortController().signal,
      CACHE_TIMEOUT,
    );
  } catch {
    Logger.warn('Unable to remove the signed-out profile cache');
  }
}

/** A confirmed write can finish after the view switched away. Only invalidate the original account's cached pages. */
export async function invalidateStoredSnapshot(account: string, key: string, signal: AbortSignal) {
  const prefix = cachePrefix('trakt', account);
  return withStorageLock(
    cacheLock(prefix),
    async () => {
      const saved = await storage.sync.get<SettingsAuth>(authKey(account));
      if (signal.aborted || !saved?.trakt?.access_token) return;
      const cache = new TraktChromeCacheStore<string>({ prefix });
      await cache.set(key, { key, cachedAt: Date.now(), evictAt: Number.MAX_SAFE_INTEGER, value: crypto.randomUUID() });
    },
    signal,
  );
}

/** The old mutable prefix cannot prove who owns a response. Never reuse those entries. */
function removeLegacyCaches() {
  return storage.local.removeAll(/^(?:trakt|simkl)-cache(?:-.+?:|:\{)/u);
}

/** A confirmed change must cancel the caller, even if ordinary cache failures are recoverable. */
export class ProfileChanged extends DOMException {
  constructor() {
    super('Profile changed', 'AbortError');
  }
}

/** The same account has a usable replacement. A lookup may reconcile it before dispatch. */
export class ProfileGrantChanged extends ProfileChanged {}

function checkActive(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Profile cache closed', 'AbortError');
}

/** A storage outage disables the cache. A confirmed sign-out also invalidates the response. */
async function ownership(provider: Provider, owner: Owner) {
  let saved: SettingsAuth | undefined;
  try {
    saved = await readWithDeadline(() => storage.sync.get<SettingsAuth>(authKey(owner.account)), owner.signal, CACHE_TIMEOUT);
  } catch {
    return 'unknown';
  }
  const active = owner.auth;
  if (!active.trakt?.access_token) return 'unknown';
  if (!sameGrant(saved?.trakt, active.trakt)) {
    const replacement = saved?.trakt;
    if (!replacement || !validToken(replacement.access_token)) return new ProfileChanged();
    if (expired(replacement) && !validToken(replacement.refresh_token)) return new ProfileChanged();
    return new ProfileGrantChanged();
  }
  if (provider === 'simkl' && active.simkl?.access_token !== saved?.simkl?.access_token) return new ProfileChanged();
  return 'owned';
}

/** Missing cache entries cannot prove that the profile is still active in another view. */
export async function checkProfile(owner: Owner, { requireSaved = false } = {}) {
  checkActive(owner.signal);
  const state = await ownership('trakt', owner);
  checkActive(owner.signal);
  if (state instanceof ProfileChanged) throw state;
  if (requireSaved && state !== 'owned') throw new ProfileChanged();
}

/** Keep refresh ordering through quota eviction, but clear it with the account on logout. */
function profileReadKey(account: string) {
  return `${cachePrefix('trakt', account)}:meta:profile-read`;
}

/** Only serialize reservations. A delayed browser write must never hold the login or logout lock. */
export function reserveProfileRead(owner: Owner, signal: AbortSignal) {
  const key = profileReadKey(owner.account);
  return withStorageLock(
    key,
    async () => {
      await checkProfile(owner, { requireSaved: true });
      checkActive(signal);
      const requestId = crypto.randomUUID();
      await storage.local.set(key, requestId);
      try {
        await checkProfile(owner, { requireSaved: true });
        checkActive(signal);
        return requestId;
      } catch (error) {
        // Another view can finish sign-out while this write is stalled.
        await storage.local.remove(key);
        throw error;
      }
    },
    signal,
  );
}

/** Another view may begin a refresh while this one is saving. Check on both sides of the write. */
export async function checkProfileRead(owner: Owner & { requestId: string }) {
  await checkProfile(owner, { requireSaved: true });
  const latest = await readWithDeadline(() => storage.local.get(profileReadKey(owner.account)), owner.signal, CACHE_TIMEOUT);
  if (latest !== owner.requestId) throw new ProfileChanged();
}

/** The HTTP client caches a clone. Its caller may still be parsing the original body during a switch. */
async function readProfile<Result>(owner: Owner, read: () => Promise<Result>) {
  checkActive(owner.signal);
  const result = await read();
  await checkProfile(owner);
  return result;
}

/** Keep the account fixed for the full request, including cache lookup, serialization and the browser write. */
function profileCache<Value>(provider: Provider, owner: Owner, retention: number, { requireOwnership = false } = {}) {
  const prefix = cachePrefix(provider, owner.account);
  const lock = cacheLock(prefix);
  const { signal } = owner;
  const ownsGrant = async () => {
    const state = await ownership(provider, owner);
    if (requireOwnership && state instanceof ProfileChanged) throw state;
    if (requireOwnership && state === 'unknown') throw new Error('Unable to verify cache ownership');
    return state === 'owned';
  };

  const available = async () => {
    const ready = await usable(prefix);
    if (requireOwnership && !ready) throw new Error('Profile cache unavailable');
    return ready;
  };

  const removeIfActive = (remove: () => Promise<void>) =>
    withStorageLock(lock, async () => {
      if (signal.aborted || !(await ownsGrant())) return;
      if (!signal.aborted) await remove();
    });

  const store: StorageAreaWrapper = {
    ...storage.local,
    get: <Stored>(key: string) =>
      withStorageLock(
        lock,
        async () => {
          checkActive(signal);
          const ready = await available();
          checkActive(signal);
          if (!ready) return;
          const entry = await storage.local.get<Stored>(key);
          const visible = entry !== undefined && (await ownsGrant());
          checkActive(signal);
          return visible ? entry : undefined;
        },
        signal,
      ),
    set: (key, value) =>
      withStorageLock(
        lock,
        async () => {
          checkActive(signal);
          const save = (await available()) && (await ownsGrant());
          checkActive(signal);
          if (!save) return;
          await storage.local.set(key, value);
          // A replacement session cannot reuse this key until the previous write has drained.
          if (signal.aborted) await storage.local.remove(key);
          checkActive(signal);
        },
        signal,
      ),
    // Eviction after a failed request can finish after the caller has moved on.
    remove: key => removeIfActive(() => storage.local.remove(key)).catch(() => Logger.warn('Unable to evict a cached response')),
    // The SDK passes the bare prefix on quota pressure. Keep the revision metadata while reclaiming page data.
    removeAll: filter => removeIfActive(() => storage.local.removeAll(filter === prefix ? `^${prefix}:(?!meta:)` : filter)),
  };
  return new TraktChromeCacheStore<Value>({ store, prefix, retention });
}

export { clearProfileCache, profileCache, readProfile, removeLegacyCaches };
