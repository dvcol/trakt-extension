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
