import { defineStore, storeToRefs } from 'pinia';

import { computed, reactive, ref, shallowRef, watch } from 'vue';

import { ACTIVITY_KEY, activityStorage, readActivity } from './activity-storage';

import { type Activity, activityChanges, activitySnapshot } from '~/models/activity.model';
import { pollingInterval, PollingIntervals } from '~/models/polling.model';
import { Route } from '~/models/router.model';

import { Logger } from '~/services/logger.service';
import { TraktService } from '~/services/trakt.service';
import { useSessionPoll } from '~/stores/composable/use-session-poll';
import { useUserSettingsStore } from '~/stores/settings/user.store';

type ListChanges = Pick<ReturnType<typeof activityChanges>, 'watchlist' | 'lists' | 'favorites'> & { cleared: Promise<unknown> };
type Evicted = Record<Route, boolean>;
const defaultEvicted: Evicted = Object.fromEntries(Object.values(Route).map(route => [route, false])) as Evicted;

export const useActivityStore = defineStore(ACTIVITY_KEY, () => {
  const activity = ref<Record<string, Activity>>({});
  const polling = ref<number>(PollingIntervals.OneMinute);
  const saved = activityStorage();

  const clearState = () => {
    saved.clear();
    activity.value = {};
  };

  const restoreState = async (signal?: AbortSignal) => {
    const state = await readActivity();
    if (signal?.aborted) return;
    activity.value = state.activity;
    polling.value = state.polling;
  };

  const { fetchUserSettings } = useUserSettingsStore();

  const evicted = reactive<Evicted>({ ...defaultEvicted });
  /** A slow Calendar reload can span more than one poll while its pending flag remains true. */
  const calendarRevision = ref(0);
  const clearingCalendar = ref(false);
  const historyRevision = ref(0);

  /** Keep concurrent edits distinct even while the previous refresh is pending. */
  function invalidateHistory() {
    historyRevision.value += 1;
    evicted.history = true;
  }
  // A second edit can arrive before the first change has been acknowledged by Watchlist.
  const listChanges = shallowRef<ListChanges>();
  const getEvicted = (route: Route) => computed(() => evicted[route]);
  /** Invalidate shared resources once, before a route can reload from them. */
  async function evictChanges(previous: Activity, next: Activity, assertCurrent: () => void) {
    assertCurrent();
    const changed = activityChanges(previous, next);
    const { evict } = TraktService;
    const pending: Promise<unknown>[] = [];
    if (changed.showProgress && changed.movieProgress) pending.push(evict.progress.all());
    else if (changed.showProgress) pending.push(evict.progress.show());
    else if (changed.movieProgress) pending.push(evict.progress.movie());
    if (changed.history) pending.push(evict.history());
    if (changed.watchlist) pending.push(evict.watchlist());
    if (changed.lists) pending.push(evict.lists());
    if (changed.showCollection && changed.movieCollection) pending.push(evict.collection.all());
    else if (changed.showCollection) pending.push(evict.collection.show());
    else if (changed.movieCollection) pending.push(evict.collection.movie());
    if (changed.favorites) pending.push(evict.favorites());
    if (changed.ratings) pending.push(evict.ratings());
    if (changed.calendar) {
      // Detach the window before clearing the cache aborts its pending reads.
      clearingCalendar.value = true;
      pending.push(evict.calendar());
    }
    if (changed.stats) pending.push(evict.stats());
    if (changed.account) pending.push(evict.settings());
    // Snapshot eviction aborts transports immediately. Notify readers before their pending entries disappear.
    const { watchlist, lists, favorites } = changed;
    const cleared = Promise.all(pending);
    if (watchlist || lists || favorites) listChanges.value = { watchlist, lists, favorites, cleared };
    await cleared;
    assertCurrent();
    if (changed.account) fetchUserSettings().catch(() => Logger.warn('Unable to refresh the profile'));
    return {
      progress: changed.showProgress || changed.movieProgress,
      history: changed.history,
      calendar: changed.calendar,
      watchlist: changed.watchlist || changed.lists || changed.showCollection || changed.movieCollection || changed.favorites,
      settings: changed.account || changed.stats,
    };
  }

  const {
    init: initActivityStore,
    destroy: destroyActivityStore,
    refresh: fetchActivity,
    loading,
  } = useSessionPoll({
    label: 'activity',
    interval: polling,
    initialWhenDisabled: true,
    restore: restoreState,
    read: async ({ account, signal, assertCurrent }) => {
      const data = activitySnapshot.parse(await TraktService.activity(signal));
      const previous = activity.value[account];
      if (!previous) return { data };
      const routes = await evictChanges(previous, data, assertCurrent);
      return { data, routes };
    },
    apply: ({ data, routes }, account) => {
      activity.value = { ...activity.value, [account]: data };
      if (routes) {
        if (routes.progress) evicted.progress = true;
        if (routes.calendar) {
          calendarRevision.value += 1;
          evicted.calendar = true;
        }
        if (routes.history) invalidateHistory();
        if (routes.watchlist) evicted.watchlist = true;
        if (routes.settings) evicted.settings = true;
      }
      return saved.accept(account, data);
    },
    reset: () => Object.assign(evicted, defaultEvicted),
    cleanup: saved.cancel,
  });

  // A rejected or timed out poll must also release any interrupted window.
  watch(
    loading,
    busy => {
      if (!busy) clearingCalendar.value = false;
    },
    { flush: 'sync' },
  );

  return {
    activity,
    clearingCalendar,
    evicted,
    calendarRevision,
    historyRevision,
    invalidateHistory,
    listChanges,
    getEvicted,
    polling: computed({
      get: () => polling.value,
      set: (value: number) => {
        polling.value = pollingInterval(value, PollingIntervals.OneMinute);
        saved.setPolling(polling.value).catch(e => Logger.error('Failed to save activity state', e));
      },
    }),
    loading,
    fetchActivity,
    clearState,
    saveState: saved.schedule,
    restoreState,
    initActivityStore,
    destroyActivityStore,
  };
});

export const useActivityStoreRefs = () => storeToRefs(useActivityStore());
