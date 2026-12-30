import { computed, ref } from 'vue';

import { pollingInterval, PollingIntervals } from '~/models/polling.model';
import { Logger } from '~/services/logger.service';
import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { readWithDeadline } from '~/utils/read-deadline';

type WatchingState = {
  polling?: number;
  override?: boolean;
};

/** A polling change in an older view must never turn replacement back on. */
export function useWatchingPreferences(key: string) {
  const interval = ref<number>(PollingIntervals.ThirtySeconds);
  const replace = ref(false);
  const overrideSaveFailed = ref(false);
  let replacementRevision = 0;
  let latestSave: Promise<void> | undefined;
  let pollingRevision = 0;
  // Release the lock even when a browser storage read outlives startup.
  const read = (signal = new AbortController().signal) => readWithDeadline(() => storage.local.get<WatchingState>(key), signal, 1500);
  const lockedRead = (signal: AbortSignal) => withStorageLock(key, () => read(signal), signal);

  function save(change: WatchingState) {
    return withStorageLock(key, async () => {
      const current = await read();
      await storage.local.set<WatchingState>(key, { ...current, ...change });
    });
  }

  async function restore(signal: AbortSignal) {
    replace.value = false;
    replacementRevision += 1;
    pollingRevision += 1;
    const selection = replacementRevision;
    const schedule = pollingRevision;
    const saved = await lockedRead(signal);
    if (signal.aborted) return;
    if (selection === replacementRevision) replace.value = !overrideSaveFailed.value && saved?.override === true;
    if (schedule === pollingRevision) interval.value = pollingInterval(saved?.polling, PollingIntervals.ThirtySeconds);
  }

  function replacement(explicit?: boolean) {
    if ((explicit ?? replace.value) !== true) return;
    const selection = replacementRevision;
    return {
      current: () => selection === replacementRevision && (explicit === true || replace.value),
      // Order other views' switch edits with the final ownership check and dispatch.
      withReplacement: async <Result>(signal: AbortSignal, submit: () => Promise<Result>) => {
        if (explicit === true) return submit();
        return withStorageLock(
          key,
          async () => {
            const saved = await read(signal).catch(() => undefined);
            if (saved?.override === true) return submit();
          },
          signal,
        );
      },
    };
  }

  const polling = computed({
    get: () => interval.value,
    set: (value: number) => {
      pollingRevision += 1;
      interval.value = pollingInterval(value, PollingIntervals.ThirtySeconds);
      save({ polling: interval.value }).catch(() => Logger.error('Failed to save watching interval'));
    },
  });
  const override = computed({
    get: () => replace.value,
    set: (value: boolean) => {
      replacementRevision += 1;
      replace.value = value === true;
      const task = save({ override: replace.value });
      latestSave = task;
      task.then(
        () => {
          if (task === latestSave) overrideSaveFailed.value = false;
        },
        () => {
          if (task !== latestSave) return;
          replacementRevision += 1;
          replace.value = false;
          overrideSaveFailed.value = true;
          Logger.error('Failed to save the playback replacement preference');
        },
      );
    },
  });

  function retryOverride() {
    override.value = false;
  }
  return { restore, replacement, polling, override, overrideSaveFailed, retryOverride };
}
