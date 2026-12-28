import { Logger } from '~/services/logger.service';
import { storage } from '~/utils/browser/browser-storage.utils';
import { readWithDeadline } from '~/utils/read-deadline';

const PREFERENCES_TIMEOUT = 3000;

/** Restore local choices before the first route reads them. An unavailable preference store leaves the defaults in memory. */
export async function libraryPreferences<T>(key: string, signal?: AbortSignal) {
  try {
    return await readWithDeadline(() => storage.local.get<T>(key), signal ?? new AbortController().signal, PREFERENCES_TIMEOUT);
  } catch {
    if (!signal?.aborted) Logger.warn('Unable to restore library preferences', key);
  }
}
