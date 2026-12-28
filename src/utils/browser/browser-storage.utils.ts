import { localStorage, setStorageWrapper as _setStorageWrapper, storageWrapper, syncStorage } from '@dvcol/web-extension-utils/chrome/storage';

/**
 * This object is used to access the storage areas.
 */
export const storage = {
  sync: storageWrapper('sync', syncStorage, 'trakt'),
  local: storageWrapper('local', localStorage, 'trakt'),
};

export function isStorageRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The fallback stores each whole area as a JSON object. Reject corrupt roots before any settings are written. */
function checkArea(name: 'local' | 'sync') {
  const serialized = window.localStorage.getItem(`trakt-${name}-storage`);
  if (serialized === null) return;
  if (!isStorageRecord(JSON.parse(serialized))) throw new SyntaxError('Unreadable browser storage');
}

/** Keep the value compatible with older readers. Optional metadata must never finish after a later update. */
export async function setLocalWithMetadata(key: string, value: unknown, metadataKey: string, metadata: unknown, signal: AbortSignal) {
  if (signal.aborted) return false;
  if (localStorage) {
    // Chrome can commit both entries in a single storage operation.
    try {
      await localStorage.set({ [key]: value, [metadataKey]: metadata });
      return true;
    } catch {
      if (signal.aborted) return false;
      await storage.local.set(key, value);
      return false;
    }
  }

  // The web wrapper dispatches listeners for the main key. Finish the optional update
  // synchronously in that same storage area before releasing the caller's lock.
  await storage.local.set(key, value);
  if (signal.aborted) return false;
  try {
    const area = 'trakt-local-storage';
    const current: unknown = JSON.parse(window.localStorage.getItem(area) ?? 'null');
    if (!isStorageRecord(current) || !Object.hasOwn(current, key)) return false;
    window.localStorage.setItem(area, JSON.stringify({ ...current, [metadataKey]: metadata }));
    return true;
  } catch {
    return false;
  }
}

export function checkWebStorage() {
  if (!syncStorage) checkArea('sync');
  if (!localStorage) checkArea('local');
}

/** Leave an unrecognizable slot untouched without preventing recovery of its neighbors. */
export function readAccountKey(key: string, prefix: string) {
  if (!key.startsWith(prefix)) return;
  try {
    const account = decodeURIComponent(key.slice(prefix.length));
    if (account && account.trim() === account && !(account in Object.prototype) && prefix + encodeURIComponent(account) === key) return account;
  } catch {
    return undefined;
  }
}

/**
 * Wrapper around the storage set method with additional checks for the size of the storage and storage eviction.
 * @param key The key to store the value under.
 * @param value The payload to store.
 * @param regex An optional regex to filter the keys to remove when the storage is full.
 */
export const setStorageWrapper = <T>(key: string, value: T, regex?: string | RegExp) => _setStorageWrapper(key, value, regex, storage.local);
