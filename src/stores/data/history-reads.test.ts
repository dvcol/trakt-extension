import { mount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, KeepAlive, nextTick, reactive, ref } from 'vue';

import { useHistoryStore } from './history.store';
import { useWatchingStore } from './watching.store';

import HistoryComponent from '~/components/views/history/HistoryComponent.vue';
import labels from '~/i18n/en/history/history.json';
import { deferred, MOVIE } from '~/regression/fixtures';
import { announceHistoryEdit } from '~/services/trakt/history-edits';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { storage } from '~/utils/browser/browser-storage.utils';

const { history, notify } = vi.hoisted(() => ({ history: vi.fn(), notify: vi.fn() }));
const user = ref('first');
const isAuthenticated = ref(true);
const activity = reactive({
  historyRevision: 0,
  evicted: { history: false },
  invalidateHistory() {
    activity.historyRevision += 1;
    activity.evicted.history = true;
  },
});
vi.mock('~/services/trakt.service', () => ({ TraktService: { history } }));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: notify, message: { error: notify } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ user, isAuthenticated }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => activity }));

vi.mock('~/components/common/list/ListScroll.vue', () => ({ default: defineComponent({ name: 'HistoryList', setup: () => () => h('div') }) }));
vi.mock('~/components/common/list/ListButtons.vue', () => ({ default: () => null }));
vi.mock('~/components/common/buttons/FloatingButton.vue', () => ({ default: () => null }));
vi.mock('~/components/common/panel/use-panel-item', () => ({ usePanelItem: () => ({ onItemClick: vi.fn() }) }));
vi.mock('~/stores/app-state.store', () => ({
  useAppStateStoreRefs: () => ({ footerOpen: ref(false), panelOpen: ref(false), panelDirty: ref(false) }),
}));
vi.mock('~/stores/settings/extension.store', () => ({ useExtensionSettingsStore: () => ({ getImageSettings: () => ({}) }) }));
vi.mock('~/settings/external.links', () => ({ ResolveExternalLinks: { search: () => '' } }));
vi.mock('~/stores/settings/links.store', () => ({ useLinksStore: () => ({ getLinks: () => [], getAlias: () => '' }) }));
vi.mock('~/utils/i18n.utils', () => ({
  useI18n: () => (key: string) => Object.entries(labels).find(([name]) => name === `history__${key}`)?.[1].message ?? 'label',
}));
vi.mock('~/services/router.service', () => ({}));

function result(id: number, page = 1) {
  return { data: [{ id, movie: MOVIE, type: 'movie', watched_at: '2026-03-01T04:05:06Z' }], pagination: { page, pageCount: 4 } };
}
const hold = () => {
  const gate = deferred<ReturnType<typeof result>>();
  history.mockReturnValueOnce(gate.promise);
  return gate;
};
const dates = { first: '2026-03-01', last: '2026-03-03' };
const ids = () => useHistoryStore().history.map(item => item.id);

