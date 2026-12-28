import { localStorage as chromeStorage } from '@dvcol/web-extension-utils/chrome/storage';

import { setLocalWithMetadata, storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

export const searchHistoryKey = 'data.search.history';
const datesKey = 'data.search.history.dates';
// Ordering is optional. A stalled metadata operation must release the history lock.
const orderDeadline = 500;
export const minSearchLength = 3;
export type SearchEdit = { value: string; at: number };

export function recentSearches(entries: unknown) {
  const values = new Map<string, string>();
  if (Array.isArray(entries)) {
    entries.some(entry => {
      if (typeof entry !== 'string') return false;
      const title = entry.trim();
      const key = title.toLowerCase();
      if (title && !values.has(key)) values.set(key, title);
      return values.size === 100;
    });
  }
  return [...values.values()];
}

// Older versions read and write a string array. Missing or stale dates must preserve that order.
function mergeSearches(saved: unknown, dates: unknown, edits: readonly SearchEdit[]) {
  const values = recentSearches(saved);
  const knownDates =
    Array.isArray(dates) &&
    dates.length === values.length &&
    dates.every((date, index) => Number.isSafeInteger(date) && date >= 0 && date <= Date.now() && (!index || date <= dates[index - 1]));
  const previous = values.map((value, index) => ({ value, at: knownDates ? Number(dates[index]) : 0 }));
  const ordered = [...edits, ...previous].sort((a, b) => b.at - a.at);
  const latest = new Map<string, SearchEdit>();
  ordered.some(entry => {
    const key = entry.value.toLowerCase();
    if (!latest.has(key)) latest.set(key, entry);
    return latest.size === 100;
  });
  return [...latest.values()];
}

/** Serialize views by key but rank titles by the edit time, even when a blur saves later. */
export async function rememberSearches(
  input: readonly SearchEdit[],
  signal: AbortSignal,
  beforeWrite?: (titles: readonly string[], previous: unknown) => void,
) {
  const edits = input.filter(entry => entry.value.trim().length >= minSearchLength);
  if (signal.aborted || !edits.length) return;
  return withStorageLock(
    searchHistoryKey,
    async () => {
      const [saved, dates] = await Promise.all([
        readWithDeadline(() => storage.local.get<unknown>(searchHistoryKey), signal, 3000),
        readWithDeadline(() => storage.local.get<unknown>(datesKey), signal, orderDeadline).catch(() => undefined),
      ]);
      if (signal.aborted) return;
      const merged = mergeSearches(saved, dates, edits);
      const titles = merged.map(entry => entry.value);
      beforeWrite?.(titles, saved);
      const ordered = await setLocalWithMetadata(
        searchHistoryKey,
        titles,
        datesKey,
        merged.map(entry => entry.at),
        signal,
      );
      if (signal.aborted) return;
      if (!ordered) console.warn('Unable to save search history order');
      return titles;
    },
    signal,
  );
}

/** Chrome delivers local changes across extension views. The web wrapper only notifies the current document. */
export function observeSearchHistory(changed: (value: unknown) => void) {
  const notify = (previous: unknown, current: unknown) => {
    if (JSON.stringify(previous) !== JSON.stringify(current)) changed(current);
  };
  const remove = storage.local.listen<unknown>(changes => {
    const change = changes[searchHistoryKey];
    if (change) notify(change.oldValue, change.newValue);
  });
  if (chromeStorage) return remove;

  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== window.localStorage) return;
    if (event.key === null) {
      changed(undefined);
      return;
    }
    if (event.key !== 'trakt-local-storage') return;
    try {
      const earlier = JSON.parse(event.oldValue ?? 'null')?.[searchHistoryKey];
      const current = JSON.parse(event.newValue ?? 'null')?.[searchHistoryKey];
      notify(earlier, current);
    } catch {
      // Ignore a malformed storage event. A subsequent valid update may recover.
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    remove();
    window.removeEventListener('storage', onStorage);
  };
}
