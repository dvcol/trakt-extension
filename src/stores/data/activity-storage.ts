import { type Activity, activitySnapshot } from '~/models/activity.model';
import { PollingIntervals } from '~/models/polling.model';
import { storage } from '~/utils/browser/browser-storage.utils';
import { withStorageLock } from '~/utils/browser/storage-lock.utils';
import { coalescedWrite } from '~/utils/coalesced-write';
import { readWithDeadline } from '~/utils/read-deadline';

type ActivityState = { activity: Record<string, Activity>; polling: number };
const ACTIVITY_KEY = 'data.activity';
const STORAGE_TIMEOUT = 15000;
const MAX_INTERVAL = 2147483647;
function pollingInterval(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_INTERVAL) return value;
  return PollingIntervals.OneMinute;
}

/** One corrupt profile must not hide valid snapshots or the polling preference. */
async function readActivity(): Promise<ActivityState> {
  const state = await storage.local.get<ActivityState>(ACTIVITY_KEY);
  const entries: [string, Activity][] = [];
  if (state?.activity && typeof state.activity === 'object' && !Array.isArray(state.activity)) {
    Object.entries(state.activity).forEach(([account, data]) => {
      const snapshot = activitySnapshot.safeParse(data);
      if (snapshot.success) entries.push([account, snapshot.data]);
    });
  }
  return { activity: Object.fromEntries(entries), polling: pollingInterval(state?.polling) };
}

/** Merge only locally changed accounts. Never replay another tab's old snapshots on a settings write. */
function activityStorage() {
  const changes = new Map<string, Activity>();
  let polling: number | undefined;
  let clearing = false;

  function persist(signal: AbortSignal) {
    // A failed batch belongs to this save. An unrelated later preference change must never replay it.
    const batch = Object.fromEntries(changes);
    const interval = polling;
    const clear = clearing;
    changes.clear();
    polling = undefined;
    clearing = false;

    return withStorageLock(
      'trakt-extension.activity',
      async () => {
        const current = await readWithDeadline(readActivity, signal, STORAGE_TIMEOUT);
        if (signal.aborted) return;
        const activity = { ...(clear ? {} : current.activity), ...batch };
        // The caller can stop waiting, but the browser can still commit. Keep the lock until the write settles.
        await storage.local.set<ActivityState>(ACTIVITY_KEY, { activity, polling: interval ?? current.polling });
      },
      signal,
    );
  }

  const { schedule, cancel } = coalescedWrite(persist);
  return {
    schedule,
    accept(account: string, data: Activity) {
      changes.set(account, data);
      return schedule();
    },
    setPolling(value: number) {
      polling = value;
      return schedule();
    },
    clear() {
      changes.clear();
      clearing = true;
    },
    cancel() {
      cancel();
      changes.clear();
      clearing = false;
      polling = undefined;
    },
  };
}

export { ACTIVITY_KEY, activityStorage, pollingInterval, readActivity };