describe('#230 History read ownership', () => {
  let pinia: Pinia;
  const channels = new Set<TestChannel>();
  const messages: unknown[] = [];

  class TestChannel {
    readonly name: string;
    onmessage?: (event: { data: unknown }) => void;

    constructor(name: string) {
      this.name = name;
      channels.add(this);
    }

    postMessage(data: unknown) {
      messages.push(data);
      channels.forEach(channel => {
        if (channel !== this && channel.name === this.name) channel.onmessage?.({ data });
      });
    }

    close() {
      channels.delete(this);
    }
  }

  beforeEach(async () => {
    vi.stubGlobal('BroadcastChannel', TestChannel);
    user.value = 'first';
    isAuthenticated.value = true;
    activity.historyRevision = 0;
    activity.evicted.history = false;
    vi.useFakeTimers();
    pinia = createPinia();
    setActivePinia(pinia);
    history.mockResolvedValue(result(2));
    await useHistoryStore().initHistoryStore();
  });
  afterEach(() => {
    disposePinia(pinia);
    channels.clear();
    messages.length = 0;
    vi.unstubAllGlobals();
    localStorage.clear();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it.each([
    { reason: 'service outage', fail: () => history.mockRejectedValueOnce(new Error('503')) },
    { reason: 'duplicate play', fail: () => history.mockResolvedValueOnce({ ...result(2), data: [...result(2).data, ...result(2).data] }) },
  ])('keeps a retry after a $reason until a confirmed empty page arrives', async ({ fail }) => {
    expect.assertions(8);
    fail();
    const wrapper = mount(HistoryComponent);
    try {
      await vi.advanceTimersByTimeAsync(5000);
      expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t load History.');
      expect(notify).not.toHaveBeenCalled();
      expect(wrapper.findComponent({ name: 'HistoryList' }).exists()).toBeFalsy();
      const retry = wrapper.get('button');
      expect(retry.text()).toBe('Try again');
      const pending = deferred<{ data: never[] }>();
      history.mockReturnValueOnce(pending.promise);
      await retry.trigger('click');
      await retry.trigger('click');
      await vi.advanceTimersByTimeAsync(400);
      expect(history).toHaveBeenCalledTimes(2);
      expect(wrapper.get('[role=status]').text()).toContain('Retrying History');
      pending.resolve({ data: [] });
      await vi.advanceTimersByTimeAsync(1);
      expect(wrapper.find('[role=alert], [role=status]').exists()).toBeFalsy();
      expect(wrapper.findComponent({ name: 'HistoryList' }).exists()).toBeTruthy();
    } finally {
      wrapper.unmount();
    }
  });

  it('retries the failed page from History without losing the previous plays or enabling removal early', async () => {
    expect.assertions(9);
    const store = useHistoryStore();
    const wrapper = mount(HistoryComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      history.mockRejectedValueOnce(new Error('offline'));
      await store.refreshHistory({ page: 2 });
      expect(wrapper.get('[role=alert]').text()).toContain('History may be incomplete.');
      expect(ids()).toStrictEqual([2]);
      expect(store.canRemoveViewing).toBeFalsy();
      const list = wrapper.getComponent({ name: 'HistoryList' });
      list.vm.$emit('onScrollBottom', { scrollTo: vi.fn() });
      list.vm.$emit('onloadMore');
      await nextTick();
      expect(history).toHaveBeenCalledTimes(2);
      const pending = hold();
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(400);
      expect(history.mock.calls[2][0]).toStrictEqual(history.mock.calls[1][0]);
      expect(history.mock.calls[2][1]).toBeTruthy();
      expect(store.filteredHistory.map(row => row.id)).toStrictEqual([2]);
      pending.resolve(result(3, 2));
      await vi.advanceTimersByTimeAsync(1);
      expect(ids()).toStrictEqual([2, 3]);
      expect(store.canRemoveViewing).toBeTruthy();
    } finally {
      wrapper.unmount();
    }
  });

  it('lets the viewer retry an invalidated first page without publishing the obsolete result', async () => {
    expect.assertions(5);
    const pending = hold();
    const wrapper = mount(HistoryComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      pending.reject(new SnapshotInvalidated());
      await vi.advanceTimersByTimeAsync(1);
      expect(ids()).toStrictEqual([]);
      expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t load History.');
      expect(notify).not.toHaveBeenCalled();
      await wrapper.get('button').trigger('click');
      await vi.advanceTimersByTimeAsync(1);
      expect(history.mock.calls[1][1]).toBeTruthy();
      expect(ids()).toStrictEqual([2]);
    } finally {
      wrapper.unmount();
    }
  });

  it('#461 retires a failed background update when History recovers without visiting the view', async () => {
    expect.assertions(4);
    const store = useHistoryStore();
    const destroy = vi.fn();
    notify.mockReturnValueOnce({ destroy });
    const error = new Error('offline');
    history.mockRejectedValueOnce(error);
    await expect(store.fetchHistory({ force: true })).rejects.toBe(error);
    expect(notify).toHaveBeenCalledExactlyOnceWith('Couldn’t load History.');
    expect(destroy).not.toHaveBeenCalled();
    await store.fetchHistory({ force: true });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('retries the incomplete page on reactivation even if the filter hides every confirmed row', async () => {
    expect.assertions(5);
    const shown = ref(true);
    const store = useHistoryStore();
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (shown.value ? h(HistoryComponent) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      history.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result(3, 2));
      await store.refreshHistory({ page: 2 });
      store.searchHistory = 'not in the results';
      await nextTick();
      expect(wrapper.get('[role=alert]').text()).toContain('History may be incomplete.');
      shown.value = false;
      await nextTick();
      shown.value = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(history.mock.calls[2][0]).toStrictEqual(history.mock.calls[1][0]);
      expect(ids()).toStrictEqual([2, 3]);
      expect(wrapper.find('[role=alert]').exists()).toBeFalsy();
      expect(store.canRemoveViewing).toBeTruthy();
    } finally {
      wrapper.unmount();
    }
  });

  it('drops the failed page when the viewer picks another range', async () => {
    expect.assertions(4);
    history.mockRejectedValueOnce(new Error('offline'));
    const wrapper = mount(HistoryComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(wrapper.find('[role=alert]').exists()).toBeTruthy();
      await useHistoryStore().setHistoryRange(dates);
      await nextTick();
      window.dispatchEvent(new Event('online'));
      expect(wrapper.find('[role=alert]').exists()).toBeFalsy();
      expect(history).toHaveBeenCalledTimes(2);
      expect(ids()).toStrictEqual([2]);
    } finally {
      wrapper.unmount();
    }
  });

  it('retries the failed append only, keeping earlier rows and the selected dates', async () => {
    expect.assertions(7);
    const store = useHistoryStore();
    await store.setHistoryRange(dates);
    history.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result(3, 2));
    await expect(store.fetchHistory({ page: 2 })).rejects.toThrow('offline');
    expect(ids()).toStrictEqual([2]);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect(history.mock.calls[2][0]).toStrictEqual(history.mock.calls[1][0]);
    expect(history.mock.calls[2][1]).toBeTruthy();
    expect(ids()).toStrictEqual([2, 3]);
    expect(store.pagination.page).toBe(2);
    window.dispatchEvent(new Event('online'));
    expect(history).toHaveBeenCalledTimes(3);
  });

  it('retries the first page when a changed limit reset an append', async () => {
    expect.assertions(5);
    const store = useHistoryStore();
    await store.fetchHistory();
    history.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result(3));
    await expect(store.fetchHistory({ page: 2, limit: 50 })).rejects.toThrow('offline');
    expect(history.mock.calls[1][0].pagination).toStrictEqual({ page: undefined, limit: 50 });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect(history).toHaveBeenCalledTimes(3);
    expect(history.mock.calls[2][0]).toStrictEqual(history.mock.calls[1][0]);
    expect(ids()).toStrictEqual([3]);
  });

  it('discards the pending reconnect when a new user is selected', async () => {
    expect.assertions(3);
    const store = useHistoryStore();
    history.mockRejectedValueOnce(new Error('offline'));
    await store.refreshHistory();
    user.value = 'second';
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toStrictEqual([]);
    expect(store.loading).toBeFalsy();
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('retries once when the connection returns before an offline response settles', async () => {
    expect.assertions(3);
    const store = useHistoryStore();
    const first = hold();
    const loading = store.refreshHistory();
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('online'));
    first.reject(new Error('offline'));
    await loading;
    expect(history).toHaveBeenCalledTimes(2);
    expect(ids()).toStrictEqual([2]);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    { result: 'success', finish: (gate: ReturnType<typeof hold>) => gate.resolve(result(1, 3)) },
    { result: 'failure', finish: (gate: ReturnType<typeof hold>) => gate.reject(new Error('previous range')) },
  ])('keeps new rows and pagination after a late $result', async ({ finish }) => {
    expect.assertions(7);
    const store = useHistoryStore();
    const previous = hold();
    const first = store.fetchHistory();
    const second = store.setHistoryRange(dates);
    expect(history).toHaveBeenCalledTimes(2);
    expect(history.mock.calls[0][2].aborted).toBeTruthy();
    await Promise.all([first, second]);
    finish(previous);
    await vi.advanceTimersByTimeAsync(500);
    expect(ids()).toStrictEqual([2]);
    expect(store.pagination.page).toBe(1);
    expect(store.filteredHistory.map(row => row.id)).toStrictEqual([2]);
    expect(store.loading).toBeFalsy();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'clear', invalidate: () => useHistoryStore().clearState() },
    {
      name: 'switch',
      invalidate: () => {
        user.value = 'second';
      },
    },
    {
      name: 'logout',
      invalidate: () => {
        isAuthenticated.value = false;
      },
    },
    {
      name: 'return',
      invalidate: () => {
        user.value = 'second';
        user.value = 'first';
      },
    },
  ])('drops an outstanding page, errors and timers on $name', async ({ invalidate }) => {
    expect.assertions(8);
    const store = useHistoryStore();
    await store.setHistoryRange(dates);
    const previous = hold();
    const first = store.fetchHistory({ page: 2 });
    await vi.advanceTimersByTimeAsync(310);
    expect(store.filteredHistory.length).toBeGreaterThan(1);
    invalidate();
    expect(store.filteredHistory).toStrictEqual([]);
    expect(store.getMovieHistory(42).value).toBeUndefined();
    expect(store.historyStart).toBeUndefined();
    expect(store.pagination).toStrictEqual({});
    previous.reject(new Error('former profile'));
    await first;
    await vi.advanceTimersByTimeAsync(310);
    expect(ids()).toStrictEqual([]);
    expect(store.loading).toBeFalsy();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'range', replace: () => useHistoryStore().setHistoryRange(dates) },
    {
      name: 'page size',
      replace: () => {
        useHistoryStore().pageSize = 50;
        return useHistoryStore().fetchHistory();
      },
    },
    {
      name: 'extended',
      replace: () => {
        useHistoryStore().extended = true;
        return useHistoryStore().fetchHistory();
      },
    },
    {
      name: 'profile',
      replace: () => {
        user.value = 'second';
        return useHistoryStore().fetchHistory();
      },
    },
  ])('does not clear a pending replacement after a $name change', async ({ replace }) => {
    expect.assertions(6);
    const store = useHistoryStore();
    const first = hold();
    const read = store.fetchHistory();
    const second = hold();
    const pending = replace();
    first.resolve(result(1));
    await read;
    await vi.advanceTimersByTimeAsync(320);
    expect(history).toHaveBeenCalledTimes(2);
    expect(store.loading).toBeTruthy();
    expect(ids()).toStrictEqual([]);
    expect(store.filteredHistory[0].id).toBe(-1);
    second.resolve(result(2));
    await pending;
    expect(ids()).toStrictEqual([2]);
    expect(store.loading).toBeFalsy();
  });

  it('coalesces identical pages and ignores duplicates and gaps', async () => {
    expect.assertions(5);
    const store = useHistoryStore();
    await store.fetchHistory();
    const next = hold();
    const one = store.fetchHistory({ page: 2 });
    const two = store.fetchHistory({ page: 2 });
    expect(history).toHaveBeenCalledTimes(2);
    next.resolve(result(3, 2));
    await Promise.all([one, two]);
    expect(ids()).toStrictEqual([2, 3]);
    await store.fetchHistory({ page: 2 });
    await store.fetchHistory({ page: 4 });
    expect(history).toHaveBeenCalledTimes(2);
    expect(ids()).toStrictEqual([2, 3]);
    expect(store.pagination.page).toBe(2);
  });

  it('rejects a conflicting overlap from another adapter and accepts a corrected page on reconnect', async () => {
    expect.assertions(8);
    const store = useHistoryStore();
    await store.fetchHistory();
    const next = result(3, 2);
    const previous = result(2).data[0];
    const changed = { ...previous, watched_at: '2026-03-02T04:05:06Z' };
    history.mockResolvedValueOnce({ ...next, data: [changed, ...next.data] }).mockResolvedValueOnce({ ...next, data: [previous, ...next.data] });
    await store.refreshHistory({ page: 2 });
    expect(store.failed).toBeTruthy();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(ids()).toStrictEqual([2]);
    expect(store.pagination.page).toBe(1);
    expect(store.belowThreshold).toBeFalsy();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toStrictEqual([2, 3]);
    expect(store.pagination.page).toBe(2);
    expect(history).toHaveBeenCalledTimes(3);
  });

  it('retains the last good page and stops automatic paging on a mismatched reply', async () => {
    expect.assertions(7);
    const store = useHistoryStore();
    await store.fetchHistory();
    history.mockResolvedValueOnce(result(3, 1));
    await store.refreshHistory({ page: 2 });
    expect(store.failed).toBeTruthy();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(ids()).toStrictEqual([2]);
    expect(store.pagination.page).toBe(1);
    expect(store.belowThreshold).toBeFalsy();
    history.mockResolvedValueOnce(result(3, 2));
    await store.fetchHistory({ page: 2 });
    expect(ids()).toStrictEqual([2, 3]);
    expect(store.belowThreshold).toBeTruthy();
  });

  it('does not append results to a pending replacement page', async () => {
    expect.assertions(3);
    const store = useHistoryStore();
    await store.fetchHistory();
    const current = hold();
    const refresh = store.fetchHistory();
    await store.fetchHistory({ page: 2 });
    expect(history).toHaveBeenCalledTimes(2);
    current.resolve(result(4));
    await refresh;
    expect(ids()).toStrictEqual([4]);
    expect(store.pagination.page).toBe(1);
  });

  it('retains an unacknowledged second change until its own read succeeds', async () => {
    expect.assertions(5);
    const store = useHistoryStore();
    activity.historyRevision += 1;
    activity.evicted.history = true;
    const previous = hold();
    const read = store.fetchHistory();
    activity.historyRevision += 1;
    previous.resolve(result(1));
    await read;
    expect(ids()).toStrictEqual([]);
    expect(activity.evicted.history).toBeTruthy();
    await store.fetchHistory();
    expect(history).toHaveBeenCalledTimes(2);
    expect(history.mock.calls[1][1]).toBeTruthy();
    expect(activity.evicted.history).toBeFalsy();
  });

  it('keeps the previous page after a timeout and ignores the late reply', async () => {
    expect.assertions(7);
    const store = useHistoryStore();
    await store.fetchHistory();
    const previous = hold();
    const late = store.refreshHistory();
    await vi.advanceTimersByTimeAsync(15010);
    await late;
    expect(history.mock.calls[1][2].aborted).toBeTruthy();
    expect(ids()).toStrictEqual([2]);
    expect(store.filteredHistory.map(row => row.id)).toStrictEqual([2]);
    expect(store.loading).toBeFalsy();
    expect(store.failed).toBeTruthy();
    expect(notify).toHaveBeenCalledTimes(1);
    previous.resolve(result(1));
    await nextTick();
    expect(ids()).toStrictEqual([2]);
  });

  it('does not save the prior selection after a profile change', async () => {
    expect.assertions(3);
    const store = useHistoryStore();
    const previous = hold();
    const read = store.setHistoryRange(dates);
    user.value = 'second';
    previous.resolve(result(3));
    await read;
    await expect(storage.local.get('data.history')).resolves.toBeUndefined();
    expect(store.historyEnd).toBeUndefined();
    expect(store.loading).toBeFalsy();
  });

  it('disposes pending work even when the provider never settles', async () => {
    expect.assertions(3);
    const store = useHistoryStore();
    hold();
    const read = store.fetchHistory();
    store.$dispose();
    await read;
    expect(history.mock.calls[0][2].aborted).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'identity',
      change: () => {
        user.value = 'second';
        user.value = 'first';
      },
    },
    {
      name: 'sign-in',
      change: () => {
        isAuthenticated.value = false;
        isAuthenticated.value = true;
      },
    },
  ])('reloads after a same-tick $name cycle', async ({ change }) => {
    expect.assertions(2);
    const wrapper = mount(HistoryComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(ids()).toStrictEqual([2]);
      history.mockResolvedValue(result(3));
      change();
      await vi.advanceTimersByTimeAsync(100);
      expect(ids()).toStrictEqual([3]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    { name: 'range', change: () => useHistoryStore().setHistoryRange(dates) },
    {
      name: 'size',
      change: () => {
        useHistoryStore().pageSize = 50;
      },
    },
    {
      name: 'extended',
      change: () => {
        useHistoryStore().extended = true;
      },
    },
  ])('restarts an interrupted $name selection after scrolling', async ({ change }) => {
    expect.assertions(3);
    const wrapper = mount(HistoryComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      wrapper.getComponent({ name: 'HistoryList' }).vm.$emit('onScroll');
      const previous = hold();
      history.mockResolvedValue(result(3));
      const pending = change();
      await vi.advanceTimersByTimeAsync(50);
      expect(useHistoryStore().loading).toBeTruthy();
      activity.historyRevision += 1;
      activity.evicted.history = true;
      await vi.advanceTimersByTimeAsync(350);
      previous.resolve(result(4));
      await pending;
      expect(ids()).toStrictEqual([3]);
      expect(activity.evicted.history).toBeFalsy();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(['offline', 'hidden', 'scrolled', 'offline and scrolled', 'hidden and scrolled'])(
    'keeps the loaded pages on playback expiry while %s, then refreshes once',
    async mode => {
      expect.assertions(7);
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      const store = useWatchingStore();
      vi.setSystemTime(new Date('2026-03-01T04:05:06Z'));
      store.watching = {
        type: 'movie',
        action: 'checkin',
        movie: MOVIE,
        started_at: '2026-03-01T04:00:00Z',
        expires_at: '2026-03-01T04:05:07Z',
      };
      const wrapper = mount(HistoryComponent);
      try {
        await vi.advanceTimersByTimeAsync(1);
        history.mockResolvedValueOnce(result(3, 2));
        await useHistoryStore().fetchHistory({ page: 2 });
        const list = wrapper.getComponent({ name: 'HistoryList' });
        if (mode.includes('scrolled')) list.vm.$emit('onScroll');
        if (mode.includes('hidden')) {
          hidden.mockReturnValue(true);
          document.dispatchEvent(new Event('visibilitychange'));
        }
        if (mode.includes('offline')) {
          online.mockReturnValue(false);
          window.dispatchEvent(new Event('offline'));
        }
        expect(ids()).toStrictEqual([2, 3]);
        history.mockClear();
        await vi.advanceTimersByTimeAsync(1200);
        expect(store.isWatching).toBeFalsy();
        expect(history).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
        expect(ids()).toStrictEqual([2, 3]);

        hidden.mockReturnValue(false);
        online.mockReturnValue(true);
        if (mode.includes('hidden')) document.dispatchEvent(new Event('visibilitychange'));
        if (mode.includes('offline')) window.dispatchEvent(new Event('online'));
        await nextTick();
        expect(history).toHaveBeenCalledTimes(mode.includes('scrolled') ? 0 : 1);
        list.vm.$emit('onScrollTop');
        await vi.advanceTimersByTimeAsync(1);
        expect(history).toHaveBeenCalledTimes(1);
      } finally {
        wrapper.unmount();
        hidden.mockRestore();
        online.mockRestore();
      }
    },
  );

  it.each(['visibilitychange', 'focus', 'pageshow'])('retrieves History after an offline suspension on %s without an online event', async event => {
    expect.assertions(3);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const network = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => h(HistoryComponent) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      network.mockReturnValue(false);
      window.dispatchEvent(new Event('offline'));
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      history.mockClear();
      await vi.advanceTimersByTimeAsync(1200);
      expect(history).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      network.mockReturnValue(true);
      const target = event === 'visibilitychange' ? document : window;
      target.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(1);
      expect(history).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1);
      expect(history).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
      hidden.mockRestore();
      network.mockRestore();
    }
  });

  it('does not refresh an inactive profile until History returns', async () => {
    expect.assertions(3);
    const shown = ref(true);
    const wrapper = mount({ setup: () => () => h(KeepAlive, null, { default: () => (shown.value ? h(HistoryComponent) : h('div')) }) });
    try {
      await vi.advanceTimersByTimeAsync(1);
      shown.value = false;
      await nextTick();
      user.value = 'second';
      history.mockResolvedValue(result(3));
      await vi.advanceTimersByTimeAsync(100);
      expect(history).toHaveBeenCalledTimes(1);
      expect(ids()).toStrictEqual([]);
      shown.value = true;
      await vi.advanceTimersByTimeAsync(50);
      expect(ids()).toStrictEqual([3]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    {
      name: 'switch',
      finish: (gate: ReturnType<typeof hold>) => {
        user.value = 'second';
        gate.resolve(result(5, 2));
      },
      calls: 0,
    },
    { name: 'error', finish: (gate: ReturnType<typeof hold>) => gate.reject(new Error('failed')), calls: 0 },
    { name: 'success', finish: (gate: ReturnType<typeof hold>) => gate.resolve(result(5, 2)), calls: 1 },
  ])('compensates a scroll only for an accepted page after $name', async ({ finish, calls }) => {
    expect.assertions(2);
    const wrapper = mount(HistoryComponent);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const scrollTo = vi.fn();
      const previous = hold();
      wrapper.getComponent({ name: 'HistoryList' }).vm.$emit('onScrollBottom', { scrollTo });
      await vi.advanceTimersByTimeAsync(10);
      expect(useHistoryStore().loading).toBeTruthy();
      finish(previous);
      await vi.advanceTimersByTimeAsync(100);
      expect(scrollTo).toHaveBeenCalledTimes(calls);
    } finally {
      wrapper.unmount();
    }
  });

  describe('#482 edits from other History views', () => {
    function changeFromPeer(name = 'trakt-extension.history.production.first') {
      const peer = new TestChannel(name);
      peer.postMessage('another document');
      peer.close();
    }

    it('disables removal and replaces the same range after a peer edit without replaying it locally', async () => {
      expect.assertions(9);
      const store = useHistoryStore();
      const wrapper = mount(HistoryComponent);
      try {
        await vi.advanceTimersByTimeAsync(1);
        await store.setHistoryRange(dates);
        expect(ids()).toStrictEqual([2]);
        announceHistoryEdit({ account: 'first', isStaging: false });
        expect(activity.historyRevision).toBe(0);
        expect(messages).toHaveLength(1);
        const pending = hold();
        changeFromPeer();
        expect(store.canRemoveViewing).toBeFalsy();
        await nextTick();
        expect(history).toHaveBeenCalledTimes(3);
        expect(history.mock.calls[2][0]).toStrictEqual(history.mock.calls[1][0]);
        expect(history.mock.calls[2][1]).toBeTruthy();
        pending.resolve(result(3));
        await vi.advanceTimersByTimeAsync(1);
        expect(ids()).toStrictEqual([3]);
        expect(store.canRemoveViewing).toBeTruthy();
      } finally {
        wrapper.unmount();
      }
    });

    it('preserves both pages at the bottom until the viewer returns to the top', async () => {
      expect.assertions(7);
      const wrapper = mount(HistoryComponent);
      try {
        await vi.advanceTimersByTimeAsync(1);
        const store = useHistoryStore();
        history.mockResolvedValueOnce(result(3, 2));
        await store.fetchHistory({ page: 2 });
        const list = wrapper.getComponent({ name: 'HistoryList' });
        list.vm.$emit('onScroll');
        changeFromPeer('trakt-extension.history.staging.first');
        changeFromPeer('trakt-extension.history.production.second');
        expect(store.canRemoveViewing).toBeTruthy();
        changeFromPeer();
        await nextTick();
        list.vm.$emit('onScrollBottom', { scrollTo: vi.fn() });
        list.vm.$emit('onloadMore');
        await vi.advanceTimersByTimeAsync(100);
        expect(ids()).toStrictEqual([2, 3]);
        expect(store.canRemoveViewing).toBeFalsy();
        expect(history).toHaveBeenCalledTimes(2);
        history.mockResolvedValueOnce(result(4));
        list.vm.$emit('onScrollTop');
        await vi.advanceTimersByTimeAsync(1);
        expect(ids()).toStrictEqual([4]);
        expect(store.canRemoveViewing).toBeTruthy();
        expect(history).toHaveBeenCalledTimes(3);
      } finally {
        wrapper.unmount();
      }
    });

    it('releases the old account on a switch, logout and teardown', async () => {
      expect.assertions(7);
      const lifetime = new AbortController();
      await useHistoryStore().initHistoryStore(lifetime.signal);
      const [original] = channels;
      expect(original?.name).toBe('trakt-extension.history.production.first');
      user.value = 'second';
      expect([...channels].map(channel => channel.name)).toStrictEqual(['trakt-extension.history.production.second']);
      expect(original.onmessage).toBeNull();
      changeFromPeer();
      expect(activity.historyRevision).toBe(0);
      isAuthenticated.value = false;
      expect(channels.size).toBe(0);
      isAuthenticated.value = true;
      expect(channels.size).toBe(1);
      lifetime.abort();
      expect(channels.size).toBe(0);
    });
  });
});
