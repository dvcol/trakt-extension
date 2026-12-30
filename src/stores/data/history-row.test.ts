import { mount, shallowMount } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, storeToRefs } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

import type { Pinia } from 'pinia';
import type { HistoryPlay } from '~/models/history-page.model';
import type { ListScrollItem } from '~/models/list-scroll.model';

import ListButton from '~/components/common/list/ListButton.vue';
import ListButtonWatched from '~/components/common/list/ListButtonWatched.vue';
import { computeNewArray, useListScroll } from '~/components/common/list/use-list-scroll';
import { DefaultLists } from '~/models/list.model';
import { deferred, MOVIE } from '~/regression/fixtures';
import { SnapshotInvalidated } from '~/services/trakt/profile-snapshots';
import { useHistoryStore } from '~/stores/data/history.store';

const user = ref('viewer');
const signedIn = ref(true);
const { history, removeHistory, watched, showWatched, failure, success, warning } = vi.hoisted(() => ({
  history: vi.fn(),
  removeHistory: vi.fn(),
  watched: vi.fn(),
  showWatched: vi.fn(),
  failure: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('~/services/trakt.service', () => ({
  TraktService: {
    history,
    remove: { history: removeHistory },
    progress: { movie: { watched }, show: { watched: showWatched } },
  },
}));
vi.mock('~/services/logger.service', () => ({ Logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('~/services/error.service', () => ({ ErrorService: { registerDictionary: vi.fn() } }));
vi.mock('~/services/notification.service', () => ({ NotificationService: { error: failure, message: { success, warning, error: failure } } }));
vi.mock('~/stores/settings/auth.store', () => ({ useAuthSettingsStoreRefs: () => ({ isAuthenticated: signedIn, user }) }));
vi.mock('~/stores/data/activity.store', () => ({ useActivityStore: () => ({ evicted: {} }) }));
vi.mock('~/stores/data/lists.store', () => ({ useListsStoreRefs: () => ({ activeList: ref(DefaultLists.Watchlist) }) }));
vi.mock('~/utils/i18n.utils', () => ({ useI18n: () => (key: string) => key }));
vi.mock('~/components/common/panel/use-panel-item', () => ({}));

const movie: HistoryPlay = { id: '9007199254740992', movie: MOVIE, type: 'movie', watched_at: '2026-03-16T05:30:00Z' };
const episode: HistoryPlay = {
  id: '9223372036854775806',
  type: 'episode',
  watched_at: movie.watched_at,
  show: { ids: { trakt: 31 }, title: 'North' },
  episode: { ids: { trakt: 42 }, season: 0, number: 0, title: 'Pilot' },
};
const earlier = '2026-01-16T05:30:00Z';
const pairs = [
  {
    type: 'movie',
    latest: movie,
    previous: { ...movie, id: '9007199254740993', watched_at: earlier },
    progress: watched,
    other: showWatched,
    receipt: { deleted: { movies: 1, episodes: 0 }, not_found: { ids: [] } },
  },
  {
    type: 'episode',
    latest: episode,
    previous: { ...episode, id: '9223372036854775807', watched_at: earlier },
    progress: showWatched,
    other: watched,
    receipt: { deleted: { movies: 0, episodes: 1 }, not_found: { ids: [] } },
  },
];
const selected = pairs[0].previous;

async function rows(items: HistoryPlay[] = [movie, selected]) {
  const store = useHistoryStore();
  history.mockResolvedValueOnce({ data: items });
  await store.fetchHistory();
  await nextTick();
  return useListScroll(storeToRefs(store).filteredHistory, 'watched_at').value;
}

function mountRow(item: ListScrollItem, historyRow = true) {
  const wrapper = shallowMount(ListButtonWatched, { props: { item, historyRow, disableFetch: true } });
  const button = wrapper.getComponent(ListButton);
  const click = () => button.vm.$emit('onClick');
  const sent = () => wrapper.emitted<[{ request: Promise<void> }]>('onClick') ?? [];
  const result = () => sent()[0][0].request;
  return { button, click, sent, result, wrapper };
}

describe('history row action', () => {
  let pinia: Pinia;
  beforeEach(async () => {
    user.value = 'viewer';
    signedIn.value = true;
    pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    history.mockResolvedValue({ data: [movie] });
    watched.mockResolvedValue([]);
    showWatched.mockResolvedValue({ seasons: [], completed: 0, aired: 0 });
    removeHistory.mockResolvedValue(pairs[0].receipt);
    await useHistoryStore().initHistoryStore();
  });
  afterEach(() => {
    disposePinia(pinia);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
    localStorage.clear();
  });

  it.each(pairs)(
    'removes just the earlier $type viewing and refreshes the surviving play',
    async ({ latest, previous, progress, other, receipt }) => {
      expect.assertions(10);
      const [, item] = await rows([latest, previous]);
      const row = mountRow(item);
      try {
        expect(row.button.attributes('title')).toBe(`remove_viewing: ${new Date(earlier).toLocaleString()}`);
        expect(row.button.props('colored')).toBeTruthy();
        history.mockResolvedValueOnce({ data: [latest] });
        removeHistory.mockResolvedValueOnce(receipt);
        row.click();
        await row.result();
        expect(removeHistory.mock.calls).toStrictEqual([[{ ids: [previous.id] }, expect.any(Function)]]);
        expect(useHistoryStore().history).toStrictEqual([latest]);
        expect(history).toHaveBeenCalledTimes(2);
        expect(history.mock.calls[1][1]).toBeTruthy();
        expect(progress).toHaveBeenCalledTimes(1);
        expect(other).not.toHaveBeenCalled();
        expect(warning).not.toHaveBeenCalled();
        expect(success).toHaveBeenCalledWith('viewing_removed');
      } finally {
        row.wrapper.unmount();
      }
    },
  );

  it('keeps the active range and page size when a removal shifts page boundaries', async () => {
    expect.assertions(4);
    const store = useHistoryStore();
    const start = new Date('2026-01-01T00:00:00Z');
    const end = new Date('2026-03-31T23:59:59Z');
    history.mockResolvedValueOnce({ data: [movie, selected] });
    await store.fetchHistory({ start, end, limit: 10 });
    const [, item] = useListScroll(storeToRefs(store).filteredHistory, 'watched_at').value;
    const row = mountRow(item);
    try {
      row.click();
      await row.result();
      expect(history).toHaveBeenCalledTimes(2);
      expect(history.mock.calls[1][0]).toStrictEqual(history.mock.calls[0][0]);
      expect(history.mock.calls[1][0]).toMatchObject({ start_at: start.toISOString(), end_at: end.toISOString(), pagination: { limit: 10 } });
      expect(history.mock.calls[1][1]).toBeTruthy();
    } finally {
      row.wrapper.unmount();
    }
  });

  it.each([
    { disabled: true, repeat: false },
    { disabled: false, repeat: true },
  ])('ignores Enter while disabled=$disabled or repeated=$repeat', async ({ disabled, repeat }) => {
    expect.assertions(2);
    const [, item] = await rows();
    const wrapper = mount(ListButtonWatched, { props: { item, historyRow: true, disabled, disableFetch: true } });
    try {
      await wrapper.get('button').trigger('keydown.enter', { repeat });
      expect(wrapper.emitted('onClick')).toBeUndefined();
      expect(removeHistory).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('accepts a single Enter and ignores key repeat after an uncertain removal', async () => {
    expect.assertions(3);
    const [, item] = await rows();
    const wrapper = mount(ListButtonWatched, { props: { item, historyRow: true, disableFetch: true } });
    try {
      removeHistory.mockRejectedValueOnce(new Error('lost'));
      history.mockResolvedValueOnce({ data: [movie, selected] });
      await wrapper.get('button').trigger('keydown.enter', { repeat: false });
      await wrapper.emitted<[{ request: Promise<void> }]>('onClick')?.[0][0].request;
      expect(warning).toHaveBeenCalledTimes(1);
      expect(removeHistory).toHaveBeenCalledTimes(1);
      await wrapper.get('button').trigger('keydown.enter', { repeat: true });
      expect(removeHistory).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(pairs)('does not confirm $type removal if progress was interrupted', async ({ latest, previous, progress, receipt }) => {
    expect.assertions(4);
    const [, item] = await rows([latest, previous]);
    const row = mountRow(item);
    try {
      history.mockResolvedValueOnce({ data: [latest] });
      removeHistory.mockResolvedValueOnce(receipt);
      progress.mockRejectedValueOnce(new SnapshotInvalidated());
      row.click();
      await row.result();
      expect(removeHistory).toHaveBeenCalledTimes(1);
      expect(progress).toHaveBeenCalledTimes(1);
      expect(success).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith('viewing_unconfirmed');
    } finally {
      row.wrapper.unmount();
    }
  });

  it('disables a second click and a conflicting row until reconciliation completes', async () => {
    expect.assertions(5);
    const [current, previous] = await rows();
    const row = mountRow(previous);
    const neighbor = mountRow(current);
    const gate = deferred<{ data: HistoryPlay[] }>();
    history.mockReturnValueOnce(gate.promise);
    try {
      row.click();
      row.click();
      neighbor.click();
      await vi.advanceTimersByTimeAsync(50);
      expect(neighbor.button.props('disabled')).toBeTruthy();
      neighbor.click();
      expect(removeHistory).toHaveBeenCalledTimes(1);
      expect(row.sent()).toHaveLength(1);
      expect(neighbor.sent()).toHaveLength(0);
      gate.resolve({ data: [movie] });
      await row.result();
      expect(useHistoryStore().removing).toBeUndefined();
    } finally {
      row.wrapper.unmount();
      neighbor.wrapper.unmount();
    }
  });

  it.each(['missing', 'unsafe', 'mismatch', 'type', 'hidden', 'refetched', 'other user', 'signed out', 'failed', 'loading'] as const)(
    'blocks a %s row without widening the request',
    async mode => {
      expect.assertions(3);
      const [, item] = await rows();
      const store = useHistoryStore();
      const prepare = {
        missing: () => Reflect.deleteProperty(item, 'meta'),
        unsafe: () => {
          item.id = Number.MAX_SAFE_INTEGER + 1;
        },
        mismatch: () => {
          item.id = movie.id;
        },
        type: () => {
          item.type = 'episode';
        },
        hidden: () => {
          store.searchHistory = 'Other';
        },
        refetched: () => rows([{ ...movie }, { ...selected }]),
        'other user': () => {
          user.value = 'second';
          return rows([{ ...movie }, { ...selected }]);
        },
        'signed out': () => {
          signedIn.value = false;
        },
        failed: async () => {
          history.mockRejectedValueOnce(new Error('offline'));
          await store.refreshHistory();
        },
        loading: () => {
          history.mockReturnValueOnce(deferred<never>().promise);
          store.refreshHistory().catch(failure);
        },
      };
      await prepare[mode]();
      const row = mountRow(item);
      try {
        expect(row.button.props('disabled')).toBeTruthy();
        row.click();
        expect(row.sent()).toHaveLength(0);
        expect(removeHistory).not.toHaveBeenCalled();
      } finally {
        row.wrapper.unmount();
      }
    },
  );

  it.each([
    { name: 'nothing deleted', response: { deleted: { movies: 0, episodes: 0 }, not_found: { ids: [] } } },
    { name: 'wrong media', response: pairs[1].receipt },
    { name: 'inconsistent counts', response: { deleted: { movies: 1, episodes: 1 }, not_found: {} } },
    { name: 'too many deletions', response: { deleted: { movies: 2, episodes: 0 }, not_found: {} } },
    { name: 'incomplete response', response: { deleted: { movies: 1, episodes: 0 } } },
    { name: 'rejection', response: { deleted: { movies: 0, episodes: 0 }, not_found: { ids: [selected.id] } } },
    { name: 'contradictory rejection', response: { deleted: { movies: 1, episodes: 0 }, not_found: { ids: [selected.id] } } },
    { name: 'unexpected group', response: { deleted: { movies: 1, episodes: 0 }, not_found: { movies: [MOVIE] } } },
  ])('does not claim success after $name', async ({ response }) => {
    expect.assertions(5);
    const [, item] = await rows();
    const row = mountRow(item);
    try {
      removeHistory.mockResolvedValueOnce(response);
      row.click();
      await row.result();
      expect(removeHistory).toHaveBeenCalledTimes(1);
      expect(history).toHaveBeenCalledTimes(2);
      expect(watched).toHaveBeenCalledTimes(1);
      expect(success).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      row.wrapper.unmount();
    }
  });

  it.each(['dropped', 'unchanged', 'offline', 'progress'] as const)('handles %s reconciliation without a false success', async mode => {
    expect.assertions(4);
    const [, item] = await rows();
    const row = mountRow(item);
    const interrupt = {
      dropped: () => removeHistory.mockRejectedValueOnce(new TypeError('response lost')),
      unchanged: () => history.mockResolvedValueOnce({ data: [movie, selected] }),
      offline: () => history.mockRejectedValueOnce(new Error('offline')),
      progress: () => watched.mockRejectedValueOnce(new Error('offline')),
    };
    try {
      interrupt[mode]();
      row.click();
      await row.result();
      expect(removeHistory).toHaveBeenCalledTimes(1);
      expect(history).toHaveBeenCalledTimes(2);
      expect(success).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith('viewing_unconfirmed');
    } finally {
      row.wrapper.unmount();
    }
  });
  it('ignores a previous profile response even after switching back', async () => {
    expect.assertions(5);
    const [, item] = await rows();
    const row = mountRow(item);
    const gate = deferred<unknown>();
    removeHistory.mockReturnValueOnce(gate.promise);
    try {
      row.click();
      user.value = 'other';
      user.value = 'viewer';
      await rows([{ ...movie }]);
      gate.resolve(pairs[0].receipt);
      await row.result();
      expect(watched).not.toHaveBeenCalled();
      expect(history).toHaveBeenCalledTimes(2);
      expect(useHistoryStore().history).toStrictEqual([movie]);
      expect(success).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
    } finally {
      row.wrapper.unmount();
    }
  });

  it('names the scope of a whole-title action outside History', async () => {
    expect.assertions(2);
    await rows();
    const [item] = computeNewArray([{ id: 42, movie: MOVIE }]);
    const row = mountRow(item, false);
    try {
      expect(row.button.attributes('title')).toContain('remove_all_viewings');
      expect(row.button.props('disabled')).toBeFalsy();
    } finally {
      row.wrapper.unmount();
    }
  });
});
